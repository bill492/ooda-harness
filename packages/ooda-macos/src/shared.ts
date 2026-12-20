import type { ToolExecutionResult } from "@unblocklabs/ooda-sdk";
import { isCapturePublicationError, workspaceOutput } from "./capture-output.ts";
import type { MacosConfig } from "./config.ts";
import { sleep } from "./deadline.ts";
import { isProtectedOwner, parseRunningApps } from "./desktop.ts";
import type { DesktopLease } from "./desktop-lease.ts";
import { effectiveCaptureMode, type CaptureFrame, type CapturedScreen, type CaptureOptions, type FrameStore, type MacDriver, type Transport, type UiElement, type UiReadout } from "./driver.ts";
import { PeekabooError } from "./errors.ts";

export interface MacosToolDeps {
  driver: MacDriver;
  config: MacosConfig;
  getFrames: (sessionId: string) => FrameStore;
  getLease: () => DesktopLease;
}

export function checkAppPolicy(config: MacosConfig, app?: string): void {
  if (!app || !app.trim()) return;
  checkResolvedAppPolicy(config, app);
}

/** Policy check when both canonical app name and optional bundle ID are known: denies if either is denied; allows if either matches allowedApps. */
export function checkResolvedAppPolicy(config: MacosConfig, app: string, bundleId?: string): void {
  const names = bundleId ? [app, bundleId] : [app];
  const candidates = new Set<string>();
  for (const name of names) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    candidates.add(trimmed.toLowerCase());
    if (trimmed.includes("/") || trimmed.toLowerCase().endsWith(".app")) {
      const base = trimmed.split("/").filter(Boolean).at(-1) ?? trimmed;
      const stripped = base.toLowerCase().endsWith(".app") ? base.slice(0, -4) : base;
      if (stripped) candidates.add(stripped.toLowerCase());
    }
  }
  if (!candidates.size) return;
  for (const cand of candidates) {
    if (config.deniedApps.some((d) => d.toLowerCase() === cand)) {
      throw new PeekabooError(`Application "${app}" is blocked by deniedApps policy`, {
        code: "APP_POLICY_DENIED", retrySafe: false, mutationDispatched: false,
      });
    }
  }
  if (config.allowedApps.length > 0 && !Array.from(candidates).some((c) => config.allowedApps.some((a) => a.toLowerCase() === c))) {
    throw new PeekabooError(`Application "${app}" is not in allowedApps policy`, {
      code: "APP_POLICY_DENIED", retrySafe: false, mutationDispatched: false,
    });
  }
}

/** Tool result carrying one header line + image per captured frame, then the JSON payload. */
export function framesToolResult(
  shots: ReadonlyArray<{ captured: CapturedScreen; protectedAuth: boolean }>,
  payload: Record<string, unknown>,
  isError = false,
): ToolExecutionResult {
  const headers = shots.map((shot) => `${formatFrameHeader(shot.captured.frame, shot.protectedAuth)}\n`).join("");
  return {
    ...(isError ? { isError: true } : {}),
    content: [
      { type: "text", text: headers + JSON.stringify(payload) },
      ...shots.map(({ captured }) => ({ type: "image" as const, data: captured.bytes.toString("base64"), mimeType: captured.mimeType })),
    ],
  };
}

export function screenToolResult(
  captured: CapturedScreen,
  protectedAuth: boolean,
  payload: Record<string, unknown>,
  isError = false,
): ToolExecutionResult {
  return framesToolResult([{ captured, protectedAuth }], payload, isError);
}

