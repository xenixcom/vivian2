
package io.labx.vivian.plugins.recorder

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioManager
import android.os.Build
import android.os.SystemClock
import android.os.Process
import android.content.pm.ApplicationInfo
import android.media.MediaRecorder
import android.media.audiofx.AudioEffect
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.media.audiofx.AutomaticGainControl
import android.util.Log
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max

internal class CaptureStopTimeout : Exception("Capture worker did not terminate")

/**
 * Native microphone capture.
 *
 * Produces interleaved Float32 PCM regardless of the
 * underlying AudioRecord encoding.
 *
 * onPCM is called on the capture thread.
 * The supplied FloatArray is reused after the callback returns.
 * Consumers must copy samples they need to retain.
 *
 * Do not call stop() from onPCM or onError.
 * Schedule Stop on a separate control thread.
 */
class Capture(private val context: Context) {

    /**
     * Format of the PCM delivered to onPCM.
     *
     * sampleSize = 32 means Float32 PCM.
     * This may differ from the AudioRecord encoding.
     */
    data class Format(
        val sampleRate: Int,
        val sampleSize: Int,
        val channelCount: Int,
    )

    @Volatile
    var onPCM: ((data: FloatArray, count: Int) -> Unit)? = null

    @Volatile
    var onError: ((Throwable) -> Unit)? = null
    @Volatile var onTerminated: (() -> Unit)? = null

    private val running = AtomicBoolean(false)

    /**
     * Only start() and stop() modify these references.
     *
     * An explicit stop() must join the previous worker
     * before another session can start.
     */
    @Volatile
    private var recorder: AudioRecord? = null

    @Volatile
    private var worker: Thread? = null

    @Volatile
    private var format: Format? = null
    private val effects = mutableListOf<AudioEffect>()
    var unavailableEffects: List<String> = emptyList()
        private set

    fun getFormat(): Format? = format

    // ========================================================
    // Start
    // ========================================================

