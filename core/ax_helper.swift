// ax-helper — 用 macOS 辅助功能（AXUIElement）驱动本机 Gemini 桌面端。
//
// 只做机械动作：找到窗口、找到输入框、写文字、点按钮、读状态。
// 不含任何网络请求，也不读凭据。编译：swiftc -O core/ax_helper.swift -o bin/ax-helper
//
// 子命令（输出 JSON 到 stdout，错误输出到 stderr 并返回非零码）：
//   probe                     列出窗口与（裁剪过的）无障碍树
//   find                      定位关键元素：composer / send / stop / model
//   set-text --file <path>    把文件内容写进输入框
//   send                      点发送（必要时退回回车）
//   busy                      是否正在生成
//   click --label <text>      按可见文字点按钮（如 Continue / Allow ...）
//   reply --out <path>        尽力读出最后一条回答的文本
//   version

import Cocoa
import ApplicationServices

// ---------------------------------------------------------------- 基础

func axErr(_ e: AXError) -> String { return "AXError(\(e.rawValue))" }

func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
    var v: AnyObject?
    return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}

func str(_ el: AXUIElement, _ name: String) -> String {
    if let v = attr(el, name) as? String { return v }
    return ""
}

func kids(_ el: AXUIElement) -> [AXUIElement] {
    (attr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

func allAttrs(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    return AXUIElementCopyAttributeNames(el, &names) == .success
        ? (names as? [String]) ?? [] : []
}

func dump(_ el: AXUIElement, _ depth: Int, _ maxDepth: Int, _ out: inout [[String: Any]]) {
    var d: [String: Any] = [
        "role": str(el, kAXRoleAttribute),
        "depth": depth,
    ]
    let sub = str(el, kAXSubroleAttribute)
    if !sub.isEmpty { d["subrole"] = sub }
    for (k, n) in [("title", kAXTitleAttribute), ("desc", kAXDescriptionAttribute),
                   ("value", kAXValueAttribute), ("ident", "AXIdentifier"),
                   ("placeholder", "AXPlaceholderValue"), ("help", kAXHelpAttribute)] {
        let v = str(el, n)
        if !v.isEmpty { d[k] = String(v.prefix(160)) }
    }
    if let en = attr(el, kAXEnabledAttribute) as? Bool { d["enabled"] = en }
    if let pos = attr(el, kAXPositionAttribute) {
        var p = CGPoint.zero
        AXValueGetValue(pos as! AXValue, .cgPoint, &p)
        d["x"] = Int(p.x); d["y"] = Int(p.y)
    }
    if let sz = attr(el, kAXSizeAttribute) {
        var s = CGSize.zero
        AXValueGetValue(sz as! AXValue, .cgSize, &s)
        d["w"] = Int(s.width); d["h"] = Int(s.height)
    }
    out.append(d)
    if depth >= maxDepth { return }
    for c in kids(el) { dump(c, depth + 1, maxDepth, &out) }
}

func bfs(_ root: AXUIElement, maxDepth: Int = 40) -> [AXUIElement] {
    var out: [AXUIElement] = []
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    while !queue.isEmpty {
        let (el, d) = queue.removeFirst()
        out.append(el)
        if d >= maxDepth { continue }
        for c in kids(el) { queue.append((c, d + 1)) }
    }
    return out
}

/// 跳过 macOS 菜单栏（否则会捡到"应用程序 / 访达"那些系统菜单项）
func bfsUI(_ root: AXUIElement, maxDepth: Int = 24) -> [AXUIElement] {
    var out: [AXUIElement] = []
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    while !queue.isEmpty {
        let (el, d) = queue.removeFirst()
        if str(el, kAXRoleAttribute) == "AXMenuBar" { continue }
        out.append(el)
        if d >= maxDepth { continue }
        for c in kids(el) { queue.append((c, d + 1)) }
    }
    return out
}

func matches(_ el: AXUIElement, _ needles: [String]) -> Bool {
    let hay = [str(el, kAXTitleAttribute), str(el, kAXDescriptionAttribute),
               str(el, kAXValueAttribute), str(el, "AXIdentifier"),
               str(el, kAXHelpAttribute)].joined(separator: " ").lowercased()
    for n in needles where hay.contains(n.lowercased()) { return true }
    return false
}

/// 只看人看得见的文字，不看 identifier —— 否则 "tab_stop_model_selector" 会命中 "stop"
func labelMatches(_ el: AXUIElement, _ needles: [String]) -> Bool {
    let hay = [str(el, kAXTitleAttribute), str(el, kAXDescriptionAttribute),
               str(el, kAXValueAttribute), str(el, kAXHelpAttribute)]
        .joined(separator: " ").lowercased()
    for n in needles where hay.contains(n.lowercased()) { return true }
    return false
}

func press(_ el: AXUIElement) -> Bool {
    return AXUIElementPerformAction(el, kAXPressAction as CFString) == .success
}

/// 在 App 的菜单栏里按标题找菜单项（不打开菜单，直接 AXPress）
func menuItem(_ ax: AXUIElement, _ titles: [String]) -> AXUIElement? {
    guard let mbAny = attr(ax, kAXMenuBarAttribute) else { return nil }
    let bar = mbAny as! AXUIElement
    var loose: AXUIElement? = nil
    for menu in kids(bar) {
        // 跳过 Apple 菜单（"系统设置…" 之类会误命中）
        let menuTitle = str(menu, kAXTitleAttribute)
        if menuTitle == "Apple" || menuTitle.isEmpty { continue }
        for holder in kids(menu) {
            for item in kids(holder) {
                let t = str(item, kAXTitleAttribute)
                if t.isEmpty { continue }
                if titles.contains(t) { return item }              // 精确
                if loose == nil, titles.contains(where: { t.contains($0) }) { loose = item }
            }
        }
    }
    return loose
}

func currentModelName(_ w: AXUIElement) -> String {
    let el = bfs(w).first { idented($0) == "tab_stop_model_selector" }
    let desc = el.map { str($0, kAXDescriptionAttribute) } ?? ""
    return desc.split(separator: "，").first.map(String.init) ?? desc
}

/// 在元素中心点一下（真实鼠标事件）。返回点是否发出。
func clickCenter(_ el: AXUIElement) -> Bool {
    guard let pos = attr(el, kAXPositionAttribute), let sz = attr(el, kAXSizeAttribute) else { return false }
    var p = CGPoint.zero; var s = CGSize.zero
    AXValueGetValue(pos as! AXValue, .cgPoint, &p)
    AXValueGetValue(sz as! AXValue, .cgSize, &s)
    let pt = CGPoint(x: p.x + s.width / 2, y: p.y + s.height / 2)
    let src = CGEventSource(stateID: .hidSystemState)
    let old = NSEvent.mouseLocation
    CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?
        .post(tap: .cghidEventTap)
    usleep(80000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)?
        .post(tap: .cghidEventTap)
    usleep(60000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)?
        .post(tap: .cghidEventTap)
    // 光标放回原处，尽量少打扰
    usleep(120000)
    CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: old, mouseButton: .left)?
        .post(tap: .cghidEventTap)
    return true
}

func keyEscape() -> Bool {
    let src = CGEventSource(stateID: .hidSystemState)
    let d = CGEvent(keyboardEventSource: src, virtualKey: 0x35, keyDown: true)
    let u = CGEvent(keyboardEventSource: src, virtualKey: 0x35, keyDown: false)
    d?.post(tap: .cghidEventTap); u?.post(tap: .cghidEventTap)
    return true
}

func keyReturn() -> Bool {
    let src = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: 0x24, keyDown: true)
    let up = CGEvent(keyboardEventSource: src, virtualKey: 0x24, keyDown: false)
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
    return true
}