export function formatFrameHeader(frame: CaptureFrame, protectedAuth: boolean): string {
  const b = frame.logicalBounds;
  const winPart = frame.windowId !== undefined
    ? `win=${frame.windowId}${frame.windowTitle ? ` ${JSON.stringify(frame.windowTitle)}` : ""}`
    : frame.windowTitle
      ? `win=${JSON.stringify(frame.windowTitle)}`
      : "win=none";
  return [
    `[frame=${frame.frameId}`,
    `${frame.imageWidth}x${frame.imageHeight} px`,
    `mode=${frame.mode}`,
    `app=${JSON.stringify(frame.app ?? "unknown")}`,
    winPart,
    `bounds=(${b.x},${b.y} ${b.width}x${b.height})`,
    `composited=${Boolean(frame.composited)}`,
    ...(frame.source === "vnc" ? ["source=vnc"] : []),
    ...(frame.roiCropped ? ["roiCropped=true"] : []),
    ...(frame.unchanged ? [`unchanged=true${frame.stallCount ? `(stall=${frame.stallCount})` : ""}`] : []),
    `protectedAuth=${protectedAuth}]`,
  ].join(" | ");
}

export function splitKeys(raw: string | string[]): string[] {
  const list = Array.isArray(raw) ? raw : raw.trim().split(/\s+/u);
  const parts = list.map((s) => String(s).trim()).filter(Boolean);
  if (!parts.length) throw new Error("keys must contain at least one key chord");
  return parts;
}

/** Validate a model-supplied transport selector. */
export function parseTransport(value: unknown, field = "via"): Transport | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === "auto" || value === "peekaboo" || value === "vnc") return value;
  throw new Error(`${field} must be "auto", "peekaboo", or "vnc"`);
}

/** An explicitly selected transport; "auto" and unset both mean "let the driver route". */
export function explicitVia(via?: Transport): Transport | undefined {
  return via && via !== "auto" ? via : undefined;
}

/** Driver option fragment for an explicit transport (omitted entirely for auto so call shapes stay unchanged). */
export function viaOpt(via?: Transport): { via?: Transport } {
  const explicit = explicitVia(via);
  return explicit ? { via: explicit } : {};
}

/** pressKeys options: undefined (not `{}`) when there is neither timing nor an explicit transport to forward. */
export function keyOptsFor<T extends object>(via: Transport | undefined, timing?: T): (T & { via?: Transport }) | undefined {
  return timing === undefined && !explicitVia(via) ? undefined : { ...timing, ...viaOpt(via) } as T & { via?: Transport };
}

/** Result detail fragment recording that input went over Screen Sharing. */
export function viaDetail(via?: Transport): { via?: "vnc" } {
  return via === "vnc" ? { via } : {};
}

/** Type text over the resolved transport (the options argument is omitted entirely under auto). */
export function typeWithTransport(driver: MacDriver, text: string, via: Transport | undefined, signal: AbortSignal | undefined): Promise<unknown> {
  const explicit = explicitVia(via);
  return explicit ? driver.typeText(text, signal, { via: explicit }) : driver.typeText(text, signal);
}

/**
 * Whether a paste routed over Screen Sharing should be typed as KeyEvents (`vnc.pasteViaType`) instead of clipboard
 * Cmd+V. Only while a protected auth prompt is active or via:'vnc' was explicitly requested: secure fields block the
 * clipboard, but ordinary pastes (e.g. in mode "always") keep the atomic, layout-independent clipboard path.
 */
export function pasteTypesOverVnc(config: MacosConfig, via: Transport | undefined, protectedOrExplicit: boolean): boolean {
  return via === "vnc" && config.vnc.pasteViaType && protectedOrExplicit;
}

/** Paste text over the resolved transport; `typeOverVnc` (see pasteTypesOverVnc) selects KeyEvent typing over VNC. */
export function pasteWithTransport(
  driver: MacDriver,
  text: string,
  via: Transport | undefined,
  signal: AbortSignal | undefined,
  typeOverVnc: boolean,
): Promise<unknown> {
  if (via === "vnc" && typeOverVnc) return driver.typeText(text, signal, { via });
  if (via === "vnc") return driver.pasteText(text, signal, { via, typeOverVnc: false });
  const explicit = explicitVia(via);
  return explicit ? driver.pasteText(text, signal, { via: explicit }) : driver.pasteText(text, signal);
}

