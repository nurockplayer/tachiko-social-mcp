import AppKit
import ApplicationServices

struct BridgeError: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

func check(_ status: AXError, _ action: String) throws {
    guard status == .success else { throw BridgeError("\(action) failed (AX error \(status.rawValue))") }
}

func runningApp(_ bundleID: String, _ name: String) throws -> NSRunningApplication {
    guard AXIsProcessTrusted() else { throw BridgeError("Accessibility permission is required") }
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first
    else { throw BridgeError("\(name) is not running") }
    return app
}

extension AXUIElement {
    func attribute<T>(_ key: String) -> T? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(self, key as CFString, &value) == .success else { return nil }
        return value as? T
    }

    func set(_ key: String, _ value: CFTypeRef, _ action: String) throws {
        try check(AXUIElementSetAttributeValue(self, key as CFString, value), action)
    }

    func perform(_ action: String, _ description: String) throws {
        try check(AXUIElementPerformAction(self, action as CFString), description)
    }

    var children: [AXUIElement] { attribute("AXChildren") ?? [] }
    var windows: [AXUIElement] { attribute("AXWindows") ?? [] }
    var role: String { attribute("AXRole") ?? "" }
    var title: String { attribute("AXTitle") ?? "" }
    var value: String { attribute("AXValue") ?? "" }
    var domID: String { attribute("AXDOMIdentifier") ?? "" }

    func descendants(stopAtLists: Bool = false) -> AnySequence<AXUIElement> {
        AnySequence {
            var stack = [self]
            return AnyIterator<AXUIElement> {
                guard let element = stack.popLast() else { return nil }
                if !stopAtLists || element.role != "AXList" {
                    stack.append(contentsOf: element.children.reversed())
                }
                return element
            }
        }
    }
}

func allowUIUpdate(_ seconds: TimeInterval = 0.35) {
    RunLoop.current.run(until: Date(timeIntervalSinceNow: seconds))
}