func emit(_ obj: Any) {
    let data = try! JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func fail(_ msg: String, code: Int32 = 1) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    exit(code)
}

// ---------------------------------------------------------------- 授权

let SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"

/// 让系统弹「想控制这台电脑」的框，并把本二进制登记到辅助功能列表里。
@discardableResult
func requestTrust() -> Bool {
    let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue()
    let opts = [key: true] as CFDictionary
    return AXIsProcessTrustedWithOptions(opts)
}

func openSettings() {
    if let url = URL(string: SETTINGS_URL) { NSWorkspace.shared.open(url) }
}

/// 自己的弹框：说明 + 一个按钮直接跳到设置页。默认等待用户点。
func alertNotTrusted(interactive: Bool) {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.activate(ignoringOtherApps: true)

    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = "需要辅助功能权限"
    alert.informativeText = """
    ax-helper 要驱动 Gemini 桌面端，需要「辅助功能」权限。

    1. 点下面的按钮打开 系统设置 → 隐私与安全性 → 辅助功能
    2. 在列表里找到 ax-helper（或点 + 选它）并打开开关
    3. 回来后重跑这条命令即可

    本二进制路径：
    \(CommandLine.arguments[0])
    """
    alert.addButton(withTitle: "打开系统设置")
    alert.addButton(withTitle: "稍后")
    let resp = alert.runModal()
    if resp == .alertFirstButtonReturn { openSettings() }
}

// ---------------------------------------------------------------- 目标

