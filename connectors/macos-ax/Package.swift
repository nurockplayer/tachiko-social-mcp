// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "axbridge",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "axbridge", targets: ["axbridge"])],
    targets: [
        .executableTarget(name: "axbridge"),
        .testTarget(name: "AXBridgeTests", dependencies: ["axbridge"]),
    ],
)
