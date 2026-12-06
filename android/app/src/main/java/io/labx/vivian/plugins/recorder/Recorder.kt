
package io.labx.vivian.plugins.recorder

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Binder
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.sqrt

/**
 * Android foreground recording Service.
 *
 * Recorder owns one Session and one temporary WAV.
 * The TypeScript App owns History.
 *
 * First phase:
 * - Manual WAV recording
 * - Pause / Resume
 * - Foreground Service
 * - Duration and audio-level events
 * - Duration limits
 * - Controlled Stop / Cancel / failure cleanup
 *
 * Not implemented:
 * - Auto mode
 * - MP3 / FLAC
 * - Automatic recovery after audio interruption
 */
class Recorder : Service() {

    interface Listener {
        fun onState(state: String)

        fun onDuration(
            rmsDb: Pair<Double, Double>,
            peakDb: Pair<Double, Double>,
            duration: Long,
        )

        fun onData(
            uri: String,
            size: Long,
            duration: Long,
            mimeType: String,
            sampleRate: Int,
            sampleSize: Int,
            channelCount: Int,
        )

        fun onError(
            code: RecorderErrorCode,
            detail: String?,
        )
    }

    inner class LocalBinder : Binder() {
        fun getService(): Recorder = this@Recorder
    }

    private data class StartRequest(
        val auto: Boolean,
        val options: RecorderOptions,
        val completed: (Throwable?) -> Unit,
    )

    private val binder = LocalBinder()
    private val main = Handler(Looper.getMainLooper())

    private val control =
        Executors.newSingleThreadExecutor {
            Thread(it, "VIVIAN-Recorder")
        }

    private val timer =
        Executors.newSingleThreadScheduledExecutor {
            Thread(it, "VIVIAN-Recorder-Timer")
        }

    private val bridgeListeners = CopyOnWriteArraySet<Listener>()

    fun addBridgeListener(value: Listener) { bridgeListeners.add(value) }
    fun removeBridgeListener(value: Listener) { bridgeListeners.remove(value) }
    private inline fun notifyListeners(block: (Listener) -> Unit) {
        bridgeListeners.forEach {
            try { block(it) } catch (_: Exception) { }
        }
    }

    @Volatile
    var state: String = "idle"
        private set

    @Volatile
    var options: RecorderOptions = RecorderOptions.DEFAULT
        private set

    @Volatile
    private var foregroundReady = false

    private var foregroundFailure: Throwable? = null

    // Accessed on the main thread.
    private var pendingStart: StartRequest? = null
    private val pendingStartTimeout = Runnable {
        val request = pendingStart ?: return@Runnable
        pendingStart = null
        Log.e(TAG, "Timed out waiting for foreground service promotion")
        request.completed(invalidState("Foreground Service start timeout"))
    }

    private var capture: Capture? = null
    @Volatile var unavailableEffects: List<String> = emptyList()
        private set
    private var ring: RingBuffer? = null
    private var writer: Writer? = null
    private var encoder: Encoder? = null
    private var writerThread: Thread? = null
    private var preserveAfterWriterExit = false
    private var abortAfterWriterExit = false
    private var resumeAfterWriterExit: (() -> Unit)? = null
    private var startAfterWriterExit: (() -> Unit)? = null
    private var waitingForCapture = false

    private var sampleRate = 0
    private var channelCount = 0

    private val encodedFrames = AtomicLong(0)

    private val limitRequested = AtomicBoolean(false)
    private val cancelInitializing = AtomicBoolean(false)

    fun requestInitializationCancel() {
        cancelInitializing.set(true)
    }

    @Volatile
    private var writerEnd = false

    @Volatile
    private var writerCancel = false

    @Volatile
    private var writerFailure: Throwable? = null

    @Volatile
    private var rms = Pair(-120.0, -120.0)

    @Volatile
    private var peak = Pair(-120.0, -120.0)

    private var pauseStartedAt = 0L

    // Service lifecycle

    private var tickTask: ScheduledFuture<*>? = null

    private fun startTimer() {
        if (tickTask != null) return
        tickTask = timer.scheduleAtFixedRate(
            { submit { tick() } }, 100L, 100L, TimeUnit.MILLISECONDS,
        )
    }