func geminiApp() -> NSRunningApplication {
    let apps = NSWorkspace.shared.runningApplications.filter {
        $0.bundleIdentifier == "com.google.GeminiMacOS" || $0.localizedName == "Gemini"
    }
    guard let app = apps.first else { fail("Gemini 桌面端没在运行", code: 2) }
    return app
}

/// 主窗口：优先标题以 "Gemini" 开头的那扇，跳过设置/弹窗（它们也会出现在 AXWindows 里）
/// 真正的窗口才认：subrole 必须是 AXStandardWindow。
/// 实测 Gemini.app 隐藏后 AXWindows 会返回一个 AXApplication（自引用），不是窗口。
func pickWindow(_ ws: [AXUIElement]) -> AXUIElement? {
    let skip: [String] = ["常规", "设置", "Settings", "General", "关于"]
    var best: AXUIElement? = nil
    for w in ws {
        guard str(w, kAXSubroleAttribute) == "AXStandardWindow" else { continue }
        let t = str(w, kAXTitleAttribute)
        if skip.contains(where: { t.hasPrefix($0) }) { continue }
        if t.hasPrefix("Gemini") { return w }
        if best == nil { best = w }
    }
    return best
}

func mainWindow(_ ax: AXUIElement) -> AXUIElement? {
    guard let ws = attr(ax, kAXWindowsAttribute) as? [AXUIElement], !ws.isEmpty else { return nil }
    return pickWindow(ws)
}

struct Found {
    var composer: AXUIElement?
    var send: AXUIElement?
    var stop: AXUIElement?
    var model: AXUIElement?
}

func idented(_ el: AXUIElement) -> String { str(el, "AXIdentifier") }

func locate(_ root: AXUIElement) -> Found {
    var f = Found()
    let els = bfs(root)

    // 输入框：任务模式下 desc 是「分配任务」，对话模式是「问问 Gemini / Ask anything」
    // 新版 Antigravity UI：输入框是 AXComboBox（desc = "Message input"）
    for el in els {
        let role = str(el, kAXRoleAttribute)
        guard role == "AXTextArea" || role == "AXComboBox" else { continue }
        if role == "AXComboBox", !labelMatches(el, ["message input", "message", "输入消息"]) { continue }
        if f.composer == nil { f.composer = el }
        if matches(el, ["分配任务", "assign task", "ask anything", "message input", "问问", "输入"]) {
            f.composer = el
            break
        }
    }
    for el in els {
        let role = str(el, kAXRoleAttribute)
        let id = idented(el)
        if role == "AXPopUpButton", f.model == nil, matches(el, ["select model", "选择模型"]) { f.model = el; continue }
        guard role == "AXButton" else { continue }
        if f.send == nil, labelMatches(el, ["send", "发送", "提交", "submit"]) { f.send = el }
        if f.stop == nil, labelMatches(el, ["停止生成", "停止回答", "stop generating", "stop responding"]) {
            f.stop = el
        }
        if f.stop == nil, id.hasPrefix("stop") || id.hasSuffix("_stop") { f.stop = el }
        if f.model == nil, id == "tab_stop_model_selector" || matches(el, ["选择模型", "select model", "Select model"]) {
            f.model = el
        }
        if f.model == nil, role == "AXPopUpButton", labelMatches(el, ["select model", "选择模型"]) { f.model = el }
        if f.model == nil, role == "AXPopUpButton", matches(el, ["select model", "选择模型"]) { f.model = el }
    }
    return f
}

/// 输入框的两种模式：对话 / 任务
func setInputMode(_ root: AXUIElement, _ want: String) -> String {
    let ident = want == "task" ? "chat-input-mode-assign" : "chat-input-mode-ask"
    let els = bfs(root)
    guard let btn = els.first(where: { idented($0) == ident }) else { return "not-found" }
    let label = str(btn, kAXDescriptionAttribute)
    _ = press(btn)
    return label.isEmpty ? ident : label
}

// ---------------------------------------------------------------- 主流程

let args = CommandLine.arguments
let cmd = args.count > 1 ? args[1] : "probe"

func argValue(_ name: String) -> String? {
    if let i = args.firstIndex(of: name), i + 1 < args.count { return args[i + 1] }
    return nil
}

let wantsPrompt = args.contains("--prompt")
let trusted = AXIsProcessTrusted()
if !trusted, wantsPrompt, cmd != "authorize", cmd != "trust" {
    requestTrust()
    alertNotTrusted(interactive: true)
    emit(["trusted": false, "hint": "已在设置里打开 ax-helper 后重试"])
    exit(3)
}

let app = geminiApp()
let ax = AXUIElementCreateApplication(app.processIdentifier)

