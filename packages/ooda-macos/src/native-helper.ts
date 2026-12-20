import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, chmod, constants as fsConstants, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { errorMessage, isRecord } from "@unblocklabs/ooda-sdk";
import { startDeadline } from "./deadline.ts";
import { PeekabooError } from "./errors.ts";
import { NATIVE_HELPER_SWIFT_SOURCE } from "./native-helper-source.ts";
import { bool, num, str } from "./values.ts";

export interface NativeHelperCapabilities {
  screenRecording: boolean;
  accessibility: boolean;
  postEvent: boolean;
  pid: number;
}

export interface NativeHelperOptions {
  /** Override cache directory for compiled helper binary. Defaults to `~/.cache/ooda-macos`. */
  cacheDir?: string;
  /** Override binary path directly (useful for tests or prebuilt binaries). */
  binaryPath?: string;
  /** Per-RPC timeout in ms (0 = unlimited). Defaults to 15000. */
  timeoutMs?: number;
  /** Compile timeout in ms (0 = unlimited). Defaults to 60000. */
  compileTimeoutMs?: number;
}

interface PendingReq {
  resolve: (data: unknown) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

const SOURCE_HASH = createHash("sha1").update(NATIVE_HELPER_SWIFT_SOURCE).digest("hex").slice(0, 12);

async function isSafeOwnedExecutable(filePath: string): Promise<boolean> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid) return false;
    if ((st.mode & 0o022) !== 0) return false;
    await access(filePath, fsConstants.R_OK | fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate a real `swiftc` binary WITHOUT ever invoking `/usr/bin/swiftc` (which pops up a macOS
 * GUI "install command line developer tools" modal on Macs without CLT installed).
 */
function findSwiftcWithoutPrompt(timeoutMs: number): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    const child = spawn("/usr/bin/xcode-select", ["-p"], { stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    let settled = false;
    const done = (val?: string) => {
      if (settled) return;
      settled = true;
      cancel();
      resolve(val);
    };
    const cancel = startDeadline(Math.min(timeoutMs || 5_000, 5_000), () => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      done(undefined);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c: string) => { stdout += c; });
    child.on("error", () => done(undefined));
    child.once("close", async (code) => {
      if (code !== 0) return done(undefined);
      const devDir = stdout.trim();
      if (!devDir) return done(undefined);
      const candidates = [
        path.join(devDir, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin", "swiftc"),
        path.join(devDir, "usr", "bin", "swiftc"),
      ];
      for (const c of candidates) {
        try {
          await access(c, fsConstants.R_OK | fsConstants.X_OK);
          return done(c);
        } catch { /* try next */ }
      }
      done(undefined);
    });
  });
}

function runSwiftc(_swiftcPath: string, srcPath: string, outPath: string, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // Only invoked AFTER findSwiftcWithoutPrompt verified xcode-select -p + swiftc exist,
    // so xcrun resolves SDKROOT cleanly without ever triggering the macOS CLT install modal.
    const child = spawn("/usr/bin/xcrun", ["swiftc", "-O", "-parse-as-library", srcPath, "-o", outPath], { stdio: ["ignore", "ignore", "pipe"] });
    const stderr: Buffer[] = [];
    let settled = false;
    const done = (err?: unknown) => {
      if (settled) return;
      settled = true;
      cancelTimeout();
      if (err) reject(err);
      else resolve();
    };
    const cancelTimeout = timeoutMs > 0
      ? startDeadline(timeoutMs, () => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        done(new Error(`swiftc timed out after ${timeoutMs}ms`));
      })
      : () => {};
    child.stderr.on("data", (c: Buffer) => stderr.push(c));
    child.on("error", (err) => done(err));
    child.once("close", (code) => {
      if (code === 0) done();
      else done(new Error(`swiftc failed (code ${code}): ${Buffer.concat(stderr).toString("utf8").slice(0, 400)}`));
    });
  });
}

/**
 * Persistent warm native macOS helper daemon speaking NDJSON over stdin/stdout.
 * Eliminates per-action fork/exec of 51 MB CLI binaries, `screencapture`, `sips`, and `pbcopy`/`pbpaste`.
 */
export class NativeMacHelper {
  private readonly opts: NativeHelperOptions;
  private child?: ChildProcessWithoutNullStreams;
  private starting?: Promise<NativeHelperCapabilities | undefined>;
  private caps?: NativeHelperCapabilities;
  private permanentlyUnavailable = false;
  private retryAfter = 0;
  private disposed = false;
  private nextId = 1;
  private stdoutChunks: Buffer[] = [];
  private stdoutBytes = 0;
  private readonly pending = new Map<number, PendingReq>();

  constructor(opts: NativeHelperOptions = {}) {
    this.opts = opts;
  }

  get capabilities(): NativeHelperCapabilities | undefined {
    return this.caps;
  }

  get isAvailable(): boolean {
    return !this.disposed && !this.permanentlyUnavailable && process.platform === "darwin";
  }

