import { isRecord } from "@unblocklabs/ooda-sdk";
import { nonNegInt as nonNegIntOf, posInt as posIntOf, str } from "./values.ts";

type RemoteMode = "auto" | "local" | "bridge";
type CaptureEngine = "cg" | "sckit" | "auto";
export type ScreenshotFormat = "jpg" | "png";
type ToolMode = "exec" | "tools" | "both";

interface FileDialogDelaysMs {
  open: number;
  afterPaste: number;
  beforeSubmit: number;
  afterSubmit: number;
}

export type VncMode = "fallback" | "always" | "off";
export type VncAuth = "auto" | "ard" | "vnc";
export type LiveProvider = "auto" | "gemini-live" | "openai-responses";
export type LivePilotMode = "code" | "visual";
export type LiveThinkingLevel = "minimal" | "low" | "medium" | "high";

/** Opt-in Track 3 continuous-video / mini code-mode harness ("OODA Skydive Mode"). */
export interface MacosLiveConfig {
  /** Default false (opt-in). When enabled, registers the `macos_live` tool. */
  enabled: boolean;
  /** "auto" picks gemini-live when GEMINI_API_KEY is available, else openai-responses when CODEX_LB_API_KEY/OPENAI_API_KEY is available. */
  provider: LiveProvider;
  /** Pilot execution mode for openai-responses: "code" (default: ultra-lean JS code-mode mini harness) or "visual" (per-action GUI loop). */
  pilotMode: LivePilotMode;
  /** Model override. Defaults to "gemini-4-live" for gemini-live, "gpt-6.1-terra" for openai-responses. */
  model?: string;
  /** Endpoint override (ws/wss URL for gemini-live; HTTP base URL for openai-responses). */
  baseUrl?: string;
  /** Literal API key (prefer apiKeyEnv). */
  apiKey?: string;
  /** Environment variable holding the API key. Defaults per provider. */
  apiKeyEnv?: string;
  /** Reasoning effort / thinking level: "minimal" | "low" | "medium" | "high". Default "minimal" (gemini-live) / "low" (openai-responses). */
  thinkingLevel: LiveThinkingLevel;
  /** Max wall-clock duration for one live pilot run in ms. Default 120000. 0 = unlimited. */
  maxDurationMs: number;
  /** Max tool actions in one live pilot run. Default 0 = unlimited. */
  maxActions: number;
  /** Max video/image frames sent to the VLM per live run. Default 0 = unlimited. */
  maxFramesSent: number;
  /** Active background frame interval (ms) while pixels are changing in continuous-stream mode. Default 450. 0 = action-burst only. */
  activeIntervalMs: number;
  /** Idle background frame interval (ms) after pixels stabilize. Default 1500. 0 = pause polling while idle. */
  idleIntervalMs: number;
  /** Delay after a mutating action before capturing a confirmation frame (ms). Default 60. 0 = immediate. */
  postActionFrameDelayMs: number;
  /** Time without pixel changes before backing off to idleIntervalMs (ms). Default 2000. */
  idleAfterMs: number;
  /** Max prior screenshots kept as images in openai-responses sliding history (compacted with 2x hysteresis for prompt-cache hits). Default 6. 0 = keep all. */
  maxContextImages: number;
  /** Include compact actionable AX elements on the initial observation (default true). */
  includeInitialUi: boolean;
  /** Keepalive cadence (ms) before Gemini Live's 120s inactivity timeout. Default 60000. 0 = off. */
  keepaliveMs: number;
  /** Crop post-action screenshots to the padded dirty ROI (<30% area) in visual mode to save vision tokens (default true). */
  dirtyRoi: boolean;
}
/**
 * Modifier keysym convention. "apple" (default) matches Apple's built-in Screen Sharing server (screensharingd),
 * where XK_Alt_L (0xffe9) is Command and XK_Meta_L (0xffe7) is Option. "x11" uses the standard X11 convention
 * (Meta_L = Command/Super, Alt_L = Option/Alt) for third-party VNC servers.
 */
export type VncKeyMapping = "apple" | "x11";

