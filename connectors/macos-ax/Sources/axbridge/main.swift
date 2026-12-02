import Foundation

private struct Chats: Encodable { let chats: [LineChat] }
private struct InstagramThreads: Encodable { let threads: [InstagramInboxThread] }
private struct Notifications: Encodable { let notifications: [DeliveredNotification] }
private struct Messages: Encodable {
    let chat: String
    let messages: [LineMessage]
}

private let usage = """
Usage: axbridge line chats | line read --chat <name> [--limit N] | line send --chat <name> | discord read
       axbridge instagram threads | instagram read
       axbridge notifications [--since <unix seconds>] [--app line|discord]
"""

private func writeJSON(_ value: some Encodable, to stream: FileHandle = .standardOutput) throws {
    let data = try JSONEncoder().encode(value)
    try stream.write(contentsOf: data + Data([10]))
}

@MainActor
private func run(_ args: [String]) async throws {
    if args.first == "notifications" {
        var since: Double?
        var platform: NotificationPlatform?
        var options = args.dropFirst()
        while let option = options.popFirst() {
            guard let value = options.popFirst() else { throw BridgeError(usage) }
            switch option {
            case "--since" where since == nil:
                guard let timestamp = Double(value), timestamp.isFinite
                else { throw BridgeError("--since requires Unix seconds") }
                since = timestamp
            case "--app" where platform == nil:
                guard let selected = NotificationPlatform(rawValue: value)
                else { throw BridgeError("--app requires line or discord") }
                platform = selected
            default:
                throw BridgeError(usage)
            }
        }
        try writeJSON(Notifications(notifications: readNotifications(since: since, platform: platform)))
        return
    }
    switch args {
    case ["line", "chats"]:
        try await writeJSON(Chats(chats: Line().chats()))
    case ["discord", "read"]:
        try writeJSON(readDiscord())
    case ["instagram", "threads"]:
        try writeJSON(InstagramThreads(threads: instagramThreads()))
    case ["instagram", "read"]:
        try writeJSON(readInstagram())
    default:
        guard args.count >= 4, args[0] == "line", args[2] == "--chat", !args[3].isEmpty
        else { throw BridgeError(usage) }
        let name = args[3]
        switch args[1] {
        case "read":
            var limit: Int?
            if args.count != 4 {
                guard args.count == 6, args[4] == "--limit", let count = Int(args[5]), count >= 0
                else { throw BridgeError("--limit requires a nonnegative integer") }
                limit = count
            }
            try await writeJSON(Messages(chat: name, messages: Line().read(name, limit: limit)))
        case "send" where args.count == 4:
            guard let text = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8),
                  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else { throw BridgeError("Send requires nonempty UTF-8 text on stdin") }
            try Line().send(name, text: text)
            try writeJSON(["ok": true])
        default:
            throw BridgeError(usage)
        }
    }
}

do {
    try await run(Array(CommandLine.arguments.dropFirst()))
} catch {
    try writeJSON(["error": (error as? BridgeError)?.message ?? error.localizedDescription], to: .standardError)
    exit(1)
}