  /** True when the persistent helper is already compiled, running, and pinged (zero blocking). */
  get isReady(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.caps);
  }

  /** Trigger non-blocking background compile + startup without ever stalling a caller. */
  kickStart(): void {
    if (!this.isAvailable || this.isReady || this.starting || Date.now() < this.retryAfter) return;
    void this.ensureStarted().catch(() => undefined);
  }

  private async resolveBinary(): Promise<string> {
    if (this.opts.binaryPath) return this.opts.binaryPath;
    const baseDir = this.opts.cacheDir || path.join(os.homedir(), ".cache", "ooda-macos");
    let cacheDir = baseDir;
    try {
      await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    } catch {
      cacheDir = path.join(os.tmpdir(), `ooda-macos-cache-${process.getuid?.() ?? 0}`);
      await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    }
    const binPath = path.join(cacheDir, `ooda-macos-helper-${SOURCE_HASH}`);
    if (await isSafeOwnedExecutable(binPath)) return binPath;

    const swiftcPath = await findSwiftcWithoutPrompt(this.opts.compileTimeoutMs ?? 60_000);
    if (!swiftcPath) {
      throw new Error("Xcode Command Line Tools swiftc not installed");
    }

    const tag = `${process.pid}-${randomUUID().slice(0, 8)}`;
    const tmpSrc = path.join(cacheDir, `helper-${tag}.swift`);
    const tmpBin = path.join(cacheDir, `helper-${tag}.bin`);
    try {
      await writeFile(tmpSrc, NATIVE_HELPER_SWIFT_SOURCE, { mode: 0o600 });
      await runSwiftc(swiftcPath, tmpSrc, tmpBin, this.opts.compileTimeoutMs ?? 60_000);
      await chmod(tmpBin, 0o700);
      await rename(tmpBin, binPath);
      return binPath;
    } finally {
      await rm(tmpSrc, { force: true }).catch(() => undefined);
      await rm(tmpBin, { force: true }).catch(() => undefined);
    }
  }

  /** Ensure the persistent helper process is compiled, running, and pinged. Returns undefined if unavailable. */
  async ensureStarted(signal?: AbortSignal): Promise<NativeHelperCapabilities | undefined> {
    if (!this.isAvailable) return undefined;
    if (this.isReady) return this.caps;
    if (Date.now() < this.retryAfter) return undefined;
    signal?.throwIfAborted();
    if (!this.starting) {
      this.starting = this.startInternal().finally(() => {
        this.starting = undefined;
      });
    }
    const result = await this.starting;
    signal?.throwIfAborted();
    return result;
  }

  private async startInternal(): Promise<NativeHelperCapabilities | undefined> {
    let binPath: string;
    try {
      binPath = await this.resolveBinary();
    } catch {
      this.permanentlyUnavailable = true;
      return undefined;
    }
    try {
      if (this.disposed) return undefined;
      // Ignore stderr so AppKit/ScreenCaptureKit warnings can never fill an unread pipe buffer and deadlock the helper.
      const proc = spawn(binPath, [], { stdio: ["pipe", "pipe", "ignore"] }) as unknown as ChildProcessWithoutNullStreams;
      this.child = proc;
      this.stdoutChunks = [];
      this.stdoutBytes = 0;

      // Scan raw Buffer chunks for 0x0a (UTF-8 safe: never appears inside multi-byte sequences)
      // to avoid O(N^2) V8 ConsString flattening on multi-MB base64 screenshot lines.
      proc.stdout.on("data", (chunk: Buffer) => {
        if (this.child !== proc) return;
        let off = 0;
        let nl = chunk.indexOf(0x0a, off);
        while (nl !== -1) {
          const part = chunk.subarray(off, nl);
          let line: string;
          if (this.stdoutChunks.length) {
            this.stdoutChunks.push(part);
            line = Buffer.concat(this.stdoutChunks, this.stdoutBytes + part.length).toString("utf8").trim();
            this.stdoutChunks = [];
            this.stdoutBytes = 0;
          } else {
            line = part.toString("utf8").trim();
          }
          if (line) this.handleLine(line);
          off = nl + 1;
          nl = chunk.indexOf(0x0a, off);
        }
        if (off < chunk.length) {
          const rest = chunk.subarray(off);
          this.stdoutChunks.push(rest);
          this.stdoutBytes += rest.length;
        }
      });

      proc.on("error", (err) => {
        if (this.child !== proc) return;
        this.child = undefined;
        this.caps = undefined;
        this.stdoutChunks = [];
        this.stdoutBytes = 0;
        this.failAll(new PeekabooError(`Native macOS helper error: ${errorMessage(err)}`, { code: "NATIVE_HELPER_ERROR", retrySafe: false }));
      });

      proc.once("close", (code, sig) => {
        if (this.child !== proc) return;
        this.child = undefined;
        this.caps = undefined;
        this.stdoutChunks = [];
        this.stdoutBytes = 0;
        this.failAll(new PeekabooError(`Native macOS helper exited (${code ?? sig ?? "closed"})`, { code: "NATIVE_HELPER_EXITED", retrySafe: false }));
      });

      // Keep Node event loop free to exit when idle.
      proc.unref();
      for (const s of [proc.stdout, proc.stdin]) {
        const u = s as unknown as { unref?: () => void };
        u.unref?.();
      }

      const raw = await this.sendRaw(proc, "ping", {}, 5_000);
      const rec = isRecord(raw) ? raw : {};
      const caps: NativeHelperCapabilities = {
        screenRecording: bool(rec.screenRecording) === true,
        accessibility: bool(rec.accessibility) === true,
        postEvent: bool(rec.postEvent) === true,
        pid: num(rec.pid) ?? proc.pid ?? 0,
      };
      this.caps = caps;
      this.retryAfter = 0;
      return caps;
    } catch {
      this.retryAfter = Date.now() + 30_000;
      this.killChild();
      return undefined;
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { return; }
    if (!isRecord(parsed)) return;
    const id = num(parsed.id);
    if (id === undefined) return;
    const req = this.pending.get(id);
    if (!req) return;
    this.pending.delete(id);
    req.cleanup();
    if (parsed.ok === true) {
      req.resolve(parsed.data);
    } else {
      const msg = str(parsed.error) ?? "Native macOS helper request failed";
      const code = str(parsed.code) ?? "NATIVE_ERROR";
      const preDispatch = code === "INVALID_PARAMS"
        || code === "UNSUPPORTED_KEY"
        || code === "EVENT_SOURCE_ERROR"
        || code === "NO_SCREEN_RECORDING"
        || code === "NO_ACCESSIBILITY"
        || code === "MULTI_DISPLAY_SPAN"
        || code === "APP_NOT_FOUND"
        || code === "APP_BUNDLE_NOT_FOUND"
        || code === "WINDOW_NOT_FOUND"
        || code === "NO_WINDOW"
        || code === "ELEMENT_NOT_FOUND"
        || code === "AX_ACTION_UNSUPPORTED"
        || code === "AX_VALUE_NOT_SETTABLE"
        || code === "MENU_ITEM_NOT_FOUND"
        || code === "FILE_DIALOG_NOT_FOUND"
        || code === "FILE_DIALOG_DIR_NOT_FOUND"
        || code === "UNKNOWN_OP";
      req.reject(new PeekabooError(msg, {
        code,
        retrySafe: preDispatch,
        ...(preDispatch ? { mutationDispatched: false } : code === "PARTIAL_BATCH_ERROR" ? { mutationDispatched: true } : {}),
      }));
    }
  }

  private failAll(err: unknown): void {
    for (const [, req] of this.pending) {
      req.cleanup();
      req.reject(err);
    }
    this.pending.clear();
  }

  private killChild(reason?: unknown): void {
    const proc = this.child;
    this.child = undefined;
    this.caps = undefined;
    if (reason !== undefined) {
      this.failAll(reason);
    }
    if (!proc) return;
    try { proc.stdin.end(); } catch { /* ignore */ }
    if (proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
  }

  private sendRaw(
    proc: ChildProcessWithoutNullStreams,
    op: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    signal?.throwIfAborted();
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return Promise.reject(new PeekabooError("Native macOS helper is not running", { code: "NATIVE_HELPER_EXITED", retrySafe: false }));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(signal?.reason ?? new Error("Aborted"));
      };
      const cancelTimer = timeoutMs > 0
        ? startDeadline(timeoutMs, () => {
          if (!this.pending.delete(id)) return;
          cleanup();
          const err = new PeekabooError(`Native macOS helper ${op} timed out after ${timeoutMs}ms`, { code: "TIMEOUT", retrySafe: false });
          // A hung helper blocks subsequent serialized stdin requests; recycle and fail all queued requests cleanly.
          if (this.child === proc) {
            this.killChild(new PeekabooError("Native macOS helper recycled after an earlier request timed out", { code: "NATIVE_HELPER_RECYCLED", retrySafe: false }));
          }
          reject(err);
        })
        : () => {};

      // Ref child while an RPC is active so Node doesn't exit mid-call.
      proc.ref();
      const cleanup = () => {
        cancelTimer();
        signal?.removeEventListener("abort", onAbort);
        if (this.pending.size === 0 && this.child === proc) {
          proc.unref();
        }
      };

      this.pending.set(id, { resolve, reject, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });

      const payload = `${JSON.stringify({ id, op, params })}\n`;
      proc.stdin.write(payload, "utf8", (err) => {
        if (err && this.pending.delete(id)) {
          cleanup();
          reject(new PeekabooError(`Native macOS helper write failed: ${errorMessage(err)}`, { code: "NATIVE_WRITE_ERROR", retrySafe: true, mutationDispatched: false }));
        }
      });
    });
  }

  /** Call an operation on the persistent helper daemon. */
  async call(op: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    const caps = await this.ensureStarted(signal);
    if (!caps || !this.child) {
      throw new PeekabooError("Native macOS helper is unavailable", { code: "NATIVE_UNAVAILABLE", retrySafe: true, mutationDispatched: false });
    }
    return this.sendRaw(this.child, op, params, this.opts.timeoutMs ?? 15_000, signal);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.killChild(new PeekabooError("Native macOS helper disposed", { code: "NATIVE_DISPOSED", retrySafe: false }));
  }
}