/** Opt-in authenticated localhost Apple Screen Sharing (RFB 3.8) transport. */
export interface MacosVncConfig {
  /** Default false (opt-in). */
  enabled: boolean;
  /** Default "fallback" when enabled, else "off". "always" routes every capture/input through Screen Sharing. */
  mode: VncMode;
  /** Default "127.0.0.1". Non-loopback hosts are refused unless allowRemoteHost is true. */
  host: string;
  /** Default false. */
  allowRemoteHost: boolean;
  /** Default 5900. */
  port: number;
  /** Explicit username; falls back to process.env[usernameEnv], then os.userInfo().username. */
  username?: string;
  /** Default "MACOS_VNC_USERNAME". */
  usernameEnv: string;
  /** Optional literal password (prefer passwordEnv / passwordFile). Precedence: password > passwordFile > passwordEnv. */
  password?: string;
  /** Default "MACOS_VNC_PASSWORD". */
  passwordEnv: string;
  /** Optional owner-only (0600) regular file containing the password. Symlinks and group/world-accessible files are refused. */
  passwordFile?: string;
  /** Default "auto": Apple ARD (type 30) when username+password are available, else standard VNC (type 2). */
  auth: VncAuth;
  /** Per-operation timeout (connect + handshake + capture/input) in ms. Default 15000. 0 = unlimited. */
  timeoutMs: number;
  /** Close the idle Screen Sharing connection after this many ms. Default 30000. 0 = keep open until service stop. */
  idleDisconnectMs: number;
  /**
   * Default true: paste() over VNC types text via KeyEvent instead of clipboard Cmd+V (works in secure/password fields).
   * Only applies while a protected auth prompt is active or when via:'vnc' is explicitly requested; ordinary pastes
   * (e.g. in mode "always") keep the atomic clipboard Cmd+V path.
   */
  pasteViaType: boolean;
  /** Default "apple" (Apple screensharingd: Alt_L = Command, Meta_L = Option). "x11" for standard X11 VNC servers. */
  keyMapping: VncKeyMapping;
}

