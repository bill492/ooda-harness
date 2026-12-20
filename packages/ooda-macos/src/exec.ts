import path from "node:path";
import { Worker } from "node:worker_threads";
import { errorMessage, isRecord, type OodaTool, type ToolExecutionResult } from "@unblocklabs/ooda-sdk";
import { vncActive, type MacosConfig } from "./config.ts";
import { sleep, startDeadline } from "./deadline.ts";
import { assertWindowFrameCurrent, getFrontmostState, inspectDesktop, isProtectedOwner, isWindowFrame, parseRunningApps, probeFrontmostState, type FrontmostInfo } from "./desktop.ts";
import { vncDisabledError, WindowFrameError } from "./errors.ts";
import type { ExecResult, ExecWorkerData, RpcReply, ScriptError, WorkerMessage } from "./exec-worker.ts";
import { PeekabooError, type CaptureFrame, type CapturedScreen, type CaptureOptions, type ClickOptions, type FrameStore, type MacDriver, type SecureInputInfo, type Transport, type UiElement, type UiReadout, type WindowFocusOptions } from "./driver.ts";
import {
  captureAndRecord,
  checkAppPolicy,
  checkResolvedAppPolicy,
  diffUiReadout,
  explicitVia,
  filterUiReadout,
  framesToolResult,
  keyOptsFor,
  parseTransport,
  pasteTypesOverVnc,
  pasteWithTransport,
  quitWithIdentity,
  resolveUiElement,
  runFileDialog,
  settleAfterAction,
  splitKeys,
  typeWithTransport,
  viaDetail,
  viaOpt,
  type MacosToolDeps,
  type UiElementTarget,
} from "./shared.ts";
import { VNC_TOOL_NOTE } from "./tools.ts";
import { bool, nonNegInt, num, posInt, str } from "./values.ts";

type ViaOpt = { via?: Transport };
type PointerOpts = { frameId?: string } & ViaOpt;
type ClickOpts = PointerOpts & Omit<ClickOptions, "x" | "y">;
type DisplayOpts = Omit<CaptureOptions, "output" | "observedFrontmost"> & {
  savePath?: string;
  ui?: boolean;
  uiQuery?: string;
  actionableOnly?: boolean;
  uiDiff?: boolean;
  maxElements?: number;
};
type CaptureOpts = Omit<CaptureOptions, "output" | "observedFrontmost"> & { savePath?: string };
type ReadUiOpts = { app?: string; pid?: number; windowId?: number; query?: string; actionableOnly?: boolean; diff?: boolean; maxElements?: number };
type ClickElementOpts = {
  app?: string;
  pid?: number;
  windowId?: number;
  button?: ClickOptions["button"];
  count?: ClickOptions["count"];
  modifiers?: string[];
  refresh?: boolean;
} & ViaOpt;
type BatchClickItem =
  | [number, number]
  | ({ x: number; y: number; frameId?: string; button?: ClickOptions["button"]; count?: ClickOptions["count"]; modifiers?: string[] })
  | string
  | (UiElementTarget & { button?: ClickOptions["button"]; count?: ClickOptions["count"]; modifiers?: string[] });
type ClickBatchOpts = {
  frameId?: string;
  quietMs?: number;
  verifyEach?: boolean;
  app?: string;
  pid?: number;
  windowId?: number;
  refresh?: boolean;
} & ViaOpt;

interface SessionState {
  state: string;
  /** Persistent snapshots for readUi({ diff: true }) across turns (bounded by config.maxFrames when > 0). */
  lastDiffUi: Map<string, UiReadout>;
}

function uiTargetKey(opts: { app?: string; pid?: number; windowId?: number }): string {
  if (opts.windowId !== undefined) return `win:${opts.windowId}`;
  if (opts.pid !== undefined) return `pid:${opts.pid}`;
  if (opts.app) return `app:${opts.app.trim().toLowerCase()}`;
  return "__frontmost__";
}

function scriptError(err: unknown): ScriptError {
  return {
    message: errorMessage(err),
    ...(err instanceof PeekabooError && {
      code: err.code,
      retrySafe: err.retrySafe,
      mutationDispatched: err.mutationDispatched,
      ...(err.mutationDispatched === false ? { dispatched: false } : {}),
    }),
    ...(err instanceof WindowFrameError && err.detail),
  };
}

async function runWorker(data: ExecWorkerData, handlers: Map<string, (...args: never[]) => unknown>,
  logs: string[], signal: AbortSignal, cancel: () => void): Promise<ExecResult> {
  const inFlight = new Set<Promise<void>>();
  let worker: Worker | undefined;
  let revoke: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    const running = worker = new Worker(new URL(import.meta.url.endsWith(".ts") ? "./exec-worker.ts" : "./exec-worker.js", import.meta.url), {
      workerData: data, env: {}, execArgv: [],
    });
    return await new Promise<ExecResult>((resolve, reject) => {
      let accepting = true;
      let desktopQueue = Promise.resolve();
      revoke = () => { accepting = false; signal.removeEventListener("abort", abort); };
      const abort = () => { revoke?.(); reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
      running.once("error", reject);
      running.once("exit", (code) => reject(new Error(`macos_exec worker exited without a result (code ${code})`)));
      running.on("message", (message: WorkerMessage) => {
        if (!accepting || signal.aborted) return;
        if (message.kind === "done") { revoke?.(); return resolve(message.result); }
        if (message.kind === "log") { logs.push(message.line); return; }
        if (message.kind !== "rpc") return;
        const { id, op, args } = message;
        const handler = handlers.get(op);
        const reply = (response: RpcReply) => {
          if (accepting && !signal.aborted) running.postMessage(JSON.stringify(response));
        };
        // A script can issue concurrent RPCs under one lease. Keep desktop operations ordered so
        // another RPC cannot change the target between a frame check and its input dispatch.
        const task = (op === "sleep" ? Promise.resolve() : desktopQueue).then(() => {
          signal.throwIfAborted();
          if (!accepting) return;
          if (!handler || !Array.isArray(args)) throw new Error(`Unknown macos_exec operation: ${op}`);
          return handler(...args as never[]);
        }).then((value) => reply({ id, value })).catch((err: unknown) => reply({ id, error: scriptError(err) }));
        if (op !== "sleep") desktopQueue = task;
        inFlight.add(task);
        void task.then(() => inFlight.delete(task), (err: unknown) => { inFlight.delete(task); reject(err); });
      });
    });
  } finally {
    revoke?.();
    const stopped = worker?.terminate();
    cancel();
    // Worker termination cannot cancel a daemon-side call that already entered the driver.
    // Keep the lease until those calls have settled, including fire-and-forget actions.
    await Promise.allSettled([stopped, ...inFlight]);
  }
}

export class MacosExecRuntime {
  private readonly sessions = new Map<string, SessionState>();

