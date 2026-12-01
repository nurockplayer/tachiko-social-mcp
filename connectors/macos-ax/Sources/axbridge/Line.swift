import AppKit
import ApplicationServices

struct Line {
    let process: NSRunningApplication
    let app: AXUIElement

    init() throws {
        process = try runningApp("jp.naver.line.mac", "LINE")
        app = AXUIElementCreateApplication(process.processIdentifier)
    }

    private func mainWindow() throws -> AXUIElement {
        guard let window = app.windows.first(where: { $0.title == "LINE" })
        else { throw BridgeError("Open LINE’s main window") }
        return window
    }

    func chats() throws -> [LineChat] {
        let window = try mainWindow()
        guard let list = window.descendants(stopAtLists: true).first(where: { $0.role == "AXList" }),
              let rows: [AXUIElement] = list.attribute("AXChildren")
        else { throw BridgeError("LINE chat list is unavailable") }
        return try rows.compactMap { child in
            let role = child.role
            if role == "AXColumn" { return nil }
            let title = role == "AXRow" ? child.children.first?.title : child.title
            guard let title, let chat = parseLineChat(title)
            else { throw BridgeError("LINE exposes an unreadable chat-list row") }
            return chat
        }
    }

    private func chatWindow(_ name: String) throws -> AXUIElement {
        if let open = app.windows.first(where: { $0.title == name }) { return open }
        let main = try mainWindow()
        guard let search = main.descendants(stopAtLists: true).first(where: { $0.role == "AXTextField" })
        else { throw BridgeError("LINE search field is unavailable") }
        let previous = search.value
        try search.set("AXValue", name as CFString, "Search LINE chats")
        let result: Result<AXUIElement, Error> = Result {
            allowUIUpdate()
            guard let hit = main.descendants().first(where: { $0.role == "AXButton" && $0.title == name })
            else { throw BridgeError("LINE search returned no exact chat match") }
            try hit.perform("AXPress", "Open LINE chat")
            allowUIUpdate()
            guard let open = app.windows.first(where: { $0.title == name })
            else { throw BridgeError("LINE did not open the requested chat window") }
            return open
        }
        if search.value != previous {
            try search.set("AXValue", previous as CFString, "Restore LINE search field")
        }
        return try result.get()
    }

    func read(_ name: String, limit: Int?) throws -> [LineMessage] {
        let window = try chatWindow(name)
        guard let list = window.descendants(stopAtLists: true).first(where: { $0.role == "AXList" }),
              let rows: [AXUIElement] = list.attribute("AXChildren")
        else { throw BridgeError("LINE message list is unavailable") }
        let values: [String] = try rows.compactMap { row in
            let role = row.role
            if role == "AXColumn" { return nil }
            guard role == "AXRow", let value: String = row.children.first?.attribute("AXValue")
            else { throw BridgeError("LINE exposes an unreadable message row") }
            return value
        }
        let messages = parseLineMessages(values, keepMemo: name == "Keep Memo")
        return limit.map { Array(messages.suffix($0)) } ?? messages
    }

    func send(_ name: String, text: String) throws {
        let previous = NSWorkspace.shared.frontmostApplication
        defer {
            if process.isActive, let previous, previous.processIdentifier != process.processIdentifier {
                previous.activate()
            }
        }
        let window = try chatWindow(name)
        guard let composer = window.descendants(stopAtLists: true).first(where: { $0.role == "AXTextArea" })
        else { throw BridgeError("LINE composer is unavailable") }
        guard composer.value.isEmpty else { throw BridgeError("LINE composer already contains a draft") }
        try composer.set("AXValue", text as CFString, "Fill LINE composer")
        guard composer.value == text else { throw BridgeError("LINE composer did not accept the full message") }

        if let button = window.descendants(stopAtLists: true).first(where: {
            $0.role == "AXButton" && $0.title == "Send"
        }) {
            try button.perform("AXPress", "Send LINE message")
        } else {
            try window.perform("AXRaise", "Raise requested LINE chat")
            process.activate()
            allowUIUpdate()
            try composer.set("AXFocused", kCFBooleanTrue, "Focus LINE composer")
            guard process.isActive, let focused: AXUIElement = app.attribute("AXFocusedUIElement"),
                  CFEqual(focused, composer), composer.value == text
            else { throw BridgeError("LINE did not focus the requested composer") }
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: false)
            else { throw BridgeError("Could not create LINE send key event") }
            down.postToPid(process.processIdentifier)
            up.postToPid(process.processIdentifier)
        }
        allowUIUpdate()
        guard let remaining: String = composer.attribute("AXValue"), remaining.isEmpty
        else { throw BridgeError("LINE did not clear the composer after send") }
    }
}