    private fun stopTimer() {
        tickTask?.cancel(false)
        tickTask = null
    }

    override fun onCreate() {
        super.onCreate()
        Log.d(TAG, "Service onCreate")
    }

    override fun onBind(intent: Intent?): IBinder {
        Log.d(TAG, "Service onBind")
        return binder
    }

    override fun onStartCommand(
        intent: Intent?,
        flags: Int,
        startId: Int,
    ): Int {
        Log.d(TAG, "onStartCommand foregroundReady=$foregroundReady")
        try {
            if (!foregroundReady) {
                promoteForeground()
            }
            Log.d(TAG, "foreground promotion complete")
            foregroundFailure = null

            pendingStart?.let { request ->
                pendingStart = null
                main.removeCallbacks(pendingStartTimeout)
                enqueueStart(request)
            }
        } catch (error: Throwable) {
            Log.e(TAG, "foreground promotion failed", error)
            foregroundReady = false
            foregroundFailure = error

            pendingStart?.let { request ->
                pendingStart = null
                main.removeCallbacks(pendingStartTimeout)
                request.completed(error)
            }
        }

        return START_NOT_STICKY
    }

    override fun onDestroy() {
        Log.d(TAG, "Service onDestroy state=$state")
        main.removeCallbacks(pendingStartTimeout)
        pendingStart?.let {
            it.completed(
                IllegalStateException(
                    "Recorder Service destroyed"
                )
            )
        }

        pendingStart = null
        bridgeListeners.clear()

        stopTimer()
        timer.shutdownNow()

        // Normal destruction is not a user Cancel: do not delete a recording.
        // Android may terminate the process without ever invoking this hook.
        submit {
            try { preserveFailedSession() } catch (_: Throwable) { }
        }

        control.shutdown()
        super.onDestroy()
    }

    // Public API

    fun start(
        auto: Boolean,
        requestedOptions: RecorderOptions,
        completed: (Throwable?) -> Unit,
    ) {
        Log.d(TAG, "start request received")
        cancelInitializing.set(false)
        main.post {
            Log.d(TAG, "start dispatch foregroundReady=$foregroundReady foregroundFailure=${foregroundFailure?.message}")
            val request = StartRequest(
                auto,
                requestedOptions,
                completed,
            )

            when {
                pendingStart != null -> {
                    completed(
                        invalidState("Start already pending")
                    )
                }

                foregroundReady -> {
                    enqueueStart(request)
                }

                foregroundFailure != null -> {
                    completed(requireNotNull(foregroundFailure))
                }

                else -> {
                    // Wait for onStartCommand to finish
                    // foreground promotion.
                    pendingStart = request
                    main.postDelayed(pendingStartTimeout, FOREGROUND_WAIT_MS)
                }
            }
        }
    }

    fun pause(completed: (Throwable?) -> Unit) {
        execute(completed) {
            checkState("recording")
            try {
                requireNotNull(capture).stop()
                capture = null
                ring?.flush()
                joinWriter(cancel = false)
                writerFailure?.let { throw it }
                try {
                    encoder?.checkpoint(force = true)
                } catch (_: WavLimitReached) {
                    finishSession()
                    return@execute
                }
                encodedFrames.set(encoder?.outputFrames ?: 0L)
                pauseStartedAt = SystemClock.elapsedRealtime()
                changeState("paused")
            } catch (error: Throwable) {
                // A partial Pause cannot leave state=recording while the
                // Capture or Writer is already stopped.
                failSession(error)
                throw error
            }
        }
    }