export interface MacosConfig {
  peekabooPath: string;
  /** Use the persistent warm Swift native macOS helper daemon (ScreenCaptureKit + CGEventPost + AXUIElement) when local TCC grants exist. Defaults to true when using the default peekaboo binary. */
  nativeHelper: boolean;
  /** Optional cache directory for the compiled native macOS helper binary. */
  nativeHelperCacheDir?: string;
  remoteMode: RemoteMode;
  captureEngine: CaptureEngine;
  screenshotFormat: ScreenshotFormat;
  /** Which tools to register: 'exec' (macos_desktop + macos_exec), 'tools' (5 structured tools), or 'both'. */
  toolMode: ToolMode;
  /** Default capture mode when omitted: 'frontmost' or 'screen'. */
  defaultCaptureMode: "frontmost" | "screen";
  /** Max pixel width/height sent to the model. 0 = original resolution. Defaults to 1440 (below Pi's 2000px auto-resize). */
  screenshotMaxDim: number;
  /** Composite the live macOS pointer cursor into WindowServer screenshots (`screencapture -C`). Default true. */
  includeCursor: boolean;
  /** Delay between consecutive clicks inside `clickBatch()` (ms). 0 = no artificial pause. */
  clickQuietPeriodMs: number;
  /** When macOS Secure Keyboard Entry (`CGSSessionSecureInputPID`) is held by the frontmost app, escalate to protectedAuth/VNC. Default false (opt-in; secureInput is always reported). */
  secureInputEnablesVnc: boolean;
  /** Delay after mutating actions before taking the post-action screenshot. 0 = immediate. */
  postActionSettleMs: number;
  /** Delay after Cmd+V paste before continuing/restoring clipboard. 0 = immediate. */
  pasteSettleMs: number;
  /** Best-effort text clipboard restore after pasteText (default false to avoid clobbering rich/image clipboards). */
  restoreClipboard: boolean;
  /** Configurable delays for deterministic Cmd+Shift+G Save/Open file dialog sequence (ms; 0 = skip). */
  fileDialogDelaysMs: FileDialogDelaysMs;
  /** Per-command subprocess timeout in ms (Peekaboo, screencapture, sips, pbcopy/pbpaste, ps). 0 = unlimited. */
  commandTimeoutMs: number;
  /** Timeout for a single macos_exec script run in ms. 0 = unlimited. */
  execTimeoutMs: number;
  /** Max time waiting for the internal desktop lease in ms. 0 = wait indefinitely. */
  leaseTimeoutMs: number;
  /** SIGTERM -> SIGKILL grace period in ms for timed-out/aborted subprocesses. 0 = immediate SIGKILL. */
  killGraceMs: number;
  /** After cancellation, force-kill and close output pipes at this deadline. Always wait for child exit. 0 = wait for pipes to drain. */
  drainTimeoutMs: number;
  /** Default timeout for waitFor() in macos_exec (ms). 0 = unlimited. */
  waitForTimeoutMs: number;
  /** Default poll interval for waitFor() in macos_exec (ms). */
  waitForPollMs: number;
  /** Minimum poll interval floor for waitFor() in macos_exec (ms). 0 = no floor. */
  waitForMinPollMs: number;
  /** Default scroll wheel ticks when amount is omitted. */
  defaultScrollAmount: number;
  /** Combined stdout/stderr limit for subprocesses. 0 = unlimited. */
  maxOutputBytes: number;
  /** Optional override for auxiliary subprocesses (pbpaste/ps/screencapture/sips). 0 = unlimited. */
  maxBufferBytes: number;
  /** util.inspect depth in macos_exec logs/returns. 0 = unlimited (null). */
  inspectDepth: number;
  /** util.inspect maxStringLength in macos_exec logs/returns. 0 = unlimited (null). */
  inspectMaxStringLength: number;
  /** util.inspect maxArrayLength in macos_exec logs/returns. 0 = unlimited (null). */
  inspectMaxArrayLength: number;
  /** util.inspect breakLength in macos_exec logs/returns. 0 = Infinity (no soft wrap). */
  inspectBreakLength: number;
  /** Max recent capture frames kept per session for frameId coordinate resolution. 0 = unlimited. */
  maxFrames: number;
  /** Default element cap for macos_read_ui / readUi(). 0 = unlimited. */
  maxUiElements: number;
  /** Max images attached to a single macos_exec result. 0 = unlimited. */
  maxExecImages: number;
  /** Crop capture to padded dirty region when 64x36 luma-grid change is below dirtyRoiMaxRatio (default false; per-call dirtyRoi overrides). */
  dirtyRoiCrop: boolean;
  /** Max changed-area ratio (0..1) eligible for dirty ROI cropping. Default 0.30. */
  dirtyRoiMaxRatio: number;
  /** Default max numbered Set-of-Mark badges when som: true. 0 = unlimited. Default 48. */
  somMaxBadges: number;
  /** Opt-in: exclude deniedApps/protectedAuthApps background windows from ScreenCaptureKit captures via SCContentFilter (default false so autonomous agents can still see/handle auth prompts on their own Mac Mini). */
  excludeSensitiveWindows: boolean;
  /** Track held modifiers/buttons in native helper and release on exit/SIGTERM/SIGINT (default true). */
  inputLedger: boolean;
  allowedApps: string[];
  deniedApps: string[];
  protectedAuthApps: string[];
  /** Opt-in authenticated localhost Screen Sharing (RFB 3.8) transport. */
  vnc: MacosVncConfig;
  /** Opt-in Track 3 live continuous-video / streaming desktop pilot ("OODA Skydive Mode"). */
  live: MacosLiveConfig;
}

const DEFAULT_PROTECTED_AUTH_APPS = [
  "SecurityAgent",
  "com.apple.SecurityAgent",
  "CoreServicesUIAgent",
  "com.apple.CoreServicesUIAgent",
  "AuthorizationHost",
  "com.apple.AuthorizationHost",
  "com.apple.LocalAuthentication.UI",
  "UniversalAccessAuthWarn",
  "com.apple.UniversalAccessAuthWarn",
];

/** Parse a non-negative integer clamped to MAX_SAFE_INTEGER. Positive fractions < 1 are rejected instead of truncating to 0 (unlimited). */
function nonNegInt(value: unknown, fallback: number): number {
  const n = nonNegIntOf(value);
  return n === undefined ? fallback : Math.min(n, Number.MAX_SAFE_INTEGER);
}

function posInt(value: unknown, fallback: number): number {
  return Math.min(posIntOf(value) ?? fallback, Number.MAX_SAFE_INTEGER);
}

function strList(value: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((s) => s.trim());
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? value as T : fallback;
}

function trimmedOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

