import Foundation

enum ShiftMode: String {
    case vocoder
    case grain
}

enum ResourceProfile: String {
    case eco
    case balanced
    case studio
    case max

    var defaultFftSize: Int {
        switch self {
        case .eco: return 1024
        case .balanced: return 2048
        case .studio: return 4096
        case .max: return 8192
        }
    }
}

struct DualMeterSnapshot {
    let inHz: Double
    let outHz: Double
    let inDb: Double
    let outDb: Double
    let deltaCents: Double?
}

@inline(__always)
private func wrapPhase(_ rad: Double) -> Double {
    let twoPi = 2.0 * Double.pi
    var r = (rad + Double.pi).truncatingRemainder(dividingBy: twoPi)
    if r < 0 { r += twoPi }
    return r - Double.pi
}

func fftRadix2(_ re: inout [Double], _ im: inout [Double], inverse: Bool) {
    let n = re.count
    var j = 0
    for i in 1..<n {
        var bit = n >> 1
        while (j & bit) != 0 {
            j ^= bit
            bit >>= 1
        }
        j ^= bit
        if i < j {
            re.swapAt(i, j)
            im.swapAt(i, j)
        }
    }
    let sign = inverse ? 1.0 : -1.0
    var len = 2
    while len <= n {
        let ang = sign * 2.0 * Double.pi / Double(len)
        let wlRe = cos(ang)
        let wlIm = sin(ang)
        let half = len >> 1
        var i = 0
        while i < n {
            var wRe = 1.0
            var wIm = 0.0
            for k in 0..<half {
                let u = i + k
                let v = u + half
                let vr = re[v] * wRe - im[v] * wIm
                let vi = re[v] * wIm + im[v] * wRe
                re[v] = re[u] - vr
                im[v] = im[u] - vi
                re[u] += vr
                im[u] += vi
                let nextRe = wRe * wlRe - wIm * wlIm
                wIm = wRe * wlIm + wIm * wlRe
                wRe = nextRe
            }
            i += len
        }
        len <<= 1
    }
    if inverse {
        let inv = 1.0 / Double(n)
        for i in 0..<n {
            re[i] *= inv
            im[i] *= inv
        }
    }
}

private final class ChannelShifter {
    let fftSize: Int
    let hopS: Int
    let bins: Int

    let ringSize = 32768
    let ringMask = 32767
    var inRing: [Float]
    var dryDelay: [Float]
    var writeIdx = 0

    // Low-latency dual-head Hann grain shifter state.
    var grainPhase: Double = 0.0
    let grainWindowLen: Double = 1024.0

    // Phase-vocoder queues (pre-allocated — zero allocations in real-time audio path).
    var vocIn: [Double]
    var vocInLen = 0
    var vocReadPos = 0.0
    var vocOla: [Double]
    var vocNorm: [Double]
    var vocReady = 0
    var vocResPos = 0.0
    var prevPhase: [Double]
    var synthPhase: [Double]
    var hasPrev = false
    var re: [Double]
    var im: [Double]

    init(fftSize: Int) {
        self.fftSize = fftSize
        self.hopS = fftSize >> 2
        self.bins = (fftSize >> 1) + 1
        self.inRing = [Float](repeating: 0, count: 32768)
        self.dryDelay = [Float](repeating: 0, count: 32768)
        self.vocIn = [Double](repeating: 0, count: fftSize * 6)
        self.vocInLen = fftSize
        self.vocOla = [Double](repeating: 0, count: fftSize * 8)
        self.vocNorm = [Double](repeating: 0, count: fftSize * 8)
        self.prevPhase = [Double](repeating: 0, count: (fftSize >> 1) + 1)
        self.synthPhase = [Double](repeating: 0, count: (fftSize >> 1) + 1)
        self.re = [Double](repeating: 0, count: fftSize)
        self.im = [Double](repeating: 0, count: fftSize)
    }

