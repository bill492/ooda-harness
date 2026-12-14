import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Principal } from "@unblocklabs/ooda-sdk";
import { claudeApiFailure } from "../packages/ooda-runner-claude/src/index.ts";
import { defaultConfig, loadConfig } from "../src/config.ts";
import { StateDb } from "../src/store/db.ts";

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
    assert.deepEqual(second, { prunedSessions: 0, deletedPiEntries: 0, deletedEvents: 0, deletedCronRuns: 0 });

    // Setting all retention windows to 0 disables pruning completely.
    const zeroCfg = { ...cfg, ephemeralSessionRetentionDays: 0, sessionRetentionDays: 0, cronRunsRetentionDays: 0 };
    const zeroStats = db.pruneStorage(zeroCfg, { now: now + 365 * DAY_MS });
    assert.deepEqual(zeroStats, { prunedSessions: 0, deletedPiEntries: 0, deletedEvents: 0, deletedCronRuns: 0 });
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