export function resolveVncConfig(raw: unknown): MacosVncConfig {
  const cfg = isRecord(raw) ? raw : {};
  const enabled = cfg.enabled === true;
  const mode: VncMode = enabled ? oneOf(cfg.mode, ["always", "off", "fallback"], "fallback") : "off";
  const host = trimmedOr(cfg.host, "127.0.0.1");
  const rawPort = nonNegInt(cfg.port, 5900);
  const port = rawPort >= 1 && rawPort <= 65_535 ? rawPort : 5900;
  const username = trimmedOr(cfg.username, "") || undefined;
  const password = str(cfg.password);
  const passwordFile = trimmedOr(cfg.passwordFile, "") || undefined;
  return {
    enabled,
    mode,
    host,
    allowRemoteHost: cfg.allowRemoteHost === true,
    port,
    ...(username ? { username } : {}),
    usernameEnv: trimmedOr(cfg.usernameEnv, "MACOS_VNC_USERNAME"),
    ...(password ? { password } : {}),
    passwordEnv: trimmedOr(cfg.passwordEnv, "MACOS_VNC_PASSWORD"),
    ...(passwordFile ? { passwordFile } : {}),
    auth: oneOf(cfg.auth, ["ard", "vnc", "auto"], "auto"),
    timeoutMs: nonNegInt(cfg.timeoutMs, 15_000),
    idleDisconnectMs: nonNegInt(cfg.idleDisconnectMs, 30_000),
    pasteViaType: cfg.pasteViaType !== false,
    keyMapping: oneOf(cfg.keyMapping, ["apple", "x11"], "apple"),
  };
}

