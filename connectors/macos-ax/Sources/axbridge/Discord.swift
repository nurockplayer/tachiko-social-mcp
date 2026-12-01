import ApplicationServices

struct DiscordMessage: Encodable {
    let id: String
    let sender: String
    let text: String
    let time: String
}

struct DiscordChannel: Encodable {
    let channelId: String
    let messages: [DiscordMessage]
}

func readDiscord() throws -> DiscordChannel {
    let process = try runningApp("com.hnc.Discord", "Discord")
    let app = AXUIElementCreateApplication(process.processIdentifier)
    try app.set("AXManualAccessibility", kCFBooleanTrue, "Enable Discord Accessibility")
    guard let window = app.windows.first else { throw BridgeError("Open a Discord channel or DM") }

    var channelId: String?
    var messages: [DiscordMessage] = []
    var sender = ""
    for element in window.descendants() {
        guard let ids = parseDiscordMessageID(element.domID) else { continue }
        if channelId == nil { channelId = ids.channelId }
        guard ids.channelId == channelId else { throw BridgeError("Discord exposes multiple channel histories") }

        let nodes = Array(element.descendants())
        if let username = nodes.first(where: { $0.domID.hasPrefix("message-username-") }),
           let button = username.descendants().first(where: { $0.role == "AXButton" }) {
            sender = button.title
        }
        let body = nodes.first { $0.domID == "message-content-\(ids.id)" }
        let time = nodes.first { $0.domID == "message-timestamp-\(ids.id)" }
        messages.append(DiscordMessage(id: ids.id, sender: sender, text: discordText(body), time: discordText(time)))
    }
    guard let channelId else { throw BridgeError("Discord exposes no messages in the open window") }
    return DiscordChannel(channelId: channelId, messages: messages)
}

private func discordText(_ node: AXUIElement?) -> String {
    guard let node else { return "" }
    let children = node.children
    if !children.isEmpty { return children.map { discordText($0) }.joined() }
    if node.role == "AXLink" { return node.attribute("AXDescription") ?? "" }
    return node.value
}