    @inline(__always)
    func sampleRing(_ buf: [Float], delay: Double) -> Float {
        let idx = Double(writeIdx) - delay
        let base = Int(floor(idx))
        let frac = Float(idx - Double(base))
        let y0 = buf[(base - 1) & ringMask]
        let y1 = buf[base & ringMask]
        let y2 = buf[(base + 1) & ringMask]
        let y3 = buf[(base + 2) & ringMask]
        let c0 = y1
        let c1 = 0.5 * (y2 - y0)
        let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3
        let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2)
        return ((c3 * frac + c2) * frac + c1) * frac + c0
    }

    func stepVocoderFrame(dtA: Int, window: [Double], winSq: [Double], omega: [Double]) {
        guard vocReady + fftSize <= vocOla.count else { return }
        for i in 0..<fftSize {
            re[i] = vocIn[i] * window[i]
            im[i] = 0.0
        }
        fftRadix2(&re, &im, inverse: false)
        for b in 0..<bins {
            let mag = hypot(re[b], im[b])
            let ph = atan2(im[b], re[b])
            if !hasPrev || dtA <= 0 {
                synthPhase[b] = ph
            } else {
                let delta = wrapPhase(ph - prevPhase[b] - omega[b] * Double(dtA))
                let omegaInst = omega[b] + delta / Double(dtA)
                synthPhase[b] += omegaInst * Double(hopS)
            }
            prevPhase[b] = ph
            re[b] = mag * cos(synthPhase[b])
            im[b] = mag * sin(synthPhase[b])
        }
        for b in 1..<(fftSize >> 1) {
            re[fftSize - b] = re[b]
            im[fftSize - b] = -im[b]
        }
        fftRadix2(&re, &im, inverse: true)
        for i in 0..<fftSize {
            vocOla[vocReady + i] += re[i] * window[i]
            vocNorm[vocReady + i] += winSq[i]
        }
        hasPrev = true
        vocReady += hopS
    }
}

/// Real-time stereo pitch shifter with click-free equal-power bypass crossfade.
final class StereoPitchShifter {
    let sampleRate: Double
    let fftSize: Int
    let hopS: Int
    let mode: ShiftMode
    let crossfadeSamples: Int

    private let window: [Double]
    private let winSq: [Double]
    private let omega: [Double]
    private let channels: [ChannelShifter]
    private let lock = NSLock()

    private var _ratio: Double
    private var _enabled: Bool
    private var mix: Double

    // Lock-free-friendly telemetry capture buffers for dual IN/OUT frequency readout.
    private let meterLen = 4096
    private var meterIn: [Float]
    private var meterOut: [Float]
    private var meterIdx = 0
    private var inRmsSqSum: Double = 0
    private var outRmsSqSum: Double = 0
    private var rmsCount = 0

    init(
        sampleRate: Double,
        ratio: Double = 432.0 / 440.0,
        mode: ShiftMode = .vocoder,
        enabled: Bool = true,
        fftSize: Int = 2048,
        crossfadeMs: Double = 20.0
    ) {
        self.sampleRate = sampleRate
        self.fftSize = fftSize
        self.hopS = fftSize >> 2
        self.mode = mode
        self._ratio = ratio
        self._enabled = enabled
        self.mix = enabled ? 1.0 : 0.0
        self.crossfadeSamples = max(64, Int((sampleRate * crossfadeMs * 0.001).rounded()))
        self.meterIn = [Float](repeating: 0, count: 4096)
        self.meterOut = [Float](repeating: 0, count: 4096)

        let bins = (fftSize >> 1) + 1
        var w = [Double](repeating: 0, count: fftSize)
        var wsq = [Double](repeating: 0, count: fftSize)
        var om = [Double](repeating: 0, count: bins)
        for i in 0..<fftSize {
            let v = 0.5 * (1.0 - cos(2.0 * Double.pi * Double(i) / Double(fftSize)))
            w[i] = v
            wsq[i] = v * v
        }
        for b in 0..<bins {
            om[b] = 2.0 * Double.pi * Double(b) / Double(fftSize)
        }
        self.window = w
        self.winSq = wsq
        self.omega = om
        self.channels = [ChannelShifter(fftSize: fftSize), ChannelShifter(fftSize: fftSize)]
    }

    var ratio: Double {
        get { lock.lock(); defer { lock.unlock() }; return _ratio }
        set {
            guard newValue.isFinite && newValue > 0 else { return }
            lock.lock(); _ratio = newValue; lock.unlock()
        }
    }

    var enabled: Bool {
        get { lock.lock(); defer { lock.unlock() }; return _enabled }
        set { lock.lock(); _enabled = newValue; lock.unlock() }
    }

