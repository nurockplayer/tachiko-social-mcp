import AppKit
import ApplicationServices
import Carbon

struct Line {
    let process: NSRunningApplication
    let app: AXUIElement

    init() throws {
        process = try runningApp("jp.naver.line.mac", "LINE")
        app = AXUIElementCreateApplication(process.processIdentifier)
    }

    private func window(_ title: String) -> AXUIElement? {
        app.windows.first { $0.title == title }
    }

    private func list(in window: AXUIElement) -> AXUIElement? {
        window.descendants(stopAtLists: true).first { $0.role == "AXList" }
    }

    private func recover<T>(_ title: String, read: () -> T?) throws -> T? {
        for key in ["AXEnhancedUserInterface", "AXManualAccessibility"] {
            let original = (app.attribute(key) as Bool?) ?? false
            if AXUIElementSetAttributeValue(app, key as CFString,
                                            original ? kCFBooleanFalse : kCFBooleanTrue) == .success {
                allowUIUpdate()
                if let result = read() { return result }
                try app.set(key, original ? kCFBooleanTrue : kCFBooleanFalse, "Restore LINE accessibility setting")
                allowUIUpdate()
                if let result = read() { return result }
            }
        }

        process.hide()
        allowUIUpdate()
        process.unhide()
        process.activate()
        allowUIUpdate()
        if let result = read() { return result }

        if let dock = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first,
           let item = AXUIElementCreateApplication(dock.processIdentifier).descendants().first(where: {
               $0.role == "AXDockItem" && $0.title == "LINE"
           }) {
            if let close: AXUIElement = window("LINE")?.attribute("AXCloseButton") {
                _ = AXUIElementPerformAction(close, "AXPress" as CFString)
                allowUIUpdate()
            }
            _ = AXUIElementPerformAction(item, "AXPress" as CFString)
            process.activate()
            allowUIUpdate()
            if let result = read() { return result }
        }

        if let target = window(title), let original: AXValue = target.attribute("AXSize") {
            var size = CGSize.zero
            if AXValueGetValue(original, .cgSize, &size) {
                size.width += 1
                if let changed = AXValueCreate(.cgSize, &size),
                   AXUIElementSetAttributeValue(target, "AXSize" as CFString, changed) == .success {
                    allowUIUpdate()
                    try target.set("AXSize", original, "Restore LINE window size")
                    allowUIUpdate()
                    return read()
                }
            }
        }
        return nil
    }

    private func restoreFocus(_ previous: NSRunningApplication?) {
        if process.isActive, let previous, previous != process { previous.activate() }
    }

    private func visibleChats() -> [LineChat]? {
        guard let window = window("LINE"), let list = list(in: window), let viewport = list.frame,
              let rows: [AXUIElement] = list.attribute("AXChildren") else { return nil }
        let chats = rows.compactMap { row -> LineChat? in
            let role = row.role
            guard role == "AXRow" || role == "AXButton",
                  let frame = row.frame, frame.intersects(viewport) else { return nil }
            let label = role == "AXRow" ? row.children.first?.title ?? "" : row.title
            return parseLineChat(label)
        }
        return chats.isEmpty && !rows.isEmpty ? nil : chats
    }

    @MainActor
    func chats() async throws -> [LineChat] {
        let previous = NSWorkspace.shared.frontmostApplication
        defer { restoreFocus(previous) }
        if let chats = try visibleChats() ?? recover("LINE", read: visibleChats) {
            reportPath("chats", "Accessibility")
            return chats
        }
        let target = window("LINE")
        let viewport = target.flatMap { list(in: $0)?.frame }
        let text = try await lineWindowText(process: process, window: target, title: "LINE") { frame in
            viewport ?? CGRect(x: frame.minX + 62, y: frame.minY + 112,
                               width: frame.width - 62, height: frame.height - 112)
        }
        let chats = try recognizeLineChats(text)
        reportPath("chats", "Vision OCR")
        return chats
    }