    fun resume(completed: (Throwable?) -> Unit) {
        try {
            control.execute resumeOperation@{
                try {
                    checkState("paused")

                    val input = Capture(this)
                    configureCapture(input)
                    var formatFailure: Throwable? = null

                    try {
                        input.start(
                            sampleRate = options.input.quality.sampleRate,
                            channelCount = options.input.quality.channelCount,
                            quality = options.input.quality,
                            onPrepared = { actual ->
                                Log.i(TAG, "pipeline_format phase=resume " +
                                    "captureRate=${actual.sampleRate} captureBits=${actual.sampleSize} " +
                                    "captureChannels=${actual.channelCount} " +
                                    "outputRate=${options.input.quality.sampleRate} " +
                                    "outputBits=16 outputChannels=${options.input.quality.channelCount}")
                                val wav = requireNotNull(encoder)
                                try {
                                    wav.changeInputFormat(actual.sampleRate, actual.channelCount)
                                } catch (error: Throwable) {
                                    formatFailure = error
                                    throw error
                                }
                                sampleRate = actual.sampleRate
                                channelCount = actual.channelCount
                                val queue = RingBuffer(channelCount = actual.channelCount)
                                val consumer = Writer(queue, wav)
                                ring = queue
                                writer = consumer
                                writerEnd = false
                                writerCancel = false
                                writerFailure = null
                                startWriter(consumer)
                            },
                        )
                    } catch (error: Throwable) {
                        // onPrepared may already have launched a Writer. Reclaim it;
                        // keep the earlier WAV so Stop is still possible from paused.
                        try { input.stop() } catch (cleanup: Throwable) { error.addSuppressed(cleanup) }
                        try { joinWriter(cancel = false) } catch (cleanup: Throwable) {
                            error.addSuppressed(cleanup)
                            if (writerThread != null) {
                                resumeAfterWriterExit = {
                                    try {
                                        joinWriter(cancel = false)
                                        ring = null
                                        writer = null
                                        val failure = writerFailure
                                        if (failure != null) failSession(failure)
                                        else if (limitRequested.get()) finishSafely()
                                    } catch (failure: Throwable) {
                                        error.addSuppressed(failure)
                                        failSession(failure)
                                    }
                                    completed(error)
                                }
                                return@resumeOperation
                            }
                        }
                        if (writerThread == null) { ring = null; writer = null }
                        val formatError = formatFailure
                        if (formatError is WavLimitReached) {
                            finishSafely()
                        } else if (formatError != null && RecorderException.parse(formatError).code in
                            setOf(RecorderErrorCode.FILE_WRITE_FAILED, RecorderErrorCode.STORAGE_FULL, RecorderErrorCode.ENCODING_FAILED)) {
                            failSession(formatError)
                        } else {
                            writerFailure?.let { failSession(it) }
                        }
                        throw error
                    }

                    capture = input
                    unavailableEffects = input.unavailableEffects
                    pauseStartedAt = 0L

                    rms = Pair(-120.0, -120.0)
                    peak = Pair(-120.0, -120.0)

                    changeState("recording")
                    completed(null)
                } catch (error: Throwable) {
                    completed(error)
                }
            }
        } catch (error: Exception) {
            completed(error)
        }
    }

    fun stop(completed: (Throwable?) -> Unit) {
        execute(completed) {
            checkActive()
            finishSession()
        }
    }

    fun cancel(completed: (Throwable?) -> Unit) {
        // The start operation runs on the control executor; cancellation
        // intent must be visible before that operation completes.
        if (state == "initializing") cancelInitializing.set(true)
        execute(completed) {
            if (cancelInitializing.getAndSet(false) && state == "idle") return@execute
            checkActive()

            changeState("canceling")

            try {
                abortSession()
                changeState("idle")
                endForeground()
            } catch (error: Throwable) {
                if (waitingForCapture || writerThread != null) abortAfterWriterExit = true
                reportError(error)
                throw error
            }
        }
    }

    private fun enqueueStart(request: StartRequest) {
        Log.d(TAG, "enqueueStart")
        try {
            control.execute {
                try {
                    val started = startInternal(request.auto, request.options) { failure ->
                        startAfterWriterExit = { finishFailedStart(request, failure) }
                    }
                    if (started) request.completed(null)
                } catch (error: Throwable) {
                    request.completed(error)
                }
            }
        } catch (error: Exception) {
            request.completed(error)
        }
    }

    private fun finishFailedStart(request: StartRequest, failure: Throwable) {
        try {
            abortSession()
            changeState("idle")
            endForeground()
        } catch (cleanup: Throwable) {
            failure.addSuppressed(cleanup)
            if (waitingForCapture || writerThread != null) {
                startAfterWriterExit = { finishFailedStart(request, failure) }
                return
            }
        }
        request.completed(failure)
    }

