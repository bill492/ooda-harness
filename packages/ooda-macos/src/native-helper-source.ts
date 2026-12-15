/**
 * Bundled Swift source for the persistent native macOS helper daemon (`ooda-macos-helper`).
 *
 * Compiled once per content hash via `swiftc -O -parse-as-library` and cached on disk.
 * Runs as a single warm child process of the OODA daemon (inheriting its local TCC grants)
 * speaking line-delimited JSON (NDJSON) over stdin/stdout — eliminating per-action fork/exec
 * overhead of 51 MB CLI binaries, `screencapture`, `sips`, and `pbcopy`/`pbpaste`.
 */
export const NATIVE_HELPER_SWIFT_SOURCE = String.raw`
import Foundation
import CoreGraphics
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ScreenCaptureKit
import ImageIO
import UniformTypeIdentifiers

@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ windowID: UnsafeMutablePointer<CGWindowID>) -> AXError

struct HelperError: Error {
    let message: String
    let code: String
}

// MARK: - Keycode & Modifier Mapping

private let keycodeMap: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
    "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
    ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "\u{60}": 50, "grave": 50, "backtick": 50,
    "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "f17": 64, "f18": 79, "f19": 80, "f20": 90,
    "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103,
    "f13": 105, "f16": 106, "f14": 107, "f10": 109, "f12": 111, "f15": 113,
    "help": 114, "home": 115, "pageup": 116, "page_up": 116,
    "forwarddelete": 117, "forward_delete": 117, "f4": 118, "end": 119,
    "f2": 120, "pagedown": 121, "page_down": 121, "f1": 122,
    "left": 123, "arrow_left": 123, "right": 124, "arrow_right": 124,
    "down": 125, "arrow_down": 125, "up": 126, "arrow_up": 126,
]

private let modifierKeycodes: [String: (CGKeyCode, CGEventFlags)] = [
    "cmd": (55, .maskCommand), "command": (55, .maskCommand), "meta": (55, .maskCommand), "super": (55, .maskCommand),
    "shift": (56, .maskShift),
    "alt": (58, .maskAlternate), "option": (58, .maskAlternate), "opt": (58, .maskAlternate),
    "ctrl": (59, .maskControl), "control": (59, .maskControl),
    "fn": (63, .maskSecondaryFn),
]

private func flagsForModifiers(_ names: [String]) -> CGEventFlags {
    var flags: CGEventFlags = []
    for raw in names {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let entry = modifierKeycodes[lower] {
            flags.insert(entry.1)
        }
    }
    return flags
}

// MARK: - Helpers

private func strParam(_ params: [String: Any], _ key: String) -> String? {
    guard let v = params[key] as? String else { return nil }
    let t = v.trimmingCharacters(in: .whitespacesAndNewlines)
    return t.isEmpty ? nil : t
}

private func numParam(_ params: [String: Any], _ key: String) -> Double? {
    if let d = params[key] as? Double { return d }
    if let i = params[key] as? Int { return Double(i) }
    if let n = params[key] as? NSNumber { return n.doubleValue }
    return nil
}

private func intParam(_ params: [String: Any], _ key: String) -> Int? {
    if let i = params[key] as? Int { return i }
    if let d = params[key] as? Double { return Int(d) }
    if let n = params[key] as? NSNumber { return n.intValue }
    return nil
}

private func boolParam(_ params: [String: Any], _ key: String) -> Bool? {
    if let b = params[key] as? Bool { return b }
    return nil
}

private func sleepMs(_ ms: Double) {
    if ms <= 0 { return }
    Thread.sleep(forTimeInterval: ms / 1000.0)
}

private func runningAppsOnMain() -> [NSRunningApplication] {
    if Thread.isMainThread {
        return NSWorkspace.shared.runningApplications
    }
    return DispatchQueue.main.sync {
        NSWorkspace.shared.runningApplications
    }
}

private func frontmostAppOnMain() -> NSRunningApplication? {
    if Thread.isMainThread {
        return NSWorkspace.shared.frontmostApplication
    }
    return DispatchQueue.main.sync {
        NSWorkspace.shared.frontmostApplication
    }
}

private func findMatchingApp(pid: Int?, appName: String?) -> NSRunningApplication? {
    let apps = runningAppsOnMain()
    if let pid = pid {
        return apps.first(where: { Int($0.processIdentifier) == pid })
    }
    guard let raw = appName?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return frontmostAppOnMain()
    }
    let lower = raw.lowercased()
    // Exact case-insensitive match on localized name or bundle identifier only (prevents substring policy bypass).
    return apps.first(where: { ($0.localizedName?.lowercased() == lower) || ($0.bundleIdentifier?.lowercased() == lower) })
}

// MARK: - Window & Screen Inspection

private func handlePing() -> [String: Any] {
    return [
        "screenRecording": CGPreflightScreenCaptureAccess(),
        "accessibility": AXIsProcessTrusted(),
        "postEvent": CGPreflightPostEventAccess(),
        "pid": Int(ProcessInfo.processInfo.processIdentifier),
    ]
}

private func handleListApps() -> [String: Any] {
    let front = frontmostAppOnMain()
    let frontPid = front?.processIdentifier ?? -1
    let apps = runningAppsOnMain()
    var rows: [[String: Any]] = []
    for app in apps {
        guard app.activationPolicy == .regular || app.activationPolicy == .accessory || app.processIdentifier == frontPid else {
            continue
        }
        guard let name = app.localizedName, !name.isEmpty else { continue }
        var row: [String: Any] = [
            "name": name,
            "pid": Int(app.processIdentifier),
            "is_active": app.processIdentifier == frontPid || app.isActive,
            "is_hidden": app.isHidden,
        ]
        if let bid = app.bundleIdentifier {
            row["bundle_id"] = bid
        }
        rows.append(row)
    }
    return ["apps": rows]
}

private func focusedWindowIdForPid(_ pid: pid_t) -> (keyId: CGWindowID?, mainId: CGWindowID?) {
    guard AXIsProcessTrusted() else { return (nil, nil) }
    let appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 0.35)
    var keyId: CGWindowID? = nil
    var mainId: CGWindowID? = nil
    var focusedRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
       let win = focusedRef, CFGetTypeID(win) == AXUIElementGetTypeID() {
        var wid: CGWindowID = 0
        if _AXUIElementGetWindow(win as! AXUIElement, &wid) == .success, wid > 0 {
            keyId = wid
        }
    }
    var mainRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXMainWindowAttribute as CFString, &mainRef) == .success,
       let win = mainRef, CFGetTypeID(win) == AXUIElementGetTypeID() {
        var wid: CGWindowID = 0
        if _AXUIElementGetWindow(win as! AXUIElement, &wid) == .success, wid > 0 {
            mainId = wid
        }
    }
    return (keyId, mainId)
}

private func handleListWindows(_ params: [String: Any]) throws -> [String: Any] {
    let pidFilter = intParam(params, "pid")
    let appFilter = strParam(params, "app")
    let targetApp = findMatchingApp(pid: pidFilter, appName: appFilter)
    guard let app = targetApp else {
        throw HelperError(message: "Application '\(appFilter ?? String(pidFilter ?? 0))' not found", code: "APP_NOT_FOUND")
    }
    let targetPid = app.processIdentifier
    let frontPid = frontmostAppOnMain()?.processIdentifier ?? -1
    let isAppFront = (targetPid == frontPid) || app.isActive
    let (keyWinId, mainWinId) = focusedWindowIdForPid(targetPid)

    let onScreenList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var onScreenIds = Set<Int>()
    for info in onScreenList {
        if let wid = info[kCGWindowNumber as String] as? Int, wid > 0 {
            onScreenIds.insert(wid)
        }
    }

    let rawList = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var windows: [[String: Any]] = []
    var sawFrontmost = false

    for info in rawList {
        guard let ownerPid = info[kCGWindowOwnerPID as String] as? Int32, ownerPid == targetPid else { continue }
        guard let wid = info[kCGWindowNumber as String] as? Int, wid > 0 else { continue }
        let layer = info[kCGWindowLayer as String] as? Int ?? 0
        guard let bDict = info[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: bDict as CFDictionary),
              rect.origin.x.isFinite, rect.origin.y.isFinite, rect.width.isFinite, rect.height.isFinite,
              rect.width > 0 && rect.height > 0 else { continue }
        let title = (info[kCGWindowName as String] as? String) ?? ""
        let isOnScreen = onScreenIds.contains(wid) || ((info[kCGWindowIsOnscreen as String] as? Bool) ?? false)
        let isKey = isAppFront && isOnScreen && (keyWinId != nil ? CGWindowID(wid) == keyWinId : (mainWinId != nil ? CGWindowID(wid) == mainWinId : (!sawFrontmost && layer == 0)))
        let isFront = isAppFront && !sawFrontmost && layer == 0 && isOnScreen
        if isFront { sawFrontmost = true }
        windows.append([
            "window_id": wid,
            "window_title": title,
            "pid": Int(ownerPid),
            "layer": layer,
            "is_on_screen": isOnScreen,
            "is_key": isKey,
            "is_frontmost": isFront,
            "bounds": [
                "x": rect.origin.x,
                "y": rect.origin.y,
                "width": rect.size.width,
                "height": rect.size.height,
            ],
        ])
    }

    var ownerInfo: [String: Any] = [
        "app_name": app.localizedName ?? appFilter ?? "",
        "pid": Int(targetPid),
    ]
    if let bid = app.bundleIdentifier {
        ownerInfo["bundle_id"] = bid
    }

    return [
        "windows": windows,
        "target_application_info": ownerInfo,
        "inventory_completeness": "complete",
    ]
}

private func handleListScreens() -> [String: Any] {
    var count: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &count)
    var displayIDs = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetActiveDisplayList(count, &displayIDs, &count)
    let mainId = CGMainDisplayID()
    let nsScreens: [NSScreen] = Thread.isMainThread ? NSScreen.screens : DispatchQueue.main.sync { NSScreen.screens }

    var out: [[String: Any]] = []
    for (idx, did) in displayIDs.enumerated() {
        let bounds = CGDisplayBounds(did)
        let mode = CGDisplayCopyDisplayMode(did)
        var scale = 1.0
        if let m = mode, bounds.width > 0 {
            scale = Double(m.pixelWidth) / Double(bounds.width)
        }
        var name = "Display \(idx + 1)"
        for ns in nsScreens {
            if let num = ns.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber,
               CGDirectDisplayID(num.uint32Value) == did {
                name = ns.localizedName
                if ns.backingScaleFactor > 0 { scale = Double(ns.backingScaleFactor) }
                break
            }
        }
        out.append([
            "index": idx,
            "name": name,
            "isPrimary": did == mainId,
            "scaleFactor": scale,
            "bounds": [
                "x": bounds.origin.x,
                "y": bounds.origin.y,
                "width": bounds.size.width,
                "height": bounds.size.height,
            ],
        ])
    }
    return ["screens": out]
}

private func handleSecureInput() -> [String: Any] {
    if !IsSecureEventInputEnabled() {
        return ["active": false]
    }
    return ["active": true]
}

// MARK: - Pointer & Keyboard Input (CGEventPost)

private func postClick(x: Double, y: Double, button: String, count: Int, modifiers: [String]) throws {
    let pt = CGPoint(x: x, y: y)
    let flags = flagsForModifiers(modifiers)
    let (downType, upType, cgBtn): (CGEventType, CGEventType, CGMouseButton)
    switch button {
    case "right":
        (downType, upType, cgBtn) = (.rightMouseDown, .rightMouseUp, .right)
    case "middle":
        (downType, upType, cgBtn) = (.otherMouseDown, .otherMouseUp, .center)
    default:
        (downType, upType, cgBtn) = (.leftMouseDown, .leftMouseUp, .left)
    }

    guard let src = CGEventSource(stateID: .hidSystemState) else {
        throw HelperError(message: "Failed to create CGEventSource", code: "EVENT_SOURCE_ERROR")
    }
    if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        move.flags = flags
        move.post(tap: .cghidEventTap)
    }
    sleepMs(2)
    let clicks = max(1, min(3, count))
    for i in 1...clicks {
        guard let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: cgBtn),
              let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: cgBtn) else {
            throw HelperError(message: "Failed to construct click CGEvent", code: "EVENT_ERROR")
        }
        down.flags = flags
        up.flags = flags
        down.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        up.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        down.post(tap: .cghidEventTap)
        sleepMs(5)
        up.post(tap: .cghidEventTap)
        if i < clicks { sleepMs(15) }
    }
}

private func handleClick(_ params: [String: Any]) throws -> [String: Any] {
    guard let x = numParam(params, "x"), let y = numParam(params, "y") else {
        throw HelperError(message: "click requires x and y", code: "INVALID_PARAMS")
    }
    let button = strParam(params, "button") ?? "left"
    let count = intParam(params, "count") ?? 1
    let modifiers = params["modifiers"] as? [String] ?? []
    try postClick(x: x, y: y, button: button, count: count, modifiers: modifiers)
    return ["ok": true]
}

private func handleClickBatch(_ params: [String: Any]) throws -> [String: Any] {
    guard let points = params["points"] as? [[String: Any]], !points.isEmpty else {
        throw HelperError(message: "clickBatch requires non-empty points", code: "INVALID_PARAMS")
    }
    let quietMs = numParam(params, "quietMs") ?? 0
    // Pre-validate every point BEFORE dispatching any click so validation errors never partially mutate.
    var validated: [(x: Double, y: Double, button: String, count: Int, modifiers: [String])] = []
    validated.reserveCapacity(points.count)
    for (idx, pt) in points.enumerated() {
        guard let x = numParam(pt, "x"), let y = numParam(pt, "y"), x.isFinite, y.isFinite else {
            throw HelperError(message: "clickBatch point \(idx) requires finite x and y", code: "INVALID_PARAMS")
        }
        let button = strParam(pt, "button") ?? "left"
        let count = intParam(pt, "count") ?? 1
        let modifiers = pt["modifiers"] as? [String] ?? []
        validated.append((x, y, button, count, modifiers))
    }
    let spacingMs = quietMs > 0 ? quietMs : 12.0
    var dispatched = 0
    for (idx, pt) in validated.enumerated() {
        do {
            try postClick(x: pt.x, y: pt.y, button: pt.button, count: pt.count, modifiers: pt.modifiers)
            dispatched += 1
        } catch let he as HelperError {
            throw HelperError(
                message: dispatched > 0
                    ? "clickBatch failed on click \(idx + 1)/\(validated.count) (dispatched \(dispatched)/\(validated.count) clicks before failing): \(he.message)"
                    : he.message,
                code: dispatched > 0 ? "PARTIAL_BATCH_ERROR" : he.code
            )
        }
        if idx + 1 < validated.count {
            sleepMs(spacingMs)
        }
    }
    return ["ok": true, "count": validated.count]
}

private func handleDrag(_ params: [String: Any]) throws -> [String: Any] {
    guard let fx = numParam(params, "fromX"), let fy = numParam(params, "fromY"),
          let tx = numParam(params, "toX"), let ty = numParam(params, "toY") else {
        throw HelperError(message: "drag requires fromX, fromY, toX, toY", code: "INVALID_PARAMS")
    }
    let durationMs = numParam(params, "durationMs") ?? 150.0
    let modifiers = params["modifiers"] as? [String] ?? []
    let flags = flagsForModifiers(modifiers)
    guard let src = CGEventSource(stateID: .hidSystemState) else {
        throw HelperError(message: "Failed to create CGEventSource", code: "EVENT_SOURCE_ERROR")
    }
    let fromPt = CGPoint(x: fx, y: fy)
    let toPt = CGPoint(x: tx, y: ty)
    if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: fromPt, mouseButton: .left) {
        move.flags = flags
        move.post(tap: .cghidEventTap)
    }
    sleepMs(4)
    if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: fromPt, mouseButton: .left) {
        down.flags = flags
        down.post(tap: .cghidEventTap)
    }
    let steps = max(4, min(40, Int(durationMs / 10.0)))
    let stepDelay = durationMs / Double(steps)
    for i in 1...steps {
        let t = Double(i) / Double(steps)
        let pt = CGPoint(x: fx + (tx - fx) * t, y: fy + (ty - fy) * t)
        if let drag = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: pt, mouseButton: .left) {
            drag.flags = flags
            drag.post(tap: .cghidEventTap)
        }
        sleepMs(stepDelay)
    }
    if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: toPt, mouseButton: .left) {
        up.flags = flags
        up.post(tap: .cghidEventTap)
    }
    return ["ok": true]
}

private func handleScroll(_ params: [String: Any]) throws -> [String: Any] {
    guard let dir = strParam(params, "direction")?.lowercased() else {
        throw HelperError(message: "scroll requires direction", code: "INVALID_PARAMS")
    }
    let amount = max(1, intParam(params, "amount") ?? 5)
    guard let src = CGEventSource(stateID: .hidSystemState) else {
        throw HelperError(message: "Failed to create CGEventSource", code: "EVENT_SOURCE_ERROR")
    }
    if let x = numParam(params, "x"), let y = numParam(params, "y") {
        let pt = CGPoint(x: x, y: y)
        if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
            move.post(tap: .cghidEventTap)
        }
        sleepMs(2)
    }
    var dy: Int32 = 0
    var dx: Int32 = 0
    switch dir {
    case "up": dy = Int32(amount)
    case "down": dy = -Int32(amount)
    case "left": dx = Int32(amount)
    case "right": dx = -Int32(amount)
    default:
        throw HelperError(message: "Invalid scroll direction: \(dir)", code: "INVALID_PARAMS")
    }
    if let ev = CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
        ev.post(tap: .cghidEventTap)
    }
    return ["ok": true]
}

private struct ParsedChord {
    let mainKey: CGKeyCode?
    let onlyMod: CGKeyCode?
    let flags: CGEventFlags
}

private func parseKeyChord(_ chord: String) throws -> ParsedChord {
    let parts = chord.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
    guard !parts.isEmpty else { throw HelperError(message: "Empty key chord", code: "INVALID_PARAMS") }
    var flags: CGEventFlags = []
    var mainKey: CGKeyCode? = nil
    var modCodes: [CGKeyCode] = []

    for part in parts {
        if let mod = modifierKeycodes[part] {
            flags.insert(mod.1)
            modCodes.append(mod.0)
        } else if let kc = keycodeMap[part] {
            mainKey = kc
        } else {
            throw HelperError(message: "Unsupported key token: \(part)", code: "UNSUPPORTED_KEY")
        }
    }
    return ParsedChord(mainKey: mainKey, onlyMod: modCodes.last, flags: flags)
}

private func postParsedChord(_ parsed: ParsedChord, src: CGEventSource, holdMs: Double) throws {
    if let kc = parsed.mainKey {
        guard let down = CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: false) else {
            throw HelperError(message: "Failed to construct key CGEvent", code: "EVENT_ERROR")
        }
        down.flags = parsed.flags
        up.flags = parsed.flags
        down.post(tap: .cghidEventTap)
        sleepMs(holdMs > 0 ? holdMs : 6)
        up.post(tap: .cghidEventTap)
    } else if let onlyMod = parsed.onlyMod {
        guard let down = CGEvent(keyboardEventSource: src, virtualKey: onlyMod, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: onlyMod, keyDown: false) else {
            throw HelperError(message: "Failed to construct modifier CGEvent", code: "EVENT_ERROR")
        }
        down.flags = parsed.flags
        down.post(tap: .cghidEventTap)
        sleepMs(holdMs > 0 ? holdMs : 6)
        up.flags = []
        up.post(tap: .cghidEventTap)
    }
}

private func postKeyChord(_ chord: String, holdMs: Double) throws {
    let parsed = try parseKeyChord(chord)
    guard let src = CGEventSource(stateID: .hidSystemState) else {
        throw HelperError(message: "Failed to create CGEventSource", code: "EVENT_SOURCE_ERROR")
    }
    try postParsedChord(parsed, src: src, holdMs: holdMs)
}

private func handlePressKeys(_ params: [String: Any]) throws -> [String: Any] {
    guard let keys = params["keys"] as? [String], !keys.isEmpty else {
        throw HelperError(message: "pressKeys requires non-empty keys", code: "INVALID_PARAMS")
    }
    // Pre-validate every chord BEFORE posting any key so UNSUPPORTED_KEY is strictly pre-dispatch.
    let parsed = try keys.map { try parseKeyChord($0) }
    guard let src = CGEventSource(stateID: .hidSystemState) else {
        throw HelperError(message: "Failed to create CGEventSource", code: "EVENT_SOURCE_ERROR")
    }
    let delayMs = numParam(params, "delayMs") ?? 12.0
    let holdMs = numParam(params, "holdMs") ?? 6.0
    for (idx, chord) in parsed.enumerated() {
        try postParsedChord(chord, src: src, holdMs: holdMs)
        if idx + 1 < parsed.count {
            sleepMs(delayMs > 0 ? delayMs : 12.0)
        }
    }
    return ["ok": true, "keys": parsed.count]
}

private func handleTypeText(_ params: [String: Any]) throws -> [String: Any] {
    guard let text = params["text"] as? String else {
        throw HelperError(message: "typeText requires text", code: "INVALID_PARAMS")
    }
    guard let src = CGEventSource(stateID: .hidSystemState) else {
        throw HelperError(message: "Failed to create CGEventSource", code: "EVENT_SOURCE_ERROR")
    }
    // Iterate Unicode scalars so surrogate pairs (emoji / non-BMP) stay intact in a single CGEvent.
    for scalar in text.unicodeScalars {
        if scalar.value == 10 || scalar.value == 13 {
            try postKeyChord("return", holdMs: 4)
            sleepMs(4)
            continue
        }
        if scalar.value == 9 {
            try postKeyChord("tab", holdMs: 4)
            sleepMs(4)
            continue
        }
        var units = Array(String(scalar).utf16)
        if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
           let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
            down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
        sleepMs(2)
    }
    return ["ok": true, "chars": text.count]
}

private func handlePasteText(_ params: [String: Any]) throws -> [String: Any] {
    guard let text = params["text"] as? String else {
        throw HelperError(message: "pasteText requires text", code: "INVALID_PARAMS")
    }
    let restore = boolParam(params, "restoreClipboard") ?? false
    let settleMs = numParam(params, "pasteSettleMs") ?? 60.0

    let prior: String? = DispatchQueue.main.sync {
        let pb = NSPasteboard.general
        let prev = restore ? pb.string(forType: .string) : nil
        pb.clearContents()
        pb.setString(text, forType: .string)
        return prev
    }

    try postKeyChord("cmd+v", holdMs: 8)
    if settleMs > 0 { sleepMs(settleMs) }

    if restore, let prev = prior, !prev.isEmpty {
        DispatchQueue.main.sync {
            let pb = NSPasteboard.general
            if pb.string(forType: .string) == text {
                pb.clearContents()
                pb.setString(prev, forType: .string)
            }
        }
    }
    return ["ok": true, "chars": text.count]
}

// MARK: - App & Window Focus

private func handleFocusApp(_ params: [String: Any]) throws -> [String: Any] {
    guard let appName = strParam(params, "app") else {
        throw HelperError(message: "focusApp requires app", code: "INVALID_PARAMS")
    }
    guard let app = findMatchingApp(pid: nil, appName: appName) else {
        throw HelperError(message: "Application '\(appName)' is not running", code: "APP_NOT_FOUND")
    }
    let ok = DispatchQueue.main.sync {
        app.activate(options: [.activateAllWindows])
    }
    var becameFront = false
    for _ in 0..<20 {
        if frontmostAppOnMain()?.processIdentifier == app.processIdentifier {
            becameFront = true
            break
        }
        sleepMs(10)
    }
    if !ok || !becameFront {
        throw HelperError(message: "Failed to bring '\(app.localizedName ?? appName)' to foreground", code: "FOCUS_FAILED")
    }
    return ["ok": true, "app": app.localizedName ?? appName, "pid": Int(app.processIdentifier)]
}

private func handleFocusWindow(_ params: [String: Any]) throws -> [String: Any] {
    let targetWid = intParam(params, "windowId")
    var pid = intParam(params, "pid")
    let appName = strParam(params, "app")

    if pid == nil, let wid = targetWid {
        let rawList = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        for info in rawList {
            if let num = info[kCGWindowNumber as String] as? Int, num == wid,
               let ownerPid = info[kCGWindowOwnerPID as String] as? Int32 {
                pid = Int(ownerPid)
                break
            }
        }
    }

    guard let app = findMatchingApp(pid: pid, appName: appName) else {
        throw HelperError(message: "Target window/application not found", code: "WINDOW_NOT_FOUND")
    }
    let targetPid = app.processIdentifier
    _ = DispatchQueue.main.sync { app.activate(options: [.activateAllWindows]) }

    if let wid = targetWid {
        guard AXIsProcessTrusted() else {
            throw HelperError(message: "Accessibility permission required for windowFocus", code: "NO_ACCESSIBILITY")
        }
        let appEl = AXUIElementCreateApplication(targetPid)
        AXUIElementSetMessagingTimeout(appEl, 1.0)
        var winsRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef) == .success,
              let axWins = winsRef as? [AXUIElement] else {
            throw HelperError(message: "Could not enumerate AX windows for pid \(targetPid)", code: "WINDOW_NOT_FOUND")
        }
        var matched: AXUIElement? = nil
        for w in axWins {
            var cur: CGWindowID = 0
            if _AXUIElementGetWindow(w, &cur) == .success, Int(cur) == wid {
                matched = w
                break
            }
        }
        guard let winEl = matched else {
            throw HelperError(message: "Window \(wid) not found in AX tree for pid \(targetPid)", code: "WINDOW_NOT_FOUND")
        }
        AXUIElementSetAttributeValue(winEl, kAXMainAttribute as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(winEl, kAXRaiseAction as CFString)
        _ = DispatchQueue.main.sync { app.activate(options: []) }
        sleepMs(15)
    }
    return ["ok": true, "pid": Int(targetPid), "windowId": targetWid ?? 0]
}

// MARK: - Native ScreenCaptureKit Capture (In-Memory GPU Downscale + JPEG/PNG)

private final class CaptureCache {
    static let shared = CaptureCache()
    private var displays: [SCDisplay] = []
    private var fetchedAt: CFAbsoluteTime = 0

    func getDisplays(forceRefresh: Bool = false) async throws -> [SCDisplay] {
        let now = CFAbsoluteTimeGetCurrent()
        if !forceRefresh && !displays.isEmpty && (now - fetchedAt) < 5.0 {
            return displays
        }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        displays = content.displays
        fetchedAt = now
        return displays
    }
}

private func handleCapture(_ params: [String: Any]) async throws -> [String: Any] {
    guard CGPreflightScreenCaptureAccess() else {
        throw HelperError(message: "Screen recording permission not granted", code: "NO_SCREEN_RECORDING")
    }
    guard let b = params["bounds"] as? [String: Any],
          let bx = numParam(b, "x"), let by = numParam(b, "y"),
          let bw = numParam(b, "width"), let bh = numParam(b, "height"),
          bw > 0, bh > 0 else {
        throw HelperError(message: "capture requires positive bounds {x,y,width,height}", code: "INVALID_PARAMS")
    }
    let format = (strParam(params, "format") ?? "jpg").lowercased()
    let maxDim = intParam(params, "maxDim") ?? 1440
    let includeCursor = boolParam(params, "includeCursor") ?? true
    let quality = numParam(params, "quality") ?? 0.82

    let reqRect = CGRect(x: bx, y: by, width: bw, height: bh)
    var displays = try await CaptureCache.shared.getDisplays(forceRefresh: false)
    var match = displays.first(where: { $0.frame.contains(reqRect) || $0.frame.intersects(reqRect) && reqRect.intersection($0.frame).width >= bw - 1 && reqRect.intersection($0.frame).height >= bh - 1 })
    if match == nil {
        displays = try await CaptureCache.shared.getDisplays(forceRefresh: true)
        match = displays.first(where: { $0.frame.contains(reqRect) || $0.frame.intersects(reqRect) && reqRect.intersection($0.frame).width >= bw - 1 && reqRect.intersection($0.frame).height >= bh - 1 })
    }
    guard let disp = match else {
        throw HelperError(message: "Bounds span multiple displays or lie outside active displays", code: "MULTI_DISPLAY_SPAN")
    }

    // Resolve true backing pixel scale (SCDisplay.width is points on Retina, not backing pixels).
    var scale = 1.0
    if let mode = CGDisplayCopyDisplayMode(disp.displayID), disp.frame.width > 0 {
        let s = Double(mode.pixelWidth) / Double(disp.frame.width)
        if s.isFinite && s > 0 { scale = s }
    }
    var outW = bw * scale
    var outH = bh * scale
    if maxDim > 0 && max(outW, outH) > Double(maxDim) {
        let ratio = Double(maxDim) / max(outW, outH)
        outW *= ratio
        outH *= ratio
    }

    let filter = SCContentFilter(display: disp, excludingWindows: [])
    let cfg = SCStreamConfiguration()
    cfg.sourceRect = CGRect(x: bx - disp.frame.origin.x, y: by - disp.frame.origin.y, width: bw, height: bh)
    cfg.width = max(1, Int(round(outW)))
    cfg.height = max(1, Int(round(outH)))
    cfg.showsCursor = includeCursor
    cfg.scalesToFit = true

    let cgImg = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
    let data = NSMutableData()
    let uti = (format == "png") ? UTType.png.identifier : UTType.jpeg.identifier
    guard let dest = CGImageDestinationCreateWithData(data, uti as CFString, 1, nil) else {
        throw HelperError(message: "Failed to create CGImageDestination", code: "ENCODE_ERROR")
    }
    if format == "png" {
        CGImageDestinationAddImage(dest, cgImg, nil)
    } else {
        CGImageDestinationAddImage(dest, cgImg, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    }
    guard CGImageDestinationFinalize(dest) else {
        throw HelperError(message: "Failed to finalize image encoding", code: "ENCODE_ERROR")
    }

    return [
        "base64": (data as Data).base64EncodedString(),
        "mimeType": format == "png" ? "image/png" : "image/jpeg",
        "width": cgImg.width,
        "height": cgImg.height,
    ]
}

// MARK: - Native AXUIElement Tree Walk

private let shortRoleMap: [String: String] = [
    "AXButton": "button",
    "AXRadioButton": "radio",
    "AXCheckBox": "checkbox",
    "AXPopUpButton": "popup",
    "AXMenuButton": "button",
    "AXTextField": "textfield",
    "AXTextArea": "textarea",
    "AXComboBox": "combobox",
    "AXSearchField": "searchfield",
    "AXStaticText": "text",
    "AXLink": "link",
    "AXMenuItem": "menuitem",
    "AXMenuBarItem": "menuitem",
    "AXMenuBar": "menu",
    "AXMenu": "menu",
    "AXTab": "tab",
    "AXSlider": "slider",
    "AXCell": "cell",
    "AXRow": "row",
    "AXTable": "table",
    "AXGroup": "group",
    "AXToolbar": "toolbar",
    "AXScrollArea": "scrollarea",
    "AXSheet": "sheet",
    "AXDialog": "dialog",
]

private let actionableRoles: Set<String> = [
    "button", "radio", "checkbox", "popup", "textfield", "textarea", "combobox",
    "searchfield", "link", "menuitem", "tab", "slider", "cell",
]

private func axString(_ el: AXUIElement, _ attr: String) -> String? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success, let v = ref else { return nil }
    if let s = v as? String { return s.isEmpty ? nil : s }
    if let n = v as? NSNumber { return n.stringValue }
    return nil
}

private func axBool(_ el: AXUIElement, _ attr: String) -> Bool? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success, let v = ref else { return nil }
    if let b = v as? Bool { return b }
    if let n = v as? NSNumber { return n.boolValue }
    return nil
}

private func axBounds(_ el: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let pVal = posRef, let sVal = sizeRef,
          CFGetTypeID(pVal) == AXValueGetTypeID(), CFGetTypeID(sVal) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(pVal as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sVal as! AXValue, .cgSize, &sz),
          pt.x.isFinite, pt.y.isFinite, sz.width.isFinite, sz.height.isFinite,
          sz.width > 0, sz.height > 0 else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

private func handleReadUi(_ params: [String: Any]) throws -> [String: Any] {
    guard AXIsProcessTrusted() else {
        throw HelperError(message: "Accessibility permission not granted", code: "NO_ACCESSIBILITY")
    }
    let pidFilter = intParam(params, "pid")
    let appFilter = strParam(params, "app")
    let winIdFilter = intParam(params, "windowId")
    let maxNodes = max(200, intParam(params, "maxNodes") ?? 1500)

    guard let app = findMatchingApp(pid: pidFilter, appName: appFilter) else {
        throw HelperError(message: "Application not found for readUi", code: "APP_NOT_FOUND")
    }
    let appEl = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(appEl, 1.0)

    var targetWin: AXUIElement? = nil
    if let wid = winIdFilter {
        var winsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef) == .success,
           let wins = winsRef as? [AXUIElement] {
            for w in wins {
                var cur: CGWindowID = 0
                if _AXUIElementGetWindow(w, &cur) == .success, Int(cur) == wid {
                    targetWin = w
                    break
                }
            }
        }
    }
    if targetWin == nil {
        var focusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
           let w = focusedRef, CFGetTypeID(w) == AXUIElementGetTypeID() {
            targetWin = (w as! AXUIElement)
        }
    }
    if targetWin == nil {
        var mainRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXMainWindowAttribute as CFString, &mainRef) == .success,
           let w = mainRef, CFGetTypeID(w) == AXUIElementGetTypeID() {
            targetWin = (w as! AXUIElement)
        }
    }
    if targetWin == nil {
        var winsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef) == .success,
           let wins = winsRef as? [AXUIElement], let first = wins.first {
            targetWin = first
        }
    }

    guard let root = targetWin else {
        throw HelperError(message: "No accessible window found for \(app.localizedName ?? "app")", code: "NO_WINDOW")
    }

    var resolvedWid: CGWindowID = 0
    _ = _AXUIElementGetWindow(root, &resolvedWid)
    let winTitle = axString(root, kAXTitleAttribute) ?? ""

    var elements: [[String: Any]] = []
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var head = 0
    var visited = 0
    var elemIdx = 0

    while head < queue.count && visited < maxNodes {
        let (node, depth) = queue[head]
        head += 1
        visited += 1

        let rawRole = axString(node, kAXRoleAttribute) ?? "AXUnknown"
        let role = shortRoleMap[rawRole] ?? rawRole.replacingOccurrences(of: "AX", with: "").lowercased()
        let title = axString(node, kAXTitleAttribute)
        let desc = axString(node, kAXDescriptionAttribute)
        let help = axString(node, kAXHelpAttribute)
        let identifier = axString(node, kAXIdentifierAttribute)
        let value = axString(node, kAXValueAttribute)
        let label = title ?? desc ?? help
        let enabled = axBool(node, kAXEnabledAttribute)
        let focused = axBool(node, kAXFocusedAttribute)
        let bounds = axBounds(node)

        var actionsRef: CFArray?
        var hasPressAction = false
        if AXUIElementCopyActionNames(node, &actionsRef) == .success, let actions = actionsRef as? [String] {
            hasPressAction = actions.contains("AXPress") || actions.contains("AXConfirm") || actions.contains("AXPick") || actions.contains("AXShowMenu")
        }
        let actionable = (enabled != false) && (actionableRoles.contains(role) || hasPressAction)

        if label != nil || value != nil || identifier != nil || actionable {
            var item: [String: Any] = [
                "id": "elem_\(elemIdx)",
                "role": role,
                "actionable": actionable,
            ]
            elemIdx += 1
            if let idf = identifier { item["identifier"] = idf }
            if let lbl = label { item["label"] = lbl }
            if let val = value { item["value"] = val }
            if let en = enabled { item["enabled"] = en }
            if let foc = focused { item["focused"] = foc }
            if let b = bounds {
                item["bounds"] = [
                    "x": b.origin.x,
                    "y": b.origin.y,
                    "width": b.size.width,
                    "height": b.size.height,
                ]
            }
            elements.append(item)
        }

        if depth < 14 {
            var childrenRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &childrenRef) == .success,
               let children = childrenRef as? [AXUIElement] {
                for child in children {
                    if queue.count >= maxNodes * 2 { break }
                    queue.append((child, depth + 1))
                }
            }
        }
    }

    var out: [String: Any] = [
        "application_name": app.localizedName ?? "",
        "window_title": winTitle,
        "snapshot_id": "native-\(Int(Date().timeIntervalSince1970 * 1000))-\(elements.count)",
        "elements": elements,
    ]
    if let bid = app.bundleIdentifier { out["bundle_id"] = bid }
    if resolvedWid > 0 { out["window_id"] = Int(resolvedWid) }
    return out
}

// MARK: - NDJSON Stdin/Stdout Loop

private func dispatchOp(_ op: String, _ params: [String: Any]) async throws -> Any {
    switch op {
    case "ping": return handlePing()
    case "listApps": return handleListApps()
    case "listWindows": return try handleListWindows(params)
    case "listScreens": return handleListScreens()
    case "secureInput": return handleSecureInput()
    case "click": return try handleClick(params)
    case "clickBatch": return try handleClickBatch(params)
    case "drag": return try handleDrag(params)
    case "scroll": return try handleScroll(params)
    case "pressKeys": return try handlePressKeys(params)
    case "typeText": return try handleTypeText(params)
    case "pasteText": return try handlePasteText(params)
    case "focusApp": return try handleFocusApp(params)
    case "focusWindow": return try handleFocusWindow(params)
    case "capture": return try await handleCapture(params)
    case "readUi": return try handleReadUi(params)
    default:
        throw HelperError(message: "Unknown native helper op: \(op)", code: "UNKNOWN_OP")
    }
}

private func writeResponse(_ obj: [String: Any], fallbackId: Any? = nil) {
    let payload: Data
    if JSONSerialization.isValidJSONObject(obj), let data = try? JSONSerialization.data(withJSONObject: obj, options: []) {
        payload = data
    } else {
        let errObj: [String: Any] = ["id": fallbackId ?? obj["id"] ?? 0, "ok": false, "error": "Failed to serialize native helper response", "code": "SERIALIZE_ERROR"]
        payload = (try? JSONSerialization.data(withJSONObject: errObj, options: [])) ?? Data("{\"ok\":false,\"error\":\"serialize\"}\n".utf8)
    }
    var out = payload
    out.append(0x0A)
    FileHandle.standardOutput.write(out)
}

@main
struct OodaMacosHelper {
    static func main() {
        // Initialize NSApplication in accessory/prohibited mode so NSWorkspace + NSPasteboard + RunLoop stay live.
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)

        Thread.detachNewThread {
            while let line = readLine(strippingNewline: true) {
                if line.isEmpty { continue }
                guard let data = line.data(using: .utf8),
                      let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                      let id = req["id"],
                      let op = req["op"] as? String else {
                    continue
                }
                let params = req["params"] as? [String: Any] ?? [:]
                let sem = DispatchSemaphore(value: 0)
                var response: [String: Any] = ["id": id, "ok": false, "error": "Unknown error"]
                Task {
                    do {
                        let result = try await dispatchOp(op, params)
                        response = ["id": id, "ok": true, "data": result]
                    } catch let he as HelperError {
                        response = ["id": id, "ok": false, "error": he.message, "code": he.code]
                    } catch {
                        response = ["id": id, "ok": false, "error": error.localizedDescription, "code": "NATIVE_ERROR"]
                    }
                    sem.signal()
                }
                sem.wait()
                writeResponse(response, fallbackId: id)
            }
            exit(0)
        }

        // Keep Main RunLoop alive so NSWorkspace frontmostApplication notifications stay 100% fresh.
        RunLoop.main.run()
    }
}
`;
