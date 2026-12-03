
package io.labx.vivian.plugins.recorder

import java.io.File
import java.io.RandomAccessFile
import kotlin.math.roundToInt

internal class WavLimitReached : Exception()

/**
 * Single-thread-owned PCM16 little-endian WAV encoder.
 *
 * Input:
 *   Interleaved Float32 PCM.
 *
 * Output:
 *   16-bit PCM WAV.
 *
 * The caller owns threading and lifecycle.
 * This class does not create a worker thread.
 */
class Encoder(
    val file: File,
    val sampleRate: Int,
    val channelCount: Int,
    val inputSampleRate: Int = sampleRate,
    val inputChannelCount: Int = channelCount,
    maxDurationMs: Long = 0,
) {
    data class Result(
        val file: File,
        val sampleRate: Int,
        val channelCount: Int,
        val audioFrames: Long,
        val dataBytes: Long,
        val durationMs: Long,
    )

    private enum class State {
        OPEN,
        FINISHED,
        ABORTED,
    }

    private var state = State.OPEN
    private val output: RandomAccessFile

    private var dataBytes = 0L
    private var limitReached = false
    private var rollbackFailed = false
    private var headerWriteFailed = false
    private val durationLimitBytes = if (maxDurationMs > 0) {
        ((maxDurationMs * sampleRate + 999) / 1000) * channelCount * 2L
    } else Long.MAX_VALUE
    // The on-disk header describes only the last fully synced checkpoint.
    // Keep all file operations on the single Writer/Encoder owner thread.
    private var checkpointedBytes = 0L
    private val checkpointIntervalBytes = sampleRate.toLong() * channelCount * 2L
    private val scratch = ByteArray(8192)

    // Streamed, stateful input -> WAV conversion. The input frame count and
    // resampling phase survive every RingBuffer block (including Pause).
    private var inputFrames = 0L
    private var nextOutputFrame = 0L
    // Capture format may change across Pause/Resume; WAV output format never does.
    var currentInputSampleRate = inputSampleRate
        private set
    var currentInputChannelCount = inputChannelCount
        private set
    private val previous = FloatArray(2)
    private var fir = designLowPass(inputSampleRate)
    private val history = FloatArray(FIR_TAPS * 2)
    private var historyPosition = 0
    var nonFiniteSamples: Long = 0
        private set

    // Count only PCM bytes successfully written to the WAV file.
    val outputFrames: Long
        get() = dataBytes / (channelCount * 2L)

    fun changeInputFormat(rate: Int, channels: Int) {
        check(state == State.OPEN)
        require(rate in 4000..192000 && channels in 1..2)
        finishInputSegment()
        currentInputSampleRate = rate
        currentInputChannelCount = channels
        inputFrames = 0
        nextOutputFrame = 0
        previous.fill(0f)
        history.fill(0f)
        historyPosition = 0
        fir = designLowPass(rate)
    }

    private fun designLowPass(rate: Int): DoubleArray? {
        if (rate <= sampleRate) return null
        val cutoff = 0.46 * sampleRate.toDouble() / rate
        val coefficients = DoubleArray(FIR_TAPS)
        val center = (FIR_TAPS - 1) / 2
        var sum = 0.0
        for (i in coefficients.indices) {
            val x = (i - center).toDouble()
            val sinc = if (x == 0.0) 2 * cutoff else
                kotlin.math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x)
            val window = 0.42 - 0.5 * kotlin.math.cos(2 * Math.PI * i / (FIR_TAPS - 1)) +
                0.08 * kotlin.math.cos(4 * Math.PI * i / (FIR_TAPS - 1))
            coefficients[i] = sinc * window
            sum += coefficients[i]
        }
        for (i in coefficients.indices) coefficients[i] /= sum
        return coefficients
    }

    private fun filtered(left: Float, right: Float): Pair<Float, Float> {
        val coeffs = fir ?: return left to right
        history[historyPosition * 2] = left
        history[historyPosition * 2 + 1] = right
        var a = 0.0
        var b = 0.0
        var position = historyPosition
        for (coefficient in coeffs) {
            a += history[position * 2] * coefficient
            b += history[position * 2 + 1] * coefficient
            position--
            if (position < 0) position = FIR_TAPS - 1
        }
        historyPosition++
        if (historyPosition == FIR_TAPS) historyPosition = 0
        return a.toFloat() to b.toFloat()
    }

    private fun clean(sample: Float): Float {
        if (sample.isFinite()) return sample
        nonFiniteSamples++
        return 0f
    }

    private val converted = FloatArray(4096 * channelCount)
    private var bufferedSamples = 0

    val isFormatConversion: Boolean
        get() = currentInputSampleRate != sampleRate || currentInputChannelCount != channelCount

    init {
        require(sampleRate > 0) {
            "sampleRate must be positive"
        }

        require(channelCount in 1..2) {
            "Only mono/stereo supported"
        }

        // WAV byte rate must fit the unsigned 32-bit field.
        require(
            sampleRate.toLong() * channelCount * 2L <=
                0xffffffffL
        ) {
            "WAV byte rate exceeds 32-bit limit"
        }

        require(inputSampleRate > 0) { "inputSampleRate must be positive" }
        require(inputChannelCount in 1..2) { "Only mono/stereo input supported" }

        require(!file.exists()) {
            "Refusing to overwrite existing file: $file"
        }

        file.parentFile?.mkdirs()

        output = RandomAccessFile(file, "rw")

        try {
            output.setLength(0)
            writeHeader(0)
        } catch (error: Exception) {
            try {
                output.close()
            } catch (closeError: Exception) {
                error.addSuppressed(closeError)
            }

            if (!file.delete() && file.exists()) {
                error.addSuppressed(
                    IllegalStateException(
                        "Failed to delete incomplete WAV: $file"
                    )
                )
            }

            throw error
        }
    }

    // ========================================================
    // Append PCM
    // ========================================================

    /**
     * Append valid interleaved Float32 PCM samples.
     *
     * validSamplesPerChannel is the number of audio frames,
     * not the total number of Float32 values.
     *
     * Samples are converted to signed PCM16 little-endian.
     */
    fun append(
        pcm: FloatArray,
        validSamplesPerChannel: Int,
    ) {
        check(state == State.OPEN) { "Encoder is not open" }
        require(validSamplesPerChannel >= 0)
        require(validSamplesPerChannel <= pcm.size / currentInputChannelCount) {
            "Valid PCM length exceeds buffer"
        }
        val sampleCount = validSamplesPerChannel * currentInputChannelCount
        if (!isFormatConversion) {
            // The conversion also sanitizes individual non-finite samples.
            writePcm16(pcm, sampleCount)
            return
        }

        for (frame in 0 until validSamplesPerChannel) {
            val index = inputFrames
            val offset = frame * currentInputChannelCount
            val left = clean(pcm[offset])
            val right = if (currentInputChannelCount == 2) clean(pcm[offset + 1]) else left
            val filtered = filtered(left, right)
            if (index == 0L) {
                previous[0] = filtered.first
                previous[1] = filtered.second
                emitFrame(filtered.first, filtered.second)
                nextOutputFrame++
            } else {
                while (true) {
                    val position = nextOutputFrame.toDouble() *
                        currentInputSampleRate.toDouble() / sampleRate.toDouble()
                    if (position > index.toDouble()) break
                    val fraction = (position - (index - 1L)).coerceIn(0.0, 1.0).toFloat()
                    emitFrame(
                        previous[0] + (filtered.first - previous[0]) * fraction,
                        previous[1] + (filtered.second - previous[1]) * fraction,
                    )
                    nextOutputFrame++
                }
                previous[0] = filtered.first
                previous[1] = filtered.second
            }
            inputFrames++
        }
    }

    /** Channel map is intentionally explicit: mono->stereo duplicates,
     * stereo->mono averages; it does not synthesize real stereo. */
    private fun emitFrame(left: Float, right: Float) {
        if (channelCount == 1) {
            converted[bufferedSamples++] = if (currentInputChannelCount == 2) {
                (left + right) * 0.5f
            } else left
        } else {
            converted[bufferedSamples++] = left
            converted[bufferedSamples++] = right
        }
        if (bufferedSamples == converted.size) flushConverted()
    }

    private fun flushConverted() {
        if (bufferedSamples == 0) return
        writePcm16(converted, bufferedSamples)
        bufferedSamples = 0
    }

    private fun writePcm16(pcm: FloatArray, sampleCount: Int) {
        val allowedSamples = minOf(sampleCount.toLong(), (durationLimitBytes - dataBytes) / 2).toInt()
        val newBytes = allowedSamples.toLong() * 2L
        if (dataBytes + newBytes > MAX_WAV_BYTES) {
            bufferedSamples = 0
            limitReached = true
            throw WavLimitReached()
        }
        var pos = 0
        while (pos < allowedSamples) {
            val n = minOf(allowedSamples - pos, scratch.size / 2)
            for (i in 0 until n) {
                val value = clean(pcm[pos + i])
                val sample = when {
                    value <= -1f -> -32768
                    value >= 1f -> 32767
                    else -> (value * 32768f).roundToInt().coerceIn(-32768, 32767)
                }
                scratch[i * 2] = sample.toByte()
                scratch[i * 2 + 1] = (sample shr 8).toByte()
            }
            try {
                output.write(scratch, 0, n * 2)
            } catch (error: Exception) {
                bufferedSamples = 0
                limitReached = true
                try {
                    output.setLength(44L + dataBytes)
                    output.seek(44L + dataBytes)
                } catch (rollback: Exception) {
                    rollbackFailed = true
                    error.addSuppressed(rollback)
                }
                throw error
            }
            dataBytes += n * 2L
            pos += n
        }
        if (dataBytes >= durationLimitBytes) {
            bufferedSamples = 0
            limitReached = true
            throw WavLimitReached()
        }
    }

    /**
     * Commit a recoverable prefix while recording. A sync is done after
     * writing the PCM payload and updating both RIFF/data sizes.
     *
     * The appended bytes written since the last checkpoint are intentionally
     * not promised durable. Never call concurrently with append/finish/abort.
     */
    fun checkpoint(force: Boolean = false): Boolean {
        check(state == State.OPEN) { "Encoder is not open" }
        // Converted samples can be pending even after the ring is empty.
        // Do not complete the resampler's trailing frame here: Pause must
        // preserve phase and the current source sample for Resume.
        if (force || dataBytes - checkpointedBytes >= checkpointIntervalBytes) {
            flushConverted()
        }
        if (dataBytes == checkpointedBytes) return false
        if (!force && dataBytes - checkpointedBytes < checkpointIntervalBytes) return false

        // A failed checkpoint is fatal for this session: never mark it done.
        try {
            output.seek(0)
            writeHeader(dataBytes)
            output.seek(44L + dataBytes)
            output.fd.sync()
        } catch (error: Exception) {
            headerWriteFailed = true
            throw error
        }
        checkpointedBytes = dataBytes
        return true
    }

    // ========================================================
    // Finish
    // ========================================================

    /**
     * Finalize the WAV header and close the file.
     *
     * Returns only after header update, sync and close
     * have completed successfully.
     *
     * If finalization throws, the caller must handle
     * the failure and may call abort().
     */
    private fun finishInputSegment() {
        if (isFormatConversion && inputFrames > 0) {
            val targetFrames = kotlin.math.round(
                inputFrames.toDouble() * sampleRate / currentInputSampleRate
            ).toLong()
            while (nextOutputFrame < targetFrames) {
                emitFrame(previous[0], previous[1])
                nextOutputFrame++
            }
        }
        flushConverted()
    }

    fun finish(): Result {
        check(state == State.OPEN) { "Encoder is not open" }
        check(!rollbackFailed) { "Unable to restore WAV after a partial write" }
        if (!limitReached && !headerWriteFailed) {
            try { finishInputSegment() } catch (_: WavLimitReached) { }
        }

        try {
            output.seek(0)
            writeHeader(dataBytes)
            output.fd.sync()
        } catch (error: Exception) {
            headerWriteFailed = true
            throw error
        }
        output.close()

        state = State.FINISHED

        val frames =
            dataBytes / (channelCount * 2L)

        val durationMs =
            frames * 1000L / sampleRate

        return Result(
            file = file,
            sampleRate = sampleRate,
            channelCount = channelCount,
            audioFrames = frames,
            dataBytes = dataBytes,
            durationMs = durationMs,
        )
    }

    // ========================================================
    // Abort
    // ========================================================

    /**
     * Abort the unfinished WAV and delete the file.
     *
     * No effect after successful finish or repeated abort.
     */
    fun abort() {
        if (
            state == State.FINISHED ||
            state == State.ABORTED
        ) {
            return
        }

        state = State.ABORTED

        try {
            output.close()
        } finally {
            check(file.delete() || !file.exists()) {
                "Failed to delete aborted WAV: $file"
            }
        }
    }

    /** Close without deleting the last on-disk checkpoint after a failure. */
    fun closePreserving() {
        if (state != State.OPEN) return
        output.close()
        state = State.FINISHED
    }

    // ========================================================
    // WAV Header
    // ========================================================

    private fun writeHeader(size: Long) {
        output.writeBytes("RIFF")
        le32(size + 36L)

        output.writeBytes("WAVE")

        output.writeBytes("fmt ")
        le32(16L)
        le16(1) // PCM

        le16(channelCount)
        le32(sampleRate.toLong())

        le32(
            sampleRate.toLong() *
                channelCount *
                2L
        )

        le16(channelCount * 2)
        le16(16) // bits per sample

        output.writeBytes("data")
        le32(size)
    }

    private fun le16(value: Int) {
        output.write(value and 0xff)
        output.write((value ushr 8) and 0xff)
    }

    private fun le32(value: Long) {
        repeat(4) { index ->
            output.write(
                ((value ushr (index * 8)) and 0xff)
                    .toInt()
            )
        }
    }

    companion object {
        private const val FIR_TAPS = 129
        // Maximum PCM payload that fits classic WAV RIFF.
        // RIFF size = 36 + payload, stored as UInt32.
        const val MAX_WAV_BYTES =
            0xffffffffL - 36L
    }
}