    private fun submit(operation: () -> Unit) {
        try {
            control.execute(operation)
        } catch (_: Exception) {
            // Executor is shutting down.
        }
    }

    private fun execute(
        completed: (Throwable?) -> Unit,
        operation: () -> Unit,
    ) {
        try {
            control.execute {
                val error = try {
                    operation()
                    null
                } catch (error: Throwable) {
                    error
                }

                Log.d(TAG, "operation completed error=${error?.message}")
                completed(error)
            }
        } catch (error: Exception) {
            Log.e(TAG, "operation dispatch failed", error)
            completed(error)
        }
    }

    // Start

    private fun startInternal(
        auto: Boolean,
        requestedOptions: RecorderOptions,
        deferCleanup: (Throwable) -> Unit,
    ): Boolean {
        Log.d(TAG, "startInternal entered state=$state")
        checkState("idle")

        if (auto) {
            throw RecorderException(
                RecorderErrorCode.INVALID_OPTIONS,
                "Auto mode is not implemented",
            )
        }

        if (
            requestedOptions.output.format !=
                AudioOutputFormat.WAV
        ) {
            throw RecorderException(
                RecorderErrorCode.UNSUPPORTED_FORMAT,
                "Only WAV is implemented",
            )
        }

        check(foregroundReady) {
            "Recorder Foreground Service not ready"
        }

        options = requestedOptions
        Log.i(TAG, "session_start sdk=${Build.VERSION.SDK_INT} quality=${options.input.quality} " +
            "volume=${options.input.volume}")
        changeState("initializing")

        try {
            // An initialization Cancel can arrive while Start waits for
            // foreground promotion. Do not touch the mic or delete Cache after
            // that request. A second check remains after Capture.start().
            if (cancelInitializing.get()) {
                throw invalidState("Initialization cancelled")
            }
            clearWorkingDirectory()

            encodedFrames.set(0)
            limitRequested.set(false)

            writerEnd = false
            writerCancel = false
            writerFailure = null

            rms = Pair(-120.0, -120.0)
            peak = Pair(-120.0, -120.0)

            pauseStartedAt = 0L

            val file = File(
                workingDirectory(),
                utcFilename() + ".wav",
            )
            Log.i(TAG, "session_file uri=${Uri.fromFile(file)}")

            val input = Capture(this)
            configureCapture(input)

            input.start(
                sampleRate =
                    options.input.quality.sampleRate,
                channelCount =
                    options.input.quality.channelCount,
                quality = options.input.quality,
                onPrepared = { actual ->
                    Log.i(TAG, "pipeline_format phase=start " +
                        "captureRate=${actual.sampleRate} captureBits=${actual.sampleSize} " +
                        "captureChannels=${actual.channelCount} " +
                        "outputRate=${options.input.quality.sampleRate} " +
                        "outputBits=16 outputChannels=${options.input.quality.channelCount}")
                    sampleRate = actual.sampleRate
                    channelCount = actual.channelCount

                    val queue = RingBuffer(
                        channelCount = channelCount,
                    )

                    val wav = Encoder(
                        file = file,
                        sampleRate = options.input.quality.sampleRate,
                        channelCount = options.input.quality.channelCount,
                        inputSampleRate = actual.sampleRate,
                        inputChannelCount = actual.channelCount,
                        maxDurationMs = options.output.maxDuration,
                    )

                    val consumer = Writer(queue, wav)

                    ring = queue
                    encoder = wav
                    writer = consumer

                    startWriter(consumer)
                },
            )

            capture = input
            unavailableEffects = input.unavailableEffects
            if (cancelInitializing.get()) {
                throw invalidState("Initialization cancelled")
            }
            Log.d(TAG, "Capture.start completed rate=$sampleRate channels=$channelCount")
            changeState("recording")
            // Nothing polls while idle: R-07 must not waste a periodic thread.
            startTimer()
            return true
        } catch (error: Throwable) {
            try {
                abortSession()
                changeState("idle")
                endForeground()
            } catch (cleanupError: Throwable) {
                error.addSuppressed(cleanupError)
                if (waitingForCapture || writerThread != null) {
                    deferCleanup(error)
                    return false
                }
            }

            throw error
        }
    }