export async function settleAfterAction(
  driver: MacDriver,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  opts: { via?: Transport; sinceSeq?: number; settleMs?: number } = {},
): Promise<void> {
  if (!(timeoutMs > 0)) return;
  if (opts.via !== "vnc" && driver.waitForFrameChange) {
    const res = await driver.waitForFrameChange(
      {
        ...(opts.sinceSeq !== undefined ? { sinceSeq: opts.sinceSeq } : {}),
        timeoutMs,
        settleMs: opts.settleMs ?? 50,
      },
      signal,
    ).catch((err) => {
      if (signal?.aborted) throw err;
      return { changed: false, streamActive: false };
    });
    if (res.streamActive) return;
  }
  await sleep(timeoutMs, signal);
}

export async function runFileDialog(
  driver: MacDriver,
  config: MacosConfig,
  targetPath: string,
  submit: boolean,
  signal: AbortSignal | undefined,
  via: Transport | undefined,
  typeOverVnc: boolean,
): Promise<{ path: string; submit: boolean; native?: boolean; elapsedMs?: number }> {
  if (via !== "vnc" && driver.fileDialogNative) {
    try {
      return await driver.fileDialogNative(targetPath, { submit }, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      const canFallback = err instanceof PeekabooError
        && err.mutationDispatched === false
        && (err.code === "NATIVE_UNAVAILABLE" || err.code === "NO_ACCESSIBILITY" || err.code === "EVENT_SOURCE_ERROR");
      if (!canFallback) throw err;
    }
  }
  const d = config.fileDialogDelaysMs;
  const keyOpts = keyOptsFor(via);
  await driver.pressKeys(["cmd+shift+g"], keyOpts, signal);
  try {
    if (d.open > 0) await sleep(d.open, signal);
    await pasteWithTransport(driver, targetPath, via, signal, typeOverVnc);
    if (d.afterPaste > 0) await sleep(d.afterPaste, signal);
    await driver.pressKeys(["Return"], keyOpts, signal);
    if (submit) {
      if (d.beforeSubmit > 0) await sleep(d.beforeSubmit, signal);
      await driver.pressKeys(["Return"], keyOpts, signal);
      if (d.afterSubmit > 0) await sleep(d.afterSubmit, signal);
    }
  } catch (err) {
    // Cmd+Shift+G already mutated the desktop; never claim mutationDispatched=false from a later step.
    if (err instanceof PeekabooError && (err.mutationDispatched === false || err.retrySafe === true)) {
      throw new PeekabooError(err.message, {
        code: err.code,
        exitCode: err.exitCode,
        retrySafe: false,
        mutationDispatched: true,
      });
    }
    throw err;
  }
  return { path: targetPath, submit };
}

export async function quitWithIdentity(
  driver: MacDriver,
  config: MacosConfig,
  target: { app?: string; pid?: number; force?: boolean },
  signal?: AbortSignal,
): Promise<unknown> {
  checkAppPolicy(config, target.app);
  let expectedProcessStartIdentity: string | undefined;
  if (target.pid !== undefined) {
    const rawApps = driver.listAppsWithIdentity
      ? await driver.listAppsWithIdentity(signal)
      : await driver.listApps(signal);
    const { pidMap } = parseRunningApps(rawApps, config.protectedAuthApps);
    const proc = pidMap.get(target.pid);
    if (!proc) {
      throw new Error(`No running application found with pid ${target.pid}`);
    }
    checkAppPolicy(config, proc.name);
    if (target.app && proc.name.toLowerCase() !== target.app.trim().toLowerCase()) {
      throw new Error(`PID ${target.pid} belongs to "${proc.name}", not "${target.app}"`);
    }
    expectedProcessStartIdentity = proc.processStartIdentity;
  }
  return driver.appQuit({
    app: target.pid !== undefined ? undefined : target.app,
    pid: target.pid,
    expectedProcessStartIdentity,
    force: target.force === true,
  }, signal);
}

export async function captureAndRecord(
  driver: MacDriver,
  config: MacosConfig,
  frames: FrameStore,
  opts: Omit<CaptureOptions, "output"> & {
    savePath?: string;
    workspace?: string;
  },
  signal?: AbortSignal,
): Promise<{ captured: CapturedScreen; protectedAuth: boolean; savedPath?: string }> {
  if (opts.savePath && !opts.workspace) {
    throw new Error("savePath requires a workspace directory");
  }
  const output = opts.savePath && opts.workspace
    ? await workspaceOutput(opts.workspace, opts.savePath)
    : undefined;

  let captured: CapturedScreen;
  try {
    captured = await driver.captureFrame({
      mode: opts.mode,
      app: opts.app,
      pid: opts.pid,
      windowId: opts.windowId,
      screenIndex: opts.screenIndex,
      region: opts.region,
      output,
      ...(opts.observedFrontmost !== undefined ? { observedFrontmost: opts.observedFrontmost } : {}),
      ...(opts.dirtyRoi !== undefined ? { dirtyRoi: opts.dirtyRoi } : {}),
      ...(opts.resetDiff !== undefined ? { resetDiff: opts.resetDiff } : {}),
      ...(opts.roiMaxRatio !== undefined ? { roiMaxRatio: opts.roiMaxRatio } : {}),
      ...(opts.som !== undefined ? { som: opts.som } : {}),
      ...(opts.somApp !== undefined ? { somApp: opts.somApp } : {}),
      ...(opts.somMaxBadges !== undefined ? { somMaxBadges: opts.somMaxBadges } : {}),
      ...(opts.excludePids !== undefined ? { excludePids: opts.excludePids } : {}),
      ...(opts.excludeApps !== undefined ? { excludeApps: opts.excludeApps } : {}),
      ...viaOpt(opts.via),
    }, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    if (isCapturePublicationError(err)) throw err;
    const effMode = effectiveCaptureMode(opts, config);
    if (effMode === "frontmost" && !opts.app && opts.windowId === undefined && opts.pid === undefined) {
      captured = await driver.captureFrame({ mode: "screen", output, ...viaOpt(opts.via) }, signal);
    } else {
      throw err;
    }
  }

  const recorded = frames.record(captured.frame);
  const protectedAuth = isProtectedOwner(config.protectedAuthApps, recorded.app, recorded.bundleId);
  return {
    captured: { ...captured, frame: recorded },
    protectedAuth,
    ...(opts.savePath ? { savedPath: opts.savePath } : {}),
  };
}

export interface UiElementTarget {
  id?: string;
  query?: string;
  role?: string;
  index?: number;
}

export interface UiDiffUpdate {
  key: string;
  id?: string;
  role: string;
  label?: string;
  before: Partial<UiElement>;
  after: Partial<UiElement>;
}

export interface UiDiffReadout {
  diff: true;
  changed: boolean;
  app?: string;
  bundleId?: string;
  windowId?: number;
  windowTitle?: string;
  snapshotId?: string;
  focusedElement?: UiElement;
  totalElements: number;
  truncated: boolean;
  added: UiElement[];
  updated: UiDiffUpdate[];
  removed: Array<{ id?: string; role: string; label?: string; identifier?: string }>;
}

function matchesUiQuery(el: UiElement, query: string): boolean {
  return [el.role, el.label, el.value, el.identifier].some((v) => v?.toLowerCase().includes(query));
}

function applyUiFilters(
  elements: readonly UiElement[],
  opts: { query?: string; actionableOnly?: boolean } = {},
): UiElement[] {
  const query = opts.query?.trim().toLowerCase();
  return elements.filter((el) => {
    if (opts.actionableOnly === true && el.actionable !== true) return false;
    if (query && !matchesUiQuery(el, query)) return false;
    return true;
  });
}

export function filterUiReadout(
  readout: UiReadout,
  config: MacosConfig,
  opts: { query?: string; maxElements?: number; actionableOnly?: boolean } = {},
) {
  let filtered = applyUiFilters(readout.elements, opts);

  let cap = config.maxUiElements;
  if (typeof opts.maxElements === "number" && Number.isFinite(opts.maxElements)) {
    if (opts.maxElements === 0) cap = 0;
    else if (opts.maxElements >= 1) cap = Math.trunc(opts.maxElements);
  }

  const truncated = cap > 0 && filtered.length > cap;
  if (truncated) filtered = filtered.slice(0, cap);

  return {
    app: readout.app,
    bundleId: readout.bundleId,
    windowId: readout.windowId,
    windowTitle: readout.windowTitle,
    ...(readout.snapshotId ? { snapshotId: readout.snapshotId } : {}),
    focusedElement: readout.focusedElement,
    totalElements: readout.totalElements,
    returnedElements: filtered.length,
    truncated,
    elements: filtered,
  };
}

function elementKeyMap(elements: readonly UiElement[]): Map<string, UiElement> {
  // Key by semantic identity (role|identifier|label + occurrence index), NOT Peekaboo's positional elem_N IDs
  // which renumber whenever an earlier element is added or removed.
  const map = new Map<string, UiElement>();
  const seen = new Map<string, number>();
  for (const el of elements) {
    const base = `${el.role}|${el.identifier ?? ""}|${el.label ?? ""}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    map.set(n === 1 ? base : `${base}#${n}`, el);
  }
  return map;
}

function boundsEqual(a?: UiElement["bounds"], b?: UiElement["bounds"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Compact AX tree delta between two snapshots of the same target (`@oai/sky` diff pattern). */
export function diffUiReadout(
  prev: UiReadout,
  next: UiReadout,
  config?: Pick<MacosConfig, "maxUiElements">,
  opts: { query?: string; actionableOnly?: boolean; maxElements?: number } = {},
): UiDiffReadout {
  const prevMap = elementKeyMap(applyUiFilters(prev.elements, opts));
  const nextMap = elementKeyMap(applyUiFilters(next.elements, opts));
  let added: UiElement[] = [];
  let updated: UiDiffUpdate[] = [];
  let removed: Array<{ id?: string; role: string; label?: string; identifier?: string }> = [];

  for (const [key, cur] of nextMap) {
    const old = prevMap.get(key);
    if (!old) {
      added.push(cur);
      continue;
    }
    const before: Partial<UiElement> = {};
    const after: Partial<UiElement> = {};
    if (old.value !== cur.value) { before.value = old.value; after.value = cur.value; }
    if (old.enabled !== cur.enabled) { before.enabled = old.enabled; after.enabled = cur.enabled; }
    if (old.focused !== cur.focused) { before.focused = old.focused; after.focused = cur.focused; }
    if (old.actionable !== cur.actionable) { before.actionable = old.actionable; after.actionable = cur.actionable; }
    if (!boundsEqual(old.bounds, cur.bounds)) { before.bounds = old.bounds; after.bounds = cur.bounds; }
    if (Object.keys(after).length > 0) {
      updated.push({
        key,
        ...(cur.id ? { id: cur.id } : {}),
        role: cur.role,
        ...(cur.label ? { label: cur.label } : {}),
        before,
        after,
      });
    }
  }
  for (const [key, old] of prevMap) {
    if (!nextMap.has(key)) {
      removed.push({
        ...(old.id ? { id: old.id } : {}),
        role: old.role,
        ...(old.label ? { label: old.label } : {}),
        ...(old.identifier ? { identifier: old.identifier } : {}),
      });
    }
  }
  const focusChanged = prev.focusedElement?.role !== next.focusedElement?.role
    || prev.focusedElement?.label !== next.focusedElement?.label
    || prev.focusedElement?.value !== next.focusedElement?.value;
  const changed = added.length > 0 || updated.length > 0 || removed.length > 0 || focusChanged || prev.windowTitle !== next.windowTitle;

  let cap = config?.maxUiElements ?? 0;
  if (typeof opts.maxElements === "number" && Number.isFinite(opts.maxElements)) {
    if (opts.maxElements === 0) cap = 0;
    else if (opts.maxElements >= 1) cap = Math.trunc(opts.maxElements);
  }
  let truncated = false;
  if (cap > 0) {
    let remaining = cap;
    if (added.length > remaining) { added = added.slice(0, remaining); truncated = true; }
    remaining = Math.max(0, remaining - added.length);
    if (updated.length > remaining) { updated = updated.slice(0, remaining); truncated = true; }
    remaining = Math.max(0, remaining - updated.length);
    if (removed.length > remaining) { removed = removed.slice(0, remaining); truncated = true; }
  }

  return {
    diff: true,
    changed,
    app: next.app,
    bundleId: next.bundleId,
    windowId: next.windowId,
    windowTitle: next.windowTitle,
    ...(next.snapshotId ? { snapshotId: next.snapshotId } : {}),
    focusedElement: next.focusedElement,
    totalElements: next.totalElements,
    truncated,
    added,
    updated,
    removed,
  };
}

function roleMatches(actual: string, wanted: string): boolean {
  const a = actual.toLowerCase();
  const w = wanted.toLowerCase();
  return a === w || a === `ax${w}` || `ax${a}` === w;
}

/** Resolve one UI element by exact ID or label/value/identifier query, preferring actionable elements with bounds. */
export function resolveUiElement(
  readout: UiReadout,
  target: string | UiElementTarget,
  opts: { allowIdMatch?: boolean } = {},
): UiElement {
  const allowIdMatch = opts.allowIdMatch !== false;
  const spec: UiElementTarget = typeof target === "string" ? { query: target } : target;
  const id = spec.id?.trim();
  const query = spec.query?.trim();
  const role = spec.role?.trim();
  const idx = typeof spec.index === "number" && Number.isInteger(spec.index) && spec.index >= 0 ? spec.index : 0;

  if (!id && !query && !role) {
    throw new PeekabooError("clickElement target requires an id, query, or role", {
      code: "INVALID_TARGET", retrySafe: false, mutationDispatched: false,
    });
  }

  // Exact ID match (only permitted against an unmutated snapshot observed in this invocation).
  const directId = id ?? (allowIdMatch && query && !role ? query : undefined);
  if (directId) {
    const byId = readout.elements.find((el) => el.id === directId);
    if (byId) return byId;
    if (id) {
      throw new PeekabooError(`UI element with id "${id}" not found in ${readout.app ?? "frontmost window"}`, {
        code: "ELEMENT_NOT_FOUND", retrySafe: true, mutationDispatched: false,
      });
    }
  }

  const qLower = query?.toLowerCase();
  const candidates = readout.elements.filter((el) => {
    if (role && !roleMatches(el.role, role)) return false;
    if (!qLower) return true;
    // Never substring-match Peekaboo's positional elem_N IDs (e.g. query "2" matching elem_12); exact ID match ran above.
    return [el.label, el.value, el.identifier].some((v) => v?.toLowerCase().includes(qLower));
  });

  if (candidates.length === 0) {
    const desc = [query && `query="${query}"`, role && `role="${role}"`].filter(Boolean).join(", ");
    throw new PeekabooError(`No UI element matched ${desc} in ${readout.app ?? "frontmost window"}`, {
      code: "ELEMENT_NOT_FOUND", retrySafe: true, mutationDispatched: false,
    });
  }

  const score = (el: UiElement): number => {
    let s = 0;
    if (el.bounds) s += 4;
    if (el.actionable === true) s += 2;
    else if (el.actionable === false) s -= 2;
    if (qLower) {
      if (el.label?.toLowerCase() === qLower || el.identifier?.toLowerCase() === qLower) s += 8;
      else if (el.value?.toLowerCase() === qLower) s += 6;
      else if (el.label?.toLowerCase().startsWith(qLower)) s += 3;
    }
    return s;
  };
  const ranked = [...candidates].sort((a, b) => score(b) - score(a));
  const chosen = ranked[idx];
  if (!chosen) {
    throw new PeekabooError(`UI element index ${idx} out of range (matched ${ranked.length} elements)`, {
      code: "ELEMENT_NOT_FOUND", retrySafe: true, mutationDispatched: false,
    });
  }
  return chosen;
}
