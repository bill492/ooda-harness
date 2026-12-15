import { createHash } from "node:crypto";
import { vncActive, type MacosConfig, type MacosLiveConfig } from "./config.ts";
import { startDeadline } from "./deadline.ts";
import { isProtectedOwner, probeFrontmostState, type FrontmostInfo } from "./desktop.ts";
import { effectiveCaptureMode, type CaptureFrame, type CapturedScreen, type CaptureOptions, type FrameStore, type MacDriver, type Transport } from "./driver.ts";
import { explicitVia, viaOpt } from "./shared.ts";

export interface LiveFrameEvent {
  captured: CapturedScreen;
  protectedAuth: boolean;
  changed: boolean;
  seq: number;
}

export interface AdaptivePumpStats {
  framesCaptured: number;
  framesSent: number;
  framesSkippedDuplicate: number;
  frameLimitReached: boolean;
}

export interface AdaptiveFramePumpOptions {
  driver: MacDriver;
  config: MacosConfig;
  liveConfig: MacosLiveConfig;
  /** Private FrameStore owned by this live run (never evicts outer session frames, only records sent frames). */
  frames: FrameStore;
  captureOpts: Omit<CaptureOptions, "output" | "observedFrontmost">;
  signal: AbortSignal;
  /** Called whenever a new (or forced) frame is ready to send to the live VLM. */
  onFrame: (ev: LiveFrameEvent) => Promise<void> | void;
  /** Optional non-fatal error observer for background polling failures. */
  onError?: (err: unknown) => void;
  /** Optional hook when maxFramesSent is reached during streaming. */
  onFrameLimit?: () => void;
}

function digestBytes(bytes: Buffer): string {
  return createHash("sha1").update(bytes).digest("hex");
}

/**
 * Change-gated adaptive-FPS frame pump ("OODA Skydive Mode"):
 * - Strictly serializes all captures (`while (this.inFlight)`).
 * - Deduplicates identical frames via SHA-1 so idle screens burn ZERO VLM tokens and never advance `frames.latest()`.
 * - Supports immediate post-action burst captures (`captureNow({ force })`) and cap-bypassing final captures (`bypassCap`).
 * - Smoothly backs off from `activeIntervalMs` to `idleIntervalMs` after `idleAfterMs` of unchanged pixels.
 * - Automatically routes through Path A Screen Sharing (VNC) if a protected auth prompt appears.
 */
export class AdaptiveFramePump {
  private readonly opts: AdaptiveFramePumpOptions;
  private running = false;
  private stopped = false;
  private timerCancel: (() => void) | undefined;
  private inFlight: Promise<LiveFrameEvent | undefined> | undefined;
  private lastDigest: string | undefined;
  private lastChangeAt = 0;
  private lastCaptured: CapturedScreen | undefined;
  private lastProtectedAuth = false;
  private framesCaptured = 0;
  private framesSent = 0;
  private framesSkippedDuplicate = 0;
  private frameLimitReached = false;
  private seq = 0;

  constructor(opts: AdaptiveFramePumpOptions) {
    this.opts = opts;
    this.lastChangeAt = Date.now();
  }

  get latestFrame(): CaptureFrame | undefined {
    return this.lastCaptured?.frame;
  }

  get latestScreen(): CapturedScreen | undefined {
    return this.lastCaptured;
  }

  get latestProtectedAuth(): boolean {
    return this.lastProtectedAuth;
  }

  stats(): AdaptivePumpStats {
    return {
      framesCaptured: this.framesCaptured,
      framesSent: this.framesSent,
      framesSkippedDuplicate: this.framesSkippedDuplicate,
      frameLimitReached: this.frameLimitReached,
    };
  }