export function resolveLiveConfig(raw: unknown): MacosLiveConfig {
  const cfg = isRecord(raw) ? raw : {};
  const enabled = cfg.enabled === true;
  const provider = oneOf<LiveProvider>(cfg.provider, ["auto", "gemini-live", "openai-responses"], "auto");
  const pilotMode = oneOf<LivePilotMode>(cfg.pilotMode, ["code", "visual"], "code");
  const model = trimmedOr(cfg.model, "") || undefined;
  const baseUrl = trimmedOr(cfg.baseUrl, "") || undefined;
  const apiKey = str(cfg.apiKey);
  const apiKeyEnv = trimmedOr(cfg.apiKeyEnv, "") || undefined;
  const thinkingLevel = oneOf<LiveThinkingLevel>(cfg.thinkingLevel, ["minimal", "low", "medium", "high"], "minimal");
  return {
    enabled,
    provider,
    pilotMode,
    ...(model ? { model } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    thinkingLevel,
    maxDurationMs: nonNegInt(cfg.maxDurationMs, 120_000),
    maxActions: nonNegInt(cfg.maxActions, 0),
    maxFramesSent: nonNegInt(cfg.maxFramesSent, 0),
    activeIntervalMs: nonNegInt(cfg.activeIntervalMs, 450),
    idleIntervalMs: nonNegInt(cfg.idleIntervalMs, 1_500),
    postActionFrameDelayMs: nonNegInt(cfg.postActionFrameDelayMs, 60),
    idleAfterMs: nonNegInt(cfg.idleAfterMs, 2_000),
    maxContextImages: nonNegInt(cfg.maxContextImages, 6),
    includeInitialUi: cfg.includeInitialUi !== false,
    keepaliveMs: nonNegInt(cfg.keepaliveMs, 60_000),
    dirtyRoi: cfg.dirtyRoi !== false,
  };
}

/** True when the operator explicitly enabled the Screen Sharing transport. */
export function vncActive(config: Pick<MacosConfig, "vnc">): boolean {
  return config.vnc.enabled && config.vnc.mode !== "off";
}

export function resolveMacosConfig(raw: unknown): MacosConfig {
  const cfg = isRecord(raw) ? raw : {};
  const peekabooPath = trimmedOr(cfg.peekabooPath, "peekaboo");
  const remoteMode = oneOf<RemoteMode>(cfg.remoteMode, ["local", "bridge", "auto"], "auto");
  const captureEngine = oneOf<CaptureEngine>(cfg.captureEngine, ["cg", "sckit", "auto"], "cg");
  const screenshotFormat = oneOf<ScreenshotFormat>(cfg.screenshotFormat, ["png", "jpg"], "jpg");
  const toolMode = oneOf<ToolMode>(cfg.toolMode, ["exec", "tools", "both"], "exec");
  const defaultCaptureMode = oneOf(cfg.defaultCaptureMode, ["screen", "frontmost"], "frontmost");
  const maxOutputBytes = nonNegInt(cfg.maxOutputBytes, 16 * 1024 * 1024);

  const rawDialogDelays = isRecord(cfg.fileDialogDelaysMs) ? cfg.fileDialogDelaysMs : undefined;
  const fileDialogDelaysMs: FileDialogDelaysMs = {
    open: nonNegInt(rawDialogDelays?.open, 350),
    afterPaste: nonNegInt(rawDialogDelays?.afterPaste, 200),
    beforeSubmit: nonNegInt(rawDialogDelays?.beforeSubmit, 450),
    afterSubmit: nonNegInt(rawDialogDelays?.afterSubmit, 300),
  };

  const nativeHelper = cfg.nativeHelper !== undefined ? cfg.nativeHelper === true : peekabooPath === "peekaboo";
  const nativeHelperCacheDir = trimmedOr(cfg.nativeHelperCacheDir, "") || undefined;

  return {
    peekabooPath,
    nativeHelper,
    ...(nativeHelperCacheDir ? { nativeHelperCacheDir } : {}),
    remoteMode,
    captureEngine,
    screenshotFormat,
    toolMode,
    defaultCaptureMode,
    screenshotMaxDim: nonNegInt(cfg.screenshotMaxDim, 1440),
    includeCursor: cfg.includeCursor !== false,
    clickQuietPeriodMs: nonNegInt(cfg.clickQuietPeriodMs, 0),
    secureInputEnablesVnc: cfg.secureInputEnablesVnc === true,
    postActionSettleMs: nonNegInt(cfg.postActionSettleMs, 250),
    pasteSettleMs: nonNegInt(cfg.pasteSettleMs, 150),
    restoreClipboard: cfg.restoreClipboard === true,
    fileDialogDelaysMs,
    commandTimeoutMs: nonNegInt(cfg.commandTimeoutMs, 30_000),
    execTimeoutMs: nonNegInt(cfg.execTimeoutMs, 120_000),
    leaseTimeoutMs: nonNegInt(cfg.leaseTimeoutMs, 120_000),
    killGraceMs: nonNegInt(cfg.killGraceMs, 1_000),
    drainTimeoutMs: nonNegInt(cfg.drainTimeoutMs, 2_000),
    waitForTimeoutMs: nonNegInt(cfg.waitForTimeoutMs, 5_000),
    waitForPollMs: nonNegInt(cfg.waitForPollMs, 150),
    waitForMinPollMs: nonNegInt(cfg.waitForMinPollMs, 25),
    defaultScrollAmount: posInt(cfg.defaultScrollAmount, 5),
    maxOutputBytes,
    maxBufferBytes: nonNegInt(cfg.maxBufferBytes, maxOutputBytes),
    inspectDepth: nonNegInt(cfg.inspectDepth, 0),
    inspectMaxStringLength: nonNegInt(cfg.inspectMaxStringLength, 0),
    inspectMaxArrayLength: nonNegInt(cfg.inspectMaxArrayLength, 0),
    inspectBreakLength: nonNegInt(cfg.inspectBreakLength, 0),
    maxFrames: nonNegInt(cfg.maxFrames, 32),
    maxUiElements: nonNegInt(cfg.maxUiElements, 0),
    maxExecImages: nonNegInt(cfg.maxExecImages, 0),
    dirtyRoiCrop: cfg.dirtyRoiCrop === true,
    dirtyRoiMaxRatio: typeof cfg.dirtyRoiMaxRatio === "number" && Number.isFinite(cfg.dirtyRoiMaxRatio) && cfg.dirtyRoiMaxRatio > 0 && cfg.dirtyRoiMaxRatio <= 1
      ? cfg.dirtyRoiMaxRatio
      : 0.30,
    somMaxBadges: nonNegInt(cfg.somMaxBadges, 48),
    excludeSensitiveWindows: cfg.excludeSensitiveWindows === true,
    inputLedger: cfg.inputLedger !== false,
    allowedApps: strList(cfg.allowedApps),
    deniedApps: strList(cfg.deniedApps),
    protectedAuthApps: cfg.protectedAuthApps !== undefined
      ? strList(cfg.protectedAuthApps)
      : [...DEFAULT_PROTECTED_AUTH_APPS],
    vnc: resolveVncConfig(cfg.vnc),
    live: resolveLiveConfig(cfg.live),
  };
}
