import AppKit
import ApplicationServices
@preconcurrency import ScreenCaptureKit
import Vision

struct LineWindowText {
    struct Label {
        let text: String
        let frame: CGRect
    }
    let frame: CGRect
    let labels: [Label]
}

func reportPath(_ command: String, _ path: String) {
    FileHandle.standardError.write(Data("LINE \(command) via \(path)\n".utf8))
}

@MainActor
func lineWindowText(process: NSRunningApplication, window: AXUIElement?, title: String,
                    region: (CGRect) -> CGRect) async throws -> LineWindowText {
    guard CGPreflightScreenCaptureAccess()
    else { throw BridgeError("LINE Accessibility recovery failed and Vision OCR requires Screen Recording permission") }
    guard #available(macOS 14, *) else { throw BridgeError("LINE Vision OCR requires macOS 14") }

    try window?.perform("AXRaise", "Raise LINE window for OCR")
    process.activate()
    allowUIUpdate()
    let available = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    let matches = available.windows.filter {
        $0.owningApplication?.processID == process.processIdentifier && $0.title == title
    }
    guard matches.count == 1, let selected = matches.first
    else { throw BridgeError("Vision OCR could not identify the requested LINE window") }
    let frame = selected.frame
    let filter = SCContentFilter(desktopIndependentWindow: selected)
    let config = SCStreamConfiguration()
    config.width = Int(frame.width * 2)
    config.height = Int(frame.height * 2)
    config.ignoreShadowsSingleWindow = true
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    let visible = region(frame).intersection(frame)
    guard !visible.isEmpty else { throw BridgeError("LINE has no visible area for OCR") }
    let scaleX = CGFloat(image.width) / frame.width
    let scaleY = CGFloat(image.height) / frame.height
    let pixels = CGRect(x: (visible.minX - frame.minX) * scaleX,
                        y: (visible.minY - frame.minY) * scaleY,
                        width: visible.width * scaleX, height: visible.height * scaleY)
    guard let cropped = image.cropping(to: pixels) else { throw BridgeError("Could not crop the LINE window for OCR") }
    let request = VNRecognizeTextRequest()
    request.automaticallyDetectsLanguage = true
    try VNImageRequestHandler(cgImage: cropped).perform([request])
    let labels = (request.results ?? []).compactMap { observation -> LineWindowText.Label? in
        guard let text = observation.topCandidates(1).first?.string else { return nil }
        let box = observation.boundingBox
        return .init(text: text, frame: CGRect(x: visible.minX + box.minX * visible.width,
                                               y: visible.minY + (1 - box.maxY) * visible.height,
                                               width: box.width * visible.width,
                                               height: box.height * visible.height))
    }
    return LineWindowText(frame: visible, labels: labels.sorted { $0.frame.midY < $1.frame.midY })
}

func recognizeLineChats(_ window: LineWindowText) throws -> [LineChat] {
    let region = window.frame
    let groups = Dictionary(grouping: window.labels) { Int(($0.frame.midY - region.minY) / 71) }
    let chats = groups.keys.sorted().compactMap { index -> LineChat? in
        let row = groups[index]!
        guard let time = row.last(where: {
            $0.frame.midX > region.midX && $0.text.range(
                of: #"^(?:\d{1,2}:\d{2}(?:\s?[AP]M)?|\d{1,4}[./-]\d{1,2}(?:[./-]\d{1,4})?|[A-Z][a-z]+(?: \d{1,2}(?:, \d{4})?)?)$"#,
                options: .regularExpression) != nil
        }) else { return nil }
        let unread = row.first {
            $0.frame.midX > region.midX && $0.text.range(of: #"^\d{1,3}\+?$"#, options: .regularExpression) != nil
        }
        let text = row.filter { $0.frame != time.frame && $0.frame != unread?.frame }
        guard let name = text.first else { return nil }
        return LineChat(name: name.text, preview: text.dropFirst().map(\.text).joined(separator: " "),
                        time: time.text, unread: unread.flatMap { Int($0.text.trimmingCharacters(in: CharacterSet(charactersIn: "+"))) } ?? 0)
    }
    guard !chats.isEmpty else { throw BridgeError("Vision OCR could not identify visible LINE chat rows") }
    return chats
}

func recognizeLineMessages(_ window: LineWindowText, name: String) throws -> [LineMessage] {
    let messages = locatedLineMessages(window, name: name).map(\.message)
    guard !messages.isEmpty else { throw BridgeError("Vision OCR could not identify visible LINE message rows") }
    return messages
}

func locatedLineMessages(_ window: LineWindowText, name: String) -> [(message: LineMessage, timestamp: CGRect)] {
    let clock = #"^\d{1,2}:\d{2}(?:\s?[AP]M)?$"#
    let dateLabel = #"^(?:[A-Z][a-z]+ \d{1,2}, \d{4}|Today|Yesterday)$"#
    var date: String?
    var pending: [LineWindowText.Label] = []
    var messages: [(message: LineMessage, timestamp: CGRect)] = []
    var labels = window.labels[...]
    while let label = labels.popFirst() {
        if label.text.range(of: dateLabel, options: .regularExpression) != nil {
            date = label.text
            pending.removeAll()
        } else if label.text.range(of: clock, options: .regularExpression) != nil {
            // Vision can order a timestamp ahead of the last line of its bubble on the same baseline.
            let following = labels.prefix {
                $0.frame.midY - label.frame.midY < label.frame.height / 2
                    && $0.text.range(of: clock, options: .regularExpression) == nil
            }
            labels = labels.dropFirst(following.count)
            pending.append(contentsOf: following)
            let bubble = pending.filter { $0.text != "Read" }
            let right = name == "Keep Memo" || bubble.last.map { $0.frame.midX > label.frame.midX } == true
            if !bubble.isEmpty {
                let message = LineMessage(sender: right ? "Me" : name,
                                          text: bubble.map(\.text).joined(separator: "\n"),
                                          time: label.text, date: date, direction: right ? "out" : "in",
                                          read: right && pending.contains { $0.text == "Read" })
                messages.append((message, label.frame))
            }
            pending.removeAll()
        } else {
            pending.append(label)
        }
    }
    return messages
}
