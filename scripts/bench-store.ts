import { strict as assert } from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { SessionManager, type FileEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { RunnerTurnResult } from "@unblocklabs/ooda-sdk";
import { mapPiEntryToCanonicalEvents, piToolResultEvent } from "../src/runners/pi-history.ts";
import { StateDb } from "../src/store/db.ts";
import type { RunnerTurnRequest } from "../src/types.ts";

const STORAGE_LIMITS = {
  toolResultEventMaxChars: 4000,
  toolResultSearchMaxChars: 4000,
};

interface CliOptions {
  checkpoints: number[];
  compactEvery: number;
  syncModes: Array<"default" | "NORMAL">;
  toolsPerTurn: number;
  toolOutputBytes: number;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let checkpoints = [100, 800, 1600, 6400];
  let compactEvery = 200;
  let syncModes: Array<"default" | "NORMAL"> = ["default"];
  let toolsPerTurn = 2;
  let toolOutputBytes = 2500;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    if (arg === "--turns") {
      checkpoints = next().split(",").map((part) => Number(part.trim())).filter((n) => Number.isInteger(n) && n > 0);
      if (!checkpoints.length) throw new Error("--turns must contain positive integers");
      checkpoints.sort((a, b) => a - b);
    } else if (arg === "--compact-every") {
      compactEvery = Number(next());
      if (!Number.isInteger(compactEvery) || compactEvery < 0) throw new Error("--compact-every must be a non-negative integer");
    } else if (arg === "--sync") {
      const value = next();
      if (value === "both") syncModes = ["default", "NORMAL"];
      else if (value === "default" || value === "NORMAL") syncModes = [value];
      else throw new Error("--sync must be default, NORMAL, or both");
    } else if (arg === "--tools-per-turn") {
      toolsPerTurn = Number(next());
      if (!Number.isInteger(toolsPerTurn) || toolsPerTurn < 0) throw new Error("--tools-per-turn must be a non-negative integer");
    } else if (arg === "--tool-output-bytes") {
      toolOutputBytes = Number(next());
      if (!Number.isInteger(toolOutputBytes) || toolOutputBytes < 0) throw new Error("--tool-output-bytes must be a non-negative integer");
    } else if (arg === "--help" || arg === "-h") {
      console.error("Usage: node --expose-gc scripts/bench-store.ts [--turns 100,800,1600,6400] [--compact-every 200] [--sync default|NORMAL|both] [--tools-per-turn 2] [--tool-output-bytes 2500]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { checkpoints, compactEvery, syncModes, toolsPerTurn, toolOutputBytes };
}

function makePayload(seed: number, bytes: number, label: string): string {
  const chunks: string[] = [];
  let len = 0;
  let i = 0;
  while (len < bytes) {
    const line = `[t=${seed} ${label}#${i}] module=worker-${(seed + i) % 17} status=ok latency_ms=${(seed * 31 + i * 17) % 450} hash=${((seed * 2654435761 + i * 40503) >>> 0).toString(16).padStart(8, "0")} msg=processed batch item for client workflow\n`;
    chunks.push(line);
    len += line.length;
    i++;
  }
  return chunks.join("").slice(0, bytes);
}

function fileSize(filePath: string): number {
  try { return fs.statSync(filePath).size; } catch { return 0; }
}

function dbTotalBytes(dbPath: string): { main: number; wal: number; shm: number; total: number } {
  const main = fileSize(dbPath);
  const wal = fileSize(`${dbPath}-wal`);
  const shm = fileSize(`${dbPath}-shm`);
  return { main, wal, shm, total: main + wal + shm };
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function inspectTableSizes(dbPath: string) {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const count = (sql: string) => Number(raw.prepare(sql).get()?.c ?? 0);
    const counts = {
      events: count("SELECT COUNT(*) AS c FROM events"),
      pi_entries: count("SELECT COUNT(*) AS c FROM pi_entries"),
      pi_entry_blobs: count("SELECT COUNT(*) AS c FROM pi_entry_blobs"),
      ingress_dispatches: count("SELECT COUNT(*) AS c FROM ingress_dispatches"),
      ingress_dedupe: count("SELECT COUNT(*) AS c FROM ingress_dedupe"),
    };
    const logicalBytes = {
      events_payload: count("SELECT COALESCE(SUM(LENGTH(payload_json)), 0) AS c FROM events"),
      events_search: count("SELECT COALESCE(SUM(LENGTH(searchable_text)), 0) AS c FROM events"),
      pi_entries_json: count("SELECT COALESCE(SUM(LENGTH(entry_json)), 0) AS c FROM pi_entries"),
      pi_entry_blobs: count("SELECT COALESCE(SUM(LENGTH(body_json)), 0) AS c FROM pi_entry_blobs"),
    };
    let dbstat: Record<string, number> | null = null;
    try {
      const rows = raw.prepare("SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC").all() as Array<{ name: string; bytes: number }>;
      dbstat = Object.fromEntries(rows.map((r) => [r.name, Number(r.bytes)]));
    } catch {
      dbstat = null;
    }
    return { counts, logicalBytes, dbstat };
  } finally {
    raw.close();
  }
}

function measureLoad(dbPath: string, sessionId: string, mode: "resume" | "audit", warmDb?: StateDb) {
  if (global.gc) global.gc();
  const memBefore = process.memoryUsage();
  const t0 = performance.now();
  const db = warmDb ?? new StateDb(dbPath);
  const tOpen = performance.now();
  const saved = db.loadPiSession(sessionId, mode);
  const tLoad = performance.now();
  if (!saved || !saved.activeLeafId) throw new Error(`Failed to loadPiSession(${mode})`);
  const files = [saved.header, ...saved.entries] as FileEntry[];
  const sm = SessionManager.inMemory("/tmp/bench-ws", { id: sessionId }, files);
  sm.branch(saved.activeLeafId);
  const tSm = performance.now();
  const proj = sm.buildSessionProjection();
  const tProj = performance.now();
  if (global.gc) global.gc();
  const memAfter = process.memoryUsage();
  const entryCount = saved.entries.length;
  const projectedEntries = proj.entries.length;
  const keepAlive = sm.getEntryCount() + projectedEntries;
  if (!warmDb) db.close();
  return {
    keepAlive,
    entryCount,
    projectedEntries,
    projectionSummary: {
      messageCount: proj.messages.length,
      model: proj.model,
      thinkingLevel: proj.thinkingLevel,
    },
    openMs: tOpen - t0,
    loadSqlMs: tLoad - tOpen,
    sessionMgrMs: tSm - tLoad,
    projectionMs: tProj - tSm,
    totalMs: tProj - t0,
    heapDeltaMb: (memAfter.heapUsed - memBefore.heapUsed) / (1024 * 1024),
    rssDeltaMb: (memAfter.rss - memBefore.rss) / (1024 * 1024),
  };
}

function measureFtsSearch(dbPath: string) {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const times: number[] = [];
    let hits = 0;
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const rows = raw.prepare(`
        SELECT e.event_id, e.seq, bm25(events_fts) AS rank
        FROM events_fts JOIN events e ON e.rowid = events_fts.rowid
        WHERE events_fts MATCH ?
        ORDER BY rank LIMIT 20
      `).all(`"worker-${i % 17}" AND workflow`);
      times.push(performance.now() - t0);
      hits = rows.length;
    }
    times.sort((a, b) => a - b);
    return { hits, medianMs: percentile(times, 50), p99Ms: percentile(times, 99) };
  } finally {
    raw.close();
  }
}

interface RunOptions {
  label: string;
  maxTurns: number;
  checkpoints: number[];
  syncMode: "default" | "NORMAL";
  compactEvery: number;
  toolsPerTurn: number;
  toolOutputBytes: number;
}

function runBench(opts: RunOptions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ooda-bench-${opts.label}-`));
  const dbPath = path.join(dir, "ooda.db");
  const db = new StateDb(dbPath);
  const rawDb = (db as unknown as { db: DatabaseSync }).db;
  const defaultSync = rawDb.prepare("PRAGMA synchronous").get()?.synchronous;
  if (opts.syncMode === "NORMAL") rawDb.exec("PRAGMA synchronous = NORMAL;");
  const activeSync = rawDb.prepare("PRAGMA synchronous").get()?.synchronous;

  const origWrite = (db as unknown as { write: (...args: unknown[]) => unknown }).write.bind(db);
  let txnCount = 0;
  (db as unknown as { write: (...args: unknown[]) => unknown }).write = (...args: unknown[]) => {
    txnCount++;
    return origWrite(...args);
  };

  const sessionKey = `bench:${opts.label}`;
  const principal = {
    medium: "slack", accountId: "T_BENCH", workspaceId: "T_BENCH", channelId: "C_BENCH",
    userId: "U_BENCH", userName: "bek", chatType: "direct" as const, senderVerified: true,
  };

  const sm = SessionManager.inMemory("/tmp/bench-ws");
  const header = sm.getHeader()!;
  let sessionId = "";
  let generation = "0";
  let nativeHandleId: string | undefined;
  let coveredThroughSeq = 0;

  const windowTurnTimes: number[] = [];
  const results: Record<number, unknown> = {};
  const totalChangesBase = Number(rawDb.prepare("SELECT total_changes() AS c").get()?.c ?? 0);
  const recentEntryIds: string[] = [];

  for (let t = 1; t <= opts.maxTurns; t++) {
    const turnStart = performance.now();
    const runId = `run-${t}`;
    const ts = Date.now() + t * 1000;
    const promptText = `Turn ${t}: check service logs for worker-${t % 17} and verify deployment health across shard ${(t * 7) % 32}.`;

    const ingress = db.commitIngress({
      eventKey: `ev-${t}`,
      sessionKey,
      principal,
      lane: "user",
      prompt: promptText,
      displayText: promptText,
      occurredAt: ts,
    });
    if (!sessionId) {
      sessionId = ingress.sessionId;
      generation = db.getSessionById(sessionId)!.rewriteGeneration;
    }

    const ingressEventId = ingress.eventId;
    assert.ok(ingressEventId, "commitIngress returned an eventId");
    db.claimIngressDispatch(ingressEventId, runId);
    txnCount++;

    const req = {
      sessionId,
      conversationId: ingress.conversationId,
      sessionKey,
      runId,
      agentId: "bench-agent",
      lane: "user",
      principal,
      prompt: promptText,
      systemPrompt: "",
      wakeContextBlocks: [],
      contextStrategy: "append",
      nativeHandleId,
      coveredThroughSeq,
    } as RunnerTurnRequest;

    const beforePrompt = sm.getEntryCount();
    let journaledThrough = beforePrompt;
    const nativeResultKeys = new Map<string, string>();
    const commitContext = {
      rewriteGeneration: generation,
      ingressEventId,
      branchLeafEventId: db.getSessionById(sessionId)!.activeLeafEventId,
      representedEventIds: [] as string[],
    };

    if (opts.compactEvery > 0 && t > 1 && (t - 1) % opts.compactEvery === 0 && recentEntryIds.length >= 10) {
      const firstKept = recentEntryIds[recentEntryIds.length - 10];
      sm.appendCompaction(
        `Summary of turns ${t - opts.compactEvery}..${t - 1}: checked shards, verified health, zero regressions.`,
        firstKept,
        45_000,
      );
      const entries = sm.getEntries().slice(journaledThrough);
      db.journalPiStep({ ...req, commitContext }, generation, {
        header,
        entries,
        events: entries.flatMap((e) => mapPiEntryToCanonicalEvents(e, req, undefined, nativeResultKeys, STORAGE_LIMITS)),
      });
      journaledThrough = sm.getEntryCount();
    }

    const promptEntryId = sm.appendMessage({ role: "user", content: promptText, timestamp: ts });
    recentEntryIds.push(promptEntryId);
    {
      const entries = sm.getEntries().slice(journaledThrough);
      db.journalPiStep({ ...req, commitContext }, generation, {
        header,
        entries,
        events: entries.flatMap((e) => mapPiEntryToCanonicalEvents(e, req, promptEntryId, nativeResultKeys, STORAGE_LIMITS)),
      });
      journaledThrough = sm.getEntryCount();
    }

    const toolCalls = Array.from({ length: opts.toolsPerTurn }, (_, idx) => {
      const args: Record<string, string | number> = idx % 2 === 0
        ? { path: `logs/worker-${(t + idx) % 17}.log`, offset: 1, limit: 200 }
        : { cmd: `rg ERROR logs/worker-${(t + idx) % 17}.log` };
      return {
        type: "toolCall" as const,
        id: `tc-${t}-${idx}`,
        name: idx % 2 === 0 ? "read_file" : "process",
        arguments: args,
      };
    });
    const assistantCallId = sm.appendMessage({
      role: "assistant",
      content: toolCalls,
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-opus-5-5",
      stopReason: "toolUse",
      timestamp: ts + 100,
      usage: { input: 12000, output: 180, cacheRead: 10000, cacheWrite: 500, totalTokens: 12180, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
    {
      const entries = sm.getEntries().slice(journaledThrough);
      db.journalPiStep({ ...req, commitContext }, generation, {
        header,
        entries,
        events: entries.flatMap((e) => mapPiEntryToCanonicalEvents(e, req, promptEntryId, nativeResultKeys, STORAGE_LIMITS)),
      });
      journaledThrough = sm.getEntryCount();
    }

    const completedResultKeys = new Map<string, string>();
    const toolPayloads = toolCalls.map((tc, idx) => makePayload(t * 10 + idx, opts.toolOutputBytes, tc.name));
    for (let idx = 0; idx < toolCalls.length; idx++) {
      const tc = toolCalls[idx];
      const key = `pi:${runId}:${assistantCallId}:result:${tc.id}`;
      const toolMsg = {
        role: "toolResult" as const,
        toolName: tc.name,
        toolCallId: tc.id,
        timestamp: ts + 200 + idx * 10,
        isError: false,
        content: [{ type: "text" as const, text: toolPayloads[idx] }],
      };
      const tempEntry = {
        type: "message" as const,
        id: key,
        parentId: assistantCallId,
        timestamp: new Date(toolMsg.timestamp).toISOString(),
        message: toolMsg,
      } as unknown as SessionEntry;
      db.journalPiStep({ ...req, commitContext }, generation, {
        header,
        entries: [tempEntry],
        events: [piToolResultEvent(toolMsg, req, key, STORAGE_LIMITS)],
      });
      completedResultKeys.set(tc.id, key);
    }

    for (let idx = 0; idx < toolCalls.length; idx++) {
      const tc = toolCalls[idx];
      const toolMsg = {
        role: "toolResult" as const,
        toolName: tc.name,
        toolCallId: tc.id,
        timestamp: ts + 250 + idx * 10,
        isError: false,
        content: [{ type: "text" as const, text: toolPayloads[idx] }],
      };
      const nativeId = sm.appendMessage(toolMsg);
      const tempKey = completedResultKeys.get(tc.id)!;
      nativeResultKeys.set(nativeId, tempKey);
      const entries = sm.getEntries().slice(journaledThrough);
      const replaced = entries.flatMap(({ id }) => nativeResultKeys.get(id) ?? []);
      db.journalPiStep({ ...req, commitContext }, generation, {
        header,
        entries,
        events: entries.flatMap((e) => mapPiEntryToCanonicalEvents(e, req, promptEntryId, nativeResultKeys, STORAGE_LIMITS)),
      }, replaced);
      journaledThrough = sm.getEntryCount();
    }

    const replyText = `Verified worker-${t % 17} on shard ${(t * 7) % 32}: 0 fatal errors across 200 lines, p95 latency nominal, deployment healthy. Next scheduled sweep remains active.`;
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: replyText }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-opus-5-5",
      stopReason: "stop",
      timestamp: ts + 500,
      usage: { input: 14500, output: 120, cacheRead: 12000, cacheWrite: 200, totalTokens: 14620, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });

    const turnEntries = sm.getEntries().slice(beforePrompt);
    const remainingEntries = sm.getEntries().slice(journaledThrough);
    const delta = {
      header,
      entries: remainingEntries,
      rewriteGeneration: generation,
      activeLeafId: sm.getLeafId(),
      events: turnEntries.flatMap((e) => mapPiEntryToCanonicalEvents(e, req, promptEntryId, nativeResultKeys, STORAGE_LIMITS)),
    };
    const finalResult: RunnerTurnResult = {
      sessionId,
      runId,
      runner: "pi",
      model: "claude-opus-5-5",
      text: replyText,
      durationMs: 10,
      aborted: false,
      noReply: false,
      nativeHandleId: sessionId,
      usage: { inputTokens: 26500, outputTokens: 300, cacheReadTokens: 22000, cacheWriteTokens: 700 },
      toolCalls: [],
    };
    db.finishTurn({ ...req, commitContext }, finalResult, delta);
    nativeHandleId = sessionId;
    coveredThroughSeq = db.getBackendHandle(sessionId, "pi")?.coveredThroughSeq ?? coveredThroughSeq;

    windowTurnTimes.push(performance.now() - turnStart);

    if (opts.checkpoints.includes(t)) {
      const sizeBeforeCkpt = dbTotalBytes(dbPath);
      rawDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      const sizeAfterCkpt = dbTotalBytes(dbPath);
      const stats = inspectTableSizes(dbPath);
      const warmResume = measureLoad(dbPath, sessionId, "resume", db);
      const coldResume = measureLoad(dbPath, sessionId, "resume");
      const warmAudit = measureLoad(dbPath, sessionId, "audit", db);
      assert.deepEqual(warmResume.projectionSummary, warmAudit.projectionSummary, "resume projection must match audit projection");
      const fts = measureFtsSearch(dbPath);
      const sortedWin = [...windowTurnTimes].sort((a, b) => a - b);
      const winMean = sortedWin.reduce((s, x) => s + x, 0) / sortedWin.length;
      const totalChangesNow = Number(rawDb.prepare("SELECT total_changes() AS c").get()?.c ?? 0);

      results[t] = {
        turns: t,
        txnsPerTurn: Number((txnCount / t).toFixed(2)),
        sqliteChangesPerTurn: Number(((totalChangesNow - totalChangesBase) / t).toFixed(2)),
        rowsPerTurn: {
          events: Number((stats.counts.events / t).toFixed(2)),
          piEntries: Number((stats.counts.pi_entries / t).toFixed(2)),
        },
        windowWriteMeanMs: Number(winMean.toFixed(2)),
        windowWriteP99Ms: Number(percentile(sortedWin, 99).toFixed(2)),
        diskBeforeCkptMb: Number((sizeBeforeCkpt.total / (1024 * 1024)).toFixed(2)),
        diskAfterCkptMb: Number((sizeAfterCkpt.total / (1024 * 1024)).toFixed(2)),
        kbPerTurn: Number((sizeAfterCkpt.total / 1024 / t).toFixed(2)),
        counts: stats.counts,
        logicalMb: Object.fromEntries(Object.entries(stats.logicalBytes).map(([k, v]) => [k, Number((v / (1024 * 1024)).toFixed(2))])),
        warmResume: {
          totalMs: Number(warmResume.totalMs.toFixed(2)),
          loadSqlMs: Number(warmResume.loadSqlMs.toFixed(2)),
          sessionMgrMs: Number(warmResume.sessionMgrMs.toFixed(2)),
          projectionMs: Number(warmResume.projectionMs.toFixed(2)),
          entryCount: warmResume.entryCount,
          projectedEntries: warmResume.projectedEntries,
          heapDeltaMb: Number(warmResume.heapDeltaMb.toFixed(2)),
        },
        coldResume: {
          totalMs: Number(coldResume.totalMs.toFixed(2)),
          openMs: Number(coldResume.openMs.toFixed(2)),
          loadSqlMs: Number(coldResume.loadSqlMs.toFixed(2)),
          sessionMgrMs: Number(coldResume.sessionMgrMs.toFixed(2)),
          projectionMs: Number(coldResume.projectionMs.toFixed(2)),
          entryCount: coldResume.entryCount,
          heapDeltaMb: Number(coldResume.heapDeltaMb.toFixed(2)),
        },
        warmAudit: {
          totalMs: Number(warmAudit.totalMs.toFixed(2)),
          loadSqlMs: Number(warmAudit.loadSqlMs.toFixed(2)),
          sessionMgrMs: Number(warmAudit.sessionMgrMs.toFixed(2)),
          entryCount: warmAudit.entryCount,
          heapDeltaMb: Number(warmAudit.heapDeltaMb.toFixed(2)),
        },
        ftsSearch: {
          hits: fts.hits,
          medianMs: Number(fts.medianMs.toFixed(2)),
          p99Ms: Number(fts.p99Ms.toFixed(2)),
        },
      };
      windowTurnTimes.length = 0;
    }
  }

  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  return { label: opts.label, defaultSync, activeSync, compactEvery: opts.compactEvery, checkpoints: results };
}

const cli = parseArgs(process.argv.slice(2));
const maxTurns = cli.checkpoints[cli.checkpoints.length - 1];
const output = cli.syncModes.map((syncMode) => runBench({
  label: `${syncMode.toLowerCase()}-sync${cli.compactEvery > 0 ? "-compacted" : ""}`,
  maxTurns,
  checkpoints: cli.checkpoints,
  syncMode,
  compactEvery: cli.compactEvery,
  toolsPerTurn: cli.toolsPerTurn,
  toolOutputBytes: cli.toolOutputBytes,
}));

console.log(JSON.stringify(output, null, 2));
