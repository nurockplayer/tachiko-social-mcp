import Foundation

struct LineChat: Encodable, Equatable {
    let name: String
    let preview: String
    let time: String
    let unread: Int
}

struct LineMessage: Encodable, Equatable {
    let sender: String
    let text: String
    let time: String
    let date: String?
    let direction: String
    let read: Bool

    private enum CodingKeys: String, CodingKey {
        case sender, text, time, date, direction, read
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(sender, forKey: .sender)
        try fields.encode(text, forKey: .text)
        try fields.encode(time, forKey: .time)
        try fields.encode(date, forKey: .date)
        try fields.encode(direction, forKey: .direction)
        try fields.encode(read, forKey: .read)
    }
}

private let separator = ", "

/// LINE chat rows are titled with the name alone or with ", preview, time" appended.
func isLineChatTitle(_ title: String, name: String) -> Bool {
    title == name || title.hasPrefix(name + separator)
}

func parseLineChat(_ title: String) -> LineChat? {
    var parts = title.components(separatedBy: separator)
    guard let name = parts.first, !name.isEmpty else { return nil }
    parts.removeFirst()
    var time = ""
    if let year = parts.indices.reversed().first(where: {
        $0 >= 2 && parts[$0].range(of: #"^\d{4}$"#, options: .regularExpression) != nil
            && parts[$0 - 1].range(of: #"^[A-Z][a-z]+ \d{1,2}$"#, options: .regularExpression) != nil
    }) {
        time = parts[(year - 1)...year].joined(separator: separator)
        parts.removeSubrange((year - 1)...)
    } else if parts.count >= 2 {
        time = parts.removeLast()
    }
    let unread = parts.count >= 2 ? Int(parts[0]) : nil
    if unread != nil { parts.removeFirst() }
    return LineChat(name: name, preview: parts.joined(separator: separator),
                    time: time, unread: unread ?? 0)
}

func parseLineMessages(_ rows: [String], keepMemo: Bool,
                       outgoingAt: (Int, String) -> Bool? = { _, _ in nil }) -> [LineMessage] {
    var date: String?
    var messages: [LineMessage] = []
    for (rowIndex, row) in rows.enumerated() {
        if row.range(of: #"^(?:[A-Z][a-z]+ \d{1,2}, \d{4}|Today|Yesterday)$"#,
                     options: .regularExpression) != nil {
            date = row
            continue
        }
        let parts = row.components(separatedBy: separator)
        guard let index = parts.lastIndex(where: {
            $0.range(of: #"^\d{1,2}:\d{2}(?:\s?[AP]M)?$"#, options: .regularExpression) != nil
        }), index > 0 else { continue }

        let read = parts.suffix(from: index + 1).contains("Read")
        let hasSender = index > 1 && !parts[0].isEmpty
        // A sender prefix and the first part of a comma-containing body look the same in AX.
        let outgoing = keepMemo || read || !hasSender || outgoingAt(rowIndex, parts[index]) == true
        let bodyStart = outgoing && !parts[0].isEmpty ? 0 : 1
        let body = parts[bodyStart..<index].joined(separator: separator)
        messages.append(LineMessage(sender: outgoing ? "Me" : parts[0], text: body,
                                    time: parts[index], date: date,
                                    direction: outgoing ? "out" : "in", read: read))
    }
    return messages
}

func parseDiscordMessageID(_ identifier: String) -> (channelId: String, id: String)? {
    guard identifier.hasPrefix("chat-messages-") else { return nil }
    let ids = identifier.dropFirst("chat-messages-".count).split(separator: "-", omittingEmptySubsequences: false)
    guard ids.count == 2, ids.allSatisfy({ !$0.isEmpty && $0.utf8.allSatisfy { (48...57).contains($0) } })
    else { return nil }
    return (String(ids[0]), String(ids[1]))
}