    func processSample(channel: Int, input: Float, ratio: Double, gainDry: Double, gainWet: Double) -> Float {
        let ch = channels[channel]
        let dryDelayLen = mode == .vocoder ? Double(fftSize) : 576.0
        ch.dryDelay[ch.writeIdx & ch.ringMask] = input
        let dry = ch.dryDelay[(ch.writeIdx - Int(dryDelayLen)) & ch.ringMask]
        var wet = dry

        if mode == .grain {
            let rate = (1.0 - ratio) / ch.grainWindowLen
            ch.grainPhase = (ch.grainPhase + rate + 10.0).truncatingRemainder(dividingBy: 1.0)
            let p1 = ch.grainPhase
            let p2 = (p1 + 0.5).truncatingRemainder(dividingBy: 1.0)
            let w1 = Float(0.5 - 0.5 * cos(2.0 * Double.pi * p1))
            let w2 = Float(0.5 - 0.5 * cos(2.0 * Double.pi * p2))
            let d1 = 64.0 + p1 * ch.grainWindowLen
            let d2 = 64.0 + p2 * ch.grainWindowLen
            ch.inRing[ch.writeIdx & ch.ringMask] = input
            wet = ch.sampleRing(ch.inRing, delay: d1) * w1 + ch.sampleRing(ch.inRing, delay: d2) * w2
        } else {
            let hopA = Double(hopS) / max(0.05, min(20.0, ratio))
            if ch.vocInLen < ch.vocIn.count {
                ch.vocIn[ch.vocInLen] = Double(input)
                ch.vocInLen += 1
            } else {
                // Guard overflow on bursty drivers by sliding buffer forward (no overlapping slice mutation).
                let drop = fftSize
                let rem = ch.vocInLen - drop
                for k in 0..<rem { ch.vocIn[k] = ch.vocIn[k + drop] }
                ch.vocInLen = rem
                ch.vocReadPos = max(0.0, ch.vocReadPos - Double(drop))
                ch.vocIn[ch.vocInLen] = Double(input)
                ch.vocInLen += 1
            }
            while ch.vocReadPos + Double(fftSize) <= Double(ch.vocInLen) {
                let i0 = Int(ch.vocReadPos.rounded())
                if i0 + fftSize > ch.vocInLen { break }
                if i0 > 0 {
                    let rem = ch.vocInLen - i0
                    for k in 0..<rem { ch.vocIn[k] = ch.vocIn[k + i0] }
                    ch.vocInLen = rem
                    ch.vocReadPos -= Double(i0)
                }
                let dtA = ch.hasPrev ? i0 : 0
                ch.stepVocoderFrame(dtA: dtA, window: window, winSq: winSq, omega: omega)
                ch.vocReadPos += hopA
            }
            if ch.vocReady >= 8 {
                let base = Int(floor(ch.vocResPos))
                if base + 2 < ch.vocReady {
                    let frac = ch.vocResPos - Double(base)
                    let a = ch.vocNorm[base] > 1e-8 ? ch.vocOla[base] / ch.vocNorm[base] : 0.0
                    let b = ch.vocNorm[base + 1] > 1e-8 ? ch.vocOla[base + 1] / ch.vocNorm[base + 1] : 0.0
                    wet = Float(a + (b - a) * frac)
                    ch.vocResPos += ratio
                    if ch.vocResPos > Double(fftSize) {
                        let drop = Int(floor(ch.vocResPos)) - 4
                        if drop > 0 && drop < ch.vocReady {
                            let rem = ch.vocReady - drop
                            for k in 0..<rem {
                                ch.vocOla[k] = ch.vocOla[k + drop]
                                ch.vocNorm[k] = ch.vocNorm[k + drop]
                            }
                            for k in rem..<ch.vocOla.count {
                                ch.vocOla[k] = 0.0
                                ch.vocNorm[k] = 0.0
                            }
                            ch.vocReady = rem
                            ch.vocResPos -= Double(drop)
                        }
                    }
                }
            }
        }

        ch.writeIdx &+= 1
        let mixed = Double(dry) * gainDry + Double(wet) * gainWet
        if !mixed.isFinite { return 0.0 }
        return Float(max(-1.2, min(1.2, mixed)))
    }

