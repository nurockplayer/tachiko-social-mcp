import Foundation
import Testing
@testable import axbridge

struct ParserTests {
    @Test func ChatTitleWithCommasAndUnreadCount() {
        #expect(parseLineChat("Example Group, 8, one, two, November 28, 2026") ==
                LineChat(name: "Example Group", preview: "one, two", time: "November 28, 2026", unread: 8))
        #expect(parseLineChat("Example Group, Wednesday update, 9:34 AM") ==
                LineChat(name: "Example Group", preview: "Wednesday update", time: "9:34 AM", unread: 0))
        #expect(parseLineChat("Example Group, 18, November 28, 2026") ==
                LineChat(name: "Example Group", preview: "18", time: "November 28, 2026", unread: 0))
        #expect(parseLineChat("Example Group") ==
                LineChat(name: "Example Group", preview: "", time: "", unread: 0))
    }

    @Test func MessagesPreserveOrderDatesAndCommas() {
        let rows = [
            "An opening line, 8:12 AM",
            "November 28, 2026",
            "Example Sender, First line, with a comma\nsecond line, 9:15 AM",
            "Received, thank you, 9:17 AM, Read",
            "Example Sender, sample.pdf, 9:19 AM, 879 KB",
        ]
        #expect(parseLineMessages(rows, keepMemo: false) == [
            LineMessage(sender: "Me", text: "An opening line", time: "8:12 AM", date: nil, direction: "out", read: false),
            LineMessage(sender: "Example Sender", text: "First line, with a comma\nsecond line", time: "9:15 AM",
                        date: "November 28, 2026", direction: "in", read: false),
            LineMessage(sender: "Me", text: "Received, thank you", time: "9:17 AM",
                        date: "November 28, 2026", direction: "out", read: true),
            LineMessage(sender: "Example Sender", text: "sample.pdf", time: "9:19 AM",
                        date: "November 28, 2026", direction: "in", read: false),
        ])
    }

    @Test func KeepMemoDirectionAndNullDate() throws {
        let messages = parseLineMessages(["Note, with a comma, 9:20 AM"], keepMemo: true)
        let message = try #require(messages.first)
        #expect(message.direction == "out")
        #expect(message.text == "Note, with a comma")
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(message)) as? [String: Any]
        #expect(json?["date"] is NSNull)
    }

    @Test func DiscordMessageIdentifiers() {
        let ids = parseDiscordMessageID("chat-messages-123-456")
        #expect(ids?.channelId == "123")
        #expect(ids?.id == "456")
        #expect(parseDiscordMessageID("message-content-456") == nil)
        #expect(parseDiscordMessageID("chat-messages-123-456-extra") == nil)
    }

    @Test func LineNotificationKeepsTitleAndBody() throws {
        let data = try PropertyListSerialization.data(fromPropertyList: [
            "req": ["titl": "Example Sender", "body": "First line\nsecond line", "iden": "123"]
        ], format: .binary, options: 0)
        let notification = try parseNotification(data, platform: .line, deliveredAt: 1_800_000_000, recordId: 8)
        #expect(notification == DeliveredNotification(platform: .line, title: "Example Sender",
                subtitle: nil, body: "First line\nsecond line", threadId: nil, messageId: nil,
                deliveredAt: 1_800_000_000, recordId: 8))
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(notification)) as? [String: Any]
        #expect(json?["subtitle"] is NSNull)
        #expect(json?["threadId"] is NSNull)
        #expect(json?["messageId"] is NSNull)
    }

    @Test func DiscordNotificationKeepsStringIDs() throws {
        let data = try PropertyListSerialization.data(fromPropertyList: [
            "req": ["titl": "Example Sender", "subt": "Example Channel", "body": "Hello",
                    "thre": "1234567890123456789", "iden": "9876543210123456789"]
        ], format: .binary, options: 0)
        let notification = try parseNotification(data, platform: .discord, deliveredAt: 1_800_000_001, recordId: 9)
        #expect(notification == DeliveredNotification(platform: .discord, title: "Example Sender",
                subtitle: "Example Channel", body: "Hello", threadId: "1234567890123456789",
                messageId: "9876543210123456789", deliveredAt: 1_800_000_001, recordId: 9))
    }
}
