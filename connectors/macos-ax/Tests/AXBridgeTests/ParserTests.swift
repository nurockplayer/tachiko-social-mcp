import XCTest
@testable import axbridge

final class ParserTests: XCTestCase {
    func testChatTitleWithCommasAndUnreadCount() {
        XCTAssertEqual(parseLineChat("Example Group, 8, one, two, November 28, 2026"),
                       LineChat(name: "Example Group", preview: "one, two", time: "November 28, 2026", unread: 8))
        XCTAssertEqual(parseLineChat("Example Group, Wednesday update, 9:34 AM"),
                       LineChat(name: "Example Group", preview: "Wednesday update", time: "9:34 AM", unread: 0))
        XCTAssertEqual(parseLineChat("Example Group, 18, November 28, 2026"),
                       LineChat(name: "Example Group", preview: "18", time: "November 28, 2026", unread: 0))
        XCTAssertEqual(parseLineChat("Example Group"), LineChat(name: "Example Group", preview: "", time: "", unread: 0))
    }

    func testMessagesPreserveOrderDatesAndCommas() {
        let rows = [
            "An opening line, 8:12 AM",
            "November 28, 2026",
            "Example Sender, First line, with a comma\nsecond line, 9:15 AM",
            "Received, thank you, 9:17 AM, Read",
            "Example Sender, sample.pdf, 9:19 AM, 879 KB",
        ]
        XCTAssertEqual(parseLineMessages(rows, keepMemo: false), [
            LineMessage(sender: "Me", text: "An opening line", time: "8:12 AM", date: nil, direction: "out", read: false),
            LineMessage(sender: "Example Sender", text: "First line, with a comma\nsecond line", time: "9:15 AM",
                        date: "November 28, 2026", direction: "in", read: false),
            LineMessage(sender: "Me", text: "Received, thank you", time: "9:17 AM",
                        date: "November 28, 2026", direction: "out", read: true),
            LineMessage(sender: "Example Sender", text: "sample.pdf", time: "9:19 AM",
                        date: "November 28, 2026", direction: "in", read: false),
        ])
    }

    func testKeepMemoDirectionAndNullDate() throws {
        let messages = parseLineMessages(["Note, with a comma, 9:20 AM"], keepMemo: true)
        let message = try XCTUnwrap(messages.first)
        XCTAssertEqual(message.direction, "out")
        XCTAssertEqual(message.text, "Note, with a comma")
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(message)) as? [String: Any]
        XCTAssertTrue(json?["date"] is NSNull)
    }

    func testDiscordMessageIdentifiers() {
        let ids = parseDiscordMessageID("chat-messages-123-456")
        XCTAssertEqual(ids?.channelId, "123")
        XCTAssertEqual(ids?.id, "456")
        XCTAssertNil(parseDiscordMessageID("message-content-456"))
        XCTAssertNil(parseDiscordMessageID("chat-messages-123-456-extra"))
    }
}