    /**
     * Start microphone capture.
     *
     * onPrepared runs synchronously after AudioRecord starts
     * but before the capture worker is launched.
     *
     * The caller may initialize the PCM pipeline using the
     * actual Format inside onPrepared.
     *
     * If onPrepared throws, AudioRecord is released and
     * start() propagates the exception.
     *
     * onPrepared must not call Capture.stop().
     */
    @SuppressLint("MissingPermission")
    @Synchronized
    fun start(
        sampleRate: Int,
        channelCount: Int,
        quality: RecorderPreset? = null,
        onPrepared: ((Format) -> Unit)? = null,
    ) {
        // Reject invalid requested rates before trying hardware fallback rates.
        // AudioRecord accepts rates in the 4,000..192,000 Hz range.
        // Without this guard, an invalid request such as 1 Hz would
        // incorrectly succeed by silently falling back to 48 kHz.
        require(sampleRate in 4_000..192_000) {
            "sampleRate must be within 4000..192000 Hz"
        }

        require(channelCount in 1..2) {
            "channelCount must be 1 or 2"
        }

        check(worker == null && recorder == null) {
            "Previous Capture session has not been stopped"
        }

        check(
            context.checkSelfPermission(
                Manifest.permission.RECORD_AUDIO
            ) == PackageManager.PERMISSION_GRANTED
        ) {
            "RECORD_AUDIO permission required"
        }

        var selected: AudioRecord? = null
        var selectedEncoding = AudioFormat.ENCODING_PCM_FLOAT

        // Try requested channels first.
        // Stereo can fall back to mono when unavailable.
        val channelsToTry =
            if (channelCount == 2) {
                intArrayOf(2, 1)
            } else {
                intArrayOf(1)
            }

        // Prefer requested channel count, then requested rate. Some devices
        // only support 48 kHz capture while the file must be 44.1/16 kHz.
        val ratesToTry = (intArrayOf(sampleRate, 48_000, 44_100, 16_000)).distinct()

        for (channels in channelsToTry) {
            for (rate in ratesToTry) {
                for (
                    encoding in intArrayOf(
                        AudioFormat.ENCODING_PCM_FLOAT,
                        AudioFormat.ENCODING_PCM_16BIT,
                    )
                ) {
                    val mask =
                        if (channels == 2) {
                            AudioFormat.CHANNEL_IN_STEREO
                        } else {
                            AudioFormat.CHANNEL_IN_MONO
                        }

                    val minBytes = AudioRecord.getMinBufferSize(
                        rate,
                        mask,
                        encoding,
                    )

                    if (minBytes <= 0) continue

                    val bytesPerSample =
                        if (encoding == AudioFormat.ENCODING_PCM_FLOAT) {
                            4
                        } else {
                            2
                        }

                    // Target approximately 200 ms internal buffer.
                    val targetBytes =
                        rate.toLong() *
                        channels *
                        bytesPerSample / 5L

                    val bufferBytes = max(
                        minBytes.toLong() * 2L,
                        targetBytes,
                    )

                    if (bufferBytes > Int.MAX_VALUE) continue

                    var candidate: AudioRecord? = null

                    try {
                        candidate = AudioRecord.Builder()
                            .setAudioSource(
                                MediaRecorder.AudioSource.MIC
                            )
                            .setAudioFormat(
                                AudioFormat.Builder()
                                    .setEncoding(encoding)
                                    .setSampleRate(rate)
                                    .setChannelMask(mask)
                                    .build()
                            )
                            .setBufferSizeInBytes(
                                bufferBytes.toInt()
                            )
                            .build()

                        if (
                            candidate.state ==
                                AudioRecord.STATE_INITIALIZED &&
                            candidate.channelCount == channels &&
                            candidate.sampleRate > 0
                        ) {
                            selected = candidate
                            selectedEncoding = encoding

                            // Ownership transferred to selected.
                            candidate = null
                            break
                        }
                    } catch (error: Exception) {
                        Log.d(
                            TAG,
                            "Input candidate unavailable: " +
                                "$rate Hz / " +
                                "$channels ch / $encoding",
                            error,
                        )
                    } finally {
                        try {
                            candidate?.release()
                        } catch (_: Exception) {
                        }
                    }
                }

                if (selected != null) break
            }
            if (selected != null) break
        }

        val audio = selected
            ?: throw RecorderException(RecorderErrorCode.MICROPHONE_UNAVAILABLE, "Unable to initialize AudioRecord")

        /*
         * AudioRecord starts before onPrepared, but no
         * capture worker is running yet.
         *
         * The caller can prepare RingBuffer / Encoder / Writer
         * before the first onPCM callback.
         */
        val actualFormat: Format

        try {
            val unavailable = mutableListOf<String>()
            fun configure(name: String, requested: Boolean, create: () -> AudioEffect?) {
                if (!requested) return
                val effect = try { create() } catch (_: Exception) { null }
                if (effect == null) { unavailable.add(name); return }
                effects.add(effect)
                val enabled = try { effect.setEnabled(true) == AudioEffect.SUCCESS && effect.enabled } catch (_: Exception) { false }
                if (!enabled) unavailable.add(name)
            }
            if (quality != null) {
                configure("echoCancellation", quality.echoCancellation) { AcousticEchoCanceler.create(audio.audioSessionId) }
                configure("noiseSuppression", quality.noiseSuppression) { NoiseSuppressor.create(audio.audioSessionId) }
                configure("autoGainControl", quality.autoGainControl) { AutomaticGainControl.create(audio.audioSessionId) }
            }
            unavailableEffects = unavailable
            audio.startRecording()

            if (audio.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                throw RecorderException(RecorderErrorCode.MICROPHONE_UNAVAILABLE, "AudioRecord did not start")
            }

            actualFormat = Format(
                sampleRate = audio.sampleRate,
                sampleSize = 32,
                channelCount = audio.channelCount,
            )

            // AudioRecord exposes the *client delivery format*, not the
            // emulator hardware/HAL format. The server may have converted the
            // source rate, bit depth and channel layout before this boundary.
            // Capture further normalizes both PCM_FLOAT and PCM16 to Float32.
            val clientEncoding = when (selectedEncoding) {
                AudioFormat.ENCODING_PCM_FLOAT -> "PCM_FLOAT"
                AudioFormat.ENCODING_PCM_16BIT -> "PCM_16BIT"
                else -> "UNKNOWN_$selectedEncoding"
            }
            Log.i(TAG, "capture_format requestedRate=$sampleRate " +
                "requestedChannels=$channelCount " +
                "audioRecordRate=${audio.sampleRate} " +
                "audioRecordChannels=${audio.channelCount} " +
                "audioRecordEncoding=$clientEncoding " +
                "pipelineRate=${actualFormat.sampleRate} " +
                "pipelineChannels=${actualFormat.channelCount} " +
                "pipelineSampleBits=${actualFormat.sampleSize}")

            // Synchronous pipeline initialization.
            onPrepared?.invoke(actualFormat)

        } catch (error: Exception) {
            effects.forEach { it.release() }
            effects.clear()
            try {
                audio.stop()
            } catch (_: Exception) {
            }

            try {
                audio.release()
            } catch (releaseError: Exception) {
                error.addSuppressed(releaseError)
            }

            throw error
        }

        recorder = audio
        format = actualFormat
        running.set(true)

        val encoding = selectedEncoding

        val thread = Thread(
            {
                try {
                    // Diagnostic A/B mode only for a debuggable app. Do not
                    // silently force all production recordings to realtime
                    // priority; record the OS-assigned before/after values.
                    val pref=context.getSharedPreferences("vivian_audio_test",
                        Context.MODE_PRIVATE)
                    val mode=pref.getString("capturePriority","normal") ?: "normal"
                    val debuggable=(context.applicationInfo.flags and
                        ApplicationInfo.FLAG_DEBUGGABLE)!=0
                    val tid=Process.myTid()
                    val before=Process.getThreadPriority(tid)
                    if(debuggable&&mode=="audio"){
                        try { Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO) }
                        catch (error: SecurityException) {
                            Log.w(TAG,"capture_audio_priority_rejected",error)
                        }
                    }
                    val after=Process.getThreadPriority(tid)
                    Log.i(TAG,"capture_thread_priority mode=$mode " +
                        "debuggable=$debuggable before=$before after=$after tid=$tid")
                    captureLoop(audio, encoding, debuggable)
                } catch (error: Exception) {
                    if (running.get()) {
                        try {
                            onError?.invoke(error)
                        } catch (callbackError: Exception) {
                            Log.e(
                                TAG,
                                "onError callback failed",
                                callbackError,
                            )
                        }
                    }
                } finally {
                    running.set(false)

                    effects.forEach { it.release() }
                    effects.clear()

                    try {
                        audio.stop()
                    } catch (_: Exception) {
                    }

                    try {
                        audio.release()
                    } catch (error: Exception) {
                        Log.e(
                            TAG,
                            "AudioRecord.release failed",
                            error,
                        )
                    }

                    Log.i(TAG, "Capture worker exited")
                    onTerminated?.invoke()
                }
            },
            "VIVIAN-Capture",
        )

