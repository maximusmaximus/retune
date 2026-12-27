package io.openretune.app

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.ln
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

enum class ShiftMode { VOCODER, GRAIN }

fun fftRadix2(re: DoubleArray, im: DoubleArray, inverse: Boolean) {
    val n = re.size
    var j = 0
    for (i in 1 until n) {
        var bit = n shr 1
        while ((j and bit) != 0) {
            j = j xor bit
            bit = bit shr 1
        }
        j = j xor bit
        if (i < j) {
            val tr = re[i]; re[i] = re[j]; re[j] = tr
            val ti = im[i]; im[i] = im[j]; im[j] = ti
        }
    }
    val sign = if (inverse) 1.0 else -1.0
    var len = 2
    while (len <= n) {
        val ang = sign * 2.0 * PI / len
        val wlRe = cos(ang)
        val wlIm = sin(ang)
        val half = len shr 1
        var i = 0
        while (i < n) {
            var wRe = 1.0
            var wIm = 0.0
            for (k in 0 until half) {
                val u = i + k
                val v = u + half
                val vr = re[v] * wRe - im[v] * wIm
                val vi = re[v] * wIm + im[v] * wRe
                re[v] = re[u] - vr
                im[v] = im[u] - vi
                re[u] += vr
                im[u] += vi
                val nextRe = wRe * wlRe - wIm * wlIm
                wIm = wRe * wlIm + wIm * wlRe
                wRe = nextRe
            }
            i += len
        }
        len = len shl 1
    }
    if (inverse) {
        val inv = 1.0 / n
        for (i in 0 until n) {
            re[i] *= inv
            im[i] *= inv
        }
    }
}

private fun wrapPhase(rad: Double): Double {
    val twoPi = 2.0 * PI
    var r = (rad + PI) % twoPi
    if (r < 0.0) r += twoPi
    return r - PI
}

/**
 * Pure Kotlin real-time mono/stereo pitch shifter with click-free equal-power bypass
 * and dual IN/OUT spectrum ring buffers for live frequency visualization.
 */