    /// A row title cannot tell "Project" with a preview from a chat named "Project, Tokyo", and opening
    /// the wrong one marks it read. LINE matches punctuation literally, so only the latter matches "Project,".
    private func rejectLongerNames(than name: String, field: AXUIElement) throws {
        let query = name + ","
        try field.set("AXValue", query as CFString, "Search LINE chats with longer names")
        var problem: String?
        // Results load late and look empty until then, so an empty result must last through every check.
        for _ in 0..<5 {
            allowUIUpdate(0.4)
            guard let pane: AXUIElement = field.attribute("AXParent") else { problem = "no pane"; continue }
            let children = pane.children.map { child -> (AXUIElement, String) in
                _ = child.title // Resolves Qt placeholders.
                return (child, child.role)
            }
            let roles = children.map(\.1)
            problem = roles.joined(separator: " ")
            guard field.value == query else { continue }
            let hasRows = children.contains {
                $0.1 == "AXList" && !(($0.0.attribute("AXRows") as [AXUIElement]?) ?? $0.0.children).isEmpty
            }
            if hasRows {
                guard let hits = try? verifiedSearchHits(name, query: query, field: field) else { continue }
                guard hits.isEmpty else {
                    throw BridgeError("Another LINE chat name starts with that name and a comma")
                }
                problem = nil
            } else if let width = field.frame?.width, children.contains(where: {
                $0.1 == "AXStaticText" && ($0.0.frame?.width ?? 0) >= width
            }) {
                // LINE replaces the rows with a label across the pane when nothing matches. The ad label is narrow.
                problem = nil
            }
        }
        if let problem { throw BridgeError("Cannot rule out LINE chats with longer names (\(problem))") }
    }

    private func verifiedSearchHits(_ name: String, query: String? = nil,
                                    field: AXUIElement) throws -> [AXUIElement] {
        for attempt in 0..<3 {
            allowUIUpdate(attempt == 0 ? 0.7 : 0.35)
            guard let pane: AXUIElement = field.attribute("AXParent") else { continue }
            let children = pane.children.map { ($0, $0.role) }
            let lists = children.filter { $0.1 == "AXList" }
            // The group appears when LINE replaces the normal chat list with search results.
            guard field.value == query ?? name, children.contains(where: { $0.1 == "AXGroup" }),
                  children.allSatisfy({ !$0.1.isEmpty }), lists.count == 1, let list = lists.first?.0,
                  let rows: [AXUIElement] = list.attribute("AXRows") else { continue }

            let buttons = rows.compactMap { row -> (AXUIElement, String)? in
                // Reading AXTitle resolves Qt's placeholder cell to the actual result button.
                guard row.role == "AXRow", let children: [AXUIElement] = row.attribute("AXChildren"),
                      children.count == 1, let button = children.first,
                      let title: String = button.attribute("AXTitle"), !title.isEmpty,
                      button.role == "AXButton" else { return nil }
                return (button, title)
            }
            // For a longer-name query, an empty list can mean LINE is still loading. Only its label means no results.
            guard buttons.count == rows.count, query == nil || !rows.isEmpty else { continue }

            // Count all possible matches when AXTitle appends a preview. The window confirms the exact name.
            return buttons.filter { isLineChatTitle($0.1, name: name) }.map { $0.0 }
        }
        throw BridgeError("Cannot verify all LINE search results")
    }