switch cmd {
case "frontmost":
    let f = NSWorkspace.shared.frontmostApplication
    emit(["name": f?.localizedName ?? "?", "bundle": f?.bundleIdentifier ?? "?"])

case "authorize", "trust":
    let before = AXIsProcessTrusted()
    let after = requestTrust()          // 弹系统框 + 登记本二进制
    if !after && !before {
        // 系统框有时不出现（已登记过但被关掉），再补一个我们自己的
        if args.contains("--alert") { alertNotTrusted(interactive: true) }
        else { openSettings() }
    }
    emit(["trusted": after, "before": before, "helper": CommandLine.arguments[0],
          "settings": SETTINGS_URL])

case "version":
    emit(["helper": "1.0", "trusted": trusted])

case "window-health":
    // 窗口健康快照：给诊断用。不改变任何状态。
    let app0 = geminiApp()
    let ax0 = AXUIElementCreateApplication(app0.processIdentifier)
    var ws0: AnyObject?; _ = AXUIElementCopyAttributeValue(ax0, kAXWindowsAttribute as CFString, &ws0)
    let arr = (ws0 as? [AXUIElement]) ?? []
    var winRoles: [String] = []
    var stdCount = 0
    for w in arr {
        let role = str(w, kAXRoleAttribute); let sub = str(w, kAXSubroleAttribute)
        if sub == "AXStandardWindow" { stdCount += 1 }
        winRoles.append(role + (sub.isEmpty ? "" : "/" + sub))
    }
    // CGWindowList：看有没有 onscreen 的窗口（含隐藏时窗口是否在屏幕上）
    var onscreen = 0
    if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for w in list where (w[kCGWindowOwnerName as String] as? String ?? "").contains("Gemini") {
            let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
            if (b["Width"] as? Double ?? 0) > 200 { onscreen += 1 }
        }
    }
    let mw = mainWindow(ax0)
    emit([
        "pid": Int(app0.processIdentifier),
        "hidden": app0.isHidden,
        "active": app0.isActive,
        "axWindows": arr.count,
        "standardWindows": stdCount,
        "winRoles": winRoles,
        "onscreen": onscreen,
        "mainWindowFound": mw != nil,
        "mainWindowTitle": mw.map { str($0, kAXTitleAttribute) } ?? "",
    ])

case "ensure-window":
    // 窗口拿不到（被隐藏/最小化/异常）时恢复：菜单栏「打开应用」→ open -g googlegemini://newchat → 等窗口出现
    // 参考 Castor ensureMainWindow：先记录原状态，恢复后把 Gemini 还原成原来的 hidden/minimized（不打扰用户）
    var app0 = geminiApp()
    var ax0 = AXUIElementCreateApplication(app0.processIdentifier)
    // 最小化的窗口：先取消最小化（窗口在但被缩到 Dock，AXWindows 可能仍返回但不可用）
    if let mw = mainWindow(ax0), (attr(mw, kAXMinimizedAttribute) as? Bool) == true {
        _ = AXUIElementSetAttributeValue(mw, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        usleep(400000)
        if mainWindow(ax0) != nil { emit(["ok": true, "how": "unminimized"]); break }
    }
    if mainWindow(ax0) != nil { emit(["ok": true, "how": "already"]); break }
    let wasHidden = app0.isHidden
    let prevFront = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
    var how = ""
    // 1) 菜单栏「打开应用」AXPress
    if let item = menuItem(ax0, ["打开应用", "Open App", "Open Gemini"]) {
        _ = press(item)
        var waited = 0
        while waited < 30 && mainWindow(ax0) == nil { usleep(200000); waited += 1 }
        if mainWindow(ax0) != nil { how = "menu" }
    }
    // 2) open -g googlegemini://newchat（后台，不抢焦点）
    if how.isEmpty {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        p.arguments = ["-g", "googlegemini://newchat"]
        try? p.run(); p.waitUntilExit()
        var waited = 0
        while waited < 40 && mainWindow(ax0) == nil { usleep(200000); waited += 1 }
        if mainWindow(ax0) != nil { how = "open-url" }
    }
    // 2.5) 兜底：窗口还在但 AX 树异常（AXWindows 返回 AXApplication）：重启 App
    if how.isEmpty {
        var ws0: AnyObject?; _ = AXUIElementCopyAttributeValue(ax0, kAXWindowsAttribute as CFString, &ws0)
        let hasWindow = ((ws0 as? [AXUIElement]) ?? []).contains { str($0, kAXSubroleAttribute) == "AXStandardWindow" }
        if !hasWindow {
            // quit + open -g -j（后台启动，不抢焦点）；重启后要重新拿新进程的 AX 元素
            let q = Process(); q.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            q.arguments = ["-e", "tell application \"Gemini\" to quit"]; try? q.run(); q.waitUntilExit()
            usleep(1500000)
            let o = Process(); o.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            o.arguments = ["-g", "-j", "-a", "/Applications/Gemini.app"]; try? o.run(); o.waitUntilExit()
            // 等新进程出现并拿到新的 AX 元素
            var waited = 0
            while waited < 60 {
                if let fresh = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == "com.google.GeminiMacOS" }) {
                    let axNew = AXUIElementCreateApplication(fresh.processIdentifier)
                    if mainWindow(axNew) != nil { app0 = fresh; ax0 = axNew; how = "restart"; break }
                }
                usleep(200000); waited += 1
            }
        }
    }
    // 3) 还原原状态：原来 hidden 就再 hide；否则如果被带到前台了，把前台还给原应用
    if how.isEmpty == false {
        if wasHidden && !app0.isHidden {
            _ = AXUIElementSetAttributeValue(ax0, kAXHiddenAttribute as CFString, kCFBooleanTrue)
        }
        let curFront = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
        if !prevFront.isEmpty && curFront != prevFront {
            if let prev = NSRunningApplication.runningApplications(withBundleIdentifier: prevFront).first {
                prev.activate()
            }
        }
    }
    emit(["ok": !how.isEmpty, "how": how, "wasHidden": wasHidden])

