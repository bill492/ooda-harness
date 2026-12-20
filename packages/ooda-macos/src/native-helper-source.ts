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
import CoreMedia
import CoreVideo
import VideoToolbox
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
    let (keyWinId, mainWinId) = isAppFront ? focusedWindowIdForPid(targetPid) : (nil, nil)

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

private func handleWindowOwner(_ params: [String: Any]) throws -> [String: Any] {
    guard let widInt = intParam(params, "windowId"), widInt > 0, widInt <= Int(UInt32.max) else {
        throw HelperError(message: "windowOwner requires a positive uint32 windowId", code: "INVALID_PARAMS")
    }
    func matchOwner(in list: [[String: Any]]) -> [String: Any]? {
        for info in list {
            guard let wid = info[kCGWindowNumber as String] as? Int, wid == widInt else { continue }
            guard let ownerPid = info[kCGWindowOwnerPID as String] as? Int32, ownerPid > 0 else { continue }
            guard let bDict = info[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bDict as CFDictionary),
                  rect.origin.x.isFinite, rect.origin.y.isFinite, rect.width.isFinite, rect.height.isFinite,
                  rect.width > 0 && rect.height > 0 else { continue }
            let app = runningAppsOnMain().first(where: { $0.processIdentifier == ownerPid }) ?? NSRunningApplication(processIdentifier: ownerPid)
            let appName = (app?.localizedName?.isEmpty == false ? app?.localizedName : nil) ?? (info[kCGWindowOwnerName as String] as? String)
            guard let resolvedName = appName, !resolvedName.isEmpty else {
                return ["found": false]
            }
            var out: [String: Any] = [
                "found": true,
                "window_id": widInt,
                "pid": Int(ownerPid),
                "app_name": resolvedName,
            ]
            if let bid = app?.bundleIdentifier, !bid.isEmpty {
                out["bundle_id"] = bid
            }
            return out
        }
        return nil
    }
    // Fast path for on-screen windows; macOS omits off-screen/minimized/other-Space windows from .optionIncludingWindow,
    // so fall back to a single .optionAll query inside this same RPC to maintain 100% parity with handleListWindows.
    let directList = CGWindowListCopyWindowInfo([.optionIncludingWindow, .excludeDesktopElements], CGWindowID(widInt)) as? [[String: Any]] ?? []
    if let matched = matchOwner(in: directList) {
        return matched
    }
    let allList = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    return matchOwner(in: allList) ?? ["found": false]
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

private let sharedEventSource: CGEventSource? = CGEventSource(stateID: .hidSystemState)

private let oodaEventSourceTag: Int64 = 0x4F4F4441 // "OODA"

private final class InputLedger: @unchecked Sendable {
    static let shared = InputLedger()
    private let lock = NSLock()
    private var heldKeys: Set<CGKeyCode> = []
    private var heldButtons: Set<CGMouseButton> = []
    var enabled: Bool = true

    func trackKeyDown(_ kc: CGKeyCode) {
        guard enabled else { return }
        lock.lock(); heldKeys.insert(kc); lock.unlock()
    }
    func trackKeyUp(_ kc: CGKeyCode) {
        lock.lock(); heldKeys.remove(kc); lock.unlock()
    }
    func trackButtonDown(_ btn: CGMouseButton) {
        guard enabled else { return }
        lock.lock(); heldButtons.insert(btn); lock.unlock()
    }
    func trackButtonUp(_ btn: CGMouseButton) {
        lock.lock(); heldButtons.remove(btn); lock.unlock()
    }
    func releaseAll() {
        lock.lock()
        let keys = Array(heldKeys)
        let btns = Array(heldButtons)
        heldKeys.removeAll()
        heldButtons.removeAll()
        lock.unlock()
        guard !keys.isEmpty || !btns.isEmpty else { return }
        let src = CGEventSource(stateID: .hidSystemState)
        src?.userData = oodaEventSourceTag
        for kc in keys {
            if let up = CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: false) {
                up.flags = []
                up.post(tap: .cghidEventTap)
            }
        }
        let loc = CGEvent(source: nil)?.location ?? .zero
        for btn in btns {
            let upType: CGEventType = btn == .right ? .rightMouseUp : (btn == .center ? .otherMouseUp : .leftMouseUp)
            if let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: loc, mouseButton: btn) {
                up.post(tap: .cghidEventTap)
            }
        }
    }
}

private func eventSource() throws -> CGEventSource {
    if let src = sharedEventSource ?? CGEventSource(stateID: .hidSystemState) {
        src.userData = oodaEventSourceTag
        return src
    }
    throw HelperError(message: "Failed to create CGEventSource", code: "EVENT_SOURCE_ERROR")
}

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

    let src = try eventSource()
    if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        move.flags = flags
        move.post(tap: .cghidEventTap)
    }
    sleepMs(1)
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
        sleepMs(3)
        up.post(tap: .cghidEventTap)
        if i < clicks { sleepMs(8) }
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
    let spacingMs = quietMs > 0 ? quietMs : 6.0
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
    let src = try eventSource()
    let fromPt = CGPoint(x: fx, y: fy)
    let toPt = CGPoint(x: tx, y: ty)
    if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: fromPt, mouseButton: .left) {
        move.flags = flags
        move.post(tap: .cghidEventTap)
    }
    sleepMs(4)
    if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: fromPt, mouseButton: .left) {
        down.flags = flags
        InputLedger.shared.trackButtonDown(.left)
        down.post(tap: .cghidEventTap)
    }
    defer { InputLedger.shared.releaseAll() }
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
        InputLedger.shared.trackButtonUp(.left)
    }
    return ["ok": true]
}

private func handleScroll(_ params: [String: Any]) throws -> [String: Any] {
    guard let dir = strParam(params, "direction")?.lowercased() else {
        throw HelperError(message: "scroll requires direction", code: "INVALID_PARAMS")
    }
    let amount = max(1, intParam(params, "amount") ?? 5)
    let src = try eventSource()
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
        InputLedger.shared.trackKeyDown(kc)
        defer { InputLedger.shared.trackKeyUp(kc) }
        down.post(tap: .cghidEventTap)
        sleepMs(holdMs > 0 ? holdMs : 6)
        up.post(tap: .cghidEventTap)
    } else if let onlyMod = parsed.onlyMod {
        guard let down = CGEvent(keyboardEventSource: src, virtualKey: onlyMod, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: onlyMod, keyDown: false) else {
            throw HelperError(message: "Failed to construct modifier CGEvent", code: "EVENT_ERROR")
        }
        down.flags = parsed.flags
        InputLedger.shared.trackKeyDown(onlyMod)
        defer { InputLedger.shared.trackKeyUp(onlyMod) }
        down.post(tap: .cghidEventTap)
        sleepMs(holdMs > 0 ? holdMs : 6)
        up.flags = []
        up.post(tap: .cghidEventTap)
    }
}

private func handleKeyHold(_ params: [String: Any]) throws -> [String: Any] {
    guard let keyName = strParam(params, "key")?.lowercased() else {
        throw HelperError(message: "keyHold requires key", code: "INVALID_PARAMS")
    }
    let isDown = boolParam(params, "down") ?? true
    let kc: CGKeyCode
    var flags: CGEventFlags = []
    if let mod = modifierKeycodes[keyName] {
        kc = mod.0
        if isDown { flags = mod.1 }
    } else if let code = keycodeMap[keyName] {
        kc = code
    } else {
        throw HelperError(message: "Unsupported key token: \(keyName)", code: "UNSUPPORTED_KEY")
    }
    let src = try eventSource()
    guard let ev = CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: isDown) else {
        throw HelperError(message: "Failed to construct keyHold CGEvent", code: "EVENT_ERROR")
    }
    ev.flags = flags
    if isDown { InputLedger.shared.trackKeyDown(kc) }
    ev.post(tap: .cghidEventTap)
    if !isDown { InputLedger.shared.trackKeyUp(kc) }
    return ["ok": true, "key": keyName, "down": isDown]
}

private func postKeyChord(_ chord: String, holdMs: Double) throws {
    let parsed = try parseKeyChord(chord)
    let src = try eventSource()
    try postParsedChord(parsed, src: src, holdMs: holdMs)
}

private func handlePressKeys(_ params: [String: Any]) throws -> [String: Any] {
    guard let keys = params["keys"] as? [String], !keys.isEmpty else {
        throw HelperError(message: "pressKeys requires non-empty keys", code: "INVALID_PARAMS")
    }
    // Pre-validate every chord BEFORE posting any key so UNSUPPORTED_KEY is strictly pre-dispatch.
    let parsed = try keys.map { try parseKeyChord($0) }
    let src = try eventSource()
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
    let src = try eventSource()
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

private func resolveAppBundleUrl(_ appName: String) -> URL? {
    let trimmed = appName.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return nil }
    let expanded = (trimmed as NSString).expandingTildeInPath
    let fm = FileManager.default
    if expanded.hasPrefix("/") && fm.fileExists(atPath: expanded) {
        return URL(fileURLWithPath: expanded)
    }
    if let running = findMatchingApp(pid: nil, appName: trimmed), let url = running.bundleURL {
        return url
    }
    if trimmed.contains(".") {
        let wsUrl: URL? = Thread.isMainThread
            ? NSWorkspace.shared.urlForApplication(withBundleIdentifier: trimmed)
            : DispatchQueue.main.sync { NSWorkspace.shared.urlForApplication(withBundleIdentifier: trimmed) }
        if let url = wsUrl { return url }
    }
    let lower = trimmed.lowercased()
    let targetWithExt = lower.hasSuffix(".app") ? lower : "\(lower).app"
    let dirs = [
        "/Applications",
        "/System/Applications",
        "/System/Applications/Utilities",
        (NSHomeDirectory() as NSString).appendingPathComponent("Applications"),
        "/System/Library/CoreServices/Applications",
    ]
    for dir in dirs {
        guard let entries = try? fm.contentsOfDirectory(atPath: dir) else { continue }
        for entry in entries {
            let entryLower = entry.lowercased()
            if entryLower == targetWithExt || (entryLower.hasSuffix(".app") && String(entryLower.dropLast(4)) == lower) {
                return URL(fileURLWithPath: (dir as NSString).appendingPathComponent(entry))
            }
        }
    }
    return nil
}

private func pidHasOnScreenWindow(_ pid: pid_t) -> Bool {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    for info in list {
        guard let ownerPid = info[kCGWindowOwnerPID as String] as? Int32, ownerPid == pid else { continue }
        let layer = info[kCGWindowLayer as String] as? Int ?? 0
        if layer != 0 { continue }
        if let bDict = info[kCGWindowBounds as String] as? [String: Any],
           let rect = CGRect(dictionaryRepresentation: bDict as CFDictionary),
           rect.width > 0 && rect.height > 0 {
            return true
        }
    }
    return false
}

