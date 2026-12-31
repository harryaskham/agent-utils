// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "AgKit",
    platforms: [.macOS(.v26)],
    products: [.library(name: "AgKit", targets: ["AgKit"])],
    targets: [
        .target(name: "AgKit"),
        .testTarget(name: "AgKitTests", dependencies: ["AgKit"], resources: [.copy("Fixtures")]),
    ]
)