case "probe":
    var wins: AnyObject?
    let e = AXUIElementCopyAttributeValue(ax, kAXWindowsAttribute as CFString, &wins)
    if e != .success {
        emit(["trusted": trusted, "error": axErr(e),
              "hint": "在 系统设置 → 隐私与安全性 → 辅助功能 里加入这个二进制"])
        exit(3)
    }
    var tree: [[String: Any]] = []
    if let w = mainWindow(ax) {
        dump(w, 0, 14, &tree)
    }
    emit(["trusted": trusted, "pid": Int(app.processIdentifier),
          "windows": (wins as? [AXUIElement])?.count ?? 0,
          "elements": tree.count, "tree": tree])

case "dumpapp":
    var tree: [[String: Any]] = []
    dump(ax, 0, 10, &tree)
    emit(["elements": tree.count, "tree": tree])

case "find":
    guard let w = mainWindow(ax) else { fail("没有窗口（权限或未登录）", code: 3) }
    let f = locate(w)
    func describe(_ el: AXUIElement?) -> [String: Any] {
        guard let el = el else { return ["found": false] }
        return ["found": true, "role": str(el, kAXRoleAttribute),
                "desc": str(el, kAXDescriptionAttribute),
                "title": str(el, kAXTitleAttribute),
                "placeholder": str(el, "AXPlaceholderValue")]
    }
    emit(["composer": describe(f.composer), "send": describe(f.send),
          "stop": describe(f.stop), "model": describe(f.model)])

case "set-text":
    guard let path = argValue("--file") else { fail("--file 必填") }
    guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { fail("读不到 \(path)") }
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    guard let box = locate(w).composer else { fail("找不到输入框", code: 4) }
    if text.isEmpty {
        // 清空草稿：设 AXValue 为 ""，再发一个退格把残留状态清掉
        _ = AXUIElementSetAttributeValue(box, kAXValueAttribute as CFString, "" as CFTypeRef)
        _ = press(box); usleep(150000)
        let src = CGEventSource(stateID: .hidSystemState)
        let d = CGEvent(keyboardEventSource: src, virtualKey: 0x33, keyDown: true)
        let u = CGEvent(keyboardEventSource: src, virtualKey: 0x33, keyDown: false)
        d?.post(tap: .cghidEventTap); u?.post(tap: .cghidEventTap)
        usleep(200000)
        let v = str(box, kAXValueAttribute)
        emit(["ok": v.isEmpty, "via": "clear", "chars": v.count]); exit(0)
    }
    var ok = AXUIElementSetAttributeValue(box, kAXValueAttribute as CFString, text as CFTypeRef) == .success
    // 新版 Antigravity 的 AXComboBox 对 AXValue 写入不生效：退回「聚焦 + Cmd+V 粘贴」
    if !ok || (str(box, kAXValueAttribute).isEmpty) {
        _ = press(box)
        usleep(250000)
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
        let src = CGEventSource(stateID: .hidSystemState)
        let kd = CGEvent(keyboardEventSource: src, virtualKey: 0x09, keyDown: true)
        let ku = CGEvent(keyboardEventSource: src, virtualKey: 0x09, keyDown: false)
        kd?.flags = .maskCommand; ku?.flags = .maskCommand
        kd?.post(tap: .cghidEventTap); usleep(80000); ku?.post(tap: .cghidEventTap)
        usleep(300000)
        let now = str(box, kAXValueAttribute)
        ok = !now.isEmpty
        emit(["ok": ok, "via": "paste", "chars": now.count])
    } else {
        emit(["ok": ok, "via": "axvalue"])
    }