    private func chatWindow(_ name: String, verifyRecipient: Bool = false) throws -> AXUIElement {
        let open = app.windows.filter { $0.title == name }
        if !verifyRecipient, let existing = open.first { return existing }
        if verifyRecipient, open.count > 1 { throw BridgeError("Multiple open LINE chats have that name") }
        func searchField() -> (AXUIElement, AXUIElement)? {
            guard let main = window("LINE"),
                  let search = main.descendants(stopAtLists: true).first(where: { $0.role == "AXTextField" })
            else { return nil }
            return (main, search)
        }
        guard let (main, search) = try searchField() ?? recover("LINE", read: searchField)
        else { throw BridgeError("LINE search field is unavailable") }
        var searchPane: AXUIElement?
        if verifyRecipient {
            guard let pane: AXUIElement = search.attribute("AXParent")
            else { throw BridgeError("Cannot verify LINE search results") }
            searchPane = pane
            try main.perform("AXRaise", "Raise LINE search window")
            allowUIUpdate()
            guard let focused: AXUIElement = app.attribute("AXFocusedWindow"), CFEqual(focused, main)
            else { throw BridgeError("LINE search window did not take focus") }
        }
        let previous = search.value
        let result: Result<AXUIElement, Error> = Result {
            if let searchPane, !previous.isEmpty, previous != name {
                try search.set("AXValue", "" as CFString, "Clear previous LINE search")
                allowUIUpdate(0.7)
                guard !searchPane.children.contains(where: { $0.role == "AXGroup" })
                else { throw BridgeError("LINE did not clear previous search results") }
            }
            if !verifyRecipient { try rejectLongerNames(than: name, field: search) }
            try search.set("AXValue", name as CFString, "Search LINE chats")
            let hits: [AXUIElement]
            do {
                hits = try verifiedSearchHits(name, field: search)
            } catch {
                // Qt sometimes leaves a result row as an unresolved placeholder; typing the query
                // again makes LINE rebuild the rows. Verification itself stays unchanged.
                try search.set("AXValue", "" as CFString, "Clear LINE search")
                allowUIUpdate(0.7)
                try search.set("AXValue", name as CFString, "Search LINE chats again")
                hits = try verifiedSearchHits(name, field: search)
            }
            if hits.count > 1 { throw BridgeError("LINE search returned multiple chats with that name") }
            guard let hit = hits.first
            else { throw BridgeError("LINE search returned no exact chat match") }
            try hit.perform("AXPress", "Open LINE chat")
            allowUIUpdate()
            let matches = app.windows.filter { $0.title == name }
            if verifyRecipient {
                guard matches.count == 1, let target = matches.first,
                      let focused: AXUIElement = app.attribute("AXFocusedWindow"), CFEqual(focused, target)
                else { throw BridgeError("LINE search did not focus a unique matching chat window") }
                return target
            }
            guard let open = matches.first(where: { composer(in: $0) != nil }) ?? matches.first
            else { throw BridgeError("LINE did not open the requested chat window") }
            return open
        }
        if search.value != previous {
            try search.set("AXValue", previous as CFString, "Restore LINE search field")
        }
        return try result.get()
    }

    @MainActor
    func read(_ name: String, limit: Int?) async throws -> [LineMessage] {
        let previous = NSWorkspace.shared.frontmostApplication
        defer { restoreFocus(previous) }
        let target = try chatWindow(name)
        func readableList() -> (AXUIElement, AXUIElement)? {
            guard let target = window(name), let list = list(in: target),
                  let rows: [AXUIElement] = list.attribute("AXChildren"),
                  rows.isEmpty || rows.contains(where: { messageValue($0) != nil }) else { return nil }
            return (target, list)
        }
        let messages: [LineMessage]
        if let (target, list) = try readableList() ?? recover(name, read: readableList) {
            messages = try await readMessages(list, in: target, name: name, limit: limit)
            reportPath("read", "Accessibility")
        } else {
            let target = window(name) ?? target
            let list = list(in: target)
            let scrollbar = messageScrollbar(list, in: target)
            let original: Double? = scrollbar?.attribute("AXValue")
            let result: Result<LineWindowText, Error>
            do {
                if let scrollbar, let original, original < 1 {
                    try scrollbar.set("AXValue", NSNumber(value: 1), "Show newest LINE messages")
                    allowUIUpdate()
                }
                let viewport = list?.frame
                let composerTop = composer(in: target)?.frame?.minY
                let text = try await lineWindowText(process: process, window: target, title: name) { frame in
                    let top = viewport?.minY ?? frame.minY + 60
                    let bottom = min(viewport?.maxY ?? frame.maxY, composerTop ?? frame.maxY - 100)
                    return CGRect(x: viewport?.minX ?? frame.minX, y: top,
                                  width: viewport?.width ?? frame.width, height: max(0, bottom - top))
                }
                result = .success(text)
            } catch {
                result = .failure(error)
            }
            if let scrollbar, let original, (scrollbar.attribute("AXValue") as Double?) != original {
                try scrollbar.set("AXValue", NSNumber(value: original), "Restore LINE message scroll position")
            }
            messages = try recognizeLineMessages(result.get(), name: name)
            reportPath("read", "Vision OCR")
        }
        return limit.map { Array(messages.suffix($0)) } ?? messages
    }

    private func messageValue(_ row: AXUIElement) -> String? {
        guard row.role == "AXRow", let label = row.children.first,
              let value: String = label.attribute("AXValue"), label.role == "AXStaticText" else { return nil }
        return value
    }

    private func messageScrollbar(_ list: AXUIElement?, in target: AXUIElement) -> AXUIElement? {
        list?.attribute("AXVerticalScrollBar")
            ?? target.descendants(stopAtLists: true).first {
                $0.role == "AXScrollBar" && ($0.attribute("AXOrientation") as String?) == "AXVerticalOrientation"
            }
    }