        worker = thread

        try {
            thread.start()
        } catch (error: Exception) {
            running.set(false)

            effects.forEach { it.release() }
            effects.clear()

            worker = null
            recorder = null
            format = null

            try {
                audio.stop()
            } catch (_: Exception) {
            }

            try {
                audio.release()
            } catch (releaseError: Exception) {
                error.addSuppressed(releaseError)
            }

            throw error
        }

        Log.i(
            TAG,
            "Started: $actualFormat, " +
                "nativeEncoding=$encoding",
        )
    }

    // ========================================================
    // Capture Loop
    // ========================================================

    private fun captureLoop(
        audio: AudioRecord,
        encoding: Int,
        probeEnabled: Boolean,
    ) {
        val channels = audio.channelCount

        // Approximately 20 ms of interleaved samples.
        val framesPerRead = max(
            1,
            audio.sampleRate / 50,
        )

        val sampleCapacity = framesPerRead * channels

        val floatBuffer = FloatArray(sampleCapacity)

        val shortBuffer =
            if (encoding == AudioFormat.ENCODING_PCM_16BIT) {
                ShortArray(sampleCapacity)
            } else {
                null
            }

        // AudioManager recording-list queries allocate and cross a service boundary.
        // Check on a bounded cadence, not on every ~20ms capture read.
        val audioManager = if (Build.VERSION.SDK_INT >= 29) {
            context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        } else null
        var nextSilenceCheckMs = 0L
        // Validation-branch diagnostics only; no PCM retention or I/O per read.
        val rawZeros = if (probeEnabled) ZeroRuns(audio.sampleRate) else null
        val pcm16Zeros = if (probeEnabled) ZeroRuns(audio.sampleRate) else null
        try {
        while (running.get()) {
            if (audioManager != null) {
                val nowMs = SystemClock.elapsedRealtime()
                if (nowMs >= nextSilenceCheckMs) {
                    nextSilenceCheckMs = nowMs + 250L
                    val silenced = audioManager.activeRecordingConfigurations.any {
                        it.clientAudioSessionId == audio.audioSessionId && it.isClientSilenced
                    }
                    if (silenced) throw RecorderException(RecorderErrorCode.AUDIO_INTERRUPTED, "Microphone silenced by system")
                }
            }
            val count =
                if (shortBuffer == null) {
                    audio.read(
                        floatBuffer,
                        0,
                        floatBuffer.size,
                        AudioRecord.READ_BLOCKING,
                    )
                } else {
                    val n = audio.read(
                        shortBuffer,
                        0,
                        shortBuffer.size,
                        AudioRecord.READ_BLOCKING,
                    )

                    if (n > 0) {
                        for (i in 0 until n) {
                            floatBuffer[i] =
                                shortBuffer[i] / 32768f
                        }
                    }

                    n
                }

            // Stop may have been requested during read().
            if (!running.get()) break

            if (count == 0) continue

            if (count < 0) {
                if (count == AudioRecord.ERROR_DEAD_OBJECT) {
                    throw RecorderException(RecorderErrorCode.AUDIO_INTERRUPTED, "Audio input became unavailable")
                }
                throw RecorderException(RecorderErrorCode.RECORDING_FAILED, "AudioRecord.read failed: $count")
            }

            if (count % channels != 0) {
                throw RecorderException(RecorderErrorCode.RECORDING_FAILED, "AudioRecord returned incomplete channel group: $count")
            }

            // Must return promptly.
            // No file I/O or blocking work here.
            if (rawZeros != null && pcm16Zeros != null) {
                var i = 0
                while (i < count) {
                    var raw = true
                    var quantized = true
                    for (ch in 0 until channels) {
                        val v = floatBuffer[i + ch]
                        raw = raw && v == 0f
                        // PCM16 nearest integer, ties toward positive infinity;
                        // finite values only. Unity gain / same format diagnostic.
                        quantized = quantized && v >= -0.5f / 32768f && v < 0.5f / 32768f
                    }
                    rawZeros.accept(raw)
                    pcm16Zeros.accept(quantized)
                    i += channels
                }
            }
            onPCM?.invoke(floatBuffer, count)
        }
        } finally {
            rawZeros?.report("raw", channels)
            pcm16Zeros?.report("pcm16", channels)
        }
    }

    // Frame offsets are local to each Capture instance, end-exclusive.
    // Retain the first 64 runs of at least 1 ms; expose truncation explicitly.
    private class ZeroRuns(private val rate: Int) {
        private val minimum = max(1, (rate + 999) / 1000)
        private val runs = LongArray(128)
        private var frames = 0L
        private var zeros = 0L
        private var start = -1L
        private var longRuns = 0L
        fun accept(zero: Boolean) {
            if (zero) {
                if (start < 0) start = frames
                zeros++
            } else closeRun()
            frames++
        }
        private fun closeRun() {
            if (start >= 0 && frames - start >= minimum) {
                if (longRuns < 64) {
                    val offset = longRuns.toInt() * 2
                    runs[offset] = start
                    runs[offset + 1] = frames
                }
                longRuns++
            }
            start = -1L
        }
        fun report(kind: String, channels: Int) {
            closeRun()
            val stored = minOf(longRuns, 64).toInt()
            val intervals = (0 until stored).joinToString(",") { "${runs[it * 2]}:${runs[it * 2 + 1]}" }
            Log.i("VIVIAN-Recorder", "capture_zero_probe kind=$kind rate=$rate channels=$channels frames=$frames zeroFrames=$zeros minFrames=$minimum longRuns=$longRuns stored=$stored runs=$intervals")
        }
    }

    // ========================================================
    // Stop
    // ========================================================

    /**
     * Synchronous stop.
     *
     * Must not be called from the capture thread.
     *
     * If join times out, references remain intact so that
     * a new session cannot start before the old worker exits.
     */
    @Synchronized
    fun stop() {
        val thread = worker ?: return

        check(thread !== Thread.currentThread()) {
            "Capture.stop() must be called outside " +
                "the capture thread"
        }

        running.set(false)

        try {
            recorder?.stop()
        } catch (_: Exception) {
        }

        thread.join(2_000L)

        if (thread.isAlive) throw CaptureStopTimeout()

        worker = null
        recorder = null
        format = null

        Log.i(TAG, "Stopped and released")
    }

    companion object {
        private const val TAG = "VIVIAN-Capture"
    }
}