class PitchShifter(
    val sampleRate: Double = 48000.0,
    val fftSize: Int = 2048,
    @Volatile var ratio: Double = 432.0 / 440.0,
    @Volatile var enabled: Boolean = true,
    @Volatile var mode: ShiftMode = ShiftMode.VOCODER,
    crossfadeMs: Double = 20.0
) {
    private val hopS = fftSize shr 2
    private val bins = (fftSize shr 1) + 1
    private val window = DoubleArray(fftSize) { 0.5 * (1.0 - cos(2.0 * PI * it / fftSize)) }
    private val winSq = DoubleArray(fftSize) { window[it] * window[it] }
    private val omega = DoubleArray(bins) { 2.0 * PI * it / fftSize }

    private val ringSize = 16384
    private val ringMask = ringSize - 1
    private val inRing = FloatArray(ringSize)
    private val dryDelay = FloatArray(ringSize)
    private var writeIdx = 0

    // Low-latency dual-head grain shifter state.
    private var grainPhase = 0.0
    private val grainWinLen = 1024.0

    // Phase-vocoder state.
    private val vocIn = DoubleArray(fftSize * 6)
    private var vocInLen = fftSize
    private var vocReadPos = 0.0
    private val vocOla = DoubleArray(fftSize * 8)
    private val vocNorm = DoubleArray(fftSize * 8)
    private var vocReady = 0
    private var vocResPos = 0.0
    private val prevPhase = DoubleArray(bins)
    private val synthPhase = DoubleArray(bins)
    private var hasPrev = false
    private val re = DoubleArray(fftSize)
    private val im = DoubleArray(fftSize)

    private val crossfadeSamples = max(64, (sampleRate * crossfadeMs * 0.001).roundToInt())
    private var mix = if (enabled) 1.0 else 0.0

    // Dual IN/OUT telemetry buffers for Visualizer.
    private val meterLen = 2048
    private val meterIn = FloatArray(meterLen)
    private val meterOut = FloatArray(meterLen)
    @Volatile private var meterIdx = 0
    @Volatile var inDb: Float = -90f
        private set
    @Volatile var outDb: Float = -90f
        private set

    private fun sampleRing(buf: FloatArray, delay: Double): Float {
        val idx = writeIdx - delay
        val base = floor(idx).toInt()
        val frac = (idx - base).toFloat()
        val y0 = buf[(base - 1) and ringMask]
        val y1 = buf[base and ringMask]
        val y2 = buf[(base + 1) and ringMask]
        val y3 = buf[(base + 2) and ringMask]
        val c0 = y1
        val c1 = 0.5f * (y2 - y0)
        val c2 = y0 - 2.5f * y1 + 2.0f * y2 - 0.5f * y3
        val c3 = 0.5f * (y3 - y0) + 1.5f * (y1 - y2)
        return ((c3 * frac + c2) * frac + c1) * frac + c0
    }

    private fun stepVocoder(dtA: Int) {
        if (vocReady + fftSize > vocOla.size) return
        for (i in 0 until fftSize) {
            re[i] = vocIn[i] * window[i]
            im[i] = 0.0
        }
        fftRadix2(re, im, false)
        for (b in 0 until bins) {
            val mag = hypot(re[b], im[b])
            val ph = atan2(im[b], re[b])
            if (!hasPrev || dtA <= 0) {
                synthPhase[b] = ph
            } else {
                val delta = wrapPhase(ph - prevPhase[b] - omega[b] * dtA)
                val omegaInst = omega[b] + delta / dtA
                synthPhase[b] += omegaInst * hopS
            }
            prevPhase[b] = ph
            re[b] = mag * cos(synthPhase[b])
            im[b] = mag * sin(synthPhase[b])
        }
        for (b in 1 until (fftSize shr 1)) {
            re[fftSize - b] = re[b]
            im[fftSize - b] = -im[b]
        }
        fftRadix2(re, im, true)
        for (i in 0 until fftSize) {
            vocOla[vocReady + i] += re[i] * window[i]
            vocNorm[vocReady + i] += winSq[i]
        }
        hasPrev = true
        vocReady += hopS
    }

    fun processSample(input: Float): Float {
        val target = if (enabled) 1.0 else 0.0
        val step = 1.0 / crossfadeSamples
        mix = when {
            mix < target -> min(target, mix + step)
            mix > target -> max(target, mix - step)
            else -> mix
        }
        val gainWet = sin(mix * PI * 0.5)
        val gainDry = cos(mix * PI * 0.5)

        val r = ratio.coerceIn(0.05, 20.0)
        val dryDelayLen = if (mode == ShiftMode.VOCODER) fftSize else 576
        dryDelay[writeIdx and ringMask] = input
        val dry = dryDelay[(writeIdx - dryDelayLen) and ringMask]
        var wet = dry

        if (mode == ShiftMode.GRAIN) {
            val rate = (1.0 - r) / grainWinLen
            grainPhase = (grainPhase + rate + 10.0) % 1.0
            val p1 = grainPhase
            val p2 = (p1 + 0.5) % 1.0
            val w1 = (0.5 - 0.5 * cos(2.0 * PI * p1)).toFloat()
            val w2 = (0.5 - 0.5 * cos(2.0 * PI * p2)).toFloat()
            inRing[writeIdx and ringMask] = input
            wet = sampleRing(inRing, 64.0 + p1 * grainWinLen) * w1 +
                sampleRing(inRing, 64.0 + p2 * grainWinLen) * w2
        } else {
            val hopA = hopS / r
            if (vocInLen < vocIn.size) {
                vocIn[vocInLen++] = input.toDouble()
            } else {
                val drop = fftSize
                System.arraycopy(vocIn, drop, vocIn, 0, vocInLen - drop)
                vocInLen -= drop
                vocReadPos = max(0.0, vocReadPos - drop)
                vocIn[vocInLen++] = input.toDouble()
            }
            while (vocReadPos + fftSize <= vocInLen) {
                val i0 = vocReadPos.roundToInt()
                if (i0 + fftSize > vocInLen) break
                if (i0 > 0) {
                    System.arraycopy(vocIn, i0, vocIn, 0, vocInLen - i0)
                    vocInLen -= i0
                    vocReadPos -= i0
                }
                stepVocoder(if (hasPrev) i0 else 0)
                vocReadPos += hopA
            }
            if (vocReady >= 8) {
                val base = floor(vocResPos).toInt()
                if (base + 2 < vocReady) {
                    val frac = vocResPos - base
                    val a = if (vocNorm[base] > 1e-8) vocOla[base] / vocNorm[base] else 0.0
                    val b = if (vocNorm[base + 1] > 1e-8) vocOla[base + 1] / vocNorm[base + 1] else 0.0
                    wet = (a + (b - a) * frac).toFloat()
                    vocResPos += r
                    if (vocResPos > fftSize) {
                        val drop = floor(vocResPos).toInt() - 4
                        if (drop in 1 until vocReady) {
                            val rem = vocReady - drop
                            System.arraycopy(vocOla, drop, vocOla, 0, rem)
                            System.arraycopy(vocNorm, drop, vocNorm, 0, rem)
                            for (k in rem until vocOla.size) {
                                vocOla[k] = 0.0
                                vocNorm[k] = 0.0
                            }
                            vocReady = rem
                            vocResPos -= drop
                        }
                    }
                }
            }
        }

        writeIdx += 1
        val out = (dry * gainDry + wet * gainWet).toFloat()
        val safe = if (out.isFinite()) out.coerceIn(-1f, 1f) else 0f

        val mi = meterIdx
        meterIn[mi] = input
        meterOut[mi] = safe
        meterIdx = (mi + 1) and (meterLen - 1)
        return safe
    }

    fun processBlock(input: FloatArray, output: FloatArray, count: Int = input.size) {
        var inSq = 0.0
        var outSq = 0.0
        for (i in 0 until count) {
            val x = input[i]
            val y = processSample(x)
            output[i] = y
            inSq += (x * x).toDouble()
            outSq += (y * y).toDouble()
        }
        val n = max(1, count)
        inDb = (20.0 * log10(max(sqrt(inSq / n), 1e-5))).toFloat()
        outDb = (20.0 * log10(max(sqrt(outSq / n), 1e-5))).toFloat()
    }

    fun snapshotSpectrum(): Pair<FloatArray, FloatArray> {
        val inDbBins = computeDbSpectrum(meterIn, meterIdx)
        val outDbBins = computeDbSpectrum(meterOut, meterIdx)
        return Pair(inDbBins, outDbBins)
    }

    private fun computeDbSpectrum(ring: FloatArray, head: Int): FloatArray {
        val n = meterLen
        val r = DoubleArray(n)
        val i = DoubleArray(n)
        for (k in 0 until n) {
            val s = ring[(head + k) and (n - 1)].toDouble()
            val w = 0.5 * (1.0 - cos(2.0 * PI * k / n))
            r[k] = s * w
        }
        fftRadix2(r, i, false)
        val half = n shr 1
        val db = FloatArray(half)
        val scale = 2.0 / (n * 0.5)
        for (b in 0 until half) {
            val mag = hypot(r[b], i[b]) * scale
            db[b] = (20.0 * log10(max(mag, 1e-5))).toFloat().coerceIn(-92f, 0f)
        }
        return db
    }

    companion object {
        fun estimatePeakHz(samples: FloatArray, sampleRate: Double, minHz: Double = 40.0, maxHz: Double = 6000.0): Double {
            val start = samples.size / 3
            val segLen = min(16384, samples.size - start)
            if (segLen < 512) return 0.0
            var nFft = 1
            while (nFft < segLen * 2) nFft = nFft shl 1
            nFft = min(nFft, 32768)
            val re = DoubleArray(nFft)
            val im = DoubleArray(nFft)
            for (k in 0 until segLen) {
                val t = k.toDouble() / max(1, segLen - 1)
                val w = 0.35875 - 0.48829 * cos(2 * PI * t) + 0.14128 * cos(4 * PI * t) - 0.01168 * cos(6 * PI * t)
                re[k] = samples[start + k] * w
            }
            fftRadix2(re, im, false)
            val binHz = sampleRate / nFft
            val lo = max(1, floor(minHz / binHz).toInt())
            val hi = min((nFft shr 1) - 2, (maxHz / binHz).toInt())
            var best = lo
            var bestMag = -1.0
            for (b in lo..hi) {
                val m = hypot(re[b], im[b])
                if (m > bestMag) { bestMag = m; best = b }
            }
            if (bestMag <= 1e-9) return 0.0
            val y0 = ln(max(hypot(re[best - 1], im[best - 1]), 1e-20))
            val y1 = ln(max(bestMag, 1e-20))
            val y2 = ln(max(hypot(re[best + 1], im[best + 1]), 1e-20))
            val denom = y0 - 2 * y1 + y2
            val delta = if (abs(denom) > 1e-12) 0.5 * (y0 - y2) / denom else 0.0
            return (best + if (abs(delta) <= 1.0) delta else 0.0) * binHz
        }
    }
}
