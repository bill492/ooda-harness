import { inspect } from "node:util";
import vm from "node:vm";
import { parentPort, workerData } from "node:worker_threads";
import { startTimer } from "@unblocklabs/ooda-sdk";

export interface BrowserScriptError {
  message: string;
  code?: string;
  retrySafe?: boolean;
  mutationDispatched?: boolean;
}

export type BrowserRpcReply = { id: number } & ({ value: unknown } | { error: BrowserScriptError });
export type BrowserExecResult = { state?: string; value?: unknown; error?: BrowserScriptError };
export type BrowserWorkerMessage =
  | { kind: "rpc"; id: number; op: string; args: unknown[] }
  | { kind: "log"; line: string }
  | { kind: "done"; result: BrowserExecResult };

export interface BrowserExecWorkerConfig {
  waitForTimeoutMs: number;
  waitForPollMs: number;
  waitForMinPollMs: number;
  inspectDepth: number;
  inspectMaxStringLength: number;
  inspectMaxArrayLength: number;
  inspectBreakLength: number;
}

export interface BrowserExecWorkerData {
  code: string;
  state: string;
  operations: string[];
  config: BrowserExecWorkerConfig;
}

// Installed inside the VM realm. Model code sees only realm-local functions and cloneable data;
// trusted worker callbacks stay in this closure and never return host objects to the sandbox.
function install(
  send: (msg: BrowserWorkerMessage) => boolean,
  format: (value: unknown) => string,
  now: () => number,
  timer: (ms: number, onExpire: () => void) => () => void,
  seed: string,
  operations: string[],
  config: Pick<BrowserExecWorkerConfig, "waitForTimeoutMs" | "waitForPollMs" | "waitForMinPollMs">,
) {
  const { parse, stringify } = JSON;
  const { waitForTimeoutMs, waitForPollMs, waitForMinPollMs } = config;
  const then = Function.prototype.call.bind(Promise.prototype.then);
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  const driverErrors = new WeakMap<Error, BrowserScriptError>();
  const state = Object.assign(Object.create(null), parse(seed));
  let nextId = 0;

  const rpc = (op: string, args: unknown[]) => new Promise<unknown>((resolve, reject) => {
    const id = ++nextId;
    // Deep-clone RPC args via JSON inside the VM realm so host postMessage never invokes script getters.
    let safeArgs: unknown[];
    try {
      const serialized = stringify(args);
      safeArgs = serialized === undefined ? [] : parse(serialized) as unknown[];
    } catch {
      return reject(new Error(`${op} arguments must be JSON-serializable data`));
    }
    if (!send({ kind: "rpc", id, op, args: safeArgs })) return reject(new Error(`${op} arguments must be cloneable data`));
    pending.set(id, { resolve, reject });
  });
  const logLine = (prefix: string, args: unknown[]) => {
    let line = prefix;
    for (let i = 0; i < args.length; i++) {
      let item: unknown = args[i];
      if (typeof item !== "string") {
        try {
          const s = stringify(item);
          item = s === undefined ? String(item) : parse(s);
        } catch {
          item = "[unserializable value]";
        }
      }
      line += (i ? " " : "") + format(item);
    }
    send({ kind: "log", line });
  };
  const log = (...args: unknown[]) => { logLine("", args); };
  const waitFor = async (fn: () => unknown, timeoutMs = waitForTimeoutMs, pollMs = waitForPollMs) => {
    const deadline = timeoutMs > 0 && Number.isFinite(timeoutMs) ? now() + timeoutMs : Infinity;
    const interval = Math.max(waitForMinPollMs, pollMs);
    const timedOut = () => new Error(`waitFor timed out after ${timeoutMs}ms`);
    let cancel = () => {};
    const timeout = new Promise<never>((_, reject) => { cancel = timer(deadline - now(), () => reject(timedOut())); });
    const poll = async () => {
      while (now() < deadline) {
        const value = await fn();
        if (value) return value;
        const remaining = deadline - now();
        if (remaining <= 0) break;
        await rpc("sleep", [Math.min(interval, remaining)]);
      }
      throw timedOut();
    };
    try { return await Promise.race([timeout, poll()]); }
    finally { cancel(); }
  };

  // Convenience wrapper so script code can pass a JS function directly to evaluate(() => document.title).
  const rawOps = new Set(operations);
  for (const op of operations) {
    if (op === "evaluate") {
      Object.defineProperty(globalThis, "evaluate", {
        value: (fn: unknown, ...rest: unknown[]) => {
          const source = typeof fn === "function" ? fn.toString() : fn;
          return rpc("evaluate", [source, ...rest]);
        },
      });
    } else {
      Object.defineProperty(globalThis, op, { value: (...args: unknown[]) => rpc(op, args) });
    }
  }
  void rawOps;
  Object.assign(globalThis, {
    state,
    log,
    waitFor,
    console: {
      log,
      warn: (...args: unknown[]) => { logLine("[warn] ", args); },
      error: (...args: unknown[]) => { logLine("[error] ", args); },
    },
  });

  const finish = (result: BrowserExecResult) => {
    try { result.state = stringify(state); } catch { /* Keep the last serializable session state. */ }
    send({ kind: "done", result });
  };
  return {
    reply(json: string) {
      const response = parse(json) as BrowserRpcReply;
      const waiter = pending.get(response.id);
      if (!waiter) return;
      pending.delete(response.id);
      if ("error" in response) {
        const err = Object.assign(new Error(response.error.message), response.error);
        driverErrors.set(err, response.error);
        waiter.reject(err);
      } else waiter.resolve(response.value);
    },
    complete(promise: unknown) {
      then(promise, (value: unknown) => {
        if (value !== undefined) {
          try { value = parse(stringify(value)); }
          catch { value = format(value); }
        }
        finish({ value });
      }, (err: unknown) => {
        let message: string;
        try { message = String(err instanceof Error ? err.message : err); }
        catch { message = "Script threw an unstringifiable error"; }
        finish({ error: { ...driverErrors.get(err as Error), message } });
      });
    },
  };
}

const { code, state, operations, config } = workerData as BrowserExecWorkerData;
const port = parentPort!;
const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
const setup = vm.compileFunction(
  `"use strict"; return (${install.toString()})(send, format, now, timer, state, operations, config);`,
  ["send", "format", "now", "timer", "state", "operations", "config"],
  { parsingContext: context },
);
const send = (msg: BrowserWorkerMessage) => {
  try { port.postMessage(msg); return true; } catch { return false; }
};
const format = (value: unknown) => {
  if (typeof value === "string") return value;
  try {
    return inspect(value, {
      customInspect: false,
      depth: config.inspectDepth || null,
      maxStringLength: config.inspectMaxStringLength || null,
      maxArrayLength: config.inspectMaxArrayLength || null,
      breakLength: config.inspectBreakLength || Infinity,
    });
  } catch { return "[uninspectable value]"; }
};
const startDeadline = (ms: number, onExpire: () => void) => {
  if (!(ms > 0) || !Number.isFinite(ms)) return () => {};
  return startTimer(Math.ceil(ms), onExpire);
};
const sandbox: ReturnType<typeof install> = setup(send, format, () => performance.now(), startDeadline, state, operations, config);
port.on("message", (json: string) => sandbox.reply(json));
sandbox.complete(new vm.Script(`(async () => {\n${code}\n})()`, { filename: "browser_exec.js" }).runInContext(context));