private func handleLaunchApp(_ params: [String: Any]) async throws -> [String: Any] {
    guard let appName = strParam(params, "app") else {
        throw HelperError(message: "launchApp requires app", code: "INVALID_PARAMS")
    }
    guard let appUrl = resolveAppBundleUrl(appName) else {
        throw HelperError(message: "Application bundle '\(appName)' not found locally", code: "APP_BUNDLE_NOT_FOUND")
    }
    let openPaths = params["openPaths"] as? [String] ?? []
    let newInstance = boolParam(params, "newInstance") ?? false
    let waitForWindow = boolParam(params, "waitForWindow") ?? true
    let timeoutMs = numParam(params, "timeoutMs") ?? 5000.0

    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = true
    cfg.createsNewApplicationInstance = newInstance

    let launched: NSRunningApplication
    if !openPaths.isEmpty {
        let urls = openPaths.map { URL(fileURLWithPath: $0) }
        launched = try await NSWorkspace.shared.open(urls, withApplicationAt: appUrl, configuration: cfg)
    } else {
        launched = try await NSWorkspace.shared.openApplication(at: appUrl, configuration: cfg)
    }

    let pid = launched.processIdentifier
    if waitForWindow && timeoutMs > 0 {
        let deadline = CFAbsoluteTimeGetCurrent() + (timeoutMs / 1000.0)
        while CFAbsoluteTimeGetCurrent() < deadline {
            if pidHasOnScreenWindow(pid) {
                break
            }
            sleepMs(15)
        }
    }
    _ = DispatchQueue.main.sync { launched.activate(options: [.activateAllWindows]) }
    var res: [String: Any] = [
        "ok": true,
        "app": launched.localizedName ?? appName,
        "pid": Int(pid),
    ]
    if let bid = launched.bundleIdentifier { res["bundle_id"] = bid }
    return res
}

// MARK: - Native ScreenCaptureKit Capture (Persistent SCStream Ring Buffer + SCScreenshotManager Fallback)

private func encodeCGImage(_ cgImg: CGImage, format: String, quality: Double) throws -> Data {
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
    return data as Data
}

private func downscaleCGImage(_ img: CGImage, maxDim: Int) -> CGImage {
    guard maxDim > 0 else { return img }
    let w = img.width
    let h = img.height
    let longest = max(w, h)
    guard longest > maxDim else { return img }
    let ratio = Double(maxDim) / Double(longest)
    let outW = max(1, Int(round(Double(w) * ratio)))
    let outH = max(1, Int(round(Double(h) * ratio)))
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    guard let ctx = CGContext(data: nil, width: outW, height: outH, bitsPerComponent: 8, bytesPerRow: 0, space: colorSpace, bitmapInfo: bitmapInfo) else {
        return img
    }
    ctx.interpolationQuality = .medium
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: outW, height: outH))
    return ctx.makeImage() ?? img
}

private final class ScreenStreamBuffer: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    static let shared = ScreenStreamBuffer()
    private let cond = NSCondition()
    private let sampleQueue = DispatchQueue(label: "ooda.macos.scstream.samples", qos: .userInteractive)
    private let idleQueue = DispatchQueue(label: "ooda.macos.scstream.idle", qos: .utility)

    private var stream: SCStream?
    private var displayID: CGDirectDisplayID = 0
    private var displayFrame: CGRect = .zero
    private var scaleFactor: Double = 1.0
    private var excludedWindowIds: Set<CGWindowID> = []
    private var latestPixelBuffer: CVPixelBuffer?
    private var latestImage: CGImage?
    private var latestImageSeq: UInt64 = 0
    private var frameSeq: UInt64 = 0
    private var lastAccessAt: CFAbsoluteTime = 0
    private var starting = false
    private var idleTimer: DispatchSourceTimer?
    private let idleTimeoutSec: CFAbsoluteTime = 30.0

    func currentSeq() -> (seq: UInt64, active: Bool) {
        cond.lock()
        defer { cond.unlock() }
        lastAccessAt = CFAbsoluteTimeGetCurrent()
        return (frameSeq, stream != nil && (latestPixelBuffer != nil || latestImage != nil))
    }

    func waitForChange(sinceSeq: UInt64?, timeoutMs: Double, settleMs: Double) -> [String: Any] {
        cond.lock()
        lastAccessAt = CFAbsoluteTimeGetCurrent()
        guard stream != nil else {
            let seq = frameSeq
            cond.unlock()
            return ["changed": false, "streamActive": false, "seq": Int(seq)]
        }
        let base = sinceSeq ?? frameSeq
        let deadline = Date(timeIntervalSinceNow: max(0.001, timeoutMs / 1000.0))
        while frameSeq <= base && stream != nil {
            if !cond.wait(until: deadline) { break }
        }
        let changed = frameSeq > base
        if changed && settleMs > 0 {
            let settleSec = settleMs / 1000.0
            while Date() < deadline && stream != nil {
                let seqBefore = frameSeq
                let stepUntil = min(deadline, Date(timeIntervalSinceNow: settleSec))
                _ = cond.wait(until: stepUntil)
                if frameSeq == seqBefore { break }
            }
        }
        let finalSeq = frameSeq
        let active = stream != nil
        cond.unlock()
        return ["changed": changed, "streamActive": active, "seq": Int(finalSeq)]
    }

    func grab(displayID: CGDirectDisplayID, displayFrame: CGRect, scale: Double, excludedWindowIds: Set<CGWindowID>) -> (image: CGImage, seq: UInt64)? {
        cond.lock()
        lastAccessAt = CFAbsoluteTimeGetCurrent()
        guard self.stream != nil,
              self.displayID == displayID,
              self.displayFrame == displayFrame,
              abs(self.scaleFactor - scale) < 0.01,
              self.excludedWindowIds == excludedWindowIds else {
            cond.unlock()
            return nil
        }
        if let cached = self.latestImage, self.latestImageSeq == self.frameSeq {
            let seq = self.frameSeq
            cond.unlock()
            return (cached, seq)
        }
        guard let pb = self.latestPixelBuffer else {
            cond.unlock()
            return nil
        }
        let seq = self.frameSeq
        cond.unlock()
        // Materialize CGImage lazily on demand so unread SCStream frames spend 0 conversion CPU.
        var cgImg: CGImage?
        let statusVt = VTCreateCGImageFromCVPixelBuffer(pb, options: nil, imageOut: &cgImg)
        guard statusVt == noErr, let img = cgImg else { return nil }
        cond.lock()
        if self.frameSeq == seq {
            self.latestImage = img
            self.latestImageSeq = seq
        }
        cond.unlock()
        return (img, seq)
    }

    func ensureStartedAsync(display: SCDisplay, scale: Double, excludedWindows: [SCWindow], excludedWindowIds: Set<CGWindowID>) {
        cond.lock()
        lastAccessAt = CFAbsoluteTimeGetCurrent()
        let sameDisplay = (stream != nil && displayID == display.displayID && displayFrame == display.frame && abs(scaleFactor - scale) < 0.01)
        if sameDisplay && self.excludedWindowIds == excludedWindowIds {
            cond.unlock()
            return
        }
        if starting {
            cond.unlock()
            return
        }
        if sameDisplay, let activeStream = stream {
            // Fast path: update SCContentFilter in place without tearing down SCStream.
            starting = true
            latestPixelBuffer = nil
            latestImage = nil
            latestImageSeq = 0
            cond.unlock()
            Task {
                do {
                    let filter = SCContentFilter(display: display, excludingWindows: excludedWindows)
                    try await activeStream.updateContentFilter(filter)
                    self.finishFilterUpdate(activeStream: activeStream, excludedWindowIds: excludedWindowIds)
                } catch {
                    self.failStart()
                }
            }
            return
        }
        starting = true
        let oldStream = stream
        stream = nil
        latestPixelBuffer = nil
        latestImage = nil
        latestImageSeq = 0
        self.excludedWindowIds = []
        cond.unlock()

        Task {
            if let old = oldStream {
                try? await old.stopCapture()
            }
            do {
                let filter = SCContentFilter(display: display, excludingWindows: excludedWindows)
                let cfg = SCStreamConfiguration()
                cfg.width = max(1, Int(round(Double(display.frame.width) * scale)))
                cfg.height = max(1, Int(round(Double(display.frame.height) * scale)))
                cfg.minimumFrameInterval = CMTime(value: 1, timescale: 60)
                cfg.queueDepth = 3
                cfg.showsCursor = true
                cfg.pixelFormat = kCVPixelFormatType_32BGRA

                let scStream = SCStream(filter: filter, configuration: cfg, delegate: self)
                try scStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.sampleQueue)
                try await scStream.startCapture()

                self.finishStart(scStream: scStream, display: display, scale: scale, excludedWindowIds: excludedWindowIds)
            } catch {
                self.failStart()
            }
        }
    }

    private func finishStart(scStream: SCStream, display: SCDisplay, scale: Double, excludedWindowIds: Set<CGWindowID>) {
        cond.lock()
        stream = scStream
        displayID = display.displayID
        displayFrame = display.frame
        scaleFactor = scale
        self.excludedWindowIds = excludedWindowIds
        lastAccessAt = CFAbsoluteTimeGetCurrent()
        starting = false
        startIdleMonitorLocked()
        cond.unlock()
    }

    private func finishFilterUpdate(activeStream: SCStream, excludedWindowIds: Set<CGWindowID>) {
        cond.lock()
        if self.stream === activeStream {
            self.excludedWindowIds = excludedWindowIds
        }
        self.starting = false
        cond.unlock()
    }

    private func failStart() {
        cond.lock()
        starting = false
        cond.unlock()
    }

    private func startIdleMonitorLocked() {
        if idleTimer != nil { return }
        let t = DispatchSource.makeTimerSource(queue: idleQueue)
        t.schedule(deadline: .now() + 5.0, repeating: 5.0)
        t.setEventHandler { [weak self] in
            guard let self = self else { return }
            self.cond.lock()
            let shouldStop = self.stream != nil && (CFAbsoluteTimeGetCurrent() - self.lastAccessAt) > self.idleTimeoutSec
            let toStop = shouldStop ? self.stream : nil
            if shouldStop {
                self.stream = nil
                self.latestPixelBuffer = nil
                self.latestImage = nil
                self.latestImageSeq = 0
                self.idleTimer?.cancel()
                self.idleTimer = nil
                self.cond.broadcast()
            }
            self.cond.unlock()
            if let s = toStop {
                Task { try? await s.stopCapture() }
            }
        }
        t.resume()
        idleTimer = t
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let statusRaw = attachments.first?[.status] as? Int,
              let status = SCFrameStatus(rawValue: statusRaw),
              status == .complete else {
            return
        }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        cond.lock()
        if self.stream === stream {
            self.latestPixelBuffer = pixelBuffer
            self.latestImage = nil
            self.frameSeq &+= 1
            self.cond.broadcast()
        }
        cond.unlock()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        cond.lock()
        if self.stream === stream {
            self.stream = nil
            self.latestPixelBuffer = nil
            self.latestImage = nil
            self.latestImageSeq = 0
            self.idleTimer?.cancel()
            self.idleTimer = nil
            self.cond.broadcast()
        }
        cond.unlock()
    }
}

