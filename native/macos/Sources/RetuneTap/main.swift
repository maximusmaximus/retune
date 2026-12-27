import Foundation

struct Config {
    var a4Hz: Double = 432.0
    var mode: ShiftMode = .vocoder
    var profile: ResourceProfile = .balanced
    var fftSizeOverride: Int? = nil
    var outputDevice: String? = nil
    var listDevices: Bool = false
    var showSpectrum: Bool = false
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
                cfg.a4Hz = v; i += 1
            }
        case "--mode":
            if i + 1 < args.count, let m = ShiftMode(rawValue: args[i + 1].lowercased()) {
                cfg.mode = m; i += 1
            }
        case "--profile":
            if i + 1 < args.count, let p = ResourceProfile(rawValue: args[i + 1].lowercased()) {
                cfg.profile = p; i += 1
            }
        case "--fft-size":
            if i + 1 < args.count, let n = Int(args[i + 1]), [1024, 2048, 4096, 8192].contains(n) {
                cfg.fftSizeOverride = n; i += 1
            }
        case "--output-device":
            if i + 1 < args.count {
                cfg.outputDevice = args[i + 1]; i += 1
            }
        case "--list-devices":
            cfg.listDevices = true
        case "--spectrum":
            cfg.showSpectrum = true
        case "--dry-run":
            cfg.dryRun = true
        case "--self-test":
            cfg.selfTest = true
        case "--help", "-h":
            print("retune-tap --a4 <hz> [--mode vocoder|grain] [--profile eco|balanced|studio|max] [--fft-size 1024|2048|4096|8192] [--output-device <name|uid>] [--list-devices] [--spectrum] [--dry-run] [--self-test]")
            exit(0)
        default:
            break
        }
        i += 1
    }
    return cfg
}

func runSelfTest(a4Hz: Double, mode: ShiftMode, fftSize: Int) -> Int32 {
    let sr = 48000.0
    let frames = Int(sr * 1.1)
    let ratio = a4Hz / 440.0
    let shifter = StereoPitchShifter(sampleRate: sr, ratio: ratio, mode: mode, enabled: true, fftSize: fftSize)
    var out = [Float](repeating: 0, count: frames)
    for i in 0..<frames {
        let s = Float(0.65 * sin(2.0 * Double.pi * 440.0 * Double(i) / sr))
        let (yL, _) = shifter.processFrame(left: s, right: s)
        out[i] = yL
    }
    let measured = estimatePeakHz(out, sampleRate: sr, minHz: max(20, a4Hz * 0.6), maxHz: a4Hz * 1.5)
    let errCents = measured > 0 ? 1200.0 * log2(measured / a4Hz) : 9999.0
    let dual = shifter.snapshotDualMeters()
    print(String(format: "self-test (%@, fft=%d) | IN=%.1f Hz -> OUT=%.4f Hz (target=%.4f) | err=%+.4f cents | rms=%.1f dB", mode.rawValue, fftSize, dual.inHz, measured, a4Hz, errCents, dual.outDb))
    let tol = mode == .vocoder ? 2.5 : 8.0
    return abs(errCents) < tol ? 0 : 1
}

let cfg = parseArgs()
let effFft = cfg.fftSizeOverride ?? cfg.profile.defaultFftSize
let ratio = cfg.a4Hz / 440.0
let cents = 1200.0 * log2(ratio)
let cpuCount = ProcessInfo.processInfo.activeProcessorCount
let ramGb = Double(ProcessInfo.processInfo.physicalMemory) / (1024 * 1024 * 1024)
print(String(format: "retune-tap | A4=%.2f Hz (%.2f¢) | mode=%@ | profile=%@ (fft=%d) | %d CPUs, %.1f GB RAM", cfg.a4Hz, cents, cfg.mode.rawValue, cfg.profile.rawValue, effFft, cpuCount, ramGb))

if cfg.selfTest {
    exit(runSelfTest(a4Hz: cfg.a4Hz, mode: cfg.mode, fftSize: effFft))
}

#if os(macOS)
if #available(macOS 14.2, *) {
    if cfg.listDevices {
        for d in CoreAudioTapEngine.listAudioDevices() {
            print(String(format: "  [%3d] %@  (in=%d, out=%d, %.0f Hz)  uid=%@", d.id, d.name, d.inputChannels, d.outputChannels, d.sampleRate, d.uid))
        }
        exit(0)
    }
    if cfg.dryRun {
        print("CoreAudio Process Tap API available on this macOS version (dry-run OK).")
        exit(0)
    }
    let engine = CoreAudioTapEngine(a4Hz: cfg.a4Hz, mode: cfg.mode, fftSize: effFft, outputDeviceQuery: cfg.outputDevice)
    do {
        try engine.start()
        print("Routing: System Audio (excl. self PID) -> retune -> \(engine.activeOutputName)")
        print("Controls: [Enter] toggle ON/OFF | [+] / [-] step ±1 Hz | [q] quit")
        var timer: DispatchSourceTimer?
        if cfg.showSpectrum {
            let t = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
            t.schedule(deadline: .now() + 0.5, repeating: 0.5)
            t.setEventHandler {
                let s = engine.shifter.snapshotDualMeters()
                let dStr = s.deltaCents.map { String(format: "%+.1f¢", $0) } ?? "—"
                print(String(format: "\rIN %6.1f Hz (%5.1f dB)  ->  OUT %6.1f Hz (%5.1f dB)  [Δ %@]   ", s.inHz, s.inDb, s.outHz, s.outDb, dStr), terminator: "")
                fflush(stdout)
            }
            t.resume()
            timer = t
        }
        var currentA4 = cfg.a4Hz
        signal(SIGINT) { _ in exit(0) }
        signal(SIGTERM) { _ in exit(0) }
        while let line = readLine(strippingNewline: true) {
            switch line.trimmingCharacters(in: .whitespaces) {
            case "":
                engine.shifter.enabled.toggle()
                print("\nRetune: \(engine.shifter.enabled ? "ON" : "OFF") (A4 = \(String(format: "%.2f", currentA4)) Hz)")
            case "+":
                currentA4 = min(20000.0, currentA4 + 1.0)
                engine.shifter.ratio = currentA4 / 440.0
                print("\nA4 = \(String(format: "%.2f", currentA4)) Hz")
            case "-":
                currentA4 = max(1.0, currentA4 - 1.0)
                engine.shifter.ratio = currentA4 / 440.0
                print("\nA4 = \(String(format: "%.2f", currentA4)) Hz")
            case "q", "Q":
                timer?.cancel()
                engine.stop()
                print("\nStopped cleanly.")
                exit(0)
            default:
                if let hz = Double(line), hz >= 1.0, hz <= 20000.0 {
                    currentA4 = hz
                    engine.shifter.ratio = currentA4 / 440.0
                    print("\nA4 = \(String(format: "%.2f", currentA4)) Hz")
                }
            }
        }
        timer?.cancel()
        engine.stop()
    } catch {
        fputs("CoreAudio Tap error: \(error)\n", stderr)
        exit(1)
    }
} else {
    fputs("macOS 14.2+ required for CoreAudio Process Taps.\n", stderr)
    exit(1)
}
#else
print("Build and run the live CoreAudio tap on macOS 14.2+.")
#endif
