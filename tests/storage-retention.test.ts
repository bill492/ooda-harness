import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Principal } from "@unblocklabs/ooda-sdk";
import { claudeApiFailure } from "../packages/ooda-runner-claude/src/index.ts";
import { snapshotDatabase } from "../src/cli/snapshots.ts";
import { defaultConfig, loadConfig } from "../src/config.ts";
import { OodaDaemon } from "../src/daemon.ts";
import { StateDb } from "../src/store/db.ts";
import { schema } from "../src/store/schema.ts";

const DAY_MS = 86_400_000;
const principal: Principal = { medium: "slack", chatType: "direct", userId: "U1", senderVerified: true };

function createTempDb() {
  const dir = mkdtempSync(path.join(tmpdir(), "ooda-storage-retention-"));
  const db = new StateDb(path.join(dir, "ooda.db"));
  return {
    db,
    dir,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedSession(
  db: StateDb,
  opts: { sessionKey: string; lane: "subagent" | "cron" | "heartbeat" | "user" | "cli" | "api"; eventKey: string; ageDays: number; now: number },
) {
  const receipt = db.commitIngress({
    eventKey: opts.eventKey,
    sessionKey: opts.sessionKey,
    lane: opts.lane,
    prompt: `hello from ${opts.sessionKey}`,
    principal: { ...principal, userId: `U-${opts.sessionKey}` },
    occurredAt: opts.now - opts.ageDays * DAY_MS,
  });
  assert.equal(receipt.accepted, true);
  // Claim & settle so ingress_dispatches is terminal.
  db.claimIngressDispatch(receipt.eventId!, `run-${opts.sessionKey}`);
  db.settleIngressDispatch(receipt.eventId!, "settled");
  const raw = (db as unknown as { db: import("node:sqlite").DatabaseSync }).db;
  raw.prepare("INSERT INTO pi_entries (session_id, entry_seq, entry_id, entry_json) VALUES (?, 1, ?, ?)")
    .run(receipt.sessionId, `pi-${opts.sessionKey}`, JSON.stringify({ id: `pi-${opts.sessionKey}`, type: "message", message: { role: "user", content: "big payload" } }));
  raw.prepare("INSERT INTO pi_session_meta (session_id, header_json, active_leaf_id, updated_at) VALUES (?, ?, ?, ?)")
    .run(receipt.sessionId, JSON.stringify({ type: "session", version: 3, id: receipt.sessionId }), `pi-${opts.sessionKey}`, opts.now - opts.ageDays * DAY_MS);
  // Backdate session.updated_at to simulate age.
  raw.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = ?").run(opts.now - opts.ageDays * DAY_MS, receipt.sessionId);
  return receipt;
}

test("storage retention prunes expired ephemeral sessions and terminal cron_runs while preserving interactive, active, and objective-linked sessions", () => {
  const { db, cleanup } = createTempDb();
  const now = Date.now();
  try {
    const oldSubagent = seedSession(db, { sessionKey: "sub:old", lane: "subagent", eventKey: "ev-sub-old", ageDays: 20, now });
    const freshSubagent = seedSession(db, { sessionKey: "sub:fresh", lane: "subagent", eventKey: "ev-sub-fresh", ageDays: 3, now });
    const activeOldCron = seedSession(db, { sessionKey: "cron:active", lane: "cron", eventKey: "ev-cron-active", ageDays: 25, now });
    const oldUser = seedSession(db, { sessionKey: "user:old", lane: "user", eventKey: "ev-user-old", ageDays: 60, now });
    const objectiveSession = seedSession(db, { sessionKey: "sub:obj", lane: "subagent", eventKey: "ev-sub-obj", ageDays: 30, now });

    // Attach an open objective to objectiveSession's conversation so it must be protected.
    const raw = (db as unknown as { db: import("node:sqlite").DatabaseSync }).db;
    raw.prepare(`
      INSERT INTO objectives (
        objective_id, source, title, objective, status, origin_conversation_id, origin_chat_type,
        origin_principal_json, authority_ceiling_json, last_progress_at, created_at, updated_at
      ) VALUES ('obj-1', 'manual', 'Keep alive', 'Do not prune', 'open', ?, 'direct', '{}', '{}', ?, ?, ?)
    `).run(objectiveSession.conversationId, now, now, now);

    // Seed old terminal cron_run, fresh terminal cron_run, and old running cron_run.
    raw.prepare("INSERT INTO cron_runs (id, job_id, started_at, ended_at, status) VALUES (?, ?, ?, ?, ?)")
      .run("cr-old", "j1", now - 40 * DAY_MS, now - 40 * DAY_MS + 1000, "ok");
    raw.prepare("INSERT INTO cron_runs (id, job_id, started_at, ended_at, status) VALUES (?, ?, ?, ?, ?)")
      .run("cr-fresh", "j1", now - 5 * DAY_MS, now - 5 * DAY_MS + 1000, "ok");
    raw.prepare("INSERT INTO cron_runs (id, job_id, started_at, ended_at, status) VALUES (?, ?, ?, ?, ?)")
      .run("cr-running", "j1", now - 40 * DAY_MS, null, "running");

    const cfg = defaultConfig().storage;
    const stats = db.pruneStorage(cfg, { now, activeSessionIds: new Set([activeOldCron.sessionId]) });

    assert.equal(stats.prunedSessions, 1);
    assert.equal(stats.deletedPiEntries, 1);
    assert.equal(stats.deletedEvents, 1);
    assert.equal(stats.deletedCronRuns, 1);

    const countPi = (sid: string) => Number(raw.prepare("SELECT count(*) AS c FROM pi_entries WHERE session_id = ?").get(sid)?.c ?? 0);
    const countEvents = (sid: string) => Number(raw.prepare("SELECT count(*) AS c FROM events WHERE session_id = ?").get(sid)?.c ?? 0);

    // Old ephemeral subagent pruned; session row + ingress_dedupe key preserved.
    assert.equal(countPi(oldSubagent.sessionId), 0);
    assert.equal(countEvents(oldSubagent.sessionId), 0);
    assert.ok(db.getSessionById(oldSubagent.sessionId), "session row preserved for FK integrity");
    const dedupeRow = raw.prepare("SELECT event_key, event_id, session_id FROM ingress_dedupe WHERE event_key = 'ev-sub-old'").get() as { event_key: string; event_id: string | null; session_id: string | null };
    assert.equal(dedupeRow.event_key, "ev-sub-old");
    assert.equal(dedupeRow.event_id, null);
    assert.equal(dedupeRow.session_id, oldSubagent.sessionId);

    // Replaying a pruned eventKey returns accepted: false cleanly instead of throwing.
    const replay = db.commitIngress({
      eventKey: "ev-sub-old",
      sessionKey: "sub:old",
      lane: "subagent",
      prompt: "duplicate delivery after prune",
      principal: { ...principal, userId: "U-sub:old" },
    });
    assert.equal(replay.accepted, false);
    assert.equal(replay.sessionId, oldSubagent.sessionId);
    assert.equal(replay.conversationId, oldSubagent.conversationId);

    // Protected sessions untouched.
    assert.equal(countPi(freshSubagent.sessionId), 1);
    assert.equal(countPi(activeOldCron.sessionId), 1);
    assert.equal(countPi(oldUser.sessionId), 1, "interactive user session kept forever when sessionRetentionDays=0");
    assert.equal(countPi(objectiveSession.sessionId), 1, "open objective session protected");

    // Running & fresh cron_runs untouched.
    const remainingCronRuns = (raw.prepare("SELECT id FROM cron_runs ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
    assert.deepEqual(remainingCronRuns, ["cr-fresh", "cr-running"]);

    // Second sweep is a clean no-op (already-pruned sessions are not re-counted).
    const second = db.pruneStorage(cfg, { now, activeSessionIds: new Set([activeOldCron.sessionId]) });
    assert.deepEqual(second, { prunedSessions: 0, deletedPiEntries: 0, deletedEvents: 0, deletedCronRuns: 0, vacuumedPages: 0 });

    // Setting all retention windows to 0 disables pruning completely.
    const zeroCfg = { ...cfg, ephemeralSessionRetentionDays: 0, sessionRetentionDays: 0, cronRunsRetentionDays: 0 };
    const zeroStats = db.pruneStorage(zeroCfg, { now: now + 365 * DAY_MS });
    assert.deepEqual(zeroStats, { prunedSessions: 0, deletedPiEntries: 0, deletedEvents: 0, deletedCronRuns: 0, vacuumedPages: 0 });
  } finally {
    cleanup();
  }
});

test("storage retention config validates partial overrides and unlimited 0 settings", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ooda-storage-cfg-"));
  try {
    const cfgPath = path.join(dir, "ooda.json");
    const loaded = loadConfig(cfgPath, {
      authored: JSON.stringify({ storage: { ephemeralSessionRetentionDays: 7, maxSessionsPerSweep: 0 } }),
    });
    assert.equal(loaded.config.storage.ephemeralSessionRetentionDays, 7);
    assert.equal(loaded.config.storage.sessionRetentionDays, 0);
    assert.equal(loaded.config.storage.cronRunsRetentionDays, 30);
    assert.equal(loaded.config.storage.maxSessionsPerSweep, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claudeApiFailure classifies plain-text CLI OAuth expiration and login errors as auth_invalid credential failure", () => {
  for (const details of [
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "Not logged in · Please run /login",
    "Error: Not logged in · Please run /login",
    "Invalid API key · Fix external API key",
    "Error: OAuth token has expired",
  ]) {
    const f = claudeApiFailure(details, "stream");
    assert.ok(f, `expected typed failure for: ${details}`);
    assert.equal(f.kind, "auth_invalid");
    assert.equal(f.scope, "credential");
    assert.equal(f.retryable, false);
  }
  assert.equal(claudeApiFailure("some ordinary tool output mentioning nothing", "stream"), undefined);
  assert.equal(claudeApiFailure("GitHub OAuth token expired while cloning repo", "stream"), undefined);
});

test("storage retention migrates existing v1 DBs lacking ingress_dedupe.session_id, preserves :main crons, and ignores non-orchestrator completed workers", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ooda-v1-upgrade-"));
  const dbPath = path.join(dir, "ooda.db");
  try {
    // 1. Create a v1 database, then drop ingress_dedupe.session_id by rebuilding ingress_dedupe as pre-v0.0.49 schema.
    const initial = new StateDb(dbPath);
    initial.close();
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP INDEX IF EXISTS idx_ingress_dedupe_event_id;
      ALTER TABLE ingress_dedupe RENAME TO ingress_dedupe_old;
      CREATE TABLE ingress_dedupe (
        event_key TEXT PRIMARY KEY,
        event_id TEXT REFERENCES events(event_id),
        created_at INTEGER NOT NULL
      );
      DROP TABLE ingress_dedupe_old;
    `);
    raw.close();

    // 2. Re-open with StateDb: applyAdditiveV1Schema must restore ingress_dedupe.session_id on existing v1 DBs.
    const db = new StateDb(dbPath);
    try {
      const now = 2_000_000_000_000;
      const old = now - 30 * DAY_MS;

      // Long-lived persistent :main cron session (must NOT be pruned by 14-day ephemeral retention)
      const mainCron = seedSession(db, { sessionKey: "cron:job-1:inst-1:main", lane: "cron", eventKey: "ev-main-cron", ageDays: 30, now });

      // Old isolated cron with completed non-orchestrator worker (resolution IS NULL): MUST be pruned!
      const isolatedCron = seedSession(db, { sessionKey: "cron:job-2:run-99", lane: "cron", eventKey: "ev-iso-cron", ageDays: 30, now });
      const workerChild = seedSession(db, { sessionKey: "subagent:w1", lane: "subagent", eventKey: "ev-w1", ageDays: 30, now });

      // Old isolated cron with unresolved LEDGER ORCHESTRATOR (isOrchestrator=true, depth=1): MUST be preserved!
      const orchParent = seedSession(db, { sessionKey: "cron:job-3:run-100", lane: "cron", eventKey: "ev-orch-parent", ageDays: 30, now });
      const orchChild = seedSession(db, { sessionKey: "subagent:o1", lane: "subagent", eventKey: "ev-o1", ageDays: 30, now });

      // Loggie ingress on an internal lane ('api') must still be external_untrusted (not internal).
      const loggieReceipt = db.commitIngress({
        eventKey: "loggie:test:deliv-1",
        sessionKey: "loggie:test:linear:1",
        lane: "api",
        prompt: "External Linear issue",
        principal: { medium: "loggie", accountId: "default", userId: "linear", chatType: "group" },
      });
      assert.ok(loggieReceipt.eventId);
      const rawDb = (db as unknown as { db: import("node:sqlite").DatabaseSync }).db;
      const loggieEv = rawDb.prepare("SELECT trust_tier FROM events WHERE event_id = ?").get(loggieReceipt.eventId) as { trust_tier: string };
      assert.equal(loggieEv.trust_tier, "external_untrusted");

      rawDb.prepare(`INSERT INTO child_runs (run_id, parent_session_id, child_session_id, label, task, runner, model, status, started_at, ended_at, telemetry_json)
        VALUES ('run-worker', ?, ?, 'worker', 'do work', 'pi', 'm', 'completed', ?, ?, ?)`).run(isolatedCron.sessionId, workerChild.sessionId, old, old, JSON.stringify({ depth: 1 }));
      rawDb.prepare(`INSERT INTO child_runs (run_id, parent_session_id, child_session_id, label, task, runner, model, status, started_at, ended_at, telemetry_json)
        VALUES ('run-orch', ?, ?, 'orch', 'orchestrate', 'pi', 'm', 'completed', ?, ?, ?)`).run(orchParent.sessionId, orchChild.sessionId, old, old, JSON.stringify({ isOrchestrator: true, depth: 1 }));

      const cfg = defaultConfig().storage;
      const stats = db.pruneStorage(cfg, { now });
      assert.equal(stats.prunedSessions, 3, "prunes isolatedCron + workerChild + orchChild, preserving mainCron + orchParent");
      const countEvents = (sid: string) =>
        Number((rawDb.prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = ?").get(sid) as { n: number }).n);
      assert.equal(countEvents(mainCron.sessionId), 1, ":main cron session preserved");
      assert.equal(countEvents(isolatedCron.sessionId), 0, "parent with completed non-orchestrator worker pruned");
      assert.equal(countEvents(orchParent.sessionId), 1, "parent with unresolved orchestrator preserved");
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A Pi root session whose transcript carries the same ~100 KB system snapshot every session repeats, under the
 * session's own entry ids, parent and timestamp (as Pi writes them).
 */
function seedPiSession(db: StateDb, sessionKey: string, systemPrompt: string, timestamp = "2026-12-01T00:00:00.000Z") {
  const ingress = { eventKey: `ev-${sessionKey}`, sessionKey, lane: "cron" as const, prompt: "run", principal };
  const { sessionId, conversationId, eventId } = db.commitIngress(ingress);
  db.claimIngressDispatch(eventId!, `run-${sessionKey}`);
  db.settleIngressDispatch(eventId!, "settled");
  const req = { ...ingress, sessionId, conversationId, runId: `run-${sessionKey}`, agentId: "test-agent",
    contextStrategy: "append" as const, systemPrompt: "", wakeContextBlocks: [] };
  const [root, system, user] = ["root", "system", "user"].map((name) => `${name}:${sessionKey}`);
  const entries = [
    { type: "custom", id: root, parentId: null, timestamp, customType: "session-start" },
    { type: "custom", id: system, parentId: root, timestamp, customType: "system-prompt", data: systemPrompt },
    { type: "message", id: user, parentId: system, timestamp, message: { role: "user", content: "run", timestamp: 0 } },
  ];
  db.journalPiStep(req, "0", { header: { type: "session", id: sessionId }, entries });
  return { sessionId, entries, leaf: user };
}

test("Pi entry bodies are stored once: repeated snapshots and fork copies share one blob that retention frees last", () => {
  const { db, cleanup } = createTempDb();
  try {
    const raw = (db as unknown as { db: import("node:sqlite").DatabaseSync }).db;
    const count = (sql: string) => Number(raw.prepare(sql).get()?.n);
    const systemPrompt = "You are the agent. ".repeat(5_000);
    // Independent sessions: the snapshot's id, parentId and timestamp all differ; only its content repeats.
    const a = seedPiSession(db, "cron:job:a", systemPrompt);
    const b = seedPiSession(db, "cron:job:b", systemPrompt, "2026-12-02T09:30:00.000Z");
    assert.notDeepEqual(a.entries[1], b.entries[1]);
    const { session: child } = db.createChildRun({ sessionKey: "subagent:fork", lane: "subagent", principal },
      { runId: "fork", parentSessionId: a.sessionId, label: "Fork", task: "Fork", runner: "pi", model: null, status: "failed",
        medium: null, channelId: null, threadId: null, cardMessageId: null, startedAt: 0, endedAt: 0, resultText: null, error: "x",
        telemetry: { depth: 2, profile: "worker", isOrchestrator: false, phase: null, lastActivityAt: 0, progressNote: null, lastTool: null } },
      false, { leafId: a.leaf });

    assert.equal(count("SELECT count(*) AS n FROM pi_entry_blobs"), 1, "two independent sessions and a fork share one body");
    assert.equal(count("SELECT count(*) AS n FROM pi_entries WHERE blob_hash IS NOT NULL"), 3);
    assert.equal(count("SELECT count(*) AS n FROM pi_entries WHERE blob_hash IS NULL"), 6, "small rows stay inline");
    assert.ok(count("SELECT sum(length(entry_json)) AS n FROM pi_entries") < 3_000, "no session row repeats the 95 KB body");
    // Each session reads back its own exact entries, re-attaching its own id/parentId/timestamp to the shared body.
    for (const [sessionId, entries] of [[a.sessionId, a.entries], [b.sessionId, b.entries], [child.sessionId, a.entries]] as const) {
      assert.deepEqual(db.loadPiSession(sessionId)?.entries, entries);
    }
    assert.deepEqual(db.loadPiSession(child.sessionId, "resume")?.entries, a.entries, "the fork resumes through the shared body");

    // Retention frees the body only when its last referencing session is pruned.
    const age = (ids: string[]) => raw.prepare("UPDATE sessions SET updated_at = 0 WHERE session_id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(ids));
    const cfg = { ...defaultConfig().storage, incrementalVacuumPages: 0 };
    age([a.sessionId, b.sessionId]);
    assert.equal(db.pruneStorage(cfg).prunedSessions, 2);
    assert.equal(count("SELECT count(*) AS n FROM pi_entry_blobs"), 1);
    assert.deepEqual(db.loadPiSession(child.sessionId)?.entries, a.entries);
    age([child.sessionId]);
    assert.equal(db.pruneStorage(cfg).prunedSessions, 1);
    assert.equal(count("SELECT count(*) AS n FROM pi_entry_blobs"), 0);
  } finally {
    cleanup();
  }
});

test("new databases vacuum incrementally, and a retention sweep returns at most incrementalVacuumPages free pages", () => {
  const { db, cleanup } = createTempDb();
  try {
    const raw = (db as unknown as { db: import("node:sqlite").DatabaseSync }).db;
    const pragma = (name: string) => Number(raw.prepare(`PRAGMA ${name}`).get()?.[name]);
    assert.equal(pragma("auto_vacuum"), 2, "INCREMENTAL");
    const sessions = Array.from({ length: 4 }, (_, i) => seedPiSession(db, `cron:job:${i}`, `${i} `.repeat(60_000)).sessionId);
    raw.prepare("UPDATE sessions SET updated_at = 0").run();
    const cfg = { ...defaultConfig().storage, incrementalVacuumPages: 5 };

    const pagesBefore = pragma("page_count");
    const stats = db.pruneStorage(cfg);
    assert.equal(stats.prunedSessions, sessions.length);
    assert.equal(stats.vacuumedPages, 5);
    assert.equal(pragma("page_count"), pagesBefore - 5);
    assert.ok(pragma("freelist_count") > 0, "the rest stays on the freelist for reuse or a later sweep");
  } finally {
    cleanup();
  }
});

test("a snapshot of a pre-incremental database is written with incremental vacuum and leaves the source untouched", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ooda-storage-snapshot-"));
  try {
    const legacy = path.join(dir, "legacy.db");
    const raw = new DatabaseSync(legacy);
    raw.exec(`${schema} PRAGMA user_version = 1;`);
    raw.close();
    const copy = snapshotDatabase(legacy, path.join(dir, "copy.db"));
    const mode = (file: string) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try { return Number(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum); } finally { db.close(); }
    };
    assert.equal(mode(legacy), 0);
    assert.equal(mode(copy), 2);
    assert.equal(StateDb.inspectDatabase(copy).validOodaSchema, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a daemon retention sweep spends incrementalVacuumPages once across all of its chunks", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ooda-storage-sweep-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = defaultConfig();
  Object.assign(cfg.agent, { workspace: dir, stateDir: dir, bootstrapFiles: [] });
  Object.assign(cfg.storage, { incrementalVacuumPages: 100, maxSessionsPerSweep: 0 });
  const daemon = new OodaDaemon(cfg, { localOnly: true });
  t.after(() => daemon.db.close());
  // Five full 25-session chunks, each able to free 40 pages if its budget allows.
  const budgets: number[] = [];
  t.mock.method(daemon.db, "pruneStorage", ((chunk: typeof cfg.storage) => {
    budgets.push(chunk.incrementalVacuumPages);
    return { prunedSessions: budgets.length < 5 ? chunk.maxSessionsPerSweep : 0, deletedPiEntries: 1, deletedEvents: 0,
      deletedCronRuns: 0, vacuumedPages: Math.min(chunk.incrementalVacuumPages, 40) };
  }) as StateDb["pruneStorage"]);
  const sweep = daemon as unknown as { workersRunning: boolean; workerTasks: Set<Promise<unknown>>; pruneStorage(now: number): void };
  sweep.workersRunning = true;
  sweep.pruneStorage(Date.now());
  await Promise.all(sweep.workerTasks);
  sweep.workersRunning = false;
  assert.deepEqual(budgets, [100, 60, 20, 0, 0], "100 pages per sweep, not per chunk; a spent budget is off");
});
