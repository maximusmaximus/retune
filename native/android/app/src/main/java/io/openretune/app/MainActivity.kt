package io.openretune.app

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.projection.MediaProjectionManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import kotlin.math.PI
import kotlin.math.sin

class MainActivity : Activity() {
    private val sampleRate = 48000
    private val reqMic = 1001
    private val reqCapture = 1002

    private var a4Hz = Tuning.DEFAULT_A4
    private var retuneOn = true
    private var profile = ResourceProfile.BALANCED
    private var sourceMode = "idle" // idle | tone | mic | capture
    private var outputDevices: List<AudioDeviceInfo> = emptyList()
    private var selectedOutputDevice: AudioDeviceInfo? = null

    private var localShifter: PitchShifter? = null
    @Volatile private var audioRunning = false
    private var audioThread: Thread? = null

    private lateinit var dialBtn: Button
    private lateinit var centsTv: TextView
    private lateinit var statusTv: TextView
    private lateinit var routeSummaryTv: TextView
    private lateinit var hwTv: TextView
    private lateinit var spectrumView: SpectrumView
    private lateinit var outputSpinner: Spinner

    private val uiHandler = Handler(Looper.getMainLooper())
    private val uiTick = object : Runnable {
        override fun run() {
            val active = PlaybackCaptureService.liveShifter ?: localShifter
            if (active != null) {
                val (inDb, outDb) = active.snapshotSpectrum()
                spectrumView.update(inDb, outDb, a4Hz, sampleRate.toDouble())
                routeSummaryTv.text = "IN ${"%.0f".format(active.inDb)} dB  →  ${if (retuneOn) "%.0f Hz".format(a4Hz) else "BYPASS"}  →  OUT ${"%.0f".format(active.outDb)} dB"
            }
            uiHandler.postDelayed(this, (1000L / profile.fpsCap).coerceAtLeast(16L))
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val scroll = ScrollView(this).apply { setBackgroundColor(Color.parseColor("#0A0B0E")) }
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(36, 40, 36, 48)
        }
        scroll.addView(root)

        val title = TextView(this).apply {
            text = "retune  ·  432 Hz Studio"
            textSize = 24f
            setTextColor(Color.parseColor("#F4F5F7"))
            setPadding(0, 0, 0, 6)
        }
        val subtitle = TextView(this).apply {
            text = "Live audio retuning · Routing · Dual IN/OUT FFT · Resources"
            textSize = 13f
            setTextColor(Color.parseColor("#98A2B3"))
            setPadding(0, 0, 0, 22)
        }
        root.addView(title)
        root.addView(subtitle)

        // Big tactile circular ON/OFF dial.
        dialBtn = Button(this).apply {
            textSize = 28f
            isAllCaps = false
            layoutParams = LinearLayout.LayoutParams(420, 420).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                bottomMargin = 16
            }
            setOnClickListener {
                retuneOn = !retuneOn
                applyTuning()
            }
        }
        root.addView(dialBtn)

