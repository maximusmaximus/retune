// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "RetuneTap",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "retune-tap", targets: ["RetuneTap"])
    ],
    targets: [
        .executableTarget(
            name: "RetuneTap",
            path: "Sources/RetuneTap"
        )
    ]
)