private func handleFrameSeq() -> [String: Any] {
    let info = ScreenStreamBuffer.shared.currentSeq()
    return ["seq": Int(info.seq), "streamActive": info.active]
}

private func handleWaitForChange(_ params: [String: Any]) -> [String: Any] {
    let sinceSeq = intParam(params, "sinceSeq").map { UInt64(max(0, $0)) }
    let timeoutMs = numParam(params, "timeoutMs") ?? 250.0
    let settleMs = numParam(params, "settleMs") ?? 16.0
    return ScreenStreamBuffer.shared.waitForChange(sinceSeq: sinceSeq, timeoutMs: timeoutMs, settleMs: settleMs)
}

private final class CaptureCache {
    static let shared = CaptureCache()
    private var displays: [SCDisplay] = []
    private var windows: [SCWindow] = []
    private var fetchedAt: CFAbsoluteTime = 0

    func getContent(forceRefresh: Bool = false, maxAgeSec: CFAbsoluteTime = 5.0) async throws -> (displays: [SCDisplay], windows: [SCWindow]) {
        let now = CFAbsoluteTimeGetCurrent()
        if !forceRefresh && !displays.isEmpty && (now - fetchedAt) < maxAgeSec {
            return (displays, windows)
        }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        displays = content.displays
        windows = content.windows
        fetchedAt = now
        return (displays, windows)
    }

    func getDisplays(forceRefresh: Bool = false) async throws -> [SCDisplay] {
        return try await getContent(forceRefresh: forceRefresh).displays
    }
}

private final class DirtyGridTracker: @unchecked Sendable {
    static let shared = DirtyGridTracker()
    static let cols = 64
    static let rows = 36
    private let lock = NSLock()
    private var prevGrids: [String: [UInt8]] = [:]
    private var stalls: [String: Int] = [:]

    struct DiffOutcome {
        let isBaseline: Bool
        let unchanged: Bool
        let stallCount: Int
        let changedRatio: Double
        let dirtyRectPx: CGRect?
    }

    static func computeLumaGrid(_ img: CGImage) -> [UInt8] {
        let count = cols * rows
        var buf = [UInt8](repeating: 0, count: count)
        let cs = CGColorSpaceCreateDeviceGray()
        if let ctx = CGContext(data: &buf, width: cols, height: rows, bitsPerComponent: 8, bytesPerRow: cols, space: cs, bitmapInfo: CGImageAlphaInfo.none.rawValue) {
            ctx.interpolationQuality = .low
            ctx.draw(img, in: CGRect(x: 0, y: 0, width: cols, height: rows))
        }
        return buf
    }

    func compare(key: String, image: CGImage, reset: Bool, threshold: UInt8 = 12, padPx: Int = 24) -> DiffOutcome {
        let curr = Self.computeLumaGrid(image)
        lock.lock()
        defer { lock.unlock() }
        if reset || prevGrids[key] == nil {
            prevGrids[key] = curr
            stalls[key] = 0
            return DiffOutcome(isBaseline: true, unchanged: false, stallCount: 0, changedRatio: 1.0, dirtyRectPx: nil)
        }
        let prev = prevGrids[key]!
        let total = Self.cols * Self.rows
        var changed = 0
        var minR = Self.rows, maxR = -1, minC = Self.cols, maxC = -1
        for r in 0..<Self.rows {
            let rowOff = r * Self.cols
            for c in 0..<Self.cols {
                let idx = rowOff + c
                let a = curr[idx], b = prev[idx]
                let d = a >= b ? a - b : b - a
                if d >= threshold {
                    changed += 1
                    if r < minR { minR = r }
                    if r > maxR { maxR = r }
                    if c < minC { minC = c }
                    if c > maxC { maxC = c }
                }
            }
        }
        if changed == 0 {
            let s = (stalls[key] ?? 0) + 1
            stalls[key] = s
            return DiffOutcome(isBaseline: false, unchanged: true, stallCount: s, changedRatio: 0.0, dirtyRectPx: nil)
        }
        prevGrids[key] = curr
        stalls[key] = 0
        let w = Double(image.width), h = Double(image.height)
        let x0 = max(0.0, floor(Double(minC) * w / Double(Self.cols)) - Double(padPx))
        let y0 = max(0.0, floor(Double(minR) * h / Double(Self.rows)) - Double(padPx))
        let x1 = min(w, ceil(Double(maxC + 1) * w / Double(Self.cols)) + Double(padPx))
        let y1 = min(h, ceil(Double(maxR + 1) * h / Double(Self.rows)) + Double(padPx))
        let rect = CGRect(x: x0, y: y0, width: max(1.0, x1 - x0), height: max(1.0, y1 - y0)).integral
        return DiffOutcome(isBaseline: false, unchanged: false, stallCount: 0, changedRatio: Double(changed) / Double(total), dirtyRectPx: rect)
    }
}

