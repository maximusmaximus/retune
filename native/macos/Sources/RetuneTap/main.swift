import Foundation
#if canImport(CoreAudio)
import CoreAudio
#endif

// Companion scaffold for macOS 14.2+ CoreAudio Process Taps (zero virtual driver).
// Requires macOS 14.2+ and "System Audio Recording" privacy permission.

struct Config {
    var a4Hz: Double = 432.0
    var dryRun: Bool = false
}

func parseArgs() -> Config {
    var cfg = Config()
    let args = Array(CommandLine.arguments.dropFirst())
    var i = 0
    while i < args.count {
        switch args[i] {
        case "--a4":
            if i + 1 < args.count, let v = Double(args[i + 1]), v >= 1.0, v <= 20000.0 {
                cfg.a4Hz = v
                i += 1
            }
        case "--dry-run":
            cfg.dryRun = true
        case "--help", "-h":
            print("retune-tap --a4 <hz> [--dry-run]")
            exit(0)
        default:
            break
        }
        i += 1
    }
    return cfg
}

let cfg = parseArgs()
let ratio = cfg.a4Hz / 440.0
let cents = 1200.0 * log2(ratio)
print(String(format: "retune-tap | A4=%.2f Hz (%.2f cents, ratio=%.8f)", cfg.a4Hz, cents, ratio))

#if os(macOS)
if #available(macOS 14.2, *) {
    if cfg.dryRun {
        print("CoreAudio Process Tap API available on this macOS version (dry-run OK).")
        exit(0)
    }
    print("Note: Full CoreAudio CATapDescription live audio callback hookup is tracked in docs/ROADMAP.")
    print("In the meantime, route system audio via BlackHole 2ch and run: retune live --a4 \(cfg.a4Hz)")
} else {
    fputs("macOS 14.2+ required for CoreAudio Process Taps. Use BlackHole 2ch with 'retune live'.\n", stderr)
    exit(1)
}
#else
print("Build this companion on macOS 14.2+.")
#endif