    // Capture callbacks

    private fun configureCapture(input: Capture) {
        input.onTerminated = {
            submit {
                if (waitingForCapture && capture === input) {
                    waitingForCapture = false
                    continueCleanupAfterExit()
                }
            }
        }
        input.onPCM = { pcm, count ->
            if (!limitRequested.get()) {
                val channels = channelCount

                if (channels > 0 && sampleRate > 0) {
                    val acceptedFrames = count / channels
                    val acceptedSamples = acceptedFrames * channels

                    if (acceptedSamples > 0) {
                        applyVolume(
                            pcm,
                            acceptedSamples,
                        )

                        updateLevels(
                            pcm,
                            acceptedSamples,
                        )

                        ring?.write(
                            pcm,
                            sampleCount = acceptedSamples,
                        )

                    }

                }
            }
        }

        input.onError = { error ->
            submit {
                if (capture === input && state == "recording") {
                    handleCaptureFailure(error)
                }
            }
        }
    }

    private fun applyVolume(
        pcm: FloatArray,
        count: Int,
    ) {
        val gain = options.input.volume

        if (gain == 1f) return

        for (i in 0 until count) {
            pcm[i] *= gain
        }
    }

    private fun updateLevels(
        pcm: FloatArray,
        count: Int,
    ) {
        val channels = channelCount
        if (channels == 0 || count == 0) return

        var leftSum = 0.0
        var rightSum = 0.0
        var leftPeak = 0.0
        var rightPeak = 0.0

        val frames = count / channels

        for (i in 0 until frames) {
            val rawLeft = pcm[i * channels].toDouble()
            val left = if (rawLeft.isFinite()) rawLeft else 0.0

            leftSum += left * left
            leftPeak = maxOf(leftPeak, abs(left))

            if (channels == 2) {
                val rawRight = pcm[i * channels + 1].toDouble()
                val right = if (rawRight.isFinite()) rawRight else 0.0

                rightSum += right * right
                rightPeak = maxOf(
                    rightPeak,
                    abs(right),
                )
            }
        }

        fun db(value: Double): Double {
            return 20.0 * log10(
                maxOf(value, 1e-6)
            )
        }

        val lRms = db(sqrt(leftSum / frames))
        val lPeak = db(leftPeak)

        val rRms =
            if (channels == 2) {
                db(sqrt(rightSum / frames))
            } else {
                lRms
            }

        val rPeak =
            if (channels == 2) {
                db(rightPeak)
            } else {
                lPeak
            }

        rms = Pair(lRms, rRms)
        peak = Pair(lPeak, rPeak)
    }

    // Writer

    private fun startWriter(consumer: Writer) {
        writerThread = Thread(
            {
                try {
                    while (true) {
                        if (writerCancel) break

                        // Observe producer completion before polling: a final flush may
                        // publish data after an empty poll.
                        val endBeforeDrain = writerEnd
                        val count = consumer.drain(16)

                        encodedFrames.set(consumer.outputFrames())

                        if (count == 0) {
                            if (endBeforeDrain) break
                            // Empty RingBuffer is not an end-of-session checkpoint.
                            consumer.checkpoint()
                            Thread.sleep(5L)
                        } else {
                            // At most about once per second of audio data.
                            consumer.checkpoint()
                        }
                    }
                } catch (_: WavLimitReached) {
                    limitRequested.set(true)
                    Log.i(TAG, "session_limit reason=output_limit")
                    submit {
                        if (resumeAfterWriterExit == null && (state == "recording" || state == "paused")) finishSafely()
                    }
                } catch (error: Throwable) {
                    writerFailure = error

                    submit {
                        if (
                            resumeAfterWriterExit == null &&
                            (state == "recording" || state == "paused")
                        ) {
                            failSession(error)
                        }
                    }
                } finally {
                    submit { continueCleanupAfterExit() }
                }
            },
            "VIVIAN-Writer",
        ).also {
            it.start()
        }
    }

