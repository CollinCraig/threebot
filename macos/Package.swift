// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "ThreebotMac",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "ThreebotMac", targets: ["ThreebotMac"])],
    dependencies: [.package(path: "../mobile/ios/ThreebotCore")],
    targets: [.executableTarget(name: "ThreebotMac", dependencies: ["ThreebotCore"])]
)