  getSession(sessionId: string): SessionState {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = { state: "{}", lastDiffUi: new Map() };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  clearAll(): void {
    this.sessions.clear();
  }
}

export interface MacosScriptRunResult {
  ok: boolean;
  actions: number;
  result?: unknown;
  logs?: string[];
  error?: string;
  code?: string;
  retrySafe?: boolean;
  mutationDispatched?: boolean;
  dispatched?: boolean;
  previous?: unknown;
  current?: unknown;
  attached: Array<{ captured: CapturedScreen; protectedAuth: boolean }>;
  summary: Record<string, unknown>;
}

/**
 * Execute one async JavaScript snippet inside the isolated `macos_exec` VM sandbox.
 * Caller MUST hold the `DesktopLease` for the duration of this call.
 */
export async function executeMacosScript(
  deps: { driver: MacDriver; config: MacosConfig; frames: FrameStore },
  runtime: MacosExecRuntime,
  opts: { code: string; sessionId: string; workspace?: string; maxActions?: number; signal: AbortSignal },
): Promise<MacosScriptRunResult> {
  const { code, sessionId, workspace, maxActions = 0, signal: leaseSignal } = opts;
  if (!code.trim()) throw new Error("code must be a non-empty string");
  const vnc = vncActive(deps.config);
  const frontmost = (signal: AbortSignal) => getFrontmostState(deps.driver, deps.config, signal);
  const run = new AbortController();
  const cancelExecTimeout = startDeadline(deps.config.execTimeoutMs, () => {
    run.abort(new Error(`macos_exec timed out after ${deps.config.execTimeoutMs}ms`));
  });
  const execSignal = AbortSignal.any([leaseSignal, run.signal]);

  const session = runtime.getSession(sessionId);
  const frames = deps.frames;
          /** Invocation-local unmutated UI snapshots for element clicking; never survives across turns or mutations. */
          const clickUi = new Map<string, UiReadout>();
          const logs: string[] = [];
          const displayed: Array<{ captured: CapturedScreen; protectedAuth: boolean }> = [];
          let unobservedMutations = 0;
          let actionCount = 0;
          let lastVia: Transport | undefined;
          let desktopProtectedAuth = false;
          let preMutationFrameSeq: number | undefined;

          /** Screen Sharing frames captured by the blind-input guard in THIS invocation (not yet seen by the model). */
          const guardFrameIds = new Set<string>();

          const requireVncEnabled = (explicit: Transport | undefined) => {
            if (explicit === "vnc" && !vnc) throw vncDisabledError();
          };
          const probeFront = (signal: AbortSignal) => probeFrontmostState(deps.driver, deps.config, signal);

          /**
           * Transport for display() and the final auto-capture. Explicit via wins. Under auto with VNC enabled:
           * mode "always" -> vnc; mode "fallback" -> vnc when the latest frame is a source=vnc frame (final capture),
           * when targeting a protectedAuthApps app, or when desktop()/the frontmost probe reports a protected prompt,
           * so the model sees the real prompt pixels.
           */
          const resolveCaptureVia = async (
            requested: unknown,
            hint: { app?: string; latestFrame?: boolean } = {},
            signal: AbortSignal = execSignal,
          ): Promise<{ via?: Transport; protectedAuth: boolean; observedFrontmost?: FrontmostInfo | null }> => {
            const explicit = explicitVia(parseTransport(requested));
            requireVncEnabled(explicit);
            if (explicit) return { via: explicit, protectedAuth: false };
            if (!vnc) return { protectedAuth: false };
            if (deps.config.vnc.mode === "always") return { via: "vnc", protectedAuth: false };
            if (hint.latestFrame && frames.latest()?.source === "vnc") return { via: "vnc", protectedAuth: false };
            if (hint.app && isProtectedOwner(deps.config.protectedAuthApps, hint.app)) return { via: "vnc", protectedAuth: true };
            if (desktopProtectedAuth) return { via: "vnc", protectedAuth: true };
            const front = await probeFront(signal);
            return front?.protectedAuth ? { via: "vnc", protectedAuth: true } : { protectedAuth: false, observedFrontmost: front };
          };

          /**
           * Transport for one pointer/keyboard action. Explicit via wins. Under auto with VNC enabled, input goes over
           * Screen Sharing in mode "always" or when it targets a source=vnc frame (i.e. the model has seen the prompt).
           * If a protected prompt is active and the action targets anything else, nothing is sent: a fresh Screen
           * Sharing screenshot of the prompt is attached and a PROTECTED_AUTH error is thrown instead of typing blindly.
           */
          const resolveActionVia = async (
            requested: unknown,
            what: string,
            frame: CaptureFrame | undefined,
            opts: { needProtected?: boolean } = {},
          ): Promise<{ via?: Transport; protectedAuth: boolean; explicit: boolean; front?: FrontmostInfo | null }> => {
            const explicit = explicitVia(parseTransport(requested));
            requireVncEnabled(explicit);
            if (explicit) return { via: explicit, protectedAuth: false, explicit: true };
            if (!vnc) return { protectedAuth: false, explicit: false };
            const seenVncFrame = frame?.source === "vnc" && !guardFrameIds.has(frame.frameId);
            if (deps.config.vnc.mode === "always" || seenVncFrame) {
              const protectedAuth = opts.needProtected ? desktopProtectedAuth || Boolean((await probeFront(execSignal))?.protectedAuth) : false;
              return { via: "vnc", protectedAuth, explicit: false };
            }
            const front = desktopProtectedAuth ? undefined : await probeFront(execSignal);
            if (!desktopProtectedAuth && !front?.protectedAuth) return { protectedAuth: false, explicit: false, front };
            let shot: CaptureFrame | undefined;
            let shotError: string | undefined;
            try {
              shot = await captureOne({ mode: "screen", via: "vnc" }, execSignal, true);
              guardFrameIds.add(shot.frameId);
            } catch (err) {
              if (execSignal.aborted) throw err;
              shotError = errorMessage(err);
            }
            const target = frame ? `${frame.source === "vnc" ? "unconfirmed Screen Sharing" : "non-Screen-Sharing"} frame ${frame.frameId}` : "no frame";
            throw new PeekabooError(
              `Protected macOS auth/permission prompt${front?.app ? ` (${front.app})` : ""} is active; refusing to send ${what} via:'auto' targeting ${target}. No input was sent. ` +
                (shot
                  ? `Inspect the attached Screen Sharing screenshot (frame ${shot.frameId}) and act on that frameId in your next call, or pass via:'vnc' explicitly.`
                  : `Screen Sharing capture failed (${shotError}); capture the prompt with display({ via: 'vnc' }) first, or pass via:'vnc' explicitly.`),
              { code: "PROTECTED_AUTH", retrySafe: true, mutationDispatched: false },
            );
          };
          const preparePointer = async (requested: unknown, what: string, frame?: CaptureFrame, routingFrame = frame) => {
            const shouldPrefetchWin = Boolean(
              frame && isWindowFrame(frame) && frame.pid !== undefined && !desktopProtectedAuth && routingFrame?.source !== "vnc",
            );
            const prefetchedWin = shouldPrefetchWin
              ? deps.driver.listWindows({ pid: frame!.pid! }, execSignal).catch(() => undefined)
              : undefined;
            const { via, front } = await resolveActionVia(requested, what, routingFrame);
            if (frame && isWindowFrame(frame)) {
              const rawWin = prefetchedWin ? await prefetchedWin : undefined;
              await assertWindowFrameCurrent(
                deps.driver,
                frame,
                front === undefined ? await probeFront(execSignal) : front,
                execSignal,
                rawWin,
              );
            }
            execSignal.throwIfAborted();
            return via;
          };
          const noteVia = (via?: Transport) => {
            lastVia = via;
            return viaDetail(via);
          };

          const captureOne = async (opts: CaptureOpts = {}, capSignal: AbortSignal = execSignal, knownProtected = false, observedFrontmost?: FrontmostInfo | null): Promise<CaptureFrame> => {
            capSignal.throwIfAborted();
            const { captured, protectedAuth } = await captureAndRecord(
              deps.driver,
              deps.config,
              frames,
              { ...opts, workspace, observedFrontmost },
              capSignal,
            );
            displayed.push({ captured, protectedAuth: protectedAuth || knownProtected });
            unobservedMutations = 0;
            preMutationFrameSeq = undefined;
            return captured.frame;
          };

          /** Snapshot SCStream dirty-frame sequence before EVERY mutation so post-action settle waits for the final action's paint pass. */
          const notePreMutationSeq = async () => {
            if (deps.driver.getFrameSeq) {
              preMutationFrameSeq = await deps.driver.getFrameSeq(execSignal).catch(() => undefined);
            }
          };

          /** Counts one input action and invalidates cached element coordinates; undo() retracts the count. */
          const markMutated = () => {
            if (maxActions > 0 && actionCount >= maxActions) {
              throw new PeekabooError(`Action budget exceeded (${maxActions})`, {
                code: "LIVE_ACTION_LIMIT", retrySafe: false, mutationDispatched: false,
              });
            }
            actionCount += 1;
            unobservedMutations += 1;
            clickUi.clear();
            let undone = false;
            return () => {
              if (undone) return;
              undone = true;
              actionCount = Math.max(0, actionCount - 1);
              unobservedMutations = Math.max(0, unobservedMutations - 1);
            };
          };
          /** Runs ONE mutating driver call; a driver error proving nothing was sent (mutationDispatched: false) is not a mutation. */
          const dispatchOnce = async <T>(call: () => Promise<T>): Promise<T> => {
            await notePreMutationSeq();
            const undo = markMutated();
            try { return await call(); }
            catch (err) {
              if (err instanceof PeekabooError && err.mutationDispatched === false) undo();
              throw err;
            }
          };

          const guardedClick = async (x: number, y: number, ...[action, input]:
            ["click", ClickOpts] | ["doubleClick" | "rightClick", string | PointerOpts | undefined]) => {
            const opts = action === "click" ? input
              : typeof input === "object" && input !== null ? input : { frameId: input };
            const { frame, globalX, globalY } = frames.resolvePoint(x, y, opts.frameId);
            const via = await preparePointer(opts.via, action, frame);
            const click = action === "click"
              ? { button: input.button ?? "left", count: input.count ?? 1, modifiers: input.modifiers } as const
              : { button: action === "rightClick" ? "right" : "left", count: action === "doubleClick" ? 2 : 1 } as const;
            await dispatchOnce(() => deps.driver.clickGlobal({ x: globalX, y: globalY, ...click, ...viaOpt(via) }, execSignal));
            return { frameId: frame.frameId, imageXY: [x, y], globalXY: [globalX, globalY], ...noteVia(via) };
          };

          const setDiffSnapshot = (k: string, readout: UiReadout) => {
            session.lastDiffUi.delete(k);
            session.lastDiffUi.set(k, readout);
            const cap = deps.config.maxFrames;
            while (cap > 0 && session.lastDiffUi.size > cap) {
              const oldest = session.lastDiffUi.keys().next().value;
              if (oldest === undefined) break;
              session.lastDiffUi.delete(oldest);
            }
          };

          const storeClickSnapshot = (key: string, scope: { app?: string; pid?: number; windowId?: number }, readout: UiReadout) => {
            clickUi.set(key, readout);
            if (readout.windowId !== undefined) clickUi.set(`win:${readout.windowId}`, readout);
            if (scope.windowId === undefined && readout.app) {
              clickUi.set(`app:${readout.app.trim().toLowerCase()}`, readout);
            }
          };

          const storeObservedUiSnapshot = (key: string, scope: { app?: string; pid?: number; windowId?: number }, readout: UiReadout) => {
            setDiffSnapshot(key, readout);
            if (readout.windowId !== undefined) setDiffSnapshot(`win:${readout.windowId}`, readout);
            // Only populate app-level cache when the read was not scoped to a single windowId.
            if (scope.windowId === undefined && readout.app) {
              setDiffSnapshot(`app:${readout.app.trim().toLowerCase()}`, readout);
            }
            storeClickSnapshot(key, scope, readout);
          };

          const readUiInternal = async (opts: ReadUiOpts = {}) => {
            const key = uiTargetKey(opts);
            const prev = session.lastDiffUi.get(key);
            const readout = await deps.driver.readUi({ app: opts.app, pid: opts.pid, windowId: opts.windowId }, execSignal);
            storeObservedUiSnapshot(key, opts, readout);
            const sameTarget = prev !== undefined
              && (!prev.app || !readout.app || prev.app.toLowerCase() === readout.app.toLowerCase())
              && (prev.windowId === undefined || readout.windowId === undefined || prev.windowId === readout.windowId);
            if (opts.diff === true && prev && sameTarget) {
              return diffUiReadout(prev, readout, deps.config, {
                query: opts.query,
                actionableOnly: opts.actionableOnly,
                maxElements: opts.maxElements,
              });
            }
            return filterUiReadout(readout, deps.config, {
              query: opts.query,
              actionableOnly: opts.actionableOnly,
              maxElements: opts.maxElements,
            });
          };

          const cachedUiMatchesFront = (cached: UiReadout | undefined, front: FrontmostInfo | null | undefined, explicitApp?: string): boolean => {
            if (!cached) return false;
            if (explicitApp) {
              return !cached.app || cached.app.toLowerCase() === explicitApp.trim().toLowerCase();
            }
            if (front?.app && cached.app && cached.app.toLowerCase() !== front.app.toLowerCase()) {
              return false;
            }
            return true;
          };

          const resolveElementWithRefresh = async (
            target: string | UiElementTarget,
            scope: { app?: string; pid?: number; windowId?: number; refresh?: boolean },
            front: FrontmostInfo | null | undefined,
          ): Promise<{ element: UiElement; readout: UiReadout }> => {
            const explicitId = typeof target === "object" && target !== null && Boolean(target.id?.trim());
            const key = uiTargetKey(scope);
            const rawCached = !scope.refresh ? clickUi.get(key) : undefined;
            const cached = cachedUiMatchesFront(rawCached, front, scope.app) ? rawCached : undefined;
            if (cached) {
              try {
                return { element: resolveUiElement(cached, target, { allowIdMatch: true }), readout: cached };
              } catch (err) {
                if (explicitId) throw err;
                if (!(err instanceof PeekabooError) || err.code !== "ELEMENT_NOT_FOUND") throw err;
              }
            }
            // Opaque positional element IDs (e.g. elem_12) renumber across snapshots; refuse to re-read and guess.
            if (explicitId) {
              throw new PeekabooError(
                `UI element id "${(target as UiElementTarget).id}" requires a fresh unmutated readUi() snapshot in this call; call readUi() again or use a semantic query.`,
                { code: "STALE_UI_SNAPSHOT", retrySafe: true, mutationDispatched: false },
              );
            }
            const fresh = await deps.driver.readUi({ app: scope.app, pid: scope.pid, windowId: scope.windowId }, execSignal);
            storeClickSnapshot(key, scope, fresh);
            // Never match opaque IDs on an internal fresh read (model never saw the renumbered IDs).
            return { element: resolveUiElement(fresh, target, { allowIdMatch: false }), readout: fresh };
          };

          const verifyElementTargetCurrent = async (readout: UiReadout, front: FrontmostInfo | null | undefined): Promise<void> => {
            const activeFront = front === undefined ? await probeFront(execSignal) : front;
            if (readout.app && activeFront?.app && readout.app.toLowerCase() !== activeFront.app.toLowerCase()) {
              throw new PeekabooError(
                `UI readout target "${readout.app}" is no longer frontmost (active: "${activeFront.app}"); re-read UI or focus the app first.`,
                { code: "WINDOW_CHANGED", retrySafe: true, mutationDispatched: false },
              );
            }
            if (readout.windowId !== undefined && activeFront) {
              const latestFrame = frames.latest();
              if (latestFrame && isWindowFrame(latestFrame) && latestFrame.windowId === readout.windowId) {
                await assertWindowFrameCurrent(deps.driver, latestFrame, activeFront, execSignal);
              }
            }
          };

          const enforceWindowFocusPolicy = async (opts: WindowFocusOptions): Promise<void> => {
            if (opts.app) checkAppPolicy(deps.config, opts.app);
            const hasPolicy = deps.config.deniedApps.length > 0 || deps.config.allowedApps.length > 0;
            if (opts.pid === undefined && opts.windowId === undefined) return;
            if (!hasPolicy && !opts.app) return;

            let windowAuthoritativelyMissing = false;
            if (opts.windowId !== undefined && deps.driver.getWindowOwner) {
              const directOwner = await deps.driver.getWindowOwner(opts.windowId, execSignal);
              if (directOwner !== undefined) {
                if (directOwner === null) {
                  if (hasPolicy) {
                    throw new PeekabooError(
                      `Cannot verify owning application for windowId ${opts.windowId} under allowedApps/deniedApps policy.`,
                      { code: "POLICY_UNVERIFIABLE", retrySafe: false, mutationDispatched: false },
                    );
                  }
                  if (opts.pid === undefined) return;
                  windowAuthoritativelyMissing = true;
                } else {
                  checkResolvedAppPolicy(deps.config, directOwner.app, directOwner.bundleId);
                  if (opts.app && directOwner.app.toLowerCase() !== opts.app.trim().toLowerCase() && directOwner.bundleId?.toLowerCase() !== opts.app.trim().toLowerCase()) {
                    throw new Error(`windowId ${opts.windowId} belongs to "${directOwner.app}", not "${opts.app}"`);
                  }
                  if (opts.pid !== undefined && directOwner.pid !== opts.pid) {
                    throw new Error(`windowId ${opts.windowId} belongs to PID ${directOwner.pid} ("${directOwner.app}"), not PID ${opts.pid}`);
                  }
                  return;
                }
              }
            }

            const rawApps = await deps.driver.listApps(execSignal);
            const { apps, pidMap } = parseRunningApps(rawApps, deps.config.protectedAuthApps);
            if (opts.pid !== undefined) {
              const proc = pidMap.get(opts.pid);
              if (!proc) throw new Error(`No running application found with pid ${opts.pid}`);
              const group = apps.find((a) => a.pid === opts.pid || a.processes?.some((p) => p.pid === opts.pid) || a.name.toLowerCase() === proc.name.toLowerCase());
              checkResolvedAppPolicy(deps.config, proc.name, group?.bundleId);
              if (opts.app && proc.name.toLowerCase() !== opts.app.trim().toLowerCase() && group?.bundleId?.toLowerCase() !== opts.app.trim().toLowerCase()) {
                throw new Error(`PID ${opts.pid} belongs to "${proc.name}", not "${opts.app}"`);
              }
            }
            if (opts.windowId !== undefined && !windowAuthoritativelyMissing) {
              const results = await Promise.all(
                apps.map(async (app) => {
                  const rawWin = await deps.driver.listWindows({ app: app.name }, execSignal).catch(() => undefined);
                  const list = Array.isArray(isRecord(rawWin) ? rawWin.windows : undefined) ? (rawWin as { windows: unknown[] }).windows : [];
                  return list.some((w) => isRecord(w) && num(w.window_id ?? w.windowId) === opts.windowId) ? app : undefined;
                }),
              );
              const owner = results.find((app): app is NonNullable<typeof app> => app !== undefined);
              if (!owner) {
                if (hasPolicy) {
                  throw new PeekabooError(
                    `Cannot verify owning application for windowId ${opts.windowId} under allowedApps/deniedApps policy.`,
                    { code: "POLICY_UNVERIFIABLE", retrySafe: false, mutationDispatched: false },
                  );
                }
                return;
              }
              checkResolvedAppPolicy(deps.config, owner.name, owner.bundleId);
              if (opts.app && owner.name.toLowerCase() !== opts.app.trim().toLowerCase() && owner.bundleId?.toLowerCase() !== opts.app.trim().toLowerCase()) {
                throw new Error(`windowId ${opts.windowId} belongs to "${owner.name}", not "${opts.app}"`);
              }
            }
          };

          const enforceAxTargetPolicy = async (
            opts: { app?: string; pid?: number; windowId?: number },
            front?: FrontmostInfo | null,
          ): Promise<void> => {
            await enforceWindowFocusPolicy(opts);
            const hasPolicy = deps.config.deniedApps.length > 0 || deps.config.allowedApps.length > 0;
            if (!hasPolicy) return;
            if (opts.app && opts.pid === undefined && opts.windowId === undefined) {
              // Resolve bundle IDs / paths against running apps so `com.google.Chrome` cannot bypass `deniedApps: ["Google Chrome"]`.
              const lower = opts.app.trim().toLowerCase();
              const rawApps = await deps.driver.listApps(execSignal).catch(() => undefined);
              if (rawApps) {
                const { apps } = parseRunningApps(rawApps, deps.config.protectedAuthApps);
                const matched = apps.find((a) => a.name.toLowerCase() === lower || a.bundleId?.toLowerCase() === lower);
                if (matched) {
                  checkResolvedAppPolicy(deps.config, matched.name, matched.bundleId);
                }
              }
            }
            if (!opts.app && opts.pid === undefined && opts.windowId === undefined) {
              const active = front === undefined ? await probeFront(execSignal) : front;
              if (active?.app) checkResolvedAppPolicy(deps.config, active.app, active.bundleId);
              else if (active?.bundleId) checkAppPolicy(deps.config, active.bundleId);
            }
          };

          const translateAxTarget = (
            target: string | UiElementTarget,
            scope: { app?: string; pid?: number; windowId?: number },
            front: FrontmostInfo | null | undefined,
          ): string | UiElementTarget => {
            const explicitId = typeof target === "object" && target !== null ? str(target.id) : undefined;
            const stringId = typeof target === "string" && /^elem_\d+$/u.test(target.trim()) ? target.trim() : undefined;
            const idToResolve = explicitId ?? stringId;
            if (!idToResolve) return target;
            const key = uiTargetKey(scope);
            const rawCached = clickUi.get(key);
            const cached = cachedUiMatchesFront(rawCached, front, scope.app) ? rawCached : undefined;
            if (!cached) {
              throw new PeekabooError(
                `UI element id "${idToResolve}" requires a fresh unmutated readUi() snapshot in this call; call readUi() again or use a semantic query.`,
                { code: "STALE_UI_SNAPSHOT", retrySafe: true, mutationDispatched: false },
              );
            }
            const el = resolveUiElement(cached, { id: idToResolve }, { allowIdMatch: true });
            const semanticQuery = el.label ?? el.identifier ?? el.value;
            if (!semanticQuery) {
              throw new PeekabooError(
                `UI element "${idToResolve}" has no semantic label/identifier for native AX press; use clickElement() instead.`,
                { code: "INVALID_TARGET", retrySafe: false, mutationDispatched: false },
              );
            }
            return { query: semanticQuery, role: el.role };
          };

          const elementCenter = (el: UiElement): [number, number] => {
            if (el.center) return el.center;
            if (el.bounds) return [Math.round(el.bounds.x + el.bounds.width / 2), Math.round(el.bounds.y + el.bounds.height / 2)];
            throw new PeekabooError(
              `UI element ${el.id ?? el.label ?? el.role} has no screen bounds; recapture with display() and click coordinates instead.`,
              { code: "ELEMENT_NO_BOUNDS", retrySafe: true, mutationDispatched: false },
            );
          };

          const actions = {
            display: async (opts: DisplayOpts = {}) => {
              const { ui, uiQuery, actionableOnly, uiDiff, maxElements, via: requestedVia, ...captureRest } = opts;
              const { via, protectedAuth, observedFrontmost } = await resolveCaptureVia(requestedVia, { app: captureRest.app });
              if (ui === true) {
                const [frame, uiRes] = await Promise.all([
                  captureOne({ ...captureRest, ...viaOpt(via) }, execSignal, protectedAuth, observedFrontmost),
                  readUiInternal({
                    app: captureRest.app,
                    pid: captureRest.pid,
                    windowId: captureRest.windowId,
                    query: uiQuery,
                    actionableOnly,
                    diff: uiDiff,
                    maxElements,
                  }).catch((err: unknown) => {
                    if (execSignal.aborted) throw err;
                    return { uiError: errorMessage(err) };
                  }),
                ]);
                return "uiError" in uiRes ? { ...frame, uiError: uiRes.uiError } : { ...frame, ui: uiRes };
              }
              return captureOne({ ...captureRest, ...viaOpt(via) }, execSignal, protectedAuth, observedFrontmost);
            },
            desktop: async () => {
              const snapshot = await inspectDesktop(deps.driver, deps.config, execSignal);
              desktopProtectedAuth = snapshot.protectedAuth;
              return snapshot;
            },
            secureInput: async (): Promise<SecureInputInfo> => {
              const info = deps.driver.probeSecureInput
                ? await deps.driver.probeSecureInput(execSignal)
                : { active: false };
              if (info.active && info.pid !== undefined && !info.app) {
                const rawApps = await deps.driver.listApps(execSignal).catch(() => undefined);
                const appName = rawApps ? parseRunningApps(rawApps, deps.config.protectedAuthApps).pidMap.get(info.pid)?.name : undefined;
                if (appName) return { ...info, app: appName };
              }
              return info;
            },
            apps: async () => {
              const raw = await deps.driver.listApps(execSignal);
              const { apps, totalInstances, frontmost } = parseRunningApps(raw, deps.config.protectedAuthApps);
              return { frontmost, totalUniqueApps: apps.length, totalAppInstances: totalInstances, apps };
            },
            windows: async (appOrPid: string | number) => {
              const target = typeof appOrPid === "number" ? { pid: appOrPid } : { app: String(appOrPid) };
              const raw = await deps.driver.listWindows(target, execSignal);
              const windows = isRecord(raw) ? raw.windows : undefined;
              const list: unknown[] = Array.isArray(windows) ? windows : [];
              return list.map((w) => {
                const rec = isRecord(w) ? w : {};
                return {
                  windowId: num(rec.window_id ?? rec.windowId),
                  title: str(rec.window_title ?? rec.title) ?? "",
                  subrole: str(rec.subrole),
                  isKey: bool(rec.is_key),
                  isFrontmost: bool(rec.is_frontmost),
                  isOnScreen: bool(rec.is_on_screen),
                  bounds: rec.bounds,
                };
              });
            },
            displays: async () => deps.driver.listScreens ? deps.driver.listScreens(execSignal) : [],
            readUi: async (opts: ReadUiOpts = {}) => readUiInternal(opts),
            focus: async (app: string) => {
              checkAppPolicy(deps.config, app);
              await dispatchOnce(() => deps.driver.appFocus(app, execSignal));
              return frontmost(execSignal);
            },
            focusWindow: async (target: number | WindowFocusOptions) => {
              const opts: WindowFocusOptions = typeof target === "number" ? { windowId: target } : { ...target };
              if (opts.windowId !== undefined) {
                const wid = posInt(opts.windowId);
                if (wid === undefined) throw new Error("focusWindow windowId must be a positive integer");
                opts.windowId = wid;
              }
              await enforceWindowFocusPolicy(opts);
              await dispatchOnce(() => {
                if (deps.driver.windowFocus) return deps.driver.windowFocus(opts, execSignal);
                if (opts.app) return deps.driver.appFocus(opts.app, execSignal);
                throw new PeekabooError("windowFocus is not supported by the current macOS driver", {
                  code: "UNSUPPORTED_OPERATION", retrySafe: false, mutationDispatched: false,
                });
              });
              return frontmost(execSignal);
            },
            launch: async (app: string, opts: { openPaths?: string[]; newInstance?: boolean } = {}) => {
              checkAppPolicy(deps.config, app);
              await dispatchOnce(() => deps.driver.appLaunch({ app, openPaths: opts.openPaths, newInstance: opts.newInstance }, execSignal));
              return frontmost(execSignal);
            },
            quit: async (target: string | { app?: string; pid?: number; force?: boolean }) => {
              const opts = typeof target === "string" ? { app: target } : target;
              return dispatchOnce(() => quitWithIdentity(deps.driver, deps.config, opts, execSignal));
            },
            click: (x: number, y: number, opts: ClickOpts = {}) => guardedClick(x, y, "click", opts),
            axPress: async (
              target: string | UiElementTarget,
              opts: { app?: string; pid?: number; windowId?: number; fallbackToClick?: boolean } & ViaOpt = {},
            ) => {
              const { via, front } = await resolveActionVia(opts.via, "axPress", frames.latest());
              await enforceAxTargetPolicy(opts, front);
              const translated = translateAxTarget(target, opts, front);
              if (via !== "vnc" && deps.driver.axPress) {
                try {
                  const res = await dispatchOnce(() => deps.driver.axPress!(
                    translated,
                    {
                      app: opts.app,
                      pid: opts.pid,
                      windowId: opts.windowId,
                      fallbackToClick: opts.fallbackToClick,
                    },
                    execSignal,
                  ));
                  return { ...(isRecord(res) ? res : { ok: true }), ...noteVia(via) };
                } catch (err) {
                  if (!(err instanceof PeekabooError && err.code === "NATIVE_UNAVAILABLE")) throw err;
                }
              }
              return actions.clickElement(target, opts);
            },
            axPressBatch: async (
              targets: Array<string | UiElementTarget>,
              opts: { app?: string; pid?: number; windowId?: number; quietMs?: number; fallbackToClick?: boolean } & ViaOpt = {},
            ) => {
              if (!Array.isArray(targets) || targets.length === 0) {
                throw new PeekabooError("axPressBatch requires a non-empty array of targets", {
                  code: "INVALID_TARGET", retrySafe: false, mutationDispatched: false,
                });
              }
              const { via, front } = await resolveActionVia(opts.via, "axPressBatch", frames.latest());
              await enforceAxTargetPolicy(opts, front);
              const translated = targets.map((t) => translateAxTarget(t, opts, front));
              if (via !== "vnc" && deps.driver.axPressBatch) {
                try {
                  const res = await dispatchOnce(() => deps.driver.axPressBatch!(
                    translated,
                    {
                      app: opts.app,
                      pid: opts.pid,
                      windowId: opts.windowId,
                      quietMs: nonNegInt(opts.quietMs) ?? 0,
                      fallbackToClick: opts.fallbackToClick,
                    },
                    execSignal,
                  ));
                  actionCount += targets.length - 1;
                  unobservedMutations += targets.length - 1;
                  return { ...(isRecord(res) ? res : { ok: true, count: targets.length }), ...noteVia(via) };
                } catch (err) {
                  if (!(err instanceof PeekabooError && err.code === "NATIVE_UNAVAILABLE")) throw err;
                }
              }
              return actions.clickBatch(targets, opts);
            },
            axSetValue: async (
              value: string,
              targetOrOpts?: string | UiElementTarget | ({ target?: string | UiElementTarget; app?: string; pid?: number; windowId?: number; focusFirst?: boolean } & ViaOpt),
              maybeOpts?: { app?: string; pid?: number; windowId?: number; focusFirst?: boolean } & ViaOpt,
            ) => {
              const isSpecTarget = typeof targetOrOpts === "string"
                || (isRecord(targetOrOpts) && ("id" in targetOrOpts || "query" in targetOrOpts || "role" in targetOrOpts) && !("target" in targetOrOpts));
              const opts = isSpecTarget
                ? { ...(maybeOpts ?? {}), target: targetOrOpts as string | UiElementTarget }
                : (isRecord(targetOrOpts) ? targetOrOpts as { target?: string | UiElementTarget; app?: string; pid?: number; windowId?: number; focusFirst?: boolean } & ViaOpt : {});
              const { via, front } = await resolveActionVia(opts.via, "axSetValue", frames.latest());
              await enforceAxTargetPolicy(opts, front);
              const translatedTarget = opts.target !== undefined ? translateAxTarget(opts.target, opts, front) : undefined;
              if (via === "vnc" || !deps.driver.axSetValue) {
                throw new PeekabooError("axSetValue requires the local native macOS Accessibility helper (may still be warming up); use paste() or type() instead.", {
                  code: "NATIVE_UNAVAILABLE", retrySafe: true, mutationDispatched: false,
                });
              }
              const res = await dispatchOnce(() => deps.driver.axSetValue!(
                String(value),
                {
                  ...(translatedTarget !== undefined ? { target: translatedTarget } : {}),
                  ...(opts.app ? { app: opts.app } : {}),
                  ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
                  ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
                  ...(opts.focusFirst !== undefined ? { focusFirst: opts.focusFirst } : {}),
                },
                execSignal,
              ));
              return { ...(isRecord(res) ? res : { ok: true, chars: String(value).length }), ...noteVia(via) };
            },
            axMenu: async (
              menuPath: string[],
              opts: { app?: string; pid?: number } & ViaOpt = {},
            ) => {
              if (!Array.isArray(menuPath) || menuPath.length < 2) {
                throw new PeekabooError("axMenu requires a path array of at least 2 menu titles (e.g. ['File', 'Save'])", {
                  code: "INVALID_TARGET", retrySafe: false, mutationDispatched: false,
                });
              }
              const { via, front } = await resolveActionVia(opts.via, "axMenu", frames.latest());
              await enforceAxTargetPolicy(opts, front);
              if (via === "vnc" || !deps.driver.axMenu) {
                throw new PeekabooError("axMenu requires the local native macOS Accessibility helper (may still be warming up); use key() shortcuts or display() + click() instead.", {
                  code: "NATIVE_UNAVAILABLE", retrySafe: true, mutationDispatched: false,
                });
              }
              const res = await dispatchOnce(() => deps.driver.axMenu!(
                menuPath.map((s) => String(s)),
                { ...(opts.app ? { app: opts.app } : {}), ...(opts.pid !== undefined ? { pid: opts.pid } : {}) },
                execSignal,
              ));
              return { ...(isRecord(res) ? res : { ok: true, path: menuPath }), ...noteVia(via) };
            },
            clickElement: async (target: string | UiElementTarget, opts: ClickElementOpts = {}) => {
              const { via, front } = await resolveActionVia(opts.via, "clickElement", frames.latest());
              const { element, readout } = await resolveElementWithRefresh(target, opts, front);
              const [gx, gy] = elementCenter(element);
              await verifyElementTargetCurrent(readout, front);
              await dispatchOnce(() => deps.driver.clickGlobal({
                x: gx,
                y: gy,
                button: opts.button ?? "left",
                count: opts.count ?? 1,
                modifiers: opts.modifiers,
                ...viaOpt(via),
              }, execSignal));
              return {
                element: {
                  ...(element.id ? { id: element.id } : {}),
                  role: element.role,
                  ...(element.label ? { label: element.label } : {}),
                  bounds: element.bounds,
                },
                globalXY: [gx, gy],
                ...noteVia(via),
              };
            },
            clickBatch: async (targets: BatchClickItem[], opts: ClickBatchOpts = {}) => {
              if (!Array.isArray(targets) || targets.length === 0) {
                throw new PeekabooError("clickBatch requires a non-empty array of targets", {
                  code: "INVALID_TARGET", retrySafe: false, mutationDispatched: false,
                });
              }
              const quietMs = nonNegInt(opts.quietMs) ?? deps.config.clickQuietPeriodMs;
              const verifyEach = opts.verifyEach === true;

              const isPixelItem = (item: BatchClickItem): item is [number, number] | { x: number; y: number; frameId?: string; button?: ClickOptions["button"]; count?: ClickOptions["count"]; modifiers?: string[] } =>
                Array.isArray(item) || (isRecord(item) && typeof item.x === "number" && typeof item.y === "number");

              const hasElements = targets.some((t) => !isPixelItem(t));
              let batchReadout: UiReadout | undefined;
              let elementFront: FrontmostInfo | null | undefined;
              let elementVia: Transport | undefined;
              let usedCachedBatchUi = false;
              if (hasElements) {
                const resolvedAuth = await resolveActionVia(opts.via, "clickBatch", frames.latest());
                elementVia = resolvedAuth.via;
                elementFront = resolvedAuth.front;
                const scope = { app: opts.app, pid: opts.pid, windowId: opts.windowId };
                const key = uiTargetKey(scope);
                const rawCached = !opts.refresh ? clickUi.get(key) : undefined;
                const cached = cachedUiMatchesFront(rawCached, elementFront, scope.app) ? rawCached : undefined;
                const hasExplicitId = targets.some((t) => isRecord(t) && !isPixelItem(t) && Boolean(str((t as UiElementTarget).id)));
                if (cached) {
                  batchReadout = cached;
                  usedCachedBatchUi = true;
                } else if (hasExplicitId) {
                  throw new PeekabooError(
                    "clickBatch element id targets require a fresh unmutated readUi() snapshot in this call; call readUi() again or use semantic queries.",
                    { code: "STALE_UI_SNAPSHOT", retrySafe: true, mutationDispatched: false },
                  );
                } else {
                  batchReadout = await deps.driver.readUi(scope, execSignal);
                  storeClickSnapshot(key, scope, batchReadout);
                }
              }

              // Validate and resolve every target BEFORE dispatching any input.
              type PlannedClick = {
                globalX: number;
                globalY: number;
                button: ClickOptions["button"];
                count: ClickOptions["count"];
                modifiers?: string[];
                frame?: CaptureFrame;
                imageXY?: [number, number];
                elementLabel?: string;
                via?: Transport;
              };
              const resolveAll = (readout: UiReadout | undefined, allowIdMatch: boolean): PlannedClick[] => targets.map((item) => {
                if (Array.isArray(item)) {
                  const [x, y] = item;
                  const resolved = frames.resolvePoint(x, y, opts.frameId);
                  return { globalX: resolved.globalX, globalY: resolved.globalY, button: "left", count: 1, frame: resolved.frame, imageXY: [x, y] };
                }
                if (isPixelItem(item)) {
                  const resolved = frames.resolvePoint(item.x, item.y, item.frameId ?? opts.frameId);
                  return {
                    globalX: resolved.globalX,
                    globalY: resolved.globalY,
                    button: item.button ?? "left",
                    count: item.count ?? 1,
                    modifiers: item.modifiers,
                    frame: resolved.frame,
                    imageXY: [item.x, item.y],
                  };
                }
                const spec: UiElementTarget & { button?: ClickOptions["button"]; count?: ClickOptions["count"]; modifiers?: string[] } =
                  typeof item === "string" ? { query: item } : item;
                const el = resolveUiElement(readout!, spec, { allowIdMatch });
                const [gx, gy] = elementCenter(el);
                return {
                  globalX: gx,
                  globalY: gy,
                  button: spec.button ?? "left",
                  count: spec.count ?? 1,
                  modifiers: spec.modifiers,
                  elementLabel: el.label ?? el.id ?? el.role,
                  via: elementVia,
                };
              });

              let planned: PlannedClick[];
              try {
                planned = resolveAll(batchReadout, usedCachedBatchUi);
              } catch (err) {
                const hasExplicitId = targets.some((t) => isRecord(t) && !isPixelItem(t) && Boolean(str((t as UiElementTarget).id)));
                if (hasElements && usedCachedBatchUi && !opts.refresh && !hasExplicitId && err instanceof PeekabooError && err.code === "ELEMENT_NOT_FOUND") {
                  const scope = { app: opts.app, pid: opts.pid, windowId: opts.windowId };
                  const key = uiTargetKey(scope);
                  batchReadout = await deps.driver.readUi(scope, execSignal);
                  storeClickSnapshot(key, scope, batchReadout);
                  usedCachedBatchUi = false;
                  planned = resolveAll(batchReadout, false);
                } else {
                  throw err;
                }
              }

              if (hasElements && batchReadout) {
                await verifyElementTargetCurrent(batchReadout, elementFront);
              }

              // Fence once per distinct referenced frame up front, storing resolved transport per step so mixed
              // Screen Sharing + Peekaboo batches never overwrite each other's transport.
              const frameViaMap = new Map<string, Transport | undefined>();
              const verifyStep = async (step: PlannedClick): Promise<Transport | undefined> => {
                if (step.frame) {
                  return preparePointer(opts.via, "clickBatch", step.frame);
                }
                const { via, front } = await resolveActionVia(opts.via, "clickBatch", frames.latest());
                if (batchReadout) await verifyElementTargetCurrent(batchReadout, front);
                return via;
              };

              if (!verifyEach) {
                for (const step of planned) {
                  if (step.frame) {
                    if (!frameViaMap.has(step.frame.frameId)) {
                      frameViaMap.set(step.frame.frameId, await verifyStep(step));
                    }
                    step.via = frameViaMap.get(step.frame.frameId);
                  }
                }
              }

              const hits: Array<Record<string, unknown>> = [];
              let lastStepVia: Transport | undefined;
              const firstVia = planned[0]?.via;
              const canNativeBatch = !verifyEach
                && planned.length > 1
                && Boolean(deps.driver.clickBatchGlobal)
                && firstVia !== "vnc"
                && planned.every((s) => s.via === firstVia);
              if (canNativeBatch) {
                lastStepVia = firstVia;
                await dispatchOnce(() => deps.driver.clickBatchGlobal!(
                  planned.map((step) => ({
                    x: step.globalX,
                    y: step.globalY,
                    button: step.button,
                    count: step.count,
                    modifiers: step.modifiers,
                    ...viaOpt(step.via),
                  })),
                  quietMs,
                  execSignal,
                ));
                actionCount += planned.length - 1;
                unobservedMutations += planned.length - 1;
                for (const step of planned) {
                  hits.push({
                    globalXY: [step.globalX, step.globalY],
                    ...(step.imageXY ? { imageXY: step.imageXY } : {}),
                    ...(step.elementLabel ? { element: step.elementLabel } : {}),
                    ...viaDetail(step.via),
                  });
                }
              } else {
                for (let i = 0; i < planned.length; i += 1) {
                  const step = planned[i];
                  const stepVia = verifyEach ? await verifyStep(step) : step.via;
                  lastStepVia = stepVia;
                  try {
                    await dispatchOnce(() => deps.driver.clickGlobal({
                      x: step.globalX,
                      y: step.globalY,
                      button: step.button,
                      count: step.count,
                      modifiers: step.modifiers,
                      ...viaOpt(stepVia),
                    }, execSignal));
                  } catch (err) {
                    if (hits.length > 0) {
                      const code = err instanceof PeekabooError ? err.code : undefined;
                      throw new PeekabooError(
                        `clickBatch failed on click ${i + 1}/${planned.length} (dispatched ${hits.length}/${planned.length} clicks before failing): ${errorMessage(err)}`,
                        { code, retrySafe: false, mutationDispatched: true },
                      );
                    }
                    throw err;
                  }
                  hits.push({
                    globalXY: [step.globalX, step.globalY],
                    ...(step.imageXY ? { imageXY: step.imageXY } : {}),
                    ...(step.elementLabel ? { element: step.elementLabel } : {}),
                    ...viaDetail(stepVia),
                  });
                  if (quietMs > 0 && i + 1 < planned.length) await sleep(quietMs, execSignal);
                }
              }
              return {
                count: hits.length,
                ...(planned[0]?.frame ? { frameId: planned[0].frame.frameId } : {}),
                hits,
                ...noteVia(lastStepVia),
              };
            },
            doubleClick: (x: number, y: number, opts?: string | PointerOpts) => guardedClick(x, y, "doubleClick", opts),
            rightClick: (x: number, y: number, opts?: string | PointerOpts) => guardedClick(x, y, "rightClick", opts),
            drag: async (fromX: number, fromY: number, toX: number, toY: number, opts: { frameId?: string; durationMs?: number; modifiers?: string[] } & ViaOpt = {}) => {
              const from = frames.resolvePoint(fromX, fromY, opts.frameId);
              const to = frames.resolvePoint(toX, toY, from.frame.frameId);
              const via = await preparePointer(opts.via, "drag", from.frame);
              await dispatchOnce(() => deps.driver.dragGlobal({
                fromX: from.globalX,
                fromY: from.globalY,
                toX: to.globalX,
                toY: to.globalY,
                durationMs: opts.durationMs,
                modifiers: opts.modifiers,
                ...viaOpt(via),
              }, execSignal));
              return { frameId: from.frame.frameId, fromGlobal: [from.globalX, from.globalY], toGlobal: [to.globalX, to.globalY], ...noteVia(via) };
            },
            scroll: async (direction: "up" | "down" | "left" | "right", amount?: number, opts: { x?: number; y?: number; frameId?: string } & ViaOpt = {}) => {
              let gx: number | undefined;
              let gy: number | undefined;
              let frame: CaptureFrame | undefined;
              if (opts.x !== undefined || opts.y !== undefined) {
                if (opts.x === undefined || opts.y === undefined) {
                  throw new Error("scroll() requires both x and y when positioning");
                }
                const resolved = frames.resolvePoint(opts.x, opts.y, opts.frameId);
                gx = resolved.globalX;
                gy = resolved.globalY;
                frame = resolved.frame;
              }
              const ticks = amount ?? deps.config.defaultScrollAmount;
              const via = await preparePointer(opts.via, "scroll", frame, frame ?? frames.latest());
              await dispatchOnce(() => deps.driver.scrollGlobal({ direction, amount: ticks, x: gx, y: gy, ...viaOpt(via) }, execSignal));
              return { direction, amount: ticks, ...noteVia(via) };
            },
            key: async (chords: string | string[], opts?: { delayMs?: number; holdMs?: number } & ViaOpt) => {
              const keys = splitKeys(chords);
              const { via } = await resolveActionVia(opts?.via, "key", frames.latest());
              const { via: _requested, ...timing } = opts ?? {};
              await dispatchOnce(() => deps.driver.pressKeys(keys, keyOptsFor(via, opts === undefined ? undefined : timing), execSignal));
              return { keys, ...noteVia(via) };
            },
            type: async (text: string, opts?: ViaOpt) => {
              const { via } = await resolveActionVia(opts?.via, "type", frames.latest());
              await dispatchOnce(() => typeWithTransport(deps.driver, String(text), via, execSignal));
              return { chars: String(text).length, ...noteVia(via) };
            },
            paste: async (text: string, opts?: ViaOpt) => {
              const { via, protectedAuth, explicit } = await resolveActionVia(opts?.via, "paste", frames.latest(), { needProtected: true });
              const typed = pasteTypesOverVnc(deps.config, via, explicit || protectedAuth);
              await dispatchOnce(() => pasteWithTransport(deps.driver, String(text), via, execSignal, typed));
              return { chars: String(text).length, ...noteVia(via), ...(typed ? { typed: true } : {}) };
            },
            fileDialog: async (targetPath: string, submitOrOpts: boolean | ({ submit?: boolean } & ViaOpt) = true, maybeOpts?: ViaOpt) => {
              const rawPath = str(targetPath);
              if (!rawPath) throw new Error("fileDialog(path) requires a non-empty path");
              const p = workspace && !rawPath.startsWith("/") && !rawPath.startsWith("~")
                ? path.resolve(workspace, rawPath)
                : rawPath;
              const opts = typeof submitOrOpts === "object" && submitOrOpts !== null ? submitOrOpts : { ...maybeOpts, submit: submitOrOpts };
              const submit = opts.submit !== false;
              const { via, protectedAuth, explicit } = await resolveActionVia(opts.via, "fileDialog", frames.latest(), { needProtected: true });
              const typed = pasteTypesOverVnc(deps.config, via, explicit || protectedAuth);
              const detail = await dispatchOnce(() => runFileDialog(deps.driver, deps.config, p, submit, execSignal, via, typed));
              return { ...detail, ...noteVia(via) };
            },
            sleep: async (ms: number) => {
              await sleep(ms, execSignal);
            },
          };

          let outcome: ExecResult;
          try {
            const handlers = new Map(Object.entries(actions));
            const { waitForTimeoutMs, waitForPollMs, waitForMinPollMs, inspectDepth, inspectMaxStringLength,
              inspectMaxArrayLength, inspectBreakLength } = deps.config;
            outcome = await runWorker({ code, state: session.state, operations: [...handlers.keys()], config: {
              waitForTimeoutMs, waitForPollMs, waitForMinPollMs, inspectDepth, inspectMaxStringLength, inspectMaxArrayLength, inspectBreakLength,
            } }, handlers, logs, execSignal, () => {
              cancelExecTimeout();
              run.abort(new Error("macos_exec invocation has ended"));
            });
            if (outcome.state !== undefined) session.state = outcome.state;
          } catch (err) {
            outcome = { error: scriptError(err) };
          }
          const { value: returnValue, error } = outcome;
          const ok = error === undefined;
          const { message: errorText, code: errorCode, retrySafe, mutationDispatched, dispatched, previous, current } = error ?? {};
          // Retry flags describe the whole invocation; dispatched describes only the failed operation.
          const failedAfterMutation = !ok && actionCount > 0;

          // Auto-capture ONE final screenshot if the script mutated after its last display(), or errored without displaying.
          if ((unobservedMutations > 0 || (!ok && displayed.length === 0)) && !leaseSignal.aborted) {
            try {
              // Settle only after input; prefer event-driven SCStream dirty-frame wait (~25ms) over blind sleep(postActionSettleMs).
              if (unobservedMutations > 0 && deps.config.postActionSettleMs > 0) {
                await settleAfterAction(deps.driver, deps.config.postActionSettleMs, leaseSignal, {
                  via: lastVia,
                  sinceSeq: preMutationFrameSeq,
                });
              }
              const route = lastVia === "vnc" ? { via: "vnc" as const, protectedAuth: false, observedFrontmost: undefined }
                : await resolveCaptureVia(undefined, { latestFrame: true }, leaseSignal);
              await captureOne({ mode: ok ? deps.config.defaultCaptureMode : "screen", ...viaOpt(route.via) }, leaseSignal, route.protectedAuth, route.observedFrontmost);
            } catch {
              // Best-effort post-capture; preserve script result/error.
            }
          }

          const attached = deps.config.maxExecImages > 0 && displayed.length > deps.config.maxExecImages
            ? displayed.slice(-deps.config.maxExecImages)
            : displayed;
          const summary: Record<string, unknown> = {
            ok,
            actions: actionCount,
            ...(returnValue !== undefined ? { result: returnValue } : {}),
            ...(logs.length ? { logs } : {}),
            ...(errorText ? { error: errorText } : {}),
            ...(errorCode ? { code: errorCode } : {}),
            ...(failedAfterMutation ? { retrySafe: false, mutationDispatched: true } : {
              ...(retrySafe !== undefined ? { retrySafe } : {}),
              ...(mutationDispatched !== undefined ? { mutationDispatched } : {}),
            }),
            ...(dispatched === false ? {
              dispatched,
              ...(previous !== undefined ? { previous } : {}),
              ...(current !== undefined ? { current } : {}),
            } : {}),
            ...(attached.length ? { frameIds: attached.map((d) => d.captured.frame.frameId) } : {}),
          };

          return {
            ok,
            actions: actionCount,
            ...(returnValue !== undefined ? { result: returnValue } : {}),
            ...(logs.length ? { logs } : {}),
            ...(errorText ? { error: errorText } : {}),
            ...(errorCode ? { code: errorCode } : {}),
            ...(failedAfterMutation ? { retrySafe: false, mutationDispatched: true } : {
              ...(retrySafe !== undefined ? { retrySafe } : {}),
              ...(mutationDispatched !== undefined ? { mutationDispatched } : {}),
            }),
            ...(dispatched === false ? {
              dispatched,
              ...(previous !== undefined ? { previous } : {}),
              ...(current !== undefined ? { current } : {}),
            } : {}),
            attached,
            summary,
          };
}

export function createMacosExecTool(deps: MacosToolDeps, runtime = new MacosExecRuntime()): OodaTool {
  const vnc = vncActive(deps.config);
  return {
    name: "macos_exec",
    label: "macOS Exec",
    description:
      "Execute async JavaScript directly against this Mac with a persistent per-session `state` object and automatic desktop lock (OpenAI code-CUA pattern). " +
      "Combine multiple actions, loops, polling (`waitFor`), and conditional recovery in ONE turn, calling `await display()` whenever you want to inspect pixels.\n" +
      "Available async globals:\n" +
      "- Observation: `display(opts?)` ({ mode?: 'frontmost'|'screen'|'window'|'region', app?, windowId?, screenIndex?, region?: {x,y,width,height}, savePath?, ui?: boolean, uiQuery?, actionableOnly?, uiDiff?, maxElements? }) -> returns frame `{ frameId, app, windowId, windowTitle, imageWidth, imageHeight, logicalBounds, ui? }` (with live cursor composited; pass `ui: true` to fetch pixels + clickable AX bounds in parallel) and attaches the screenshot; `desktop()` (apps, duplicate PIDs, displays, dialogs, OS popups, `secureInput`); `secureInput()`; `apps()`; `windows(appOrPid)`; `displays()`; `readUi(opts?)` ({ app?, windowId?, query?, actionableOnly?, diff?: boolean, maxElements? } -> elements include exact `bounds` & `center` when reported; `diff: true` returns compact changes vs last read); `log(...args)`.\n" +
      "- Control (click/drag/scroll x,y are exact pixels of the latest `display()` frame or `frameId`): `focus(app)`, `focusWindow(windowIdOrOpts)` (focus an exact `windowId` or `{ windowId?, app?, pid?, title?, spaceSwitch?, bringToCurrentSpace? }` directly without Cmd+` cycling), `launch(app, opts?)`, `quit({ pid?, app?, force? })`, `axPress(target, opts?)` (instant ~5ms native AX press by label/role without moving mouse), `axPressBatch(targets, opts?)` (instant ~20ms batch AX press of multiple native buttons/controls in ONE call), `axSetValue(text, targetOrOpts?)` (instant ~2ms direct AX write that replaces the full value of the focused or matched native text field/area), `axMenu(path, opts?)` (instant ~5ms menu bar invocation, e.g. `axMenu(['File','Save'])`), `click(x, y, opts?)`, `clickElement(idOrQueryOrSpec, opts?)` (click a UI control by `id` or label query using exact AX bounds, no pixel guessing), `clickBatch(targets, opts?)` (fast burst of pixel `[x,y]` points OR element queries/IDs with one up-front frame fence and optional `quietMs`/`verifyEach`), `doubleClick(x, y, frameId?)`, `rightClick(x, y, frameId?)`, `drag(fromX, fromY, toX, toY, opts?)`, `scroll(dir, amount?, opts?)`, `key(chords)`, `type(text)`, `paste(text)` (atomic clipboard paste preserving tabs/newlines/formulas), `fileDialog(path, submit?, opts?)` (event-driven native Cmd+Shift+G Save/Open dialog; or `fileDialog(path, { submit?, via? })`), `sleep(ms)`, `waitFor(fn, timeoutMs?, pollMs?)`.\n" +
      "- Single-turn speed rule: For native macOS apps (Calculator, TextEdit, Numbers, Finder, Settings, dialogs), execute the ENTIRE workflow inside ONE `macos_exec` call without wasting turns on exploratory screenshots—e.g. `await launch(app)` -> inspect labels with `readUi({ actionableOnly: true })` if needed -> act with `axPressBatch` / `axSetValue` / `axMenu` / `paste` / `fileDialog` -> verify the result via `readUi()` inside the same script and `return` it. Only call `display()` first when you genuinely need raw pixels (web canvases, custom graphics, visual layout checks). One final screenshot is attached automatically after mutations.\n" +
      "- Persistence: store JSON-serializable values on `state` across turns." +
      (vnc
        ? "\n- Screen Sharing: `display`, `click`, `doubleClick`, `rightClick`, `drag`, `scroll`, `key`, `type`, `paste`, and `fileDialog` accept `via: 'auto'|'peekaboo'|'vnc'` " +
          "(in the options object; for doubleClick/rightClick pass `{ frameId?, via? }`, for key/type/paste/fileDialog a trailing `{ via }`). " +
          "Under auto, input aimed at a non-Screen-Sharing frame while a protected prompt is up throws PROTECTED_AUTH (nothing sent) with a source=vnc screenshot attached." + VNC_TOOL_NOTE
        : ""),
    parameters: {
      type: "object",
      required: ["code"],
      properties: {
        code: {
          type: "string",
          description: "Async JavaScript body to run (top-level `await` and `return` supported).",
        },
      },
    },
    async execute(params, ctx): Promise<ToolExecutionResult> {
      const code = typeof params.code === "string" ? params.code : "";
      if (!code.trim()) throw new Error("code must be a non-empty string");

      return deps.getLease().withLease(
        ctx.sessionId,
        { reason: "macos_exec", timeoutMs: deps.config.leaseTimeoutMs, signal: ctx.signal },
        async (_handle, leaseSignal) => {
          const outcome = await executeMacosScript(
            { driver: deps.driver, config: deps.config, frames: deps.getFrames(ctx.sessionId) },
            runtime,
            { code, sessionId: ctx.sessionId, workspace: ctx.workspace, signal: leaseSignal },
          );
          return framesToolResult(outcome.attached, outcome.summary, !outcome.ok);
        },
      );
    },
  };
}