    private fun continueCleanupAfterExit() {
        if (waitingForCapture) return
        val startCompletion = startAfterWriterExit
        val resumeCompletion = resumeAfterWriterExit
        when {
            startCompletion != null -> {
                startAfterWriterExit = null
                startCompletion()
            }
            resumeCompletion != null -> {
                resumeAfterWriterExit = null
                resumeCompletion()
            }
            abortAfterWriterExit && state == "canceling" -> {
                try {
                    abortSession()
                    changeState("idle")
                    endForeground()
                } catch (error: Throwable) { reportError(error) }
            }
            preserveAfterWriterExit && state == "stopping" -> {
                try {
                    preserveFailedSession()
                    changeState("idle")
                    endForeground()
                } catch (error: Throwable) { reportError(error) }
            }
        }
    }

    /**
     * Wait until Writer exits.
     *
     * Does not discard references if join times out.
     * Writer errors are checked separately.
     */
    private fun joinWriter(cancel: Boolean) {
        if (cancel) {
            writerCancel = true
        } else {
            writerEnd = true
        }

        val thread = writerThread ?: return

        thread.join(5_000L)

        check(!thread.isAlive) {
            "Writer thread did not terminate"
        }

        writerThread = null
        val ringStats = ring?.statistics()
        val writerStats = writer?.statistics()
        Log.i(TAG, "writer_end inputFrames=${writerStats?.audioFrames ?: 0L} " +
            "outputFrames=${encoder?.outputFrames ?: 0L} droppedBlocks=${ringStats?.droppedFrames ?: 0L} " +
            "sequenceGaps=${writerStats?.sequenceGaps ?: 0L}")
        if ((ringStats?.droppedFrames ?: 0L) > 0L ||
            (writerStats?.sequenceGaps ?: 0L) > 0L ||
            (writerStats?.overflowFlags ?: 0L) > 0L
        ) {
            Log.w(TAG, "PCM buffer droppedBlocks=${ringStats?.droppedFrames ?: 0L} " +
                "sequenceGaps=${writerStats?.sequenceGaps ?: 0L} " +
                "overflowMarkers=${writerStats?.overflowFlags ?: 0L}")
        }
    }

    // Normal Stop

    private fun finishSession(captureFailure: Throwable? = null) {
        changeState("stopping")

        try {
            capture?.stop()
            capture = null

            ring?.flush()

            joinWriter(cancel = false)

            writerFailure?.let {
                throw it
            }

            val wav = requireNotNull(encoder)
            // The Encoder's final trailing resampler frame may only be emitted
            // at Finish. Compare minDuration against the completed WAV.
            val result = wav.finish()
            Log.i(TAG, "session_finish reason=${if (captureFailure == null) "stop" else "capture_error"} " +
                "frames=${result.audioFrames} bytes=${result.dataBytes} uri=${Uri.fromFile(result.file)}")
            if (result.audioFrames == 0L || result.durationMs < options.output.minDuration) {
                check(result.file.delete()) { "Unable to delete too-short WAV" }
                clearSession()
                changeState("idle")
                endForeground()
                if (captureFailure != null) reportError(captureFailure)
                return
            }

            clearSession()

            notifyListeners {
                it.onData(
                    Uri.fromFile(result.file).toString(),
                    result.file.length(),
                    result.durationMs,
                    "audio/wav",
                    result.sampleRate,
                    16,
                    result.channelCount,
                )
            }

            // Publish the completed WAV before exposing idle to the next Start.
            changeState("idle")
            endForeground()
            if (captureFailure != null) reportError(captureFailure)
        } catch (error: Throwable) {
            try {
                preserveFailedSession()
                changeState("idle")
                endForeground()
            } catch (cleanupError: Throwable) {
                error.addSuppressed(cleanupError)
                if (waitingForCapture || writerThread != null) preserveAfterWriterExit = true
            }
            // The capture exception is the root cause when present.
            if (captureFailure != null) {
                captureFailure.addSuppressed(error)
                reportError(captureFailure)
            } else reportError(error)
            throw error
        }
    }

    private fun finishSafely() {
        // finishSession() already reported failure and retained usable WAV.
        try { finishSession() } catch (_: Throwable) { }
    }

