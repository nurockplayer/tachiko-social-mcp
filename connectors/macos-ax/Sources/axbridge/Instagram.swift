import ApplicationServices
import Foundation

private let braveBundleID = "com.brave.Browser"

private func braveActiveURLs() throws -> [URL] {
    let script = NSAppleScript(source: """
        tell application id "\(braveBundleID)"
            set urls to {}
            repeat with w in windows
                set u to URL of active tab of w
                if u is not missing value then set end of urls to u
            end repeat
            return urls
        end tell
        """)
    var error: NSDictionary?
    guard let result = script?.executeAndReturnError(&error), error == nil else {
        let code = error?[NSAppleScript.errorNumber] as? Int ?? 0
        throw BridgeError("Cannot read Brave's active tab URLs (AppleScript error \(code))")
    }
    return (0..<result.numberOfItems).compactMap { index in
        guard let value = result.atIndex(index + 1)?.stringValue else { return nil }
        return URL(string: value)
    }
}

private func instagramWebArea(threadOnly: Bool) throws -> (AXUIElement, URL) {
    let process = try runningApp(braveBundleID, "Brave")
    let activeURLs = try braveActiveURLs().filter { url in
        isInstagramDirectURL(url) && (!threadOnly || instagramThreadID(url) != nil)
    }
    guard !activeURLs.isEmpty else {
        throw BridgeError(threadOnly
            ? "Open the Instagram DM you want to read in an active Brave tab"
            : "Open https://www.instagram.com/direct/inbox/ in an active Brave tab")
    }

    let app = AXUIElementCreateApplication(process.processIdentifier)
    let windows = app.windows.filter { $0.role == "AXWindow" }
    guard !windows.isEmpty else { throw BridgeError("macOS Accessibility exposes no usable Brave windows") }

    // Chromium enables complete web accessibility after a short debounce.
    let status = AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    allowUIUpdate(2.25)
    for window in windows {
        var pending = [window]
        while let node = pending.popLast() {
            switch node.role {
            case "AXWebArea":
                if let url: URL = node.attribute("AXURL"), isInstagramDirectURL(url),
                   let active = activeURLs.first(where: { $0.path == url.path }) {
                    return (node, active)
                }
            case "AXWindow", "AXGroup", "AXScrollArea", "AXSplitGroup":
                pending.append(contentsOf: node.children.reversed())
            default:
                break
            }
        }
    }
    throw BridgeError("Brave Accessibility exposes no web area for the active Instagram DM tab (AX status \(status.rawValue))")
}

func instagramThreads() throws -> [InstagramInboxThread] {
    let (area, _) = try instagramWebArea(threadOnly: false)
    guard let list = area.descendants().first(where: {
        ($0.role == "AXList" || $0.role == "AXGroup") && $0.instagramLabel == "Thread list"
    }) else {
        throw BridgeError("Brave Accessibility exposes no Instagram thread list (English labels required)")
    }
    return parseInstagramThreads(list.instagramSnapshot)
}

struct InstagramConversation: Encodable {
    let thread: String
    let messages: [InstagramMessage]
}

func readInstagram() throws -> InstagramConversation {
    let (area, url) = try instagramWebArea(threadOnly: true)
    guard let thread = instagramThreadID(url),
          let history = area.descendants().first(where: {
              $0.instagramLabel.hasPrefix("Messages in conversation with ")
          }) else {
        throw BridgeError("Brave Accessibility exposes no Instagram message history (English labels required)")
    }
    return InstagramConversation(thread: thread, messages: parseInstagramMessages(history.instagramSnapshot))
}

private extension AXUIElement {
    var instagramLabel: String {
        let description: String = attribute("AXDescription") ?? ""
        return description.isEmpty ? title : description
    }

    var instagramSnapshot: InstagramAXNode {
        let role = self.role
        return InstagramAXNode(
            role: role, label: instagramLabel,
            text: role == "AXStaticText" ? value : "",
            subrole: attribute("AXSubrole") ?? "",
            children: role == "AXStaticText" ? [] : children.map(\.instagramSnapshot)
        )
    }
}