    @MainActor
    private func readMessages(_ list: AXUIElement, in target: AXUIElement, name: String,
                              limit: Int?) async throws -> [LineMessage] {
        let scrollbar = messageScrollbar(list, in: target)
        let original: Double? = scrollbar?.attribute("AXValue")
        let keepMemo = name == "Keep Memo"
        var canUseOCR: Bool
        if #available(macOS 14, *) {
            canUseOCR = !keepMemo && CGPreflightScreenCaptureAccess()
        } else {
            canUseOCR = false
        }
        let result: Result<[LineMessage], Error>
        do {
            if let scrollbar, let original, original < 1 {
                try scrollbar.set("AXValue", NSNumber(value: 1), "Show newest LINE messages")
                allowUIUpdate()
            }
            var values: [Int: String] = [:]
            var outgoingByRow: [Int: Bool] = [:]
            var previousFirst: Int?
            while true {
                let rows = list.children
                let page = rows.enumerated().compactMap { index, row in
                    messageValue(row).map { (rows.count - index, row, $0) }
                }
                for (index, _, value) in page { values[index] = value }
                let ordered = values.sorted { $0.key > $1.key }
                let viewport = list.frame
                var visibleRows: [Int: CGRect] = [:]
                if canUseOCR, let viewport {
                    for (index, row, _) in page where outgoingByRow[index] == nil {
                        if let frame = row.frame, frame.intersects(viewport) {
                            visibleRows[index] = frame
                        }
                    }
                }
                var candidates: [(index: Int, time: String, frame: CGRect)] = []
                let messages = parseLineMessages(ordered.map(\.value), keepMemo: keepMemo) { offset, time in
                    let index = ordered[offset].key
                    if let frame = visibleRows[index] {
                        candidates.append((index, time, frame))
                    }
                    return nil
                }
                if let viewport, !candidates.isEmpty {
                    do {
                        let text = try await lineWindowText(process: process, window: target, title: name) { _ in viewport }
                        let located = locatedLineMessages(text, name: name)
                        for (index, time, frame) in candidates {
                            let matches = located.filter {
                                $0.message.time == time
                                    && $0.timestamp.midY >= frame.minY && $0.timestamp.midY < frame.maxY
                            }
                            if matches.count == 1 {
                                outgoingByRow[index] = matches[0].message.direction == "out"
                            }
                        }
                    } catch {
                        reportPath("read direction", "Accessibility (Vision OCR capture failed)")
                        canUseOCR = false
                    }
                }
                guard let limit, messages.count < limit, let first = page.first, first.0 != previousFirst
                else { break }
                previousFirst = first.0
                if let scrollbar, let position: Double = scrollbar.attribute("AXValue"),
                   let viewport = list.frame, let content = rows.last?.frame, content.height > viewport.height {
                    guard position > 0 else { break }
                    let step = Double(viewport.height * 0.8 / (content.height - viewport.height))
                    try scrollbar.set("AXValue", NSNumber(value: max(0, position - step)), "Show older LINE messages")
                } else {
                    guard AXUIElementPerformAction(first.1, "AXScrollToVisible" as CFString) == .success
                    else { break }
                }
                allowUIUpdate()
            }
            let ordered = values.sorted { $0.key > $1.key }
            let messages = parseLineMessages(ordered.map(\.value), keepMemo: keepMemo) { offset, _ in
                outgoingByRow[ordered[offset].key]
            }
            result = .success(messages)
        } catch {
            result = .failure(error)
        }
        if let scrollbar, let original, (scrollbar.attribute("AXValue") as Double?) != original {
            try scrollbar.set("AXValue", NSNumber(value: original), "Restore LINE message scroll position")
        }
        return try result.get()
    }

    private func composer(in target: AXUIElement) -> AXUIElement? {
        target.descendants(stopAtLists: true).first { $0.role == "AXTextArea" }
    }

    private func requireComposerFocus(_ composer: AXUIElement, in target: AXUIElement) throws {
        guard process.isActive,
              let window: AXUIElement = app.attribute("AXFocusedWindow"), CFEqual(window, target),
              let focused: AXUIElement = app.attribute("AXFocusedUIElement"), CFEqual(focused, composer)
        else { throw BridgeError("LINE did not focus the requested composer") }
    }

    private func postKey(_ key: CGKeyCode, flags: CGEventFlags = [], unicode: [UInt16] = []) throws {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false)
        else { throw BridgeError("Could not create LINE keyboard event") }
        for event in [down, up] {
            event.flags = flags
            if !unicode.isEmpty {
                event.keyboardSetUnicodeString(stringLength: unicode.count, unicodeString: unicode)
            }
            event.postToPid(process.processIdentifier)
        }
    }

    private func unicodeChunks(_ line: String) throws -> [[UInt16]] {
        var chunks: [[UInt16]] = []
        var chunk: [UInt16] = []
        for character in line {
            let units = String(character).utf16
            guard units.count <= 20
            else { throw BridgeError("A LINE message character exceeds 20 UTF-16 units") }
            if chunk.count + units.count > 20 {
                chunks.append(chunk)
                chunk = []
            }
            chunk.append(contentsOf: units)
        }
        if !chunk.isEmpty { chunks.append(chunk) }
        return chunks
    }

    func send(_ name: String, text: String) throws {
        let expected = text.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = try expected.components(separatedBy: "\n").map(unicodeChunks)
        let previous = NSWorkspace.shared.frontmostApplication
        defer { restoreFocus(previous) }
        process.activate()
        allowUIUpdate()
        guard process.isActive else { throw BridgeError("Could not activate LINE") }
        // An active input method (Zhuyin, Kotoeri, ...) would intercept the typed text;
        // type through the ASCII-capable layout and put the user's input source back afterwards.
        let inputSource = try selectASCIIInputSource()
        defer { inputSource.restore() }

        let target = try chatWindow(name, verifyRecipient: true)
        try target.perform("AXRaise", "Raise requested LINE chat")
        allowUIUpdate()
        guard let composer = composer(in: target)
        else { throw BridgeError("LINE composer is unavailable") }
        if (composer.attribute("AXFocused") as Bool?) != true {
            try composer.set("AXFocused", kCFBooleanTrue, "Focus LINE composer")
            allowUIUpdate()
        }
        try requireComposerFocus(composer, in: target)
        guard let draft: String = composer.attribute("AXValue")
        else { throw BridgeError("LINE composer is unavailable") }
        guard draft.isEmpty else { throw BridgeError("LINE composer already contains a draft") }

        for (index, chunks) in lines.enumerated() {
            if index > 0 {
                try requireComposerFocus(composer, in: target)
                try postKey(36, flags: .maskShift) // Shift+Return
            }
            for chunk in chunks {
                try requireComposerFocus(composer, in: target)
                try postKey(0, unicode: chunk)
            }
        }
        allowUIUpdate(0.7)
        let button = target.descendants(stopAtLists: true).first {
            $0.role == "AXButton" && $0.title == "Send"
        }
        try requireComposerFocus(composer, in: target)
        guard let actual: String = composer.attribute("AXValue")
        else { throw BridgeError("LINE composer is unavailable after typing") }
        let normalized = actual.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let matches = normalized.utf16.elementsEqual(expected.utf16) { actual, expected in
            // LINE exposes a Shift+Return line break as U+2028 in the composer.
            actual == expected || (actual == 0x2028 && expected == 0x000A)
        }
        // On mismatch leave the composer untouched: it may also hold text the user typed meanwhile,
        // so clearing it could destroy their draft. Nothing is sent; the caller reports the error.
        guard matches else {
            throw BridgeError("LINE composer did not accept the full message; unsent text was left in the composer")
        }
        if let button {
            try button.perform("AXPress", "Send LINE message")
        } else {
            try postKey(36) // Return
        }
        allowUIUpdate()
        guard (composer.attribute("AXValue") as String?) == ""
        else { throw BridgeError("LINE did not clear the composer after send") }
    }
}

private struct InputSourceSelection {
    let original: TISInputSource?

    func restore() {
        guard let original else { return }
        if TISSelectInputSource(original) != noErr {
            FileHandle.standardError.write(
                Data("warning: could not restore the previous keyboard input source\n".utf8))
        }
    }
}

private func selectASCIIInputSource() throws -> InputSourceSelection {
    let current = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue()
    guard let ascii = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue()
    else { throw BridgeError("No ASCII-capable keyboard layout is available") }
    if let current, CFEqual(current, ascii) { return InputSourceSelection(original: nil) }
    guard TISSelectInputSource(ascii) == noErr
    else { throw BridgeError("Could not select an ASCII-capable keyboard layout") }
    allowUIUpdate(0.2)
    return InputSourceSelection(original: current)
}