    // Cancel / Failure cleanup

    private fun stopCapture() {
        try { capture?.stop() }
        catch (error: CaptureStopTimeout) {
            waitingForCapture = true
            throw error
        }
    }

    /**
     * Stop producers first, then terminate Writer,
     * and only then close Encoder.
     *
     * On a worker timeout, keep references intact.
     */
    private fun abortSession() {
        Log.i(TAG, "session_abort state=$state")
        stopCapture()
        capture = null

        // No need to flush RingBuffer when aborting.
        joinWriter(cancel = true)

        encoder?.abort()

        clearSession()
    }

    /** Preserve and deliver the original Cache WAV if it can be safely finalized. */
    private fun preserveFailedSession() {
        stopCapture()
        capture = null
        try { ring?.flush() } catch (_: Throwable) { }
        joinWriter(cancel = false)
        val wav = encoder
        if (wav != null) {
            val result = try { wav.finish() } catch (error: Throwable) {
                Log.e(TAG, "session_finalize_failed", error)
                wav.closePreserving()
                null
            }
            if (result != null) {
                Log.i(TAG, "session_finish reason=error frames=${result.audioFrames} " +
                    "bytes=${result.dataBytes} uri=${Uri.fromFile(result.file)}")
                if (options.output.minDuration > 0 && result.durationMs < options.output.minDuration) {
                    if (!result.file.delete()) Log.w(TAG, "Unable to delete too-short WAV: ${result.file}")
                } else if (result.audioFrames > 0L) {
                    notifyListeners {
                        it.onData(Uri.fromFile(result.file).toString(), result.file.length(),
                            result.durationMs, "audio/wav", result.sampleRate, 16, result.channelCount)
                    }
                }
            }
        }
        clearSession()
    }

    private fun failSession(error: Throwable) {
        if (
            state != "recording" &&
            state != "paused"
        ) {
            return
        }

        changeState("stopping")

        try {
            preserveFailedSession()
            changeState("idle")
            endForeground()
        } catch (cleanupError: Throwable) {
            error.addSuppressed(cleanupError)
            if (waitingForCapture || writerThread != null) preserveAfterWriterExit = true
        }

        reportError(error)
    }

    /**
     * Preserve already encoded frames where possible
     * after Capture fails.
     *
     * The error is still reported even if WAV is finalized.
     */
    private fun handleCaptureFailure(error: Throwable) {
        if (error is RecorderException && error.errorCode in setOf(RecorderErrorCode.AUDIO_INTERRUPTED, RecorderErrorCode.DEVICE_DISCONNECTED)) {
            try {
                capture?.stop()
                capture = null
                ring?.flush()
                // The old writer must drain and terminate before Resume
                // can replace it or change Encoder's input format.
                joinWriter(cancel = false)
                writerFailure?.let { throw it }
                try {
                    encoder?.checkpoint(force = true)
                } catch (_: WavLimitReached) {
                    finishSession(captureFailure = error)
                    return
                }
                encodedFrames.set(encoder?.outputFrames ?: 0L)
                pauseStartedAt = SystemClock.elapsedRealtime()
                changeState("paused")
                reportError(error)
            } catch (cleanup: Throwable) {
                error.addSuppressed(cleanup)
                failSession(error)
            }
            return
        }
        try {
            finishSession(captureFailure = error)
        } catch (_: Throwable) {
            // finishSession reports the capture cause (with finalize failure
            // attached), preserving one native error per terminal incident.
        }
    }

    private fun clearSession() {
        encoder?.let { Log.i(TAG, "session_invalid_samples count=${it.nonFiniteSamples}") }
        stopTimer()
        capture = null
        ring = null
        writer = null
        encoder = null
        writerThread = null
        abortAfterWriterExit = false
        preserveAfterWriterExit = false
        waitingForCapture = false

        sampleRate = 0
        channelCount = 0

        pauseStartedAt = 0L

        writerEnd = false
        writerCancel = false
        writerFailure = null

        encodedFrames.set(0)
        limitRequested.set(false)
    }

    // Duration / Limits

