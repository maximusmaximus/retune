package io.openretune.app

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.IBinder

/**
 * Android 10+ foreground service compliant with Android 14/15 `mediaProjection` rules.
 * Captures playback audio from apps that permit capture, retunes live via [PitchShifter],
 * and plays through the active output route (speaker / Bluetooth / USB DAC).
 */
class PlaybackCaptureService : Service() {
    private var mediaProjection: MediaProjection? = null
    private var audioRecord: AudioRecord? = null
    private var audioTrack: AudioTrack? = null
    @Volatile private var running = false
    private var worker: Thread? = null

    companion object {
        const val EXTRA_RESULT_CODE = "result_code"
        const val EXTRA_DATA = "data"
        const val EXTRA_A4_HZ = "a4_hz"
        const val EXTRA_FFT_SIZE = "fft_size"
        const val EXTRA_ENABLED = "enabled"
        const val CHANNEL_ID = "retune_capture"

        @Volatile var liveShifter: PitchShifter? = null
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val resultCode = intent?.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED) ?: Activity.RESULT_CANCELED
        val data = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent?.getParcelableExtra(EXTRA_DATA, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent?.getParcelableExtra(EXTRA_DATA)
        }
        val a4Hz = intent?.getDoubleExtra(EXTRA_A4_HZ, Tuning.DEFAULT_A4) ?: Tuning.DEFAULT_A4
        val fftSize = intent?.getIntExtra(EXTRA_FFT_SIZE, 2048) ?: 2048
        val enabled = intent?.getBooleanExtra(EXTRA_ENABLED, true) ?: true

        startForegroundNotification()
        if (resultCode != Activity.RESULT_OK || data == null) {
            stopSelf()
            return START_NOT_STICKY
        }

        val mpm = getSystemService(MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        val projection = mpm.getMediaProjection(resultCode, data)
        if (projection == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        mediaProjection = projection
        startAudioPipeline(projection, a4Hz, fftSize, enabled)
        return START_NOT_STICKY
    }

    private fun startForegroundNotification() {
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        val ch = NotificationChannel(CHANNEL_ID, "retune live capture", NotificationManager.IMPORTANCE_LOW)
        nm.createNotificationChannel(ch)
        val note = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("retune live audio")
            .setContentText("Retuning playback audio in real time (zero recording stored)")
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(101, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(101, note)
        }
    }

    private fun startAudioPipeline(projection: MediaProjection, a4Hz: Double, fftSize: Int, enabled: Boolean) {
        val sr = 48000
        val cfg = AudioPlaybackCaptureConfiguration.Builder(projection)
            .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
            .addMatchingUsage(AudioAttributes.USAGE_GAME)
            .build()
        val fmt = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
            .setSampleRate(sr)
            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
            .build()
        val minRec = AudioRecord.getMinBufferSize(sr, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_FLOAT)
        val rec = AudioRecord.Builder()
            .setAudioPlaybackCaptureConfig(cfg)
            .setAudioFormat(fmt)
            .setBufferSizeInBytes(minRec * 2)
            .build()
        val minTrk = AudioTrack.getMinBufferSize(sr, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_FLOAT)
        val trk = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build()
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
                    .setSampleRate(sr)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build()
            )
            .setBufferSizeInBytes(minTrk * 2)
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()

        val shifter = PitchShifter(sr.toDouble(), fftSize = fftSize, ratio = Tuning.ratio(a4Hz), enabled = enabled)
        liveShifter = shifter
        audioRecord = rec
        audioTrack = trk
        running = true
        rec.startRecording()
        trk.play()

        worker = Thread({
            val inBuf = FloatArray(1024)
            val outBuf = FloatArray(1024)
            while (running) {
                val read = rec.read(inBuf, 0, inBuf.size, AudioRecord.READ_BLOCKING)
                if (read > 0) {
                    shifter.processBlock(inBuf, outBuf, read)
                    trk.write(outBuf, 0, read, AudioTrack.WRITE_BLOCKING)
                }
            }
        }, "retune-playback-capture").also { it.start() }
    }

    override fun onDestroy() {
        running = false
        try { worker?.join(400) } catch (_: Exception) {}
        try { audioRecord?.stop(); audioRecord?.release() } catch (_: Exception) {}
        try { audioTrack?.stop(); audioTrack?.release() } catch (_: Exception) {}
        try { mediaProjection?.stop() } catch (_: Exception) {}
        liveShifter = null
        super.onDestroy()
    }
}
