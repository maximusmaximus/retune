package io.openretune.app

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.graphics.Path
import android.view.View
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow

/**
 * Dual IN (cyan) vs OUT (amber-gold) real-time FFT spectrum visualizer.
 * Supports Overlay and Split IN/OUT layouts with A4/octave markers.
 */
class SpectrumView(context: Context) : View(context) {
    private var inBins = FloatArray(0)
    private var outBins = FloatArray(0)
    private var targetA4Hz = 432.0
    private var sampleRate = 48000.0
    var splitMode = false

    private val bgPaint = Paint().apply { color = Color.parseColor("#0E1016") }
    private val gridPaint = Paint().apply { color = Color.argb(20, 255, 255, 255); strokeWidth = 1f }
    private val inPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#4CC9F0")
        strokeWidth = 3f
        style = Paint.Style.STROKE
    }
    private val outPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#F0B354")
        strokeWidth = 3.5f
        style = Paint.Style.STROKE
    }
    private val markerPaint = Paint().apply {
        color = Color.argb(110, 240, 179, 84)
        strokeWidth = 2f
        pathEffect = DashPathEffect(floatArrayOf(8f, 8f), 0f)
    }
    private val a4Paint = Paint().apply { color = Color.parseColor("#F0B354"); strokeWidth = 3f }
    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#98A2B3")
        textSize = 26f
    }

    fun update(inDb: FloatArray, outDb: FloatArray, targetA4: Double, sr: Double) {
        inBins = inDb
        outBins = outDb
        targetA4Hz = targetA4
        sampleRate = sr
        invalidate()
    }

    private fun freqToX(freq: Double, left: Float, w: Float): Float {
        val logMin = log10(25.0)
        val logMax = log10(min(18000.0, sampleRate * 0.48))
        return left + (((log10(max(25.0, freq)) - logMin) / (logMax - logMin)) * w).toFloat()
    }

    private fun dbToY(db: Float, top: Float, h: Float): Float {
        val t = (db.coerceIn(-92f, 0f) + 92f) / 92f
        return top + h * (1f - t)
    }

    private fun drawTrace(canvas: Canvas, bins: FloatArray, paint: Paint, left: Float, top: Float, w: Float, h: Float) {
        if (bins.size < 4) return
        val binHz = sampleRate / (bins.size * 2)
        val path = Path()
        var started = false
        val stride = max(1, bins.size / max(1, w.toInt()))
        var b = 1
        while (b < bins.size) {
            val freq = b * binHz
            if (freq >= 25.0) {
                val x = freqToX(freq, left, w)
                val y = dbToY(bins[b], top, h)
                if (!started) { path.moveTo(x, y); started = true } else path.lineTo(x, y)
            }
            b += stride
        }
        if (started) canvas.drawPath(path, paint)
    }

    private fun drawOctaveMarkers(canvas: Canvas, left: Float, top: Float, w: Float, h: Float, a4: Double) {
        for (oct in 1..8) {
            val hz = a4 * 2.0.pow(oct - 4)
            if (hz < 25.0 || hz > 18000.0) continue
            val x = freqToX(hz, left, w)
            canvas.drawLine(x, top, x, top + h, if (oct == 4) a4Paint else markerPaint)
        }
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val w = width.toFloat()
        val h = height.toFloat()
        canvas.drawRect(0f, 0f, w, h, bgPaint)

        val pad = 16f
        val plotW = max(10f, w - pad * 2)

        if (splitMode) {
            val gap = 28f
            val bandH = max(20f, (h - pad * 2 - gap) / 2f)
            val topY = pad
            val botY = pad + bandH + gap
            canvas.drawLine(pad, topY + bandH / 2f, pad + plotW, topY + bandH / 2f, gridPaint)
            canvas.drawLine(pad, botY + bandH / 2f, pad + plotW, botY + bandH / 2f, gridPaint)
            drawOctaveMarkers(canvas, pad, topY, plotW, bandH, 440.0)
            drawOctaveMarkers(canvas, pad, botY, plotW, bandH, targetA4Hz)
            drawTrace(canvas, inBins, inPaint, pad, topY, plotW, bandH)
            drawTrace(canvas, outBins, outPaint, pad, botY, plotW, bandH)
            textPaint.color = Color.parseColor("#4CC9F0")
            canvas.drawText("IN (ORIGINAL)", pad + 10f, topY + 28f, textPaint)
            textPaint.color = Color.parseColor("#F0B354")
            canvas.drawText("OUT (A4 = ${"%.0f".format(targetA4Hz)} Hz)", pad + 10f, botY + 28f, textPaint)
        } else {
            val plotH = max(20f, h - pad * 2)
            for (i in 1..3) {
                val y = pad + (plotH * i) / 4f
                canvas.drawLine(pad, y, pad + plotW, y, gridPaint)
            }
            drawOctaveMarkers(canvas, pad, pad, plotW, plotH, targetA4Hz)
            drawTrace(canvas, inBins, inPaint, pad, pad, plotW, plotH)
            drawTrace(canvas, outBins, outPaint, pad, pad, plotW, plotH)
            textPaint.color = Color.parseColor("#4CC9F0")
            canvas.drawText("● IN", pad + 10f, pad + 28f, textPaint)
            textPaint.color = Color.parseColor("#F0B354")
            canvas.drawText("● OUT ${"%.0f".format(targetA4Hz)} Hz", pad + 88f, pad + 28f, textPaint)
        }
    }
}