        // Stepper row.
        val stepRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setPadding(0, 0, 0, 10)
        }
        val minusBtn = makeChip("−1 Hz") { a4Hz = Tuning.clampA4(a4Hz - 1.0); applyTuning() }
        val plusBtn = makeChip("+1 Hz") { a4Hz = Tuning.clampA4(a4Hz + 1.0); applyTuning() }
        stepRow.addView(minusBtn)
        stepRow.addView(plusBtn)
        root.addView(stepRow)

        centsTv = TextView(this).apply {
            gravity = Gravity.CENTER
            textSize = 14f
            setTextColor(Color.parseColor("#98A2B3"))
            setPadding(0, 0, 0, 14)
        }
        root.addView(centsTv)

        // Presets row.
        val presetRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER }
        for (p in Tuning.PRESETS.take(4)) {
            presetRow.addView(makeChip(p.label) { a4Hz = p.a4Hz; applyTuning() })
        }
        val presetRow2 = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER; setPadding(0, 8, 0, 18) }
        for (p in Tuning.PRESETS.drop(4)) {
            presetRow2.addView(makeChip(p.label) { a4Hz = p.a4Hz; applyTuning() })
        }
        root.addView(presetRow)
        root.addView(presetRow2)

        // Dual IN/OUT Spectrum Visualizer.
        spectrumView = SpectrumView(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 380).apply {
                bottomMargin = 10
            }
        }
        root.addView(spectrumView)

        val vizModeBtn = makeChip("Toggle Overlay / Split IN-OUT") {
            spectrumView.splitMode = !spectrumView.splitMode
            spectrumView.invalidate()
        }
        root.addView(vizModeBtn)

        // Routing section.
        root.addView(sectionHeader("ROUTING  (IN → ENGINE → OUT)"))
        routeSummaryTv = TextView(this).apply {
            text = "IN — dB  →  432 Hz  →  OUT — dB"
            setTextColor(Color.parseColor("#4CC9F0"))
            textSize = 13f
            setPadding(0, 0, 0, 8)
        }
        root.addView(routeSummaryTv)

        val sourceRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, 0, 0, 8) }
        sourceRow.addView(makeChip("Test Tone") { startTone() })
        sourceRow.addView(makeChip("Mic") { requestMicOrStart() })
        sourceRow.addView(makeChip("App Audio") { requestPlaybackCapture() })
        sourceRow.addView(makeChip("Stop") { stopAllAudio() })
        root.addView(sourceRow)

        outputSpinner = Spinner(this)
        populateOutputs()
        root.addView(outputSpinner)

        // Resource / Performance Profile section.
        root.addView(sectionHeader("SYSTEM RESOURCES  (CPU / FFT / FPS)"))
        val am = getSystemService(ACTIVITY_SERVICE) as ActivityManager
        val mi = ActivityManager.MemoryInfo()
        am.getMemoryInfo(mi)
        hwTv = TextView(this).apply {
            text = "Detected: ${Runtime.getRuntime().availableProcessors()} CPU cores · ${mi.totalMem / (1024 * 1024)} MB RAM"
            textSize = 12.5f
            setTextColor(Color.parseColor("#98A2B3"))
            setPadding(0, 0, 0, 8)
        }
        root.addView(hwTv)

        val profRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, 0, 0, 12) }
        for (rp in ResourceProfile.values()) {
            profRow.addView(makeChip("${rp.label} (${rp.fftSize})") {
                profile = rp
                statusTv.text = "Resource profile: ${rp.label} · FFT ${rp.fftSize} · ${rp.fpsCap} FPS"
                restartIfRunning()
            })
        }
        root.addView(profRow)

        statusTv = TextView(this).apply {
            text = "Ready — tap Test Tone, Mic, or App Audio (Android 10+ Playback Capture)."
            textSize = 12.5f
            setTextColor(Color.parseColor("#3DD68C"))
            setPadding(0, 12, 0, 0)
        }
        root.addView(statusTv)

        setContentView(scroll)
        applyTuning()
        uiHandler.post(uiTick)
    }

    private fun sectionHeader(label: String): TextView = TextView(this).apply {
        text = label
        textSize = 12f
        setTextColor(Color.parseColor("#F0B354"))
        setPadding(0, 26, 0, 8)
    }

    private fun makeChip(label: String, onClick: () -> Unit): Button = Button(this).apply {
        text = label
        textSize = 12f
        isAllCaps = false
        setTextColor(Color.parseColor("#F4F5F7"))
        background = GradientDrawable().apply {
            setColor(Color.parseColor("#171A23"))
            setStroke(2, Color.parseColor("#343D50"))
            cornerRadius = 18f
        }
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { rightMargin = 10; bottomMargin = 6 }
        setOnClickListener { onClick() }
    }

    private fun populateOutputs() {
        val mgr = getSystemService(AUDIO_SERVICE) as AudioManager
        outputDevices = mgr.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
        val labels = outputDevices.map { d ->
            val kind = when (d.type) {
                AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "Bluetooth"
                AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET -> "USB"
                AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_WIRED_HEADSET -> "Wired"
                AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "Speaker"
                else -> "Output"
            }
            "$kind: ${d.productName}"
        }.ifEmpty { listOf("System Default Speaker") }
        outputSpinner.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, labels)
        outputSpinner.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(p: AdapterView<*>?, v: View?, pos: Int, id: Long) {
                selectedOutputDevice = outputDevices.getOrNull(pos)
            }
            override fun onNothingSelected(p: AdapterView<*>?) {
                selectedOutputDevice = null
            }
        }
    }

    private fun applyTuning() {
        val hzText = if (a4Hz % 1.0 == 0.0) "%.0f".format(a4Hz) else "%.1f".format(a4Hz)
        dialBtn.text = "$hzText Hz\n${if (retuneOn) "ON" else "OFF"}"
        dialBtn.setTextColor(Color.parseColor(if (retuneOn) "#F0B354" else "#98A2B3"))
        dialBtn.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.parseColor("#111319"))
            setStroke(10, Color.parseColor(if (retuneOn) "#F0B354" else "#343D50"))
        }
        centsTv.text = "A4 = $hzText Hz  ·  ${"%+.2f".format(Tuning.cents(a4Hz))} cents  ·  C4 = ${"%.2f".format(Tuning.a4ToC4(a4Hz))} Hz"
        val r = Tuning.ratio(a4Hz)
        localShifter?.let { it.ratio = r; it.enabled = retuneOn }
        PlaybackCaptureService.liveShifter?.let { it.ratio = r; it.enabled = retuneOn }
    }

    private fun restartIfRunning() {
        when (sourceMode) {
            "tone" -> startTone()
            "mic" -> startMic()
        }
    }

    private fun stopAllAudio() {
        audioRunning = false
        try { audioThread?.join(350) } catch (_: Exception) {}
        audioThread = null
        localShifter = null
        stopService(Intent(this, PlaybackCaptureService::class.java))
        sourceMode = "idle"
        statusTv.text = "Stopped."
    }

    private fun startTone() {
        stopAllAudio()
        val shifter = PitchShifter(sampleRate.toDouble(), fftSize = profile.fftSize, ratio = Tuning.ratio(a4Hz), enabled = retuneOn)
        localShifter = shifter
        audioRunning = true
        sourceMode = "tone"
        statusTv.text = "Playing A-major reference chord → A4=${"%.0f".format(a4Hz)} Hz (FFT ${profile.fftSize})"
        audioThread = Thread({
            val minB = AudioTrack.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_FLOAT)
            val track = AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_FLOAT).setSampleRate(sampleRate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setBufferSizeInBytes(minB * 2)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build()
            selectedOutputDevice?.let { track.setPreferredDevice(it) }
            track.play()
            val n = profile.bufferFrames
            val inBuf = FloatArray(n)
            val outBuf = FloatArray(n)
            val chord = doubleArrayOf(220.0, 277.1826, 329.6276, 440.0)
            var idx = 0L
            while (audioRunning) {
                for (i in 0 until n) {
                    val t = idx.toDouble() / sampleRate
                    var sum = 0.0
                    for (f in chord) sum += sin(2.0 * PI * f * t)
                    inBuf[i] = (sum * 0.14).toFloat()
                    idx += 1
                }
                shifter.processBlock(inBuf, outBuf, n)
                track.write(outBuf, 0, n, AudioTrack.WRITE_BLOCKING)
            }
            track.stop(); track.release()
        }, "retune-tone").also { it.start() }
    }

    private fun requestMicOrStart() {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), reqMic)
            return
        }
        startMic()
    }

    private fun startMic() {
        stopAllAudio()
        val shifter = PitchShifter(sampleRate.toDouble(), fftSize = profile.fftSize, ratio = Tuning.ratio(a4Hz), enabled = retuneOn)
        localShifter = shifter
        audioRunning = true
        sourceMode = "mic"
        statusTv.text = "Routing Microphone → retune → Output (use headphones!)"
        audioThread = Thread({
            val minRec = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_FLOAT)
            val minTrk = AudioTrack.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_FLOAT)
            val rec = AudioRecord(MediaRecorder.AudioSource.MIC, sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_FLOAT, minRec * 2)
            val trk = AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build())
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_FLOAT).setSampleRate(sampleRate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setBufferSizeInBytes(minTrk * 2)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build()
            selectedOutputDevice?.let { trk.setPreferredDevice(it) }
            val n = profile.bufferFrames
            val inBuf = FloatArray(n)
            val outBuf = FloatArray(n)
            rec.startRecording(); trk.play()
            while (audioRunning) {
                val read = rec.read(inBuf, 0, n, AudioRecord.READ_BLOCKING)
                if (read > 0) {
                    shifter.processBlock(inBuf, outBuf, read)
                    trk.write(outBuf, 0, read, AudioTrack.WRITE_BLOCKING)
                }
            }
            rec.stop(); rec.release(); trk.stop(); trk.release()
        }, "retune-mic").also { it.start() }
    }

    private fun requestPlaybackCapture() {
        val mpm = getSystemService(MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        startActivityForResult(mpm.createScreenCaptureIntent(), reqCapture)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == reqMic && grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            startMic()
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == reqCapture && resultCode == RESULT_OK && data != null) {
            stopAllAudio()
            sourceMode = "capture"
            val intent = Intent(this, PlaybackCaptureService::class.java).apply {
                putExtra(PlaybackCaptureService.EXTRA_RESULT_CODE, resultCode)
                putExtra(PlaybackCaptureService.EXTRA_DATA, data)
                putExtra(PlaybackCaptureService.EXTRA_A4_HZ, a4Hz)
                putExtra(PlaybackCaptureService.EXTRA_FFT_SIZE, profile.fftSize)
                putExtra(PlaybackCaptureService.EXTRA_ENABLED, retuneOn)
            }
            startForegroundService(intent)
            statusTv.text = "Capturing Android playback audio live (apps allowing capture)."
        }
    }

    override fun onDestroy() {
        uiHandler.removeCallbacks(uiTick)
        stopAllAudio()
        super.onDestroy()
    }
}
