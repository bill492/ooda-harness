import { realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { errorMessage, isRecord, startTimer, type OodaTool, type ToolExecutionResult } from "@unblocklabs/ooda-sdk";
import type { BrowserExecResult, BrowserExecWorkerConfig, BrowserExecWorkerData, BrowserRpcReply, BrowserScriptError, BrowserWorkerMessage } from "./exec-worker.ts";
import { legacyProfileAlias, readTabConsole, type BrowserManager, type ScreenshotFormat } from "./manager.ts";
import { executeActStep, runActBatch, safePageUrl, saveFile, screenshotFormat, screenshotQuality } from "./tool.ts";

const SCOPED_REF_RE = /^(t[^_]+)g(\d+)_((?:f\d+)?e\d+)$/;

export class BrowserExecError extends Error {
  readonly code?: string;
  readonly retrySafe?: boolean;
  readonly mutationDispatched?: boolean;

  constructor(message: string, opts: { code?: string; retrySafe?: boolean; mutationDispatched?: boolean } = {}) {
    super(message);
    this.name = "BrowserExecError";
    this.code = opts.code;
    this.retrySafe = opts.retrySafe;
    this.mutationDispatched = opts.mutationDispatched;
  }
}

export interface BrowserExecConfig {
  timeoutMs: number;
  waitForTimeoutMs: number;
  waitForPollMs: number;
  waitForMinPollMs: number;
  inspectDepth: number;
  inspectMaxStringLength: number;
  inspectMaxArrayLength: number;
  inspectBreakLength: number;
}

export function resolveBrowserExecConfig(input?: Record<string, unknown>): BrowserExecConfig {
  const raw = isRecord(input?.exec) ? input.exec : {};
  const nonNeg = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : fallback;
  const pos = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.trunc(v) : fallback;
  return {
    timeoutMs: nonNeg(raw.timeoutMs, 60_000),
    waitForTimeoutMs: nonNeg(raw.waitForTimeoutMs, 10_000),
    waitForPollMs: pos(raw.waitForPollMs, 250),
    waitForMinPollMs: pos(raw.waitForMinPollMs, 50),
    inspectDepth: nonNeg(raw.inspectDepth, 4),
    inspectMaxStringLength: nonNeg(raw.inspectMaxStringLength, 4000),
    inspectMaxArrayLength: nonNeg(raw.inspectMaxArrayLength, 100),
    inspectBreakLength: nonNeg(raw.inspectBreakLength, 120),
  };
}

interface BrowserExecSession {
  state: string;
  profile?: string;
  activeTargetId?: string;
  nextFrameNum: number;
  queue: Promise<unknown>;
}

export class BrowserExecSessionStore {
  private readonly sessions = new Map<string, BrowserExecSession>();

  get(sessionId: string): BrowserExecSession {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = { state: "{}", nextFrameNum: 1, queue: Promise.resolve() };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  clear(): void {
    this.sessions.clear();
  }
}

export interface CapturedBrowserImage {
  frameId: string;
  bytes: Buffer;
  mimeType: string;
  format: ScreenshotFormat;
  path?: string;
  url?: string;
}

export interface BrowserScriptRunResult {
  ok: boolean;
  actions: number;
  value?: unknown;
  logs: string[];
  images: CapturedBrowserImage[];
  activeTargetId?: string;
  url?: string;
  error?: string;
  errorCode?: string;
  retrySafe?: boolean;
  mutationDispatched?: boolean;
  durationMs: number;
}

export interface ExecuteBrowserScriptDeps {
  manager: BrowserManager;
  config: BrowserExecConfig;
  sessions: BrowserExecSessionStore;
  getLifecycleSignal?: () => AbortSignal;
}

export interface ExecuteBrowserScriptOptions {
  code: string;
  sessionId: string;
  workspace: string;
  profile?: string;
  targetId?: string;
  timeoutMs?: number;
  /** Remaining mutation budget. undefined = unlimited; 0 = exhausted (read-only ops still allowed); >0 = cap. */
  maxActions?: number;
  signal?: AbortSignal;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

type TargetInput = string | { ref?: string; selector?: string };

function resolveTargetSpec(target: unknown): { ref?: string; selector?: string } {
  if (typeof target === "string") {
    const trimmed = target.trim();
    if (!trimmed) throw new BrowserExecError("Target ref or selector must be non-empty", { code: "INVALID_TARGET", retrySafe: false, mutationDispatched: false });
    if (SCOPED_REF_RE.test(trimmed)) return { ref: trimmed };
    return { selector: trimmed };
  }
  if (isRecord(target)) {
    const ref = str(target.ref);
    const selector = str(target.selector);
    if (ref) return { ref };
    if (selector) return { selector };
  }
  throw new BrowserExecError("Target must be a snapshot ref string, CSS/Playwright selector string, or { ref | selector }", {
    code: "INVALID_TARGET",
    retrySafe: false,
    mutationDispatched: false,
  });
}

function toScriptError(err: unknown): BrowserScriptError {
  if (err instanceof BrowserExecError) {
    return {
      message: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.retrySafe !== undefined ? { retrySafe: err.retrySafe } : {}),
      ...(err.mutationDispatched !== undefined ? { mutationDispatched: err.mutationDispatched } : {}),
    };
  }
  return { message: errorMessage(err) };
}

function clampTimeout(requested: number | undefined, operatorCap: number): number {
  if (requested === undefined) return operatorCap;
  const n = Math.trunc(requested);
  if (n < 0) {
    throw new BrowserExecError("timeoutMs must be nonnegative", { code: "INVALID_TIMEOUT", retrySafe: false, mutationDispatched: false });
  }
  if (operatorCap === 0) return n;
  if (n === 0) return operatorCap;
  return Math.min(n, operatorCap);
}

async function resolveWorkspaceOutputPath(workspace: string, rawPath: string): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new BrowserExecError("Output path must be non-empty", { code: "INVALID_PATH", retrySafe: false, mutationDispatched: false });
  }
  if (path.isAbsolute(trimmed)) {
    throw new BrowserExecError(`Output path must be relative to workspace (got absolute path "${trimmed}")`, {
      code: "WORKSPACE_PATH_ESCAPE",
      retrySafe: false,
      mutationDispatched: false,
    });
  }
  const rootReal = await realpath(workspace).catch(() => path.resolve(workspace));
  const resolved = path.resolve(rootReal, trimmed);
  const rel = path.relative(rootReal, resolved);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new BrowserExecError(`Output path escapes workspace: "${trimmed}"`, {
      code: "WORKSPACE_PATH_ESCAPE",
      retrySafe: false,
      mutationDispatched: false,
    });
  }
  // Walk up to the deepest existing ancestor and confirm symlinks do not escape workspace.
  let probe = resolved;
  while (true) {
    try {
      const ancestorReal = await realpath(probe);
      const ancestorRel = path.relative(rootReal, ancestorReal);
      if (ancestorRel.startsWith("..") || path.isAbsolute(ancestorRel)) {
        throw new BrowserExecError(`Output path resolves outside workspace via symlink: "${trimmed}"`, {
          code: "WORKSPACE_PATH_ESCAPE",
          retrySafe: false,
          mutationDispatched: false,
        });
      }
      break;
    } catch (err) {
      if (err instanceof BrowserExecError) throw err;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return resolved;
}

function isPreDispatchManagerError(err: unknown): boolean {
  const msg = errorMessage(err);
  return /^No browser tab;/u.test(msg)
    || /^Unknown browser tab:/u.test(msg)
    || /^Missing or stale browser ref /u.test(msg)
    || /^Unknown browser profile:/u.test(msg);
}

async function runBrowserWorker(
  data: BrowserExecWorkerData,
  handlers: Map<string, (...args: never[]) => unknown>,
  logs: string[],
  signal: AbortSignal,
  cancel: () => void,
): Promise<BrowserExecResult> {
  const inFlight = new Set<Promise<void>>();
  let worker: Worker | undefined;
  let revoke: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    const workerUrl = new URL(import.meta.url.endsWith(".ts") ? "./exec-worker.ts" : "./exec-worker.js", import.meta.url);
    const running = worker = new Worker(workerUrl, { workerData: data, env: {}, execArgv: [] });
    return await new Promise<BrowserExecResult>((resolve, reject) => {
      let accepting = true;
      let opQueue = Promise.resolve();
      revoke = () => { accepting = false; signal.removeEventListener("abort", abort); };
      const abort = () => { revoke?.(); reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
      running.once("error", reject);
      running.once("exit", (code) => reject(new Error(`browser_exec worker exited without a result (code ${code})`)));
      running.on("message", (message: BrowserWorkerMessage) => {
        if (!accepting || signal.aborted) return;
        if (message.kind === "done") { revoke?.(); return resolve(message.result); }
        if (message.kind === "log") { logs.push(message.line); return; }
        if (message.kind !== "rpc") return;
        const { id, op, args } = message;
        const handler = handlers.get(op);
        const reply = (response: BrowserRpcReply) => {
          if (!accepting || signal.aborted) return;
          let wire: string;
          try {
            wire = JSON.stringify(response);
          } catch (serializeErr) {
            wire = JSON.stringify({
              id,
              error: {
                message: `Operation ${op} returned a non-JSON-serializable value: ${errorMessage(serializeErr)}`,
                code: "NON_SERIALIZABLE_RESULT",
                retrySafe: false,
              },
            });
          }
          try {
            running.postMessage(wire);
          } catch { /* Worker already terminated */ }
        };
        const task = (op === "sleep" ? Promise.resolve() : opQueue).then(() => {
          signal.throwIfAborted();
          if (!accepting) return;
          if (!handler) throw new Error(`Unknown browser_exec operation: ${op}`);
          return (handler as (...a: unknown[]) => unknown)(...args);
        });
        if (op !== "sleep") opQueue = task.then(() => undefined, () => undefined);
        const settled = task.then(
          (value) => reply({ id, value }),
          (err) => reply({ id, error: toScriptError(err) }),
        ).catch((err) => {
          reply({ id, error: toScriptError(err) });
        }).finally(() => { inFlight.delete(settled); });
        inFlight.add(settled);
      });
    });
  } finally {
    revoke?.();
    cancel();
    await worker?.terminate().catch(() => undefined);
    await Promise.allSettled(inFlight);
  }
}

export async function executeBrowserScript(
  deps: ExecuteBrowserScriptDeps,
  opts: ExecuteBrowserScriptOptions,
): Promise<BrowserScriptRunResult> {
  const session = deps.sessions.get(opts.sessionId);
  // Serialize concurrent browser_exec calls for the same session so session.state / activeTargetId never race.
  const prev = session.queue;
  let release!: () => void;
  session.queue = new Promise<void>((r) => { release = r; });
  await prev.catch(() => undefined);
  try {
    return await executeBrowserScriptSerialized(deps, session, opts);
  } finally {
    release();
  }
}

async function executeBrowserScriptSerialized(
  deps: ExecuteBrowserScriptDeps,
  session: BrowserExecSession,
  opts: ExecuteBrowserScriptOptions,
): Promise<BrowserScriptRunResult> {
  const startedAt = Date.now();
  const { manager, config } = deps;
  if (opts.profile) session.profile = opts.profile;
  if (opts.targetId) session.activeTargetId = opts.targetId;

  const effectiveTimeoutMs = clampTimeout(opts.timeoutMs, config.timeoutMs);
  const maxActions = opts.maxActions !== undefined ? Math.max(0, Math.trunc(opts.maxActions)) : undefined;

  const runAc = new AbortController();
  let cancelTimeout = () => {};
  if (effectiveTimeoutMs > 0) {
    cancelTimeout = startTimer(effectiveTimeoutMs, () => {
      runAc.abort(new BrowserExecError(`browser_exec timed out after ${effectiveTimeoutMs}ms`, {
        code: "EXEC_TIMEOUT",
        retrySafe: false,
      }));
    });
  }
  const signals: AbortSignal[] = [runAc.signal];
  if (opts.signal) signals.push(opts.signal);
  const lifecycleSignal = deps.getLifecycleSignal?.();
  if (lifecycleSignal) signals.push(lifecycleSignal);
  const execSignal = signals.length > 1 ? AbortSignal.any(signals) : runAc.signal;

  const logs: string[] = [];
  const images: CapturedBrowserImage[] = [];
  let actionCount = 0;
  let lastUrl: string | undefined;

  const checkActionBudget = () => {
    if (maxActions !== undefined && actionCount >= maxActions) {
      throw new BrowserExecError(`Browser action limit reached (${maxActions})`, {
        code: "BROWSER_ACTION_LIMIT",
        retrySafe: false,
        mutationDispatched: false,
      });
    }
  };

  const dispatchMutation = async <T>(run: () => Promise<T>): Promise<T> => {
    checkActionBudget();
    actionCount += 1;
    try {
      return await run();
    } catch (err) {
      if ((err instanceof BrowserExecError && err.mutationDispatched === false) || isPreDispatchManagerError(err)) {
        actionCount = Math.max(0, actionCount - 1);
      }
      throw err;
    }
  };

  const resolveScope = (callOpts?: Record<string, unknown>) => ({
    profile: str(callOpts?.profile) ?? session.profile,
    targetId: str(callOpts?.targetId) ?? session.activeTargetId,
  });

  const runSingleAct = async (
    request: Record<string, unknown>,
    callOpts?: Record<string, unknown>,
    mutating = true,
  ) => {
    const { profile, targetId } = resolveScope(callOpts);
    const ref = str(request.ref);
    const execute = () => ref === undefined
      ? manager.withTab(opts.sessionId, profile, targetId, execSignal, async ({ page }, actionSignal, holdLane) => {
        const outcome = await executeActStep(page, request, actionSignal, manager.actionTimeoutMs, undefined, { holdLane });
        lastUrl = safePageUrl(page);
        return outcome.hasValue ? outcome.value : { ok: true, url: lastUrl };
      })
      : manager.withRef(opts.sessionId, profile, targetId, ref, execSignal, async ({ page }, actionSignal, pwRef, holdLane) => {
        const outcome = await executeActStep(page, request, actionSignal, manager.actionTimeoutMs, pwRef, { holdLane });
        lastUrl = safePageUrl(page);
        return outcome.hasValue ? outcome.value : { ok: true, url: lastUrl };
      });
    return mutating ? dispatchMutation(execute) : execute();
  };

  const handlers = new Map<string, (...args: never[]) => unknown>(Object.entries({
    status: async (callOpts?: Record<string, unknown>) => {
      const { profile } = resolveScope(callOpts);
      return manager.status(profile, execSignal);
    },
    profiles: async () => manager.profiles(),
    tabs: async (callOpts?: Record<string, unknown>) => {
      const { profile } = resolveScope(callOpts);
      return manager.tabs(opts.sessionId, profile, execSignal);
    },
    open: async (url?: string, callOpts?: Record<string, unknown>) => {
      const { profile } = resolveScope(callOpts);
      const res = await dispatchMutation(() => manager.open(opts.sessionId, url ?? "about:blank", profile, execSignal));
      if (isRecord(res) && typeof res.targetId === "string") session.activeTargetId = res.targetId;
      if (isRecord(res) && typeof res.url === "string") lastUrl = res.url;
      return res;
    },
    navigate: async (url: string, callOpts?: Record<string, unknown>) => {
      if (typeof url !== "string" || !url.trim()) {
        throw new BrowserExecError("navigate(url) requires a non-empty URL", { code: "INVALID_URL", retrySafe: false, mutationDispatched: false });
      }
      const { profile, targetId } = resolveScope(callOpts);
      const res = await dispatchMutation(() => manager.navigate(opts.sessionId, url, targetId, profile, execSignal));
      if (isRecord(res) && typeof res.targetId === "string") session.activeTargetId = res.targetId;
      if (isRecord(res) && typeof res.url === "string") lastUrl = res.url;
      return res;
    },
    focus: async (targetId: string, callOpts?: Record<string, unknown>) => {
      const { profile } = resolveScope(callOpts);
      const id = str(targetId);
      const res = await dispatchMutation(() => manager.focus(opts.sessionId, id, profile, execSignal));
      if (id) session.activeTargetId = id;
      return res;
    },
    close: async (targetId?: string, callOpts?: Record<string, unknown>) => {
      const scope = resolveScope(callOpts);
      const closingId = targetId ?? scope.targetId;
      const res = await dispatchMutation(() => manager.close(opts.sessionId, closingId, scope.profile, execSignal));
      if (closingId && session.activeTargetId === closingId) session.activeTargetId = undefined;
      return res;
    },
    snapshot: async (callOpts?: Record<string, unknown>) => {
      const { profile, targetId } = resolveScope(callOpts);
      const selector = str(callOpts?.selector);
      const diff = callOpts?.diff !== false;
      const tree = await manager.snapshot(opts.sessionId, targetId, profile, selector, diff, execSignal);
      const url = await manager.withTab(opts.sessionId, profile, targetId, execSignal, async ({ page }) => {
        const u = safePageUrl(page);
        lastUrl = u;
        return u;
      }).catch(() => lastUrl);
      return { url, targetId: session.activeTargetId, diff, snapshot: tree };
    },
    text: async (callOpts?: Record<string, unknown>) => {
      const { profile, targetId } = resolveScope(callOpts);
      const selector = str(callOpts?.selector) ?? "body";
      const maxChars = num(callOpts?.maxChars);
      return manager.withTab(opts.sessionId, profile, targetId, execSignal, async ({ page }, actionSignal) => {
        const raw = await page.locator(selector).innerText({ signal: actionSignal });
        lastUrl = safePageUrl(page);
        const truncated = maxChars !== undefined && maxChars > 0 && raw.length > maxChars;
        return {
          url: lastUrl,
          text: truncated ? raw.slice(0, maxChars) : raw,
          truncated,
          length: raw.length,
        };
      });
    },
    screenshot: async (callOpts?: Record<string, unknown>) => {
      const { profile, targetId } = resolveScope(callOpts);
      const format = screenshotFormat(callOpts?.format, manager.screenshotFormat);
      const quality = screenshotQuality(callOpts?.quality, manager.screenshotQuality);
      const rawPath = str(callOpts?.path) ?? str(callOpts?.savePath);
      const savedPath = rawPath ? await resolveWorkspaceOutputPath(opts.workspace, rawPath) : undefined;
      return manager.withTab(opts.sessionId, profile, targetId, execSignal, async ({ page }, actionSignal) => {
        const bytes = await page.screenshot({
          type: format,
          ...(format === "jpeg" ? { quality } : {}),
          signal: actionSignal,
          fullPage: callOpts?.fullPage === true,
        });
        const mimeType = format === "jpeg" ? "image/jpeg" : "image/png";
        if (savedPath) await saveFile(savedPath, bytes, actionSignal);
        lastUrl = safePageUrl(page);
        const frameId = `bf${session.nextFrameNum++}`;
        images.push({ frameId, bytes, mimeType, format, ...(savedPath ? { path: savedPath } : {}), url: lastUrl });
        return { frameId, format, mimeType, bytes: bytes.byteLength, url: lastUrl, ...(savedPath ? { path: savedPath } : {}) };
      });
    },
    click: async (target: TargetInput, callOpts?: Record<string, unknown>) => {
      const spec = resolveTargetSpec(target);
      return runSingleAct({ kind: "click", ...spec, ...(num(callOpts?.timeoutMs) !== undefined ? { timeoutMs: num(callOpts?.timeoutMs) } : {}) }, callOpts, true);
    },
    clickCoords: async (x: number, y: number, callOpts?: Record<string, unknown>) => {
      return runSingleAct({ kind: "clickCoords", x, y }, callOpts, true);
    },
    fill: async (target: TargetInput, value: string, callOpts?: Record<string, unknown>) => {
      const spec = resolveTargetSpec(target);
      return runSingleAct({ kind: "fill", ...spec, text: String(value), ...(num(callOpts?.timeoutMs) !== undefined ? { timeoutMs: num(callOpts?.timeoutMs) } : {}) }, callOpts, true);
    },
    type: async (target: TargetInput, text: string, callOpts?: Record<string, unknown>) => {
      const spec = resolveTargetSpec(target);
      return runSingleAct({ kind: "type", ...spec, text: String(text), ...(num(callOpts?.timeoutMs) !== undefined ? { timeoutMs: num(callOpts?.timeoutMs) } : {}) }, callOpts, true);
    },
    press: async (key: string, target?: TargetInput | Record<string, unknown>, maybeOpts?: Record<string, unknown>) => {
      let spec: { ref?: string; selector?: string } = {};
      let callOpts: Record<string, unknown> | undefined = maybeOpts;
      if (typeof target === "string" || (isRecord(target) && ("ref" in target || "selector" in target))) {
        spec = resolveTargetSpec(target);
      } else if (isRecord(target)) {
        callOpts = target;
      }
      return runSingleAct({ kind: "press", key: String(key), ...spec, ...(num(callOpts?.timeoutMs) !== undefined ? { timeoutMs: num(callOpts?.timeoutMs) } : {}) }, callOpts, true);
    },
    hover: async (target: TargetInput, callOpts?: Record<string, unknown>) => {
      const spec = resolveTargetSpec(target);
      return runSingleAct({ kind: "hover", ...spec, ...(num(callOpts?.timeoutMs) !== undefined ? { timeoutMs: num(callOpts?.timeoutMs) } : {}) }, callOpts, true);
    },
    scrollIntoView: async (target: TargetInput, callOpts?: Record<string, unknown>) => {
      const spec = resolveTargetSpec(target);
      return runSingleAct({ kind: "scrollIntoView", ...spec, ...(num(callOpts?.timeoutMs) !== undefined ? { timeoutMs: num(callOpts?.timeoutMs) } : {}) }, callOpts, true);
    },
    select: async (target: TargetInput, value: string | string[], callOpts?: Record<string, unknown>) => {
      const spec = resolveTargetSpec(target);
      return runSingleAct({ kind: "select", ...spec, value, ...(num(callOpts?.timeoutMs) !== undefined ? { timeoutMs: num(callOpts?.timeoutMs) } : {}) }, callOpts, true);
    },
    wait: async (specOrMs: number | string | Record<string, unknown>, callOpts?: Record<string, unknown>) => {
      if (typeof specOrMs === "number") {
        await delay(Math.max(0, specOrMs), undefined, { signal: execSignal });
        return { waitedMs: Math.max(0, specOrMs) };
      }
      if (typeof specOrMs === "string") {
        const spec = resolveTargetSpec(specOrMs);
        return runSingleAct({ kind: "wait", ...spec, ...(num(callOpts?.timeoutMs) !== undefined ? { timeoutMs: num(callOpts?.timeoutMs) } : {}) }, callOpts, false);
      }
      if (isRecord(specOrMs)) {
        const req: Record<string, unknown> = { kind: "wait" };
        if (str(specOrMs.ref)) req.ref = specOrMs.ref;
        if (str(specOrMs.selector)) req.selector = specOrMs.selector;
        if (typeof specOrMs.text === "string") req.text = specOrMs.text;
        if (num(specOrMs.timeoutMs) !== undefined) req.timeoutMs = num(specOrMs.timeoutMs);
        return runSingleAct(req, { ...callOpts, ...specOrMs }, false);
      }
      throw new BrowserExecError("wait() requires milliseconds, a ref/selector, or { ref | selector | text | timeoutMs }", {
        code: "INVALID_WAIT",
        retrySafe: false,
        mutationDispatched: false,
      });
    },
    evaluate: async (fn: string, callOpts?: Record<string, unknown>) => {
      if (typeof fn !== "string" || !fn.trim()) {
        throw new BrowserExecError("evaluate(fn) requires a function or JS expression string", {
          code: "INVALID_EVALUATE",
          retrySafe: false,
          mutationDispatched: false,
        });
      }
      return runSingleAct({ kind: "evaluate", fn, ...(num(callOpts?.timeoutMs) !== undefined ? { timeoutMs: num(callOpts?.timeoutMs) } : {}) }, callOpts, true);
    },
    actBatch: async (requests: Record<string, unknown>[], callOpts?: Record<string, unknown>) => {
      if (!Array.isArray(requests) || requests.length === 0) {
        throw new BrowserExecError("actBatch(requests) requires a non-empty array", { code: "INVALID_BATCH", retrySafe: false, mutationDispatched: false });
      }
      if (maxActions !== undefined && actionCount + requests.length > maxActions) {
        throw new BrowserExecError(`Browser action limit would be exceeded (${actionCount} + ${requests.length} > ${maxActions})`, {
          code: "BROWSER_ACTION_LIMIT",
          retrySafe: false,
          mutationDispatched: false,
        });
      }
      const { profile, targetId } = resolveScope(callOpts);
      const refs: string[] = [];
      for (const req of requests) {
        if (isRecord(req) && typeof req.ref === "string") refs.push(req.ref);
      }
      actionCount += requests.length;
      const toolRes = await manager.withTabBatch(opts.sessionId, profile, targetId, refs, execSignal, (tab, stepSignal, validateRef, holdLane) =>
        runActBatch(tab, requests, manager.actionTimeoutMs, { signal: execSignal, stepSignal, validateRef, holdLane }));
      const details = isRecord(toolRes.details) ? toolRes.details : undefined;
      if (details && typeof details.url === "string") lastUrl = details.url;
      return details ?? toolRes.content;
    },
    dialog: async (accept?: boolean, promptText?: string, callOpts?: Record<string, unknown>) => {
      const { profile, targetId } = resolveScope(callOpts);
      const exec = () => manager.dialog(opts.sessionId, targetId, profile, accept, promptText, execSignal);
      return accept !== undefined ? dispatchMutation(exec) : exec();
    },
    console: async (callOpts?: Record<string, unknown>) => {
      const { profile, targetId } = resolveScope(callOpts);
      return manager.withTab(opts.sessionId, profile, targetId, execSignal, async (tab) =>
        readTabConsole(tab, { since: num(callOpts?.since), all: callOpts?.all === true }));
    },
    downloads: async (callOpts?: Record<string, unknown>) => {
      const { profile, targetId } = resolveScope(callOpts);
      return manager.withTab(opts.sessionId, profile, targetId, execSignal, async ({ downloads }) => downloads);
    },
    pdf: async (filePath: string, callOpts?: Record<string, unknown>) => {
      const { profile, targetId } = resolveScope(callOpts);
      const file = await resolveWorkspaceOutputPath(opts.workspace, String(filePath ?? ""));
      return manager.withTab(opts.sessionId, profile, targetId, execSignal, async ({ page }, actionSignal) => {
        const cdp = await page.context().newCDPSession(page);
        try {
          const { data } = await cdp.send("Page.printToPDF", { printBackground: false }, { signal: actionSignal, timeout: manager.actionTimeoutMs });
          await saveFile(file, Buffer.from(data, "base64"), actionSignal);
        } finally {
          await cdp.detach().catch(() => undefined);
        }
        lastUrl = safePageUrl(page);
        return { path: file, url: lastUrl };
      });
    },
    sleep: async (ms: number) => {
      await delay(Math.max(0, Number(ms) || 0), undefined, { signal: execSignal });
    },
  }));

  const workerConfig: BrowserExecWorkerConfig = {
    waitForTimeoutMs: config.waitForTimeoutMs,
    waitForPollMs: config.waitForPollMs,
    waitForMinPollMs: config.waitForMinPollMs,
    inspectDepth: config.inspectDepth,
    inspectMaxStringLength: config.inspectMaxStringLength,
    inspectMaxArrayLength: config.inspectMaxArrayLength,
    inspectBreakLength: config.inspectBreakLength,
  };

  let outcome: BrowserExecResult;
  try {
    outcome = await runBrowserWorker(
      { code: opts.code, state: session.state, operations: [...handlers.keys()], config: workerConfig },
      handlers,
      logs,
      execSignal,
      () => {
        cancelTimeout();
        runAc.abort(new Error("browser_exec invocation ended"));
      },
    );
    if (outcome.state !== undefined) session.state = outcome.state;
  } catch (err) {
    outcome = { error: toScriptError(err) };
  } finally {
    cancelTimeout();
  }

  const ok = outcome.error === undefined;
  return {
    ok,
    actions: actionCount,
    ...(outcome.value !== undefined ? { value: outcome.value } : {}),
    logs,
    images,
    ...(session.activeTargetId ? { activeTargetId: session.activeTargetId } : {}),
    ...(lastUrl ? { url: lastUrl } : {}),
    ...(outcome.error ? {
      error: outcome.error.message,
      ...(outcome.error.code ? { errorCode: outcome.error.code } : {}),
      ...(outcome.error.retrySafe !== undefined ? { retrySafe: outcome.error.retrySafe } : {}),
      ...(outcome.error.mutationDispatched !== undefined ? { mutationDispatched: outcome.error.mutationDispatched } : {}),
    } : {}),
    durationMs: Date.now() - startedAt,
  };
}

export function createBrowserExecTool(deps: ExecuteBrowserScriptDeps): OodaTool {
  const profiles = deps.manager.profiles();
  const names = profiles.map(({ name }) => name);
  const fallback = profiles.find((profile) => profile.default)!.name;
  const aliased = !names.includes(legacyProfileAlias);

  return {
    name: "browser_exec",
    label: "Browser Exec",
    description:
      "Run multi-step async JavaScript in a persistent sandboxed browser session (1 turn instead of many round-trips). " +
      "Globals: open(url?), navigate(url), snapshot({selector?,diff?}), text({selector?,maxChars?}), screenshot({fullPage?,format?,quality?,path?}), " +
      "click(refOrSelector), clickCoords(x,y), fill(refOrSelector,value), type(refOrSelector,text), press(key,refOrSelector?), hover(refOrSelector), " +
      "scrollIntoView(refOrSelector), select(refOrSelector,value), wait(ms|refOrSelector|{text,timeoutMs}), evaluate(fn), actBatch(requests), " +
      "dialog(accept?,promptText?), tabs(), focus(targetId), close(targetId?), console({since?,all?}), downloads(), pdf(path), sleep(ms), waitFor(fn,timeoutMs?), state (JSON persisted across calls), log(...). " +
      "Prefer snapshot()/text()/evaluate() over screenshot() unless visual layout matters.",
    parameters: {
      type: "object",
      required: ["code"],
      properties: {
        code: { type: "string", description: "Async JavaScript body (supports top-level await and return)." },
        profile: {
          type: "string",
          enum: aliased ? [...names, legacyProfileAlias] : names,
          description: `Browser profile (default: ${fallback}).`,
        },
        targetId: { type: "string", description: "Optional tab targetId to pin as active for this call." },
        timeoutMs: { type: "integer", minimum: 0, description: "Optional script timeout in ms (0 = unlimited)." },
      },
    },
    async execute(params, ctx): Promise<ToolExecutionResult> {
      const code = str(params.code);
      if (!code) throw new Error("code is required");
      const res = await executeBrowserScript(deps, {
        code,
        sessionId: ctx.sessionId,
        workspace: ctx.workspace,
        profile: str(params.profile),
        targetId: str(params.targetId),
        timeoutMs: num(params.timeoutMs),
        signal: ctx.signal,
      });

      const payload: Record<string, unknown> = {
        ok: res.ok,
        actions: res.actions,
        durationMs: res.durationMs,
        ...(res.activeTargetId ? { targetId: res.activeTargetId } : {}),
        ...(res.url ? { url: res.url } : {}),
        ...(res.value !== undefined ? { result: res.value } : {}),
        ...(res.logs.length > 0 ? { logs: res.logs } : {}),
        ...(res.images.length > 0 ? { frameIds: res.images.map((i) => i.frameId) } : {}),
        ...(!res.ok ? {
          error: res.error,
          ...(res.errorCode ? { code: res.errorCode } : {}),
          ...(res.retrySafe !== undefined ? { retrySafe: res.retrySafe } : {}),
          ...(res.mutationDispatched !== undefined ? { mutationDispatched: res.mutationDispatched } : {}),
        } : {}),
      };

      const content: ToolExecutionResult["content"] = [
        { type: "text", text: JSON.stringify(payload) },
        ...res.images.map((img) => ({
          type: "image" as const,
          data: img.bytes.toString("base64"),
          mimeType: img.mimeType,
        })),
      ];

      return {
        content,
        details: payload,
        structuredContent: payload,
        ...(!res.ok ? { isError: true } : {}),
      };
    },
  };
}