    private fun tick() {
        if (
            state != "recording" &&
            state != "paused"
        ) {
            return
        }

        if (
            state == "paused" &&
            resumeAfterWriterExit == null &&
            options.output.maxSuspend > 0 &&
            SystemClock.elapsedRealtime() -
                pauseStartedAt >=
                options.output.maxSuspend
        ) {
            Log.i(TAG, "session_limit reason=max_suspend")
            finishSafely()
            return
        }

        val duration = encodedFrames.get() * 1000L / options.input.quality.sampleRate

        notifyListeners {
            it.onDuration(
                rms,
                peak,
                duration,
            )
        }
    }

    // Working directory

    private fun workingDirectory(): File {
        return File(cacheDir, "recorder")
    }

    private fun clearWorkingDirectory() {
        val directory = workingDirectory()

        check(
            directory.isDirectory ||
                directory.mkdirs()
        ) {
            "Unable to create Recorder cache directory"
        }

        val files = directory.listFiles()
            ?: throw IllegalStateException(
                "Unable to list Recorder cache"
            )

        for (file in files) {
            check(file.deleteRecursively()) {
                "Unable to remove ${file.name}"
            }
        }
    }

    private fun utcFilename(): String {
        val formatter = SimpleDateFormat(
            "yyyy-MM-dd'T'HH-mm-ss.SSS'Z'",
            Locale.US,
        )

        formatter.timeZone =
            TimeZone.getTimeZone("UTC")

        return formatter.format(Date())
    }

    // Foreground Service

    private fun promoteForeground() {
        val manager = getSystemService(
            NOTIFICATION_SERVICE
        ) as NotificationManager

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "Recording",
                    NotificationManager.IMPORTANCE_LOW,
                )
            )
        }

        val intent = packageManager
            .getLaunchIntentForPackage(packageName)

        val pendingIntent = intent?.let {
            PendingIntent.getActivity(
                this,
                0,
                it,
                PendingIntent.FLAG_UPDATE_CURRENT or
                    PendingIntent.FLAG_IMMUTABLE,
            )
        }

        val builder =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(
                    this,
                    CHANNEL_ID,
                )
            } else {
                Notification.Builder(this)
            }

        builder
            .setSmallIcon(
                android.R.drawable.ic_btn_speak_now
            )
            .setContentTitle("Vivian Recorder")
            .setContentText("Recording service active")
            .setOngoing(true)

        if (pendingIntent != null) {
            builder.setContentIntent(pendingIntent)
        }

        val notification = builder.build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo
                    .FOREGROUND_SERVICE_TYPE_MICROPHONE,
            )
        } else {
            startForeground(
                NOTIFICATION_ID,
                notification,
            )
        }

        foregroundReady = true
    }

    private fun endForeground() {
        main.post {
            if (!foregroundReady) {
                return@post
            }

            foregroundReady = false

            if (Build.VERSION.SDK_INT >=
                Build.VERSION_CODES.N
            ) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }

            stopSelf()
        }
    }

    // State / Errors

    private fun changeState(value: String) {
        Log.i(TAG, "state $state -> $value")
        state = value

        notifyListeners { it.onState(value) }
    }

    private fun reportError(error: Throwable) {
        val result = RecorderException.parse(error)
        Log.e(TAG, "error code=${result.code} detail=${result.detail}", error)

        notifyListeners {
            it.onError(
                result.code,
                result.detail,
            )
        }
    }

    private fun checkState(expected: String) {
        if (state != expected) {
            throw invalidState(
                "Expected=$expected, current=$state"
            )
        }
    }

    private fun checkActive() {
        if (
            state != "recording" &&
            state != "paused"
        ) {
            throw invalidState(
                "Current state=$state"
            )
        }
    }

    private fun invalidState(
        detail: String,
    ): RecorderException {
        return RecorderException(
            RecorderErrorCode.INVALID_STATE,
            detail,
        )
    }

    companion object {
        private const val TAG = "VIVIAN-Recorder"
        private const val FOREGROUND_WAIT_MS = 12_000L
        private const val CHANNEL_ID =
            "vivian_recorder"

        private const val NOTIFICATION_ID = 2001
    }
}
