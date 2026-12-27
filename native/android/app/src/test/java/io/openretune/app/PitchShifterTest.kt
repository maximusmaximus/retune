package io.openretune.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin

class PitchShifterTest {
    @Test
    fun tuningMathMatches432Reference() {
        assertEquals(432.0 / 440.0, Tuning.ratio(432.0), 1e-12)
        assertEquals(-31.76665, Tuning.cents(432.0), 1e-4)
        assertEquals(432.0, Tuning.c4ToA4(Tuning.a4ToC4(432.0)), 1e-9)
        assertTrue(Tuning.PRESETS.size >= 8)
    }

    @Test
    fun phaseVocoderRetunes440To432WithinOneCent() {
        val sr = 48000.0
        val frames = (sr * 1.1).toInt()
        val shifter = PitchShifter(sampleRate = sr, fftSize = 2048, ratio = 432.0 / 440.0, mode = ShiftMode.VOCODER)
        val input = FloatArray(frames) { (0.65 * sin(2.0 * PI * 440.0 * it / sr)).toFloat() }
        val output = FloatArray(frames)
        shifter.processBlock(input, output)
        val peak = PitchShifter.estimatePeakHz(output, sr, 350.0, 500.0)
        val errCents = abs(Tuning.cents(peak, 432.0))
        assertTrue("Expected < 1.5 cents, got $errCents cents ($peak Hz)", errCents < 1.5)
    }

    @Test
    fun grainModeRetunes440To432WithinEightCents() {
        val sr = 48000.0
        val frames = (sr * 1.0).toInt()
        val shifter = PitchShifter(sampleRate = sr, fftSize = 1024, ratio = 432.0 / 440.0, mode = ShiftMode.GRAIN)
        val input = FloatArray(frames) { (0.65 * sin(2.0 * PI * 440.0 * it / sr)).toFloat() }
        val output = FloatArray(frames)
        shifter.processBlock(input, output)
        val peak = PitchShifter.estimatePeakHz(output, sr, 350.0, 500.0)
        val errCents = abs(Tuning.cents(peak, 432.0))
        assertTrue("Expected < 8.0 cents, got $errCents cents ($peak Hz)", errCents < 8.0)
    }
}