    func processFrame(left: Float, right: Float) -> (Float, Float) {
        let r = ratio
        let target = enabled ? 1.0 : 0.0
        let step = 1.0 / Double(crossfadeSamples)
        if mix < target { mix = min(target, mix + step) }
        else if mix > target { mix = max(target, mix - step) }
        let gainWet = sin(mix * Double.pi * 0.5)
        let gainDry = cos(mix * Double.pi * 0.5)
        let outL = processSample(channel: 0, input: left, ratio: r, gainDry: gainDry, gainWet: gainWet)
        let outR = processSample(channel: 1, input: right, ratio: r, gainDry: gainDry, gainWet: gainWet)
        let monoIn = 0.5 * (left + right)
        let monoOut = 0.5 * (outL + outR)
        meterIn[meterIdx] = monoIn
        meterOut[meterIdx] = monoOut
        meterIdx = (meterIdx + 1) & (meterLen - 1)
        inRmsSqSum += Double(monoIn * monoIn)
        outRmsSqSum += Double(monoOut * monoOut)
        rmsCount += 1
        return (outL, outR)
    }

    func snapshotDualMeters() -> DualMeterSnapshot {
        var inCopy = [Float](repeating: 0, count: meterLen)
        var outCopy = [Float](repeating: 0, count: meterLen)
        let head = meterIdx
        for i in 0..<meterLen {
            let idx = (head + i) & (meterLen - 1)
            inCopy[i] = meterIn[idx]
            outCopy[i] = meterOut[idx]
        }
        let n = max(1, rmsCount)
        let inDb = 20.0 * log10(max(sqrt(inRmsSqSum / Double(n)), 1e-6))
        let outDb = 20.0 * log10(max(sqrt(outRmsSqSum / Double(n)), 1e-6))
        inRmsSqSum = 0; outRmsSqSum = 0; rmsCount = 0
        let inHz = estimatePeakHz(inCopy, sampleRate: sampleRate, minHz: 30, maxHz: 8000)
        let outHz = estimatePeakHz(outCopy, sampleRate: sampleRate, minHz: 30, maxHz: 8000)
        let delta = (inHz > 30 && outHz > 30) ? 1200.0 * log2(outHz / inHz) : nil
        return DualMeterSnapshot(inHz: inHz, outHz: outHz, inDb: inDb, outDb: outDb, deltaCents: delta)
    }
}

/// Parabolic-interpolated dominant frequency estimator for `--self-test`.
func estimatePeakHz(_ samples: [Float], sampleRate: Double, minHz: Double = 200, maxHz: Double = 700) -> Double {
    let start = samples.count / 3
    let segLen = min(16384, samples.count - start)
    guard segLen >= 512 else { return 0 }
    var nFft = 1
    while nFft < segLen * 2 { nFft <<= 1 }
    nFft = min(nFft, 65536)

    var re = [Double](repeating: 0, count: nFft)
    var im = [Double](repeating: 0, count: nFft)
    for i in 0..<segLen {
        let t = Double(i) / Double(max(1, segLen - 1))
        let w = 0.35875 - 0.48829 * cos(2 * Double.pi * t) + 0.14128 * cos(4 * Double.pi * t) - 0.01168 * cos(6 * Double.pi * t)
        re[i] = Double(samples[start + i]) * w
    }
    fftRadix2(&re, &im, inverse: false)
    let binHz = sampleRate / Double(nFft)
    let lo = max(1, Int(floor(minHz / binHz)))
    let hi = min((nFft >> 1) - 2, Int(ceil(maxHz / binHz)))
    var best = lo
    var bestMag = -1.0
    for b in lo...hi {
        let m = hypot(re[b], im[b])
        if m > bestMag { bestMag = m; best = b }
    }
    guard bestMag > 1e-10 else { return 0 }
    let y0 = log(max(hypot(re[best - 1], im[best - 1]), 1e-20))
    let y1 = log(max(bestMag, 1e-20))
    let y2 = log(max(hypot(re[best + 1], im[best + 1]), 1e-20))
    let denom = y0 - 2 * y1 + y2
    let delta = abs(denom) > 1e-12 ? (0.5 * (y0 - y2)) / denom : 0.0
    return (Double(best) + (abs(delta) <= 1.0 ? delta : 0.0)) * binHz
}