case "send":
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    let f = locate(w)
    var how = "none"
    if let b = f.send, press(b) { how = "button" }
    else if keyReturn() { how = "return" }
    emit(["ok": how != "none", "how": how])

case "mode":
    guard let want = argValue("--set") else {
        guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
        let label = bfs(w).first { idented($0) == "chat-input-mode-assign" }
            .map { str($0, kAXDescriptionAttribute) } ?? "?"
        emit(["modes": ["chat": "chat-input-mode-ask", "task": "chat-input-mode-assign"],
              "assign_label": label])
        break
    }
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    let got = setInputMode(w, want)
    emit(["ok": got != "not-found", "mode": want, "label": got])

case "new-chat":
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    // 新版 Antigravity.app 里新建会话是 AXLink（"New Conversation"），旧版是 AXButton（"发起新对话"）
    let hits = bfs(w).filter {
        let role = str($0, kAXRoleAttribute)
        return (role == "AXButton" || role == "AXLink") && labelMatches($0, ["发起新对话", "new chat", "new conversation", "新对话"])
    }
    guard let b = hits.first else { fail("找不到「发起新对话」", code: 4) }
    emit(["ok": press(b)])

case "sidebar":
    // 生成中窗口会短暂消失（AXWindows=0）：返回空列表并标记 window:false，调用方自行重试
    guard let w = mainWindow(ax) else { emit(["count": 0, "items": [], "window": false]); break }
    var items: [[String: Any]] = []
    for el in bfs(w) {
        let id = idented(el)
        guard id.hasPrefix("sidebar.conversation.") else { continue }
        items.append([
            "id": String(id.dropFirst("sidebar.conversation.".count)),
            "title": str(el, kAXDescriptionAttribute),
            "selected": (attr(el, kAXSelectedAttribute) as? Bool) ?? false,
        ])
    }
    emit(["count": items.count, "items": items, "window": true])

case "select":
    guard let cid = argValue("--id") else { fail("--id 必填") }
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    let want = "sidebar.conversation." + cid
    guard let b = bfs(w).first(where: { idented($0) == want }) else {
        emit(["ok": false, "why": "侧栏里没有这个会话"]); exit(4)
    }
    emit(["ok": press(b)])

case "menu":
    guard let label = argValue("--label") else { fail("--label 必填") }
    let items = bfsUI(ax).filter { str($0, kAXRoleAttribute) == "AXMenuItem" }
    guard let hit = items.first(where: { labelMatches($0, [label]) }) else {
        emit(["ok": false, "why": "菜单里没有这一项", "items": items.map { str($0, kAXTitleAttribute) }.filter { !$0.isEmpty }])
        exit(4)
    }
    emit(["ok": press(hit), "hit": str(hit, kAXTitleAttribute)])

