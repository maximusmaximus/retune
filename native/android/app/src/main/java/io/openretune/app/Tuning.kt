package io.openretune.app

import kotlin.math.ln
import kotlin.math.pow

data class TuningPreset(val id: String, val label: String, val a4Hz: Double)

enum class ResourceProfile(
    val label: String,
    val fftSize: Int,
    val bufferFrames: Int,
    val fpsCap: Int
) {
    ECO("Eco", 1024, 2048, 24),
    BALANCED("Balanced", 2048, 1024, 30),
    STUDIO("Studio", 4096, 512, 60),
    MAX("Max", 8192, 512, 60)
}

object Tuning {
    const val REFERENCE_A4 = 440.0
    const val DEFAULT_A4 = 432.0
    private val C4_FACTOR = 2.0.pow(-9.0 / 12.0)

    val PRESETS = listOf(
        TuningPreset("verdi-432", "432", 432.0),
        TuningPreset("iso-440", "440", 440.0),
        TuningPreset("baroque-415", "415", 415.0),
        TuningPreset("classical-430", "430", 430.0),
        TuningPreset("french-435", "435", 435.0),
        TuningPreset("orchestra-442", "442", 442.0),
        TuningPreset("c4-528", "528", 264.0 / C4_FACTOR),
        TuningPreset("chorton-466", "466", 466.0)
    )

    fun clampA4(hz: Double): Double = hz.coerceIn(1.0, 20000.0)
    fun ratio(targetA4: Double, refA4: Double = REFERENCE_A4): Double = clampA4(targetA4) / refA4
    fun cents(targetA4: Double, refA4: Double = REFERENCE_A4): Double = 1200.0 * (ln(ratio(targetA4, refA4)) / ln(2.0))
    fun a4ToC4(a4: Double): Double = clampA4(a4) * C4_FACTOR
    fun c4ToA4(c4: Double): Double = clampA4(c4 / C4_FACTOR)
}
