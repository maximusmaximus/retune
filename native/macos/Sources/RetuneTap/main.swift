import Foundation

struct Config {
    var a4Hz: Double = 432.0
    var mode: ShiftMode = .vocoder
    var dryRun: Bool = false
    var selfTest: Bool = false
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
        case "--mode":
            if i + 1 < args.count, let m = ShiftMode(rawValue: args[i + 1].lowercased()) {
                cfg.mode = m
                i += 1
            }
        case "--dry-run":
            cfg.dryRun = true
        case "--self-test":
            cfg.selfTest = true
        case "--help", "-h":
            print("retune-tap --a4 <hz> [--mode vocoder|grain] [--dry-run] [--self-test]")
            exit(0)
        default:
            break
        }
        i += 1
    }
    return cfg
}

func runSelfTest(a4Hz: Double, mode: ShiftMode) -> Int32 {
    let sr = 48000.0
    let frames = Int(sr * 1.1)
    let ratio = a4Hz / 440.0
    let shifter = StereoPitchShifter(sampleRate: sr, ratio: ratio, mode: mode, enabled: true)
    var out = [Float](repeating: 0, count: frames)
    for i in 0..<frames {
        let s = Float(0.65 * sin(2.0 * Double.pi * 440.0 * Double(i) / sr))
        let (yL, _) = shifter.processFrame(left: s, right: s)
        out[i] = yL
    }
    let measured = estimatePeakHz(out, sampleRate: sr, minHz: max(20, a4Hz * 0.6), maxHz: a4Hz * 1.5)
    let errCents = measured > 0 ? 1200.0 * log2(measured / a4Hz) : 9999.0
    print(String(format: "self-test (%@) | target=%.4f Hz | measured=%.4f Hz | err=%+.4f cents", mode.rawValue, a4Hz, measured, errCents))
    let tol = mode == .vocoder ? 2.5 : 8.0
    return abs(errCents) < tol ? 0 : 1
}

let cfg = parseArgs()
let ratio = cfg.a4Hz / 440.0
let cents = 1200.0 * log2(ratio)
print(String(format: "retune-tap | A4=%.2f Hz (%.2f cents, ratio=%.8f, mode=%@)", cfg.a4Hz, cents, ratio, cfg.mode.rawValue))

if cfg.selfTest {
    exit(runSelfTest(a4Hz: cfg.a4Hz, mode: cfg.mode))
}

#if os(macOS)
if #available(macOS 14.2, *) {
    if cfg.dryRun {
        print("CoreAudio Process Tap API available on this macOS version (dry-run OK).")
        exit(0)
    }
    let engine = CoreAudioTapEngine(a4Hz: cfg.a4Hz, mode: cfg.mode)
    do {
        try engine.start()
        print("Live CoreAudio Process Tap active (excluding self PID to prevent feedback).")
        print("Controls: [Enter] toggle ON/OFF | [+] / [-] step ±1 Hz | [q] quit")
        var currentA4 = cfg.a4Hz
        signal(SIGINT) { _ in exit(0) }
        signal(SIGTERM) { _ in exit(0) }
        while let line = readLine(strippingNewline: true) {
            switch line.trimmingCharacters(in: .whitespaces) {
            case "":
                engine.shifter.enabled.toggle()
                print("Retune: \(engine.shifter.enabled ? "ON" : "OFF") (A4 = \(String(format: "%.2f", currentA4)) Hz)")
            case "+":
                currentA4 = min(20000.0, currentA4 + 1.0)
                engine.shifter.ratio = currentA4 / 440.0
                print("A4 = \(String(format: "%.2f", currentA4)) Hz")
            case "-":
                currentA4 = max(1.0, currentA4 - 1.0)
                engine.shifter.ratio = currentA4 / 440.0
                print("A4 = \(String(format: "%.2f", currentA4)) Hz")
            case "q", "Q":
                engine.stop()
                print("Stopped cleanly.")
                exit(0)
            default:
                if let hz = Double(line), hz >= 1.0, hz <= 20000.0 {
                    currentA4 = hz
                    engine.shifter.ratio = currentA4 / 440.0
                    print("A4 = \(String(format: "%.2f", currentA4)) Hz")
                }
            }
        }
        engine.stop()
    } catch {
        fputs("CoreAudio Tap error: \(error)\n", stderr)
        fputs("Make sure System Audio Recording permission is allowed for this terminal/app.\n", stderr)
        exit(1)
    }
} else {
    fputs("macOS 14.2+ required for CoreAudio Process Taps. Use BlackHole 2ch with 'retune live'.\n", stderr)
    exit(1)
}
#else
print("Build and run the live CoreAudio tap on macOS 14.2+.")
#endif