  /** Capture once right now; deduplicates unless `force` is true or pixels changed. */
  async captureNow(options: {
    force?: boolean;
    bypassCap?: boolean;
    captureOpts?: Omit<CaptureOptions, "output" | "observedFrontmost">;
  } = {}): Promise<LiveFrameEvent | undefined> {
    const bypassCap = options.bypassCap === true;
    if ((this.stopped && !bypassCap) || this.opts.signal.aborted) return undefined;

    // Strictly serialize concurrent callers (background tick, keepalive, post-action burst).
    while (this.inFlight) {
      await this.inFlight.catch(() => undefined);
      if ((this.stopped && !bypassCap) || this.opts.signal.aborted) return undefined;
    }

    const maxFrames = this.opts.liveConfig.maxFramesSent;
    if (!bypassCap && maxFrames > 0 && this.framesSent >= maxFrames) {
      this.triggerFrameLimit();
      return undefined;
    }

    const run = this.captureOnce(options.force === true, bypassCap, options.captureOpts ?? this.opts.captureOpts);
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = undefined;
    }
  }

  /** Start background adaptive polling (no-op if activeIntervalMs === 0). */
  startBackground(): void {
    if (this.running || this.stopped || this.opts.liveConfig.activeIntervalMs <= 0) return;
    this.running = true;
    this.scheduleNext();
  }

  /** Temporarily pause scheduled background ticks while an action burst is executing (avoids fighting post-action captures). */
  pauseBackground(): void {
    this.running = false;
    this.timerCancel?.();
    this.timerCancel = undefined;
  }

  /** Resume background adaptive polling after an action burst finishes. */
  resumeBackground(): void {
    if (this.stopped || this.frameLimitReached || this.opts.signal.aborted) return;
    this.startBackground();
  }

  /** Stop background polling and wait for any in-flight capture to settle cleanly. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
    this.timerCancel?.();
    this.timerCancel = undefined;
    while (this.inFlight) {
      await this.inFlight.catch(() => undefined);
    }
  }

  private triggerFrameLimit(): void {
    if (this.frameLimitReached) return;
    this.frameLimitReached = true;
    this.running = false;
    this.timerCancel?.();
    this.timerCancel = undefined;
    this.opts.onFrameLimit?.();
  }

  private scheduleNext(): void {
    if (!this.running || this.stopped || this.opts.signal.aborted) return;
    const maxFrames = this.opts.liveConfig.maxFramesSent;
    if (maxFrames > 0 && this.framesSent >= maxFrames) {
      this.triggerFrameLimit();
      return;
    }
    const { activeIntervalMs, idleIntervalMs, idleAfterMs } = this.opts.liveConfig;
    const isIdle = Date.now() - this.lastChangeAt >= idleAfterMs;
    const delayMs = isIdle ? idleIntervalMs : activeIntervalMs;
    if (delayMs <= 0) {
      this.running = false;
      return;
    }
    this.timerCancel?.();
    this.timerCancel = startDeadline(delayMs, () => {
      this.timerCancel = undefined;
      if (!this.running || this.stopped || this.opts.signal.aborted) return;
      void this.captureNow({ force: false })
        .catch((err: unknown) => {
          if (!this.stopped && !this.opts.signal.aborted) this.opts.onError?.(err);
        })
        .finally(() => {
          if (this.running && !this.stopped && !this.opts.signal.aborted) this.scheduleNext();
        });
    });
  }

  private async resolveVia(
    captureOpts: Omit<CaptureOptions, "output" | "observedFrontmost">,
  ): Promise<{ via?: Transport; protectedAuth: boolean; observedFrontmost?: FrontmostInfo | null }> {
    const explicit = explicitVia(captureOpts.via);
    if (explicit) return { via: explicit, protectedAuth: false };
    if (!vncActive(this.opts.config)) return { protectedAuth: false };
    if (this.opts.config.vnc.mode === "always") return { via: "vnc", protectedAuth: false };
    if (captureOpts.app && isProtectedOwner(this.opts.config.protectedAuthApps, captureOpts.app)) {
      return { via: "vnc", protectedAuth: true };
    }
    const front = await probeFrontmostState(this.opts.driver, this.opts.config, this.opts.signal);
    return front?.protectedAuth
      ? { via: "vnc", protectedAuth: true }
      : { protectedAuth: false, observedFrontmost: front };
  }

  private async rawCapture(
    captureOpts: Omit<CaptureOptions, "output" | "observedFrontmost">,
    via: Transport | undefined,
    observedFrontmost: FrontmostInfo | null | undefined,
  ): Promise<CapturedScreen> {
    try {
      return await this.opts.driver.captureFrame({
        ...captureOpts,
        ...(observedFrontmost !== undefined ? { observedFrontmost } : {}),
        ...viaOpt(via),
      }, this.opts.signal);
    } catch (err) {
      if (this.opts.signal.aborted) throw err;
      const effMode = effectiveCaptureMode(captureOpts, this.opts.config);
      if (effMode === "frontmost" && !captureOpts.app && captureOpts.windowId === undefined && captureOpts.pid === undefined) {
        return this.opts.driver.captureFrame({ mode: "screen", ...viaOpt(via) }, this.opts.signal);
      }
      throw err;
    }
  }

  private async captureOnce(
    force: boolean,
    bypassCap: boolean,
    captureOpts: Omit<CaptureOptions, "output" | "observedFrontmost">,
  ): Promise<LiveFrameEvent | undefined> {
    const { via, protectedAuth, observedFrontmost } = await this.resolveVia(captureOpts);
    const raw = await this.rawCapture(captureOpts, via, observedFrontmost);
    this.framesCaptured += 1;

    const digest = digestBytes(raw.bytes);
    const changed = digest !== this.lastDigest;
    if (changed) {
      this.lastDigest = digest;
      this.lastChangeAt = Date.now();
    } else if (!force && !bypassCap) {
      this.framesSkippedDuplicate += 1;
      return undefined;
    }

    // Only record frames that are actually delivered into the live FrameStore so `latest()` never moves ahead on skipped duplicates.
    const recordedFrame = this.opts.frames.record(raw.frame);
    const captured: CapturedScreen = { ...raw, frame: recordedFrame };
    const isProtected = protectedAuth || isProtectedOwner(this.opts.config.protectedAuthApps, recordedFrame.app, recordedFrame.bundleId);
    this.lastCaptured = captured;
    this.lastProtectedAuth = isProtected;

    const ev: LiveFrameEvent = {
      captured,
      protectedAuth: isProtected,
      changed,
      seq: ++this.seq,
    };

    if (!bypassCap) {
      this.framesSent += 1;
      await this.opts.onFrame(ev);
      const maxFrames = this.opts.liveConfig.maxFramesSent;
      if (maxFrames > 0 && this.framesSent >= maxFrames) {
        this.triggerFrameLimit();
      }
    }
    return ev;
  }
}
