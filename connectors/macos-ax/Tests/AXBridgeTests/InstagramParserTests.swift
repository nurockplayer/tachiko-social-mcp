import Foundation
import Testing
@testable import axbridge

struct InstagramParserTests {
    @Test func DirectURLs() {
        let inbox = URL(string: "https://www.instagram.com/direct/inbox/")!
        #expect(isInstagramDirectURL(inbox))
        #expect(instagramThreadID(inbox) == nil)
        #expect(instagramThreadID(URL(string: "https://www.instagram.com/direct/t/fixture-42/?source=test")!) == "fixture-42")
        #expect(instagramThreadID(URL(string: "https://example.test/direct/t/fixture-42/")!) == nil)
        #expect(instagramThreadID(URL(string: "https://www.instagram.com/direct/t/fixture-42/details/")!) == nil)
    }

    @Test func ThreadsKeepListOrderAndUnreadMarkers() {
        let list = InstagramAXNode(role: "AXList", label: "Thread list", children: [
            .init(role: "AXListItem", children: [
                .init(role: "AXButton", children: [
                    text("Example Contact"), text("Preview, with a comma"), text("·"), text("2 h"),
                    .init(role: "AXImage", label: "Unread message"),
                ]),
            ]),
            .init(role: "AXButton", children: [
                text("Example Group"), text("Unread message"),
                .init(role: "AXGroup", subrole: "AXTimeGroup", children: [text("Yesterday")]),
            ]),
        ])
        #expect(parseInstagramThreads(list) == [
            .init(name: "Example Contact", preview: "Preview, with a comma", time: "2 h", unread: 1),
            .init(name: "Example Group", preview: "Unread message", time: "Yesterday", unread: 0),
        ])
    }

    @Test func MessagesKeepBodiesAndOptionalTimes() {
        let history = InstagramAXNode(role: "AXGroup", children: [
            .init(role: "AXSplitter", children: [text("Yesterday")]),
            .init(role: "AXRow", label: "Message", children: [
                .init(role: "AXLink", label: "Open the profile page of Example Contact"),
                .init(role: "AXGroup", subrole: "AXTimeGroup", children: [text("11:00 AM")]),
                text("First line, with a comma\nSecond line"),
            ]),
            .init(role: "AXRow", label: "Sent by you", children: [
                .init(role: "AXGroup", label: "Reply preview", children: [text("Quoted text")]),
                text("Example reply"),
                .init(role: "AXButton", label: "More", children: [text("More")]),
            ]),
        ])
        #expect(parseInstagramMessages(history) == [
            .init(sender: "Example Contact", text: "First line, with a comma\nSecond line",
                  time: "11:00 AM", direction: "in"),
            .init(sender: "Me", text: "Example reply", time: nil, direction: "out"),
        ])
    }

    private func text(_ value: String) -> InstagramAXNode {
        InstagramAXNode(role: "AXStaticText", text: value)
    }
}