private let somDigit5x7: [Character: [UInt8]] = [
    "0": [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
    "1": [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
    "2": [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
    "3": [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
    "4": [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
    "5": [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
    "6": [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110],
    "7": [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
    "8": [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
    "9": [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110],
]

private func renderSomOverlay(image: CGImage, captureLogicalBounds: CGRect, appName: String?, maxBadges: Int) -> (image: CGImage, badges: [[String: Any]]) {
    guard AXIsProcessTrusted() else { return (image, []) }
    let app: NSRunningApplication?
    if let name = appName, !name.isEmpty {
        app = findMatchingApp(pid: nil, appName: name)
    } else {
        app = DispatchQueue.main.sync { NSWorkspace.shared.frontmostApplication }
    }
    guard let targetApp = app,
          let resolved = try? resolveTargetWindow(app: targetApp, windowId: nil) else {
        return (image, [])
    }
    let entries = collectAxNodes(root: resolved.window, maxNodes: 800, includeActions: false)
    let w = image.width, h = image.height
    let scaleX = Double(w) / max(1.0, Double(captureLogicalBounds.width))
    let scaleY = Double(h) / max(1.0, Double(captureLogicalBounds.height))

    let cs = CGColorSpaceCreateDeviceRGB()
    var pixels = [UInt8](repeating: 0, count: w * h * 4)
    guard let ctx = CGContext(data: &pixels, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        return (image, [])
    }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))

    func setPx(_ x: Int, _ y: Int, _ r: UInt8, _ g: UInt8, _ b: UInt8) {
        if x < 0 || y < 0 || x >= w || y >= h { return }
        let off = (y * w + x) * 4
        pixels[off] = r; pixels[off + 1] = g; pixels[off + 2] = b; pixels[off + 3] = 255
    }
    func fillRect(_ rx: Int, _ ry: Int, _ rw: Int, _ rh: Int, _ r: UInt8, _ g: UInt8, _ b: UInt8) {
        let x0 = max(0, rx), y0 = max(0, ry), x1 = min(w, rx + rw), y1 = min(h, ry + rh)
        guard x0 < x1 && y0 < y1 else { return }
        for yy in y0..<y1 {
            for xx in x0..<x1 { setPx(xx, yy, r, g, b) }
        }
    }
    func strokeRect(_ rx: Int, _ ry: Int, _ rw: Int, _ rh: Int, _ r: UInt8, _ g: UInt8, _ b: UInt8) {
        fillRect(rx, ry, rw, 1, r, g, b)
        fillRect(rx, ry + rh - 1, rw, 1, r, g, b)
        fillRect(rx, ry, 1, rh, r, g, b)
        fillRect(rx + rw - 1, ry, 1, rh, r, g, b)
    }

    var placed: [CGRect] = []
    var badges: [[String: Any]] = []
    let cap = maxBadges > 0 ? maxBadges : Int.max
    let canvas = CGRect(x: 0, y: 0, width: w, height: h)
    var num = 0

    for el in entries {
        if num >= cap { break }
        if el.sensitive || !el.actionable { continue }
        guard let b = el.bounds, b.intersects(captureLogicalBounds) else { continue }
        let ix = Int(round((Double(b.origin.x) - Double(captureLogicalBounds.origin.x)) * scaleX))
        let iy = Int(round((Double(b.origin.y) - Double(captureLogicalBounds.origin.y)) * scaleY))
        let iw = max(4, Int(round(Double(b.size.width) * scaleX)))
        let ih = max(4, Int(round(Double(b.size.height) * scaleY)))

        num += 1
        let label = String(num)
        let sc = 2
        let gw = 5 * sc, gh = 7 * sc, gap = sc, px = 3, py = 2
        let bw = label.count * gw + max(0, label.count - 1) * gap + px * 2
        let bh = gh + py * 2

        func clamp(_ r: CGRect) -> CGRect {
            var x = r.origin.x, y = r.origin.y
            if x < 0 { x = 0 }
            if y < 0 { y = 0 }
            if x + r.width > canvas.width { x = max(0, canvas.width - r.width) }
            if y + r.height > canvas.height { y = max(0, canvas.height - r.height) }
            return CGRect(x: x, y: y, width: min(r.width, canvas.width), height: min(r.height, canvas.height))
        }
        let cand = CGRect(x: ix, y: iy, width: bw, height: bh)
        var rect = clamp(cand)
        if placed.contains(where: { $0.intersects(rect) }) {
            let stepX = max(Double(bw) + 2, 12)
            let stepY = max(Double(bh) + 2, 12)
            outer: for radius in 1...3 {
                for dy in -radius...radius {
                    for dx in -radius...radius {
                        if abs(dx) != radius && abs(dy) != radius { continue }
                        let tryR = clamp(cand.offsetBy(dx: Double(dx) * stepX, dy: Double(dy) * stepY))
                        if !tryR.isEmpty && !placed.contains(where: { $0.intersects(tryR) }) {
                            rect = tryR
                            break outer
                        }
                    }
                }
            }
        }
        placed.append(rect)

        strokeRect(ix, iy, iw, ih, 28, 78, 216)
        fillRect(Int(rect.origin.x), Int(rect.origin.y), Int(rect.width), Int(rect.height), 28, 78, 216)
        strokeRect(Int(rect.origin.x), Int(rect.origin.y), Int(rect.width), Int(rect.height), 255, 255, 255)
        var cx = Int(rect.origin.x) + px
        let cy = Int(rect.origin.y) + py
        for ch in label {
            if let rows = somDigit5x7[ch] {
                for ry in 0..<7 {
                    let bits = rows[ry]
                    for rx in 0..<5 {
                        if ((bits >> (4 - rx)) & 1) != 0 {
                            fillRect(cx + rx * sc, cy + ry * sc, sc, sc, 255, 255, 255)
                        }
                    }
                }
            }
            cx += gw + gap
        }
        var entry: [String: Any] = [
            "number": num,
            "role": el.role,
            "id": el.id,
            "bounds": ["x": b.origin.x, "y": b.origin.y, "width": b.size.width, "height": b.size.height],
        ]
        if let lbl = el.label { entry["label"] = lbl }
        if let pt = el.parentTitle { entry["parentTitle"] = pt }
        badges.append(entry)
    }
    return (ctx.makeImage() ?? image, badges)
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
    let dirtyRoi = boolParam(params, "dirtyRoi") ?? false
    let resetDiff = boolParam(params, "resetDiff") ?? false
    let roiMaxRatio = numParam(params, "roiMaxRatio") ?? 0.30
    let som = boolParam(params, "som") ?? false
    let somApp = strParam(params, "somApp")
    let somMaxBadges = intParam(params, "somMaxBadges") ?? 48
    let excludePids = Set((params["excludePids"] as? [Any] ?? []).compactMap { v -> Int32? in
        if let i = v as? Int { return Int32(i) }
        if let n = v as? NSNumber { return n.int32Value }
        return nil
    })
    let excludeApps = Set((params["excludeApps"] as? [String] ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty })

    let reqRect = CGRect(x: bx, y: by, width: bw, height: bh)
    let wantExclude = !excludePids.isEmpty || !excludeApps.isEmpty
    var content = try await CaptureCache.shared.getContent(forceRefresh: !excludePids.isEmpty, maxAgeSec: wantExclude ? 2.0 : 5.0)
    var match = content.displays.first(where: { $0.frame.contains(reqRect) || ($0.frame.intersects(reqRect) && reqRect.intersection($0.frame).width >= bw - 1 && reqRect.intersection($0.frame).height >= bh - 1) })
    if match == nil {
        content = try await CaptureCache.shared.getContent(forceRefresh: true)
        match = content.displays.first(where: { $0.frame.contains(reqRect) || ($0.frame.intersects(reqRect) && reqRect.intersection($0.frame).width >= bw - 1 && reqRect.intersection($0.frame).height >= bh - 1) })
    }
    guard let disp = match else {
        throw HelperError(message: "Bounds span multiple displays or lie outside active displays", code: "MULTI_DISPLAY_SPAN")
    }

    let excludedWindows: [SCWindow] = wantExclude ? content.windows.filter { win in
        guard let app = win.owningApplication else { return false }
        // Only exclude real visible windows overlapping the capture rect; skip 0x0/1x1/hidden system agent windows
        // (e.g. CoreServicesUIAgent) so the warm SCStream fast path stays active when nothing sensitive is on screen.
        guard win.isOnScreen, win.frame.width > 10, win.frame.height > 10, win.frame.intersects(reqRect) else { return false }
        if excludePids.contains(app.processID) { return true }
        let name = app.applicationName.lowercased()
        let bid = app.bundleIdentifier.lowercased()
        return excludeApps.contains(name) || (!bid.isEmpty && excludeApps.contains(bid))
    } : []

    var scale = 1.0
    if let mode = CGDisplayCopyDisplayMode(disp.displayID), disp.frame.width > 0 {
        let s = Double(mode.pixelWidth) / Double(disp.frame.width)
        if s.isFinite && s > 0 { scale = s }
    }

    let boundsKey = "\(Int(bx)),\(Int(by)),\(Int(bw)),\(Int(bh)):\(maxDim)"

    // Fast path: grab directly from the warm persistent SCStream dirty-frame ring buffer when no active window exclusion is needed.
    var rawImg: CGImage? = nil
    var frameSeq: UInt64? = nil
    var captureSource = "screenshot"

    let excludedWindowIds = Set(excludedWindows.map { $0.windowID })

    if includeCursor {
        if let buffered = ScreenStreamBuffer.shared.grab(displayID: disp.displayID, displayFrame: disp.frame, scale: scale, excludedWindowIds: excludedWindowIds) {
            frameSeq = buffered.seq
            captureSource = "scstream"
            let pxX = max(0.0, (bx - disp.frame.origin.x) * scale)
            let pxY = max(0.0, (by - disp.frame.origin.y) * scale)
            let pxW = min(Double(buffered.image.width) - pxX, bw * scale)
            let pxH = min(Double(buffered.image.height) - pxY, bh * scale)
            if pxW >= 1, pxH >= 1,
               let cropped = buffered.image.cropping(to: CGRect(x: pxX, y: pxY, width: pxW, height: pxH).integral) {
                rawImg = downscaleCGImage(cropped, maxDim: maxDim)
            }
        } else {
            ScreenStreamBuffer.shared.ensureStartedAsync(display: disp, scale: scale, excludedWindows: excludedWindows, excludedWindowIds: excludedWindowIds)
        }
    }

    if rawImg == nil {
        var outW = bw * scale
        var outH = bh * scale
        if maxDim > 0 && max(outW, outH) > Double(maxDim) {
            let ratio = Double(maxDim) / max(outW, outH)
            outW *= ratio
            outH *= ratio
        }
        let filter = SCContentFilter(display: disp, excludingWindows: excludedWindows)
        let cfg = SCStreamConfiguration()
        cfg.sourceRect = CGRect(x: bx - disp.frame.origin.x, y: by - disp.frame.origin.y, width: bw, height: bh)
        cfg.width = max(1, Int(round(outW)))
        cfg.height = max(1, Int(round(outH)))
        cfg.showsCursor = includeCursor
        cfg.scalesToFit = true
        rawImg = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        captureSource = "screenshot"
    }

    guard var finalImg = rawImg else {
        throw HelperError(message: "Failed to capture image", code: "CAPTURE_ERROR")
    }

    var out: [String: Any] = [
        "mimeType": format == "png" ? "image/png" : "image/jpeg",
        "captureSource": captureSource,
    ]
    if let seq = frameSeq { out["frameSeq"] = Int(seq) }

    if dirtyRoi {
        let diff = DirtyGridTracker.shared.compare(key: boundsKey, image: finalImg, reset: resetDiff)
        out["unchanged"] = diff.unchanged
        out["stallCount"] = diff.stallCount
        out["changedRatio"] = (diff.changedRatio * 10000).rounded() / 10000
        if !diff.isBaseline && !diff.unchanged, let dirtyRect = diff.dirtyRectPx {
            let fullArea = Double(finalImg.width * finalImg.height)
            let dirtyArea = Double(dirtyRect.width * dirtyRect.height)
            if fullArea > 0 && (dirtyArea / fullArea) < roiMaxRatio,
               let roiImg = finalImg.cropping(to: dirtyRect) {
                let origW = finalImg.width, origH = finalImg.height
                finalImg = roiImg
                out["roiCropped"] = true
                out["uncroppedWidth"] = origW
                out["uncroppedHeight"] = origH
                out["roiOrigin"] = [
                    "x": dirtyRect.origin.x,
                    "y": dirtyRect.origin.y,
                    "width": dirtyRect.width,
                    "height": dirtyRect.height,
                ]
            } else {
                out["roiCropped"] = false
            }
        } else {
            out["roiCropped"] = false
        }
    }

    if som {
        let overlay = renderSomOverlay(image: finalImg, captureLogicalBounds: reqRect, appName: somApp, maxBadges: somMaxBadges)
        finalImg = overlay.image
        out["somBadges"] = overlay.badges
    }

    let encoded = try encodeCGImage(finalImg, format: format, quality: quality)
    out["base64"] = encoded.base64EncodedString()
    out["width"] = finalImg.width
    out["height"] = finalImg.height
    return out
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

private struct AxNodeEntry {
    let element: AXUIElement
    let id: String
    let role: String
    let label: String?
    let parentTitle: String?
    let sensitive: Bool
    let identifier: String?
    let value: String?
    let enabled: Bool?
    let focused: Bool?
    let actionable: Bool
    let bounds: CGRect?
    let actions: [String]
}

private struct AxTargetSpec {
    let id: String?
    let query: String?
    let role: String?
    let index: Int
}

private func parseAxTarget(_ raw: Any) throws -> AxTargetSpec {
    if let s = raw as? String {
        let q = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else {
            throw HelperError(message: "AX target string cannot be empty", code: "INVALID_PARAMS")
        }
        return AxTargetSpec(id: nil, query: q, role: nil, index: 0)
    }
    guard let dict = raw as? [String: Any] else {
        throw HelperError(message: "AX target must be a string or { id?, query?, role?, index? }", code: "INVALID_PARAMS")
    }
    let id = strParam(dict, "id")
    let query = strParam(dict, "query")
    let role = strParam(dict, "role")
    let idx = max(0, intParam(dict, "index") ?? 0)
    guard id != nil || query != nil || role != nil else {
        throw HelperError(message: "AX target requires id, query, or role", code: "INVALID_PARAMS")
    }
    return AxTargetSpec(id: id, query: query, role: role, index: idx)
}

private func resolveTargetWindow(app: NSRunningApplication, windowId: Int?) throws -> (appEl: AXUIElement, window: AXUIElement, windowId: CGWindowID, windowTitle: String) {
    guard AXIsProcessTrusted() else {
        throw HelperError(message: "Accessibility permission not granted", code: "NO_ACCESSIBILITY")
    }
    let appEl = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(appEl, 1.0)

    var targetWin: AXUIElement? = nil
    if let wid = windowId {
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
    return (appEl, root, resolvedWid, winTitle)
}

private let axMetaLeafAttributes: CFArray = [
    kAXRoleAttribute,
    kAXSubroleAttribute,
    kAXTitleAttribute,
    kAXDescriptionAttribute,
    kAXHelpAttribute,
    kAXIdentifierAttribute,
    kAXEnabledAttribute,
    kAXFocusedAttribute,
    kAXPositionAttribute,
    kAXSizeAttribute,
] as CFArray

private let axMetaWithChildrenAttributes: CFArray = [
    kAXRoleAttribute,
    kAXSubroleAttribute,
    kAXTitleAttribute,
    kAXDescriptionAttribute,
    kAXHelpAttribute,
    kAXIdentifierAttribute,
    kAXEnabledAttribute,
    kAXFocusedAttribute,
    kAXPositionAttribute,
    kAXSizeAttribute,
    kAXChildrenAttribute,
] as CFArray

private func axExtractString(_ raw: Any?) -> String? {
    guard let v = raw else { return nil }
    if CFGetTypeID(v as CFTypeRef) == CFNullGetTypeID() || CFGetTypeID(v as CFTypeRef) == AXValueGetTypeID() {
        return nil
    }
    if let s = v as? String { return s.isEmpty ? nil : s }
    if let n = v as? NSNumber { return n.stringValue }
    return nil
}

private func axExtractBool(_ raw: Any?) -> Bool? {
    guard let v = raw else { return nil }
    if CFGetTypeID(v as CFTypeRef) == CFNullGetTypeID() || CFGetTypeID(v as CFTypeRef) == AXValueGetTypeID() {
        return nil
    }
    if let b = v as? Bool { return b }
    if let n = v as? NSNumber { return n.boolValue }
    return nil
}

private func axExtractBounds(_ posRaw: Any?, _ sizeRaw: Any?) -> CGRect? {
    guard let pVal = posRaw, let sVal = sizeRaw else { return nil }
    let pRef = pVal as CFTypeRef
    let sRef = sVal as CFTypeRef
    guard CFGetTypeID(pRef) == AXValueGetTypeID(), CFGetTypeID(sRef) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(pRef as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sRef as! AXValue, .cgSize, &sz),
          pt.x.isFinite, pt.y.isFinite, sz.width.isFinite, sz.height.isFinite,
          sz.width > 0, sz.height > 0 else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

private func axExtractChildren(_ raw: Any?) -> [AXUIElement]? {
    guard let v = raw else { return nil }
    if CFGetTypeID(v as CFTypeRef) == CFNullGetTypeID() || CFGetTypeID(v as CFTypeRef) == AXValueGetTypeID() {
        return nil
    }
    return v as? [AXUIElement]
}

private func isSensitiveAxNode(rawRole: String, rawSubrole: String?, identifier: String?, title: String?) -> Bool {
    let r = rawRole.lowercased()
    if r == "axsecuretextfield" || r.contains("password") || r.contains("secure") { return true }
    if let sr = rawSubrole?.lowercased(), sr == "axsecuretextfield" || sr.contains("password") || sr.contains("secure") { return true }
    if let idf = identifier?.lowercased(), idf.contains("password") || idf.contains("passcode") || idf.contains("secret") { return true }
    if let t = title?.lowercased(), (t == "password" || t.contains("password:") || t.contains("passcode")) { return true }
    return false
}

private func collectAxNodes(root: AXUIElement, maxNodes: Int = 1500, includeActions: Bool = true) -> [AxNodeEntry] {
    var entries: [AxNodeEntry] = []
    var queue: [(AXUIElement, Int, String?, Bool)] = [(root, 0, nil, false)]
    var head = 0
    var visited = 0
    var elemIdx = 0
    var batchSupported = true
    var consecutiveBatchFailures = 0

    while head < queue.count && visited < maxNodes {
        let (node, depth, parentTitle, ancestorSensitive) = queue[head]
        head += 1
        visited += 1

        let wantChildren = depth < 14
        let attrs = wantChildren ? axMetaWithChildrenAttributes : axMetaLeafAttributes
        let expectedCount = wantChildren ? 11 : 10
        var batchRef: CFArray?
        var rawRole: String
        var rawSubrole: String?
        var title: String?
        var desc: String?
        var help: String?
        var identifier: String?
        var enabled: Bool?
        var focused: Bool?
        var bounds: CGRect?
        var children: [AXUIElement]? = nil

        if batchSupported,
           AXUIElementCopyMultipleAttributeValues(node, attrs, AXCopyMultipleAttributeOptions(rawValue: 0), &batchRef) == .success,
           let values = batchRef as? [Any], values.count == expectedCount {
            consecutiveBatchFailures = 0
            rawRole = axExtractString(values[0]) ?? "AXUnknown"
            rawSubrole = axExtractString(values[1])
            title = axExtractString(values[2])
            desc = axExtractString(values[3])
            help = axExtractString(values[4])
            identifier = axExtractString(values[5])
            enabled = axExtractBool(values[6])
            focused = axExtractBool(values[7])
            bounds = axExtractBounds(values[8], values[9])
            if wantChildren {
                children = axExtractChildren(values[10])
            }
        } else {
            if batchSupported {
                consecutiveBatchFailures += 1
                if consecutiveBatchFailures >= 3 {
                    batchSupported = false
                }
            }
            // Safe scalar fallback for apps that do not support batched attribute reads.
            rawRole = axString(node, kAXRoleAttribute) ?? "AXUnknown"
            rawSubrole = axString(node, kAXSubroleAttribute)
            title = axString(node, kAXTitleAttribute)
            desc = axString(node, kAXDescriptionAttribute)
            help = axString(node, kAXHelpAttribute)
            identifier = axString(node, kAXIdentifierAttribute)
            enabled = axBool(node, kAXEnabledAttribute)
            focused = axBool(node, kAXFocusedAttribute)
            bounds = axBounds(node)
            if wantChildren {
                var childrenRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &childrenRef) == .success,
                   let list = childrenRef as? [AXUIElement] {
                    children = list
                }
            }
        }

        let role = shortRoleMap[rawRole] ?? rawRole.replacingOccurrences(of: "AX", with: "").lowercased()
        // Never request AXValue before sensitivity (including AXSecureTextField subrole) is classified.
        let sensitive = ancestorSensitive || isSensitiveAxNode(rawRole: rawRole, rawSubrole: rawSubrole, identifier: identifier, title: title ?? desc)
        let value = sensitive ? nil : axString(node, kAXValueAttribute)
        let label = sensitive ? nil : (title ?? desc ?? help)

        let knownActionableRole = actionableRoles.contains(role)
        var actions: [String] = []
        // On observation-only paths (readUi/SoM), skip AXUIElementCopyActionNames when actionability is already determined.
        if includeActions || (enabled != false && !sensitive && !knownActionableRole) {
            var actionsRef: CFArray?
            if AXUIElementCopyActionNames(node, &actionsRef) == .success, let list = actionsRef as? [String] {
                actions = list
            }
        }
        let hasPressAction = actions.contains("AXPress") || actions.contains("AXConfirm") || actions.contains("AXPick") || actions.contains("AXShowMenu")
        let actionable = (enabled != false) && !sensitive && (knownActionableRole || hasPressAction)

        if label != nil || value != nil || identifier != nil || actionable || sensitive {
            entries.append(AxNodeEntry(
                element: node,
                id: "elem_\(elemIdx)",
                role: role,
                label: label,
                parentTitle: sensitive ? nil : parentTitle,
                sensitive: sensitive,
                identifier: identifier,
                value: value,
                enabled: enabled,
                focused: focused,
                actionable: actionable,
                bounds: bounds,
                actions: actions
            ))
            elemIdx += 1
        }

        if wantChildren {
            var nextParent = parentTitle
            if !sensitive {
                if let t = title ?? desc, !t.isEmpty, t.count <= 48,
                   (rawRole == "AXWindow" || rawRole == "AXSheet" || rawRole == "AXDialog" || rawRole == "AXToolbar" || rawRole == "AXGroup" || rawRole == "AXTabGroup" || rawRole == "AXPopover" || rawRole == "AXRow" || rawRole == "AXTable") {
                    nextParent = t
                } else if rawRole == "AXSheet" {
                    nextParent = "Sheet"
                } else if rawRole == "AXDialog" {
                    nextParent = "Dialog"
                } else if rawRole == "AXToolbar" {
                    nextParent = "Toolbar"
                } else if rawRole == "AXPopover" {
                    nextParent = "Popover"
                }
            }
            if let children = children {
                for child in children {
                    if queue.count >= maxNodes * 2 { break }
                    queue.append((child, depth + 1, nextParent, sensitive))
                }
            }
        }
    }
    return entries
}

private func axRoleMatches(_ actual: String, _ wanted: String) -> Bool {
    let a = actual.lowercased()
    let w = wanted.lowercased()
    return a == w || a == "ax\(w)" || "ax\(a)" == w
}

private func matchAxTarget(_ entries: [AxNodeEntry], _ spec: AxTargetSpec, appName: String) throws -> AxNodeEntry {
    if spec.id != nil && spec.query == nil && spec.role == nil {
        throw HelperError(message: "Opaque positional id targets must be resolved to semantic query/role before calling native AX actions", code: "INVALID_PARAMS")
    }
    let qLower = spec.query?.lowercased()
    let candidates = entries.filter { el in
        if let wantedRole = spec.role, !axRoleMatches(el.role, wantedRole) { return false }
        guard let q = qLower else { return true }
        let qualified = (el.parentTitle != nil && el.label != nil) ? "\(el.parentTitle!) > \(el.label!)".lowercased() : nil
        return (el.label?.lowercased().contains(q) == true)
            || (qualified?.contains(q) == true)
            || (el.value?.lowercased().contains(q) == true)
            || (el.identifier?.lowercased().contains(q) == true)
    }
    guard !candidates.isEmpty else {
        let labels = Array(Set(entries.compactMap { $0.actionable ? $0.label : nil })).prefix(25).joined(separator: ", ")
        let hint = labels.isEmpty ? "" : ". Available actionable labels: \(labels)"
        throw HelperError(message: "No UI element matched query='\(spec.query ?? "")' role='\(spec.role ?? "")' in \(appName)\(hint)", code: "ELEMENT_NOT_FOUND")
    }
    func score(_ el: AxNodeEntry) -> Int {
        var s = 0
        if el.bounds != nil { s += 4 }
        if el.actionable { s += 2 } else { s -= 2 }
        if el.actions.contains("AXPress") || el.actions.contains("AXConfirm") || el.actions.contains("AXPick") { s += 1 }
        if let q = qLower {
            if el.label?.lowercased() == q || el.identifier?.lowercased() == q { s += 8 }
            else if el.value?.lowercased() == q { s += 6 }
            else if el.label?.lowercased().hasPrefix(q) == true { s += 3 }
        }
        return s
    }
    let ranked = candidates.sorted { score($0) > score($1) }
    guard spec.index < ranked.count else {
        throw HelperError(message: "UI element index \(spec.index) out of range (matched \(ranked.count))", code: "ELEMENT_NOT_FOUND")
    }
    return ranked[spec.index]
}

private func axEntryDict(_ entry: AxNodeEntry) -> [String: Any] {
    var item: [String: Any] = [
        "id": entry.id,
        "role": entry.role,
        "actionable": entry.actionable,
    ]
    if let idf = entry.identifier { item["identifier"] = idf }
    if let lbl = entry.label { item["label"] = lbl }
    if let pt = entry.parentTitle { item["parentTitle"] = pt }
    if entry.sensitive { item["sensitive"] = true }
    if let val = entry.value { item["value"] = val }
    if let en = entry.enabled { item["enabled"] = en }
    if let foc = entry.focused { item["focused"] = foc }
    if let b = entry.bounds {
        item["bounds"] = [
            "x": b.origin.x,
            "y": b.origin.y,
            "width": b.size.width,
            "height": b.size.height,
        ]
    }
    return item
}

private func performAxPress(_ entry: AxNodeEntry, ownerPid: pid_t, fallbackToClick: Bool) throws -> String {
    var triedPress = false
    for action in ["AXPress", "AXConfirm", "AXPick"] {
        if entry.actions.contains(action) {
            if action == "AXPress" { triedPress = true }
            let err = AXUIElementPerformAction(entry.element, action as CFString)
            if err == .success {
                return "ax:\(action)"
            }
            if err != .actionUnsupported && err != .attributeUnsupported {
                // Non-unsupported AXError (e.g. .cannotComplete when opening a modal) may have already fired the action — never double-fire!
                throw HelperError(
                    message: "AXUIElementPerformAction(\(action)) on '\(entry.label ?? entry.role)' returned AXError \(err.rawValue); action may have been dispatched",
                    code: "AX_PRESS_UNCONFIRMED"
                )
            }
        }
    }
    if !triedPress {
        let err = AXUIElementPerformAction(entry.element, kAXPressAction as CFString)
        if err == .success {
            return "ax:AXPress"
        }
        if err != .actionUnsupported && err != .attributeUnsupported {
            throw HelperError(
                message: "AXUIElementPerformAction(AXPress) on '\(entry.label ?? entry.role)' returned AXError \(err.rawValue); action may have been dispatched",
                code: "AX_PRESS_UNCONFIRMED"
            )
        }
    }
    if fallbackToClick, let b = entry.bounds {
        guard CGPreflightPostEventAccess() else {
            throw HelperError(message: "PostEvent permission required for click fallback", code: "EVENT_SOURCE_ERROR")
        }
        let cx = round(b.origin.x + b.size.width / 2.0)
        let cy = round(b.origin.y + b.size.height / 2.0)
        // Hit-test screen coordinates to verify the target app owns the topmost pixel (never click through onto a foreground window).
        let sysWide = AXUIElementCreateSystemWide()
        var hitEl: AXUIElement?
        var hitPid: pid_t = 0
        guard AXUIElementCopyElementAtPosition(sysWide, Float(cx), Float(cy), &hitEl) == .success,
              let el = hitEl,
              AXUIElementGetPid(el, &hitPid) == .success,
              hitPid == ownerPid else {
            throw HelperError(
                message: "Element '\(entry.label ?? entry.role)' does not support AXPress and is not topmost at (\(Int(cx)), \(Int(cy)))",
                code: "AX_ACTION_UNSUPPORTED"
            )
        }
        try postClick(x: cx, y: cy, button: "left", count: 1, modifiers: [])
        return "click"
    }
    throw HelperError(message: "Element '\(entry.label ?? entry.role)' does not support AXPress and has no clickable bounds", code: "AX_ACTION_UNSUPPORTED")
}

private func handleReadUi(_ params: [String: Any]) throws -> [String: Any] {
    let pidFilter = intParam(params, "pid")
    let appFilter = strParam(params, "app")
    let winIdFilter = intParam(params, "windowId")
    let maxNodes = max(200, intParam(params, "maxNodes") ?? 1500)

    guard let app = findMatchingApp(pid: pidFilter, appName: appFilter) else {
        throw HelperError(message: "Application not found for readUi", code: "APP_NOT_FOUND")
    }
    let (_, root, resolvedWid, winTitle) = try resolveTargetWindow(app: app, windowId: winIdFilter)
    let entries = collectAxNodes(root: root, maxNodes: maxNodes, includeActions: false)
    let elements = entries.map { axEntryDict($0) }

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

private func handleAxPress(_ params: [String: Any]) throws -> [String: Any] {
    guard let rawTarget = params["target"] else {
        throw HelperError(message: "axPress requires target", code: "INVALID_PARAMS")
    }
    let spec = try parseAxTarget(rawTarget)
    let pidFilter = intParam(params, "pid")
    let appFilter = strParam(params, "app")
    let winIdFilter = intParam(params, "windowId")
    let fallbackToClick = boolParam(params, "fallbackToClick") ?? true
    let maxNodes = max(200, intParam(params, "maxNodes") ?? 1500)

    guard let app = findMatchingApp(pid: pidFilter, appName: appFilter) else {
        throw HelperError(message: "Application not found for axPress", code: "APP_NOT_FOUND")
    }
    let (_, root, _, _) = try resolveTargetWindow(app: app, windowId: winIdFilter)
    let entries = collectAxNodes(root: root, maxNodes: maxNodes, includeActions: true)
    let matched = try matchAxTarget(entries, spec, appName: app.localizedName ?? appFilter ?? "app")
    let method = try performAxPress(matched, ownerPid: app.processIdentifier, fallbackToClick: fallbackToClick)
    return [
        "ok": true,
        "method": method,
        "element": axEntryDict(matched),
    ]
}

private func handleAxPressBatch(_ params: [String: Any]) throws -> [String: Any] {
    guard let rawTargets = params["targets"] as? [Any], !rawTargets.isEmpty else {
        throw HelperError(message: "axPressBatch requires non-empty targets", code: "INVALID_PARAMS")
    }
    let specs = try rawTargets.map { try parseAxTarget($0) }
    let pidFilter = intParam(params, "pid")
    let appFilter = strParam(params, "app")
    let winIdFilter = intParam(params, "windowId")
    let quietMs = numParam(params, "quietMs") ?? 0.0
    let fallbackToClick = boolParam(params, "fallbackToClick") ?? true
    let maxNodes = max(200, intParam(params, "maxNodes") ?? 1500)

    guard let app = findMatchingApp(pid: pidFilter, appName: appFilter) else {
        throw HelperError(message: "Application not found for axPressBatch", code: "APP_NOT_FOUND")
    }
    let (_, root, _, _) = try resolveTargetWindow(app: app, windowId: winIdFilter)
    let entries = collectAxNodes(root: root, maxNodes: maxNodes, includeActions: true)
    let appLabel = app.localizedName ?? appFilter ?? "app"

    // Pre-resolve EVERY target BEFORE dispatching a single press (strict pre-dispatch invariant).
    let matched = try specs.map { try matchAxTarget(entries, $0, appName: appLabel) }

    var hits: [[String: Any]] = []
    var dispatched = 0
    for (idx, entry) in matched.enumerated() {
        do {
            let method = try performAxPress(entry, ownerPid: app.processIdentifier, fallbackToClick: fallbackToClick)
            dispatched += 1
            hits.append([
                "label": entry.label ?? entry.identifier ?? entry.role,
                "role": entry.role,
                "method": method,
            ])
        } catch let he as HelperError {
            throw HelperError(
                message: dispatched > 0
                    ? "axPressBatch failed on item \(idx + 1)/\(matched.count) (dispatched \(dispatched)/\(matched.count) before failing): \(he.message)"
                    : he.message,
                code: dispatched > 0 ? "PARTIAL_BATCH_ERROR" : he.code
            )
        }
        if quietMs > 0 && idx + 1 < matched.count {
            sleepMs(quietMs)
        }
    }
    return ["ok": true, "count": hits.count, "hits": hits]
}

private func isAxValueSettable(_ el: AXUIElement) -> Bool {
    var settable: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue
}

private func handleAxSetValue(_ params: [String: Any]) throws -> [String: Any] {
    guard let value = params["value"] as? String else {
        throw HelperError(message: "axSetValue requires string value", code: "INVALID_PARAMS")
    }
    let pidFilter = intParam(params, "pid")
    let appFilter = strParam(params, "app")
    let winIdFilter = intParam(params, "windowId")
    let focusFirst = boolParam(params, "focusFirst") ?? true
    let maxNodes = max(200, intParam(params, "maxNodes") ?? 1500)

    guard let app = findMatchingApp(pid: pidFilter, appName: appFilter) else {
        throw HelperError(message: "Application not found for axSetValue", code: "APP_NOT_FOUND")
    }
    let (appEl, root, _, _) = try resolveTargetWindow(app: app, windowId: winIdFilter)

    var targetEl: AXUIElement? = nil
    var targetRole = "unknown"
    var targetLabel: String? = nil

    if let rawTarget = params["target"] {
        let spec = try parseAxTarget(rawTarget)
        let entries = collectAxNodes(root: root, maxNodes: maxNodes, includeActions: true)
        let hit = try matchAxTarget(entries, spec, appName: app.localizedName ?? appFilter ?? "app")
        targetEl = hit.element
        targetRole = hit.role
        targetLabel = hit.label
    } else {
        // Without an explicit target, ONLY write into the app's currently focused element (never guess an arbitrary field like a URL/search bar).
        var focusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
           let f = focusedRef, CFGetTypeID(f) == AXUIElementGetTypeID() {
            let fEl = f as! AXUIElement
            if isAxValueSettable(fEl) {
                targetEl = fEl
                let rawRole = axString(fEl, kAXRoleAttribute) ?? "AXUnknown"
                targetRole = shortRoleMap[rawRole] ?? rawRole.replacingOccurrences(of: "AX", with: "").lowercased()
                targetLabel = axString(fEl, kAXTitleAttribute) ?? axString(fEl, kAXDescriptionAttribute)
            }
        }
    }

    guard let el = targetEl else {
        throw HelperError(message: "No writable text element found in \(app.localizedName ?? "app")", code: "AX_VALUE_NOT_SETTABLE")
    }
    guard isAxValueSettable(el) else {
        throw HelperError(message: "Target element '\(targetLabel ?? targetRole)' does not support writable AXValue", code: "AX_VALUE_NOT_SETTABLE")
    }
    if focusFirst {
        _ = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    }
    let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, value as CFTypeRef)
    guard err == .success else {
        throw HelperError(message: "AXUIElementSetAttributeValue failed (AXError \(err.rawValue))", code: "AX_SET_VALUE_FAILED")
    }
    var out: [String: Any] = ["ok": true, "chars": value.count, "role": targetRole]
    if let lbl = targetLabel { out["label"] = lbl }
    return out
}

private func normalizeMenuTitle(_ s: String) -> String {
    var t = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    while t.hasSuffix("...") { t = String(t.dropLast(3)).trimmingCharacters(in: .whitespaces) }
    while t.hasSuffix("\u{2026}") { t = String(t.dropLast(1)).trimmingCharacters(in: .whitespaces) }
    return t
}

private func findMenuChild(in container: AXUIElement, matching wanted: String) -> AXUIElement? {
    var childrenRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(container, kAXChildrenAttribute as CFString, &childrenRef) == .success,
          let children = childrenRef as? [AXUIElement] else {
        return nil
    }
    let normWanted = normalizeMenuTitle(wanted)
    var prefixHit: AXUIElement? = nil
    for child in children {
        guard let title = axString(child, kAXTitleAttribute) else { continue }
        let normTitle = normalizeMenuTitle(title)
        if normTitle == normWanted { return child }
        if prefixHit == nil && normTitle.hasPrefix(normWanted) { prefixHit = child }
    }
    return prefixHit
}

private func firstChildMenu(of item: AXUIElement) -> AXUIElement? {
    var childrenRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(item, kAXChildrenAttribute as CFString, &childrenRef) == .success,
          let children = childrenRef as? [AXUIElement] else {
        return nil
    }
    for child in children {
        if axString(child, kAXRoleAttribute) == "AXMenu" {
            return child
        }
    }
    return children.first
}

private func handleAxMenu(_ params: [String: Any]) throws -> [String: Any] {
    guard AXIsProcessTrusted() else {
        throw HelperError(message: "Accessibility permission not granted", code: "NO_ACCESSIBILITY")
    }
    guard let path = params["path"] as? [String], path.count >= 2 else {
        throw HelperError(message: "axMenu requires path array with at least 2 items (e.g. ['File', 'Save'])", code: "INVALID_PARAMS")
    }
    let pidFilter = intParam(params, "pid")
    let appFilter = strParam(params, "app")
    guard let app = findMatchingApp(pid: pidFilter, appName: appFilter) else {
        throw HelperError(message: "Application not found for axMenu", code: "APP_NOT_FOUND")
    }
    let appEl = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(appEl, 1.0)

    var menuBarRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appEl, kAXMenuBarAttribute as CFString, &menuBarRef) == .success,
          let mb = menuBarRef, CFGetTypeID(mb) == AXUIElementGetTypeID() else {
        throw HelperError(message: "Could not read menu bar for \(app.localizedName ?? "app")", code: "MENU_ITEM_NOT_FOUND")
    }

    var currentItem = findMenuChild(in: mb as! AXUIElement, matching: path[0])
    guard currentItem != nil else {
        throw HelperError(message: "Top-level menu '\(path[0])' not found in \(app.localizedName ?? "app")", code: "MENU_ITEM_NOT_FOUND")
    }
    for step in path.dropFirst() {
        guard let item = currentItem, let submenu = firstChildMenu(of: item) else {
            throw HelperError(message: "Menu item '\(step)' submenu not available in \(app.localizedName ?? "app")", code: "MENU_ITEM_NOT_FOUND")
        }
        guard let next = findMenuChild(in: submenu, matching: step) else {
            throw HelperError(message: "Menu item '\(step)' not found in \(app.localizedName ?? "app")", code: "MENU_ITEM_NOT_FOUND")
        }
        currentItem = next
    }

    guard let leaf = currentItem else {
        throw HelperError(message: "Menu target not found", code: "MENU_ITEM_NOT_FOUND")
    }
    if axBool(leaf, kAXEnabledAttribute) == false {
        throw HelperError(message: "Menu item '\(path.joined(separator: " > "))' is currently disabled", code: "MENU_ITEM_NOT_FOUND")
    }
    let err = AXUIElementPerformAction(leaf, kAXPressAction as CFString)
    guard err == .success else {
        throw HelperError(message: "AXPress on menu item '\(path.joined(separator: " > "))' failed (AXError \(err.rawValue))", code: "AX_MENU_FAILED")
    }
    return ["ok": true, "path": path, "app": app.localizedName ?? ""]
}

// MARK: - Event-Driven Native File Dialog (Cmd+Shift+G via AX Polling)

private func isPositiveFilePanelElement(_ el: AXUIElement) -> Bool {
    let idf = (axString(el, kAXIdentifierAttribute) ?? "").lowercased()
    if idf.contains("save-panel") || idf.contains("open-panel")
        || idf.contains("savepanel") || idf.contains("openpanel")
        || idf.contains("saveasnametextfield")
        || idf.contains("ns_open_save") {
        return true
    }
    return false
}

private func sheetLooksLikeFilePanel(_ sheet: AXUIElement) -> Bool {
    if isPositiveFilePanelElement(sheet) { return true }
    var queue: [(AXUIElement, Int)] = [(sheet, 0)]
    var head = 0
    var visited = 0
    while head < queue.count && visited < 40 {
        let (node, depth) = queue[head]
        head += 1
        visited += 1
        if isPositiveFilePanelElement(node) { return true }
        let idf = (axString(node, kAXIdentifierAttribute) ?? "").lowercased()
        if idf == "where popup" || idf == "wherelabel" || idf == "namefieldlabel" { return true }
        if depth < 4 {
            var childrenRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &childrenRef) == .success,
               let children = childrenRef as? [AXUIElement] {
                for child in children.prefix(12) {
                    queue.append((child, depth + 1))
                }
            }
        }
    }
    return false
}

private func findActiveFilePanelRoot(_ appEl: AXUIElement, frontPid: pid_t) -> AXUIElement? {
    // 1) Check focused element & up to 5 ancestors (catches both in-process & XPC save-panel/open-panel sheets).
    if let focused = focusedElementSystemWide(appEl) {
        if isPositiveFilePanelElement(focused) {
            var cur = focused
            for _ in 0..<5 {
                var parentRef: CFTypeRef?
                guard AXUIElementCopyAttributeValue(cur, kAXParentAttribute as CFString, &parentRef) == .success,
                      let p = parentRef, CFGetTypeID(p) == AXUIElementGetTypeID() else { break }
                let parent = p as! AXUIElement
                if isPositiveFilePanelElement(parent) || axString(parent, kAXRoleAttribute) == "AXSheet" {
                    return parent
                }
                cur = parent
            }
            var winRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(focused, kAXWindowAttribute as CFString, &winRef) == .success,
               let w = winRef, CFGetTypeID(w) == AXUIElementGetTypeID() {
                return (w as! AXUIElement)
            }
            return focused
        }
        var cur = focused
        for _ in 0..<5 {
            var parentRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(cur, kAXParentAttribute as CFString, &parentRef) == .success,
                  let p = parentRef, CFGetTypeID(p) == AXUIElementGetTypeID() else { break }
            let parent = p as! AXUIElement
            if isPositiveFilePanelElement(parent) { return parent }
            if axString(parent, kAXRoleAttribute) == "AXSheet" && sheetLooksLikeFilePanel(parent) { return parent }
            cur = parent
        }
        var elPid: pid_t = 0
        if AXUIElementGetPid(focused, &elPid) == .success, elPid > 0, elPid != frontPid {
            var winRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(focused, kAXWindowAttribute as CFString, &winRef) == .success,
               let w = winRef, CFGetTypeID(w) == AXUIElementGetTypeID() {
                let win = w as! AXUIElement
                if sheetLooksLikeFilePanel(win) { return win }
            }
        }
    }

    // 2) Check focused window & its immediate children for a positive save-panel / open-panel sheet.
    var focusedWinRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedWinRef) == .success,
       let fw = focusedWinRef, CFGetTypeID(fw) == AXUIElementGetTypeID() {
        let win = fw as! AXUIElement
        if isPositiveFilePanelElement(win) { return win }
        var childrenRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXChildrenAttribute as CFString, &childrenRef) == .success,
           let children = childrenRef as? [AXUIElement] {
            for child in children.prefix(8) {
                if isPositiveFilePanelElement(child) { return child }
                if axString(child, kAXRoleAttribute) == "AXSheet" && sheetLooksLikeFilePanel(child) {
                    return child
                }
            }
        }
    }
    var winsRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef) == .success,
       let wins = winsRef as? [AXUIElement] {
        for w in wins {
            if isPositiveFilePanelElement(w) { return w }
            var sheetsRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(w, "AXSheets" as CFString, &sheetsRef) == .success,
               let sheets = sheetsRef as? [AXUIElement] {
                for sheet in sheets {
                    if sheetLooksLikeFilePanel(sheet) { return sheet }
                }
            }
        }
    }
    return nil
}

private func focusedElementSystemWide(_ appEl: AXUIElement) -> AXUIElement? {
    let sysWide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(sysWide, 0.3)
    var ref: CFTypeRef?
    if AXUIElementCopyAttributeValue(sysWide, kAXFocusedUIElementAttribute as CFString, &ref) == .success,
       let v = ref, CFGetTypeID(v) == AXUIElementGetTypeID() {
        return (v as! AXUIElement)
    }
    var appRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &appRef) == .success,
       let v = appRef, CFGetTypeID(v) == AXUIElementGetTypeID() {
        return (v as! AXUIElement)
    }
    return nil
}

private func isSaveOrOpenPanelOpen(_ appEl: AXUIElement, frontPid: pid_t) -> Bool {
    return findActiveFilePanelRoot(appEl, frontPid: frontPid) != nil
}

private func isGoToFolderElement(_ el: AXUIElement) -> Bool {
    let role = axString(el, kAXRoleAttribute) ?? ""
    let idf = (axString(el, kAXIdentifierAttribute) ?? "").lowercased()
    let desc = (axString(el, kAXDescriptionAttribute) ?? "").lowercased()
    let placeholder = (axString(el, "AXPlaceholderValue") ?? "").lowercased()
    if idf == "saveasnametextfield" { return false }
    return (role == "AXComboBox" || role == "AXTextField" || role == "AXSearchField")
        && (idf.contains("goto") || idf.contains("path") || desc.contains("go to") || desc.contains("folder") || placeholder.contains("go to") || placeholder.contains("path"))
}

private func findSavePanelControls(panelRoot: AXUIElement, appEl: AXUIElement) -> (saveField: AXUIElement?, okButton: AXUIElement?) {
    var saveField: AXUIElement? = nil
    var okButton: AXUIElement? = nil
    if let focused = focusedElementSystemWide(appEl),
       (axString(focused, kAXIdentifierAttribute) ?? "").lowercased() == "saveasnametextfield" {
        saveField = focused
    }
    var queue: [(AXUIElement, Int)] = [(panelRoot, 0)]
    var head = 0
    var visited = 0
    while head < queue.count && visited < 180 && (saveField == nil || okButton == nil) {
        let (node, depth) = queue[head]
        head += 1
        visited += 1
        let idf = (axString(node, kAXIdentifierAttribute) ?? "").lowercased()
        let role = axString(node, kAXRoleAttribute) ?? ""
        if saveField == nil && idf == "saveasnametextfield" {
            saveField = node
        }
        if okButton == nil && role == "AXButton" && (idf == "okbutton" || (axString(node, kAXTitleAttribute) ?? "").lowercased() == "save") {
            okButton = node
        }
        if depth < 8 {
            var childrenRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &childrenRef) == .success,
               let children = childrenRef as? [AXUIElement] {
                for child in children {
                    if queue.count >= 300 { break }
                    queue.append((child, depth + 1))
                }
            }
        }
    }
    return (saveField, okButton)
}

private func runGoToFolderInDialog(
    appEl: AXUIElement,
    pathToPaste: String,
    timeoutMs: Double,
) throws {
    let preFocusEl = focusedElementSystemWide(appEl)
    try postKeyChord("cmd+shift+g", holdMs: 6)

    let openDeadline = CFAbsoluteTimeGetCurrent() + (timeoutMs / 1000.0)
    var gotoField: AXUIElement? = nil
    while CFAbsoluteTimeGetCurrent() < openDeadline {
        if let curEl = focusedElementSystemWide(appEl) {
            let role = axString(curEl, kAXRoleAttribute) ?? ""
            let idf = (axString(curEl, kAXIdentifierAttribute) ?? "").lowercased()
            let changedFromPre = preFocusEl != nil && !CFEqual(preFocusEl!, curEl)
            if isGoToFolderElement(curEl) || (changedFromPre && idf != "saveasnametextfield" && (role == "AXTextField" || role == "AXComboBox" || role == "AXSearchField")) {
                gotoField = curEl
                break
            }
        }
        sleepMs(12)
    }
    guard let verifiedGotoField = gotoField else {
        throw HelperError(message: "Go-to-Folder input field did not appear after Cmd+Shift+G", code: "FILE_DIALOG_GOTO_TIMEOUT")
    }

    DispatchQueue.main.sync {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(pathToPaste, forType: .string)
    }
    try postKeyChord("cmd+v", holdMs: 6)

    let expectedLeaf = (pathToPaste as NSString).lastPathComponent
    let pasteDeadline = CFAbsoluteTimeGetCurrent() + 0.30
    while CFAbsoluteTimeGetCurrent() < pasteDeadline {
        if let val = axString(verifiedGotoField, kAXValueAttribute),
           val == pathToPaste || (!expectedLeaf.isEmpty && val.contains(expectedLeaf)) {
            break
        }
        sleepMs(12)
    }
    sleepMs(40)

    try postKeyChord("return", holdMs: 6)

    let navDeadline = CFAbsoluteTimeGetCurrent() + (timeoutMs / 1000.0)
    while CFAbsoluteTimeGetCurrent() < navDeadline {
        guard let curEl = focusedElementSystemWide(appEl) else { break }
        if !CFEqual(curEl, verifiedGotoField) { break }
        sleepMs(12)
    }
}

private func handleFileDialog(_ params: [String: Any]) throws -> [String: Any] {
    guard AXIsProcessTrusted() else {
        throw HelperError(message: "Accessibility permission not granted", code: "NO_ACCESSIBILITY")
    }
    guard let targetPath = strParam(params, "path") else {
        throw HelperError(message: "fileDialog requires non-empty path", code: "INVALID_PARAMS")
    }
    let submit = boolParam(params, "submit") ?? true
    let restoreClipboard = boolParam(params, "restoreClipboard") ?? false
    let timeoutMs = numParam(params, "timeoutMs") ?? 2500.0
    _ = try eventSource()

    guard let frontApp = frontmostAppOnMain() else {
        throw HelperError(message: "No frontmost application for fileDialog", code: "APP_NOT_FOUND")
    }
    let frontPid = frontApp.processIdentifier
    let appEl = AXUIElementCreateApplication(frontPid)
    AXUIElementSetMessagingTimeout(appEl, 0.3)
    let startedAt = CFAbsoluteTimeGetCurrent()

    // Wait for Save/Open panel (honoring timeoutMs for cold XPC openAndSavePanelService starts).
    let panelDeadline = CFAbsoluteTimeGetCurrent() + min(2.0, max(0.3, timeoutMs / 1000.0))
    var panelRoot = findActiveFilePanelRoot(appEl, frontPid: frontPid)
    while panelRoot == nil && CFAbsoluteTimeGetCurrent() < panelDeadline {
        sleepMs(15)
        panelRoot = findActiveFilePanelRoot(appEl, frontPid: frontPid)
    }
    guard let activePanel = panelRoot else {
        throw HelperError(message: "No active Save/Open file dialog detected in \(frontApp.localizedName ?? "frontmost app")", code: "FILE_DIALOG_NOT_FOUND")
    }

    let expandedPath = (targetPath as NSString).expandingTildeInPath
    let fm = FileManager.default
    var targetIsDir: ObjCBool = false
    let targetExists = fm.fileExists(atPath: expandedPath, isDirectory: &targetIsDir)
    let dirPath = (expandedPath as NSString).deletingLastPathComponent
    let fileName = (expandedPath as NSString).lastPathComponent
    let controls = findSavePanelControls(panelRoot: activePanel, appEl: appEl)

    let isSaveFileTarget = controls.saveField != nil && !(targetExists && targetIsDir.boolValue) && !fileName.isEmpty && fileName != "/"
    if isSaveFileTarget && !dirPath.isEmpty && dirPath != "." {
        var parentIsDir: ObjCBool = false
        if !fm.fileExists(atPath: dirPath, isDirectory: &parentIsDir) || !parentIsDir.boolValue {
            throw HelperError(message: "Target parent directory '\(dirPath)' does not exist", code: "FILE_DIALOG_DIR_NOT_FOUND")
        }
    }

    let priorClipboard: String? = restoreClipboard
        ? DispatchQueue.main.sync { NSPasteboard.general.string(forType: .string) }
        : nil
    var pastedValues: [String] = []
    defer {
        if restoreClipboard, let prev = priorClipboard, !prev.isEmpty {
            DispatchQueue.main.sync {
                let pb = NSPasteboard.general
                if let cur = pb.string(forType: .string), pastedValues.contains(cur) {
                    pb.clearContents()
                    pb.setString(prev, forType: .string)
                }
            }
        }
    }

    var closed = false
    if isSaveFileTarget {
        // 1) Navigate Go-to-Folder to verified existing directory (dirPath).
        if !dirPath.isEmpty && dirPath != "." {
            pastedValues.append(dirPath)
            try runGoToFolderInDialog(appEl: appEl, pathToPaste: dirPath, timeoutMs: timeoutMs)
            sleepMs(35)
        }

        // 2) Set the exact filename directly in saveAsNameTextField via AXSetValue (verified, zero race!).
        let refreshedPanel = findActiveFilePanelRoot(appEl, frontPid: frontPid) ?? activePanel
        let refreshed = findSavePanelControls(panelRoot: refreshedPanel, appEl: appEl)
        if let sf = refreshed.saveField ?? controls.saveField {
            var setOk = false
            if isAxValueSettable(sf) {
                _ = AXUIElementSetAttributeValue(sf, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                if AXUIElementSetAttributeValue(sf, kAXValueAttribute as CFString, fileName as CFTypeRef) == .success,
                   let actual = axString(sf, kAXValueAttribute),
                   actual == fileName || actual.hasPrefix(fileName) {
                    setOk = true
                }
            }
            if !setOk {
                _ = AXUIElementSetAttributeValue(sf, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                sleepMs(15)
                pastedValues.append(fileName)
                DispatchQueue.main.sync {
                    let pb = NSPasteboard.general
                    pb.clearContents()
                    pb.setString(fileName, forType: .string)
                }
                try postKeyChord("cmd+a", holdMs: 4)
                sleepMs(6)
                try postKeyChord("cmd+v", holdMs: 6)
                sleepMs(25)
            }
        }

        // 3) Submit via AXPress on OKButton inside the Save panel when available, else Return.
        if submit {
            sleepMs(35)
            let okBtn = refreshed.okButton ?? controls.okButton
            var submitted = false
            if let btn = okBtn, axBool(btn, kAXEnabledAttribute) != false {
                if AXUIElementPerformAction(btn, kAXPressAction as CFString) == .success {
                    submitted = true
                }
            }
            if !submitted {
                try postKeyChord("return", holdMs: 6)
            }
            let closeDeadline = CFAbsoluteTimeGetCurrent() + min(1.0, max(0.3, timeoutMs / 1000.0))
            while CFAbsoluteTimeGetCurrent() < closeDeadline {
                if !isSaveOrOpenPanelOpen(appEl, frontPid: frontPid) {
                    closed = true
                    break
                }
                sleepMs(15)
            }
        }
    } else {
        // Open Panel or directory target: navigate directly via Go-to-Folder.
        pastedValues.append(expandedPath)
        try runGoToFolderInDialog(appEl: appEl, pathToPaste: expandedPath, timeoutMs: timeoutMs)
        if submit && !(controls.saveField != nil && targetExists && targetIsDir.boolValue) {
            sleepMs(60)
            try postKeyChord("return", holdMs: 6)
            let closeDeadline = CFAbsoluteTimeGetCurrent() + min(1.0, max(0.3, timeoutMs / 1000.0))
            while CFAbsoluteTimeGetCurrent() < closeDeadline {
                if !isSaveOrOpenPanelOpen(appEl, frontPid: frontPid) {
                    closed = true
                    break
                }
                sleepMs(15)
            }
        }
    }

    let elapsedMs = Int(round((CFAbsoluteTimeGetCurrent() - startedAt) * 1000.0))
    var out: [String: Any] = [
        "ok": true,
        "path": targetPath,
        "submit": submit,
        "native": true,
        "elapsedMs": elapsedMs,
    ]
    if submit { out["closed"] = closed }
    return out
}

// MARK: - NDJSON Stdin/Stdout Loop

private func dispatchOp(_ op: String, _ params: [String: Any]) async throws -> Any {
    switch op {
    case "ping": return handlePing()
    case "listApps": return handleListApps()
    case "listWindows": return try handleListWindows(params)
    case "windowOwner": return try handleWindowOwner(params)
    case "listScreens": return handleListScreens()
    case "secureInput": return handleSecureInput()
    case "click": return try handleClick(params)
    case "clickBatch": return try handleClickBatch(params)
    case "drag": return try handleDrag(params)
    case "scroll": return try handleScroll(params)
    case "pressKeys": return try handlePressKeys(params)
    case "keyHold": return try handleKeyHold(params)
    case "typeText": return try handleTypeText(params)
    case "pasteText": return try handlePasteText(params)
    case "focusApp": return try handleFocusApp(params)
    case "focusWindow": return try handleFocusWindow(params)
    case "launchApp": return try await handleLaunchApp(params)
    case "capture": return try await handleCapture(params)
    case "frameSeq": return handleFrameSeq()
    case "waitForChange": return handleWaitForChange(params)
    case "readUi": return try handleReadUi(params)
    case "axPress": return try handleAxPress(params)
    case "axPressBatch": return try handleAxPressBatch(params)
    case "axSetValue": return try handleAxSetValue(params)
    case "axMenu": return try handleAxMenu(params)
    case "fileDialog": return try handleFileDialog(params)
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
        // Release any held synthetic modifiers/buttons on clean exit or SIGTERM/SIGINT.
        atexit { InputLedger.shared.releaseAll() }
        signal(SIGTERM, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global(qos: .userInteractive))
        sigTerm.setEventHandler { InputLedger.shared.releaseAll(); _exit(0) }
        sigTerm.resume()
        let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global(qos: .userInteractive))
        sigInt.setEventHandler { InputLedger.shared.releaseAll(); _exit(0) }
        sigInt.resume()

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