case "pending":
    // 找"要你确认"的卡片：一组按钮里出现 允许/拒绝/继续/取消 之类
    let WANT = ["允许", "拒绝", "始终允许", "总是允许", "继续", "取消", "allow", "deny", "always", "continue", "cancel"]
    var buttons: [[String: Any]] = []
    var texts: [String] = []
    for el in bfsUI(ax) where str(el, kAXRoleAttribute) == "AXButton" {
        let label = (str(el, kAXTitleAttribute) + " " + str(el, kAXDescriptionAttribute)).trimmingCharacters(in: .whitespaces)
        if label.isEmpty { continue }
        if WANT.contains(where: { label.lowercased().contains($0) }) {
            if !buttons.contains(where: { ($0["label"] as? String) == label }) {
                buttons.append(["label": label])
            }
        }
    }
    if !buttons.isEmpty {
        // 把界面上像"卡片正文"的静态文本收进来，供上层做路径判定
        for el in bfsUI(ax) where str(el, kAXRoleAttribute) == "AXStaticText" {
            let v = str(el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
            if v.count >= 4, !texts.contains(v) { texts.append(v) }
        }
    }
    emit(["pending": !buttons.isEmpty, "buttons": buttons,
          "text": texts.suffix(6).joined(separator: " · ")])

case "answer":
    guard let choice = argValue("--choice") else { fail("--choice 必填 (allow|deny|always)") }
    let table: [String: [String]] = [
        "always": ["始终允许", "总是允许", "always allow", "always"],
        "allow":  ["允许", "allow", "继续", "continue"],
        "deny":   ["拒绝", "deny", "取消", "cancel"],
    ]
    guard let needles = table[choice] else { fail("未知 choice") }
    var clicked: String? = nil
    for n in needles {
        let hits = bfsUI(ax).filter {
            str($0, kAXRoleAttribute) == "AXButton" && labelMatches($0, [n])
        }
        if let b = hits.first, press(b) {
            clicked = n
            break
        }
    }
    emit(["ok": clicked != nil, "clicked": clicked ?? ""])

case "bound":
    // 当前会话输入区已绑定的文件夹 chip：紧挨着「附加」按钮的那一组按钮里，除固定按钮外的描述
    guard let w = mainWindow(ax) else { emit(["items": []]); break }
    let els = bfs(w)
    guard let ai = els.firstIndex(where: { str($0, kAXRoleAttribute) == "AXButton" && str($0, kAXDescriptionAttribute) == "附加" }) else {
        emit(["items": []]); break
    }
    let fixed: Set<String> = ["移除", "附加", "共享屏幕", "文件夹", "附加文件", ""]
    var out: [String] = []
    for el in els[max(0, ai-1)..<min(els.count, ai+12)] {
        guard str(el, kAXRoleAttribute) == "AXButton" else { continue }
        let d = str(el, kAXDescriptionAttribute)
        if !fixed.contains(d), !out.contains(d) { out.append(d) }
    }
    emit(["items": out])

case "connected-folders":
    // 从 Gemini 的 plist 书签直接读「已连接的文件夹」（完整路径），不打开菜单、不弹窗。
    // 参考 GeminiDock readAuthorizedConnectedFolders。
    var paths: [String] = []
    let plistPath = NSHomeDirectory() + "/Library/Preferences/com.google.GeminiMacOS.plist"
    if let dict = NSDictionary(contentsOfFile: plistPath) {
        for key in dict.allKeys {
            let k = key as? String ?? ""
            guard k.contains("connected_folders") else { continue }
            if let bms = dict[key] as? [String: Data] {
                for (_, data) in bms {
                    if let vals = URL.resourceValues(forKeys: [.pathKey], fromBookmarkData: data),
                       let p = vals.path, !p.isEmpty {
                        if !paths.contains(p) { paths.append(p) }
                    }
                }
            }
        }
    }
    paths.sort { $0.count > $1.count }   // 最具体的在前
    emit(["items": paths])

case "folders":
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    var btn = bfs(w).first(where: { str($0, kAXRoleAttribute) == "AXButton" && labelMatches($0, ["文件夹"]) })
    if btn == nil {
        // 「文件夹」按钮只在任务模式下有：先切到任务模式再找
        _ = setInputMode(w, "task")
        usleep(500000)
        btn = bfs(mainWindow(ax) ?? w).first(where: { str($0, kAXRoleAttribute) == "AXButton" && labelMatches($0, ["文件夹"]) })
    }
    guard let btn else { fail("找不到「文件夹」按钮", code: 4) }
    _ = press(btn)
    usleep(700000)
    var names: [String] = []
    for el in bfsUI(ax) where str(el, kAXRoleAttribute) == "AXMenuItem" {
        let t = str(el, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty, !names.contains(t) { names.append(t) }
    }
    _ = keyEscape()
    emit(["items": names])

case "bind":
    guard let want = argValue("--folder") else { fail("--folder 必填") }
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    guard let btn = bfs(w).first(where: { str($0, kAXRoleAttribute) == "AXButton" && labelMatches($0, ["文件夹"]) }) else {
        fail("找不到「文件夹」按钮", code: 4)
    }
    _ = press(btn)
    usleep(700000)
    var hit: AXUIElement? = nil
    var all: [String] = []
    for el in bfsUI(ax) where str(el, kAXRoleAttribute) == "AXMenuItem" {
        let t = str(el, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { all.append(t) }
        if hit == nil, t.lowercased().contains(want.lowercased()) { hit = el }
    }
    if let h = hit, press(h) {
        emit(["ok": true, "bound": str(h, kAXTitleAttribute)])
    } else {
        _ = keyEscape()
        emit(["ok": false, "items": all])
        exit(4)
    }

case "rawclick":
    guard let ident = argValue("--ident") else { fail("--ident 必填") }
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    guard let el = bfs(w).first(where: { idented($0) == ident }) else { fail("没有这个 ident", code: 4) }
    emit(["clicked": clickCenter(el)])

case "actions":
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    var out: [[String: Any]] = []
    for el in bfs(w) {
        let id = idented(el)
        guard !id.isEmpty else { continue }
        var names: CFArray?
        _ = AXUIElementCopyActionNames(el, &names)
        out.append(["ident": id, "role": str(el, kAXRoleAttribute),
                    "actions": (names as? [String]) ?? []])
    }
    emit(["elements": out])

case "current-model":
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    guard let sel = bfs(w).first(where: { idented($0) == "tab_stop_model_selector" }) else {
        fail("找不到模型选择器", code: 4)
    }
    let desc = str(sel, kAXDescriptionAttribute)          // 形如「氦，选择模型」
    emit(["desc": desc, "name": desc.split(separator: "，").first.map(String.init) ?? desc])

case "models":
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    guard let b = bfs(w).first(where: { idented($0) == "tab_stop_model_selector" }) else {
        fail("找不到模型选择器", code: 4)
    }
    let sel = b
    _ = press(b)
    usleep(700000)
    var names: [String] = []
    for el in bfsUI(ax) {
        let role = str(el, kAXRoleAttribute)
        guard role == "AXMenuItem" || role == "AXButton" || role == "AXRadioButton" else { continue }
        let t = str(el, kAXTitleAttribute).isEmpty ? str(el, kAXDescriptionAttribute) : str(el, kAXTitleAttribute)
        let v = t.trimmingCharacters(in: .whitespacesAndNewlines)
        if !v.isEmpty, !names.contains(v) { names.append(v) }
    }
    // 关掉菜单
    _ = keyEscape()
    emit(["current": str(sel, kAXDescriptionAttribute), "items": names])

case "model":
    // 菜单栏 编辑 → 下一个模型 / 上一个模型：AXPress 菜单项，不打开菜单、不弹窗
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    let cur = currentModelName(w)
    guard let want = argValue("--name") else {
        emit(["current": cur]); break
    }
    if cur.lowercased().contains(want.lowercased()) {
        emit(["ok": true, "already": cur]); break
    }
    var seen: [String] = [cur]
    var hit = false
    for _ in 0..<16 {
        guard let next = menuItem(ax, ["下一个模型", "Next Model", "Next model"]) else {
            emit(["ok": false, "current": cur, "why": "菜单栏里没有「下一个模型」"]); exit(4)
        }
        _ = press(next)
        usleep(500000)
        let now = currentModelName(mainWindow(ax) ?? w)
        if seen.contains(now) { break }          // 转一圈回到原点
        seen.append(now)
        if now.lowercased().contains(want.lowercased()) { hit = true; break }
    }
    emit(["ok": hit, "was": cur, "now": seen.last ?? cur, "seen": seen])

case "menubar":
    guard let label = argValue("--label") else { fail("--label 必填") }
    guard let item = menuItem(ax, [label]) else {
        emit(["ok": false, "why": "菜单栏里没有这一项"]); exit(4)
    }
    emit(["ok": press(item), "hit": str(item, kAXTitleAttribute)])

case "composer":
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    guard let c = locate(w).composer else { fail("找不到输入框", code: 4) }
    let v = str(c, kAXValueAttribute)
    emit(["empty": v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          "chars": v.count,
          "preview": String(v.prefix(80)),
          "text": v])   // 全文：用来区分「自己残留的 brief」和「用户草稿」

case "busy":
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    let f = locate(w)
    emit(["busy": f.stop != nil])

case "click":
    guard let label = argValue("--label") else { fail("--label 必填") }
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    let hits = bfs(w).filter { str($0, kAXRoleAttribute) == "AXButton" && matches($0, [label]) }
    if let first = hits.first, press(first) {
        emit(["ok": true, "hit": str(first, kAXTitleAttribute) + str(first, kAXDescriptionAttribute)])
    } else {
        emit(["ok": false, "candidates": hits.count])
        exit(4)
    }

case "reply":
    guard let out = argValue("--out") else { fail("--out 必填") }
    guard let w = mainWindow(ax) else { fail("没有窗口", code: 3) }
    // 取树里最后一个非空的 AXStaticText —— 对话是追加式的，最后一块就是最新回答
    var texts: [String] = []
    for el in bfs(w) {
        guard str(el, kAXRoleAttribute) == "AXStaticText" else { continue }
        let v = str(el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
        if !v.isEmpty { texts.append(v) }
    }
    // 新 UI 里最后一个 AXStaticText 常是时间戳（"12月21日 下午5:19"），跳过它
    let isTs: (String) -> Bool = { $0.range(of: #"^\d+月\d+日 .*\d+:\d+$"#, options: .regularExpression) != nil }
    let joined = texts.last(where: { !isTs($0) }) ?? texts.last ?? ""
    try? joined.write(toFile: out, atomically: true, encoding: .utf8)
    emit(["ok": !joined.isEmpty, "chars": joined.count])

default:
    fail("未知子命令 \(cmd)", code: 64)
}
