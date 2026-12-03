
package io.labx.vivian.plugins.recorder

/**
 * Single-consumer adapter from RingBuffer to Encoder.
 *
 * Responsibilities:
 * - Poll PCM frames from RingBuffer.
 * - Detect sequence discontinuities.
 * - Track frame statistics.
 * - Forward valid PCM to Encoder.
 *
 * Threading:
 * - drain() must be called by one consumer thread.
 * - Writer does not create or manage threads.
 *
 * Lifecycle:
 * - Recorder owns Capture, RingBuffer and Encoder lifecycle.
 * - Recorder must stop Capture, flush RingBuffer,
 *   drain remaining frames, then finalize Encoder.
 */
class Writer(
    private val ring: RingBuffer,
    private val encoder: Encoder,
) {
    init {
        require(ring.channelCount == encoder.currentInputChannelCount) {
            "RingBuffer and Encoder input channel counts differ"
        }
    }

    data class Stats(
        val frames: Long,
        val audioFrames: Long,
        val sequenceGaps: Long,
        val overflowFlags: Long,
        val partialFrames: Long,
    )

    private var expectedSequence: Int? = null

    private var frames = 0L
    private var audioFrames = 0L
    private var gaps = 0L
    private var overflows = 0L
    private var partials = 0L
    private var continuousInvalidFrames = 0L

    /**
     * Consume up to maxFrames from RingBuffer.
     *
     * Returns the number of frames successfully encoded.
     *
     * Any Encoder exception propagates to the caller.
     * The caller must terminate the session appropriately.
     *
     * Must only be invoked by the designated consumer thread.
     */
    fun drain(
        maxFrames: Int = Int.MAX_VALUE,
    ): Int {
        require(maxFrames >= 0)

        var consumed = 0

        while (consumed < maxFrames) {
            val frame = ring.poll() ?: break

            // Detect sequence gaps modulo 65536.
            val expected = expectedSequence

            if (expected != null) {
                gaps += (
                    (frame.sequence - expected) and 0xffff
                ).toLong()
            }

            expectedSequence =
                (frame.sequence + 1) and 0xffff

            if (
                (frame.flags and RingBuffer.FLAG_OVERFLOW) != 0
            ) {
                overflows++
            }

            if (
                (frame.flags and RingBuffer.FLAG_PARTIAL) != 0
            ) {
                partials++
            }

            // A single NaN/Infinity is sanitized by Encoder. A whole second
            // of entirely invalid capture frames is an actual capture failure.
            // Check only until the first finite value on normal blocks.
            val validValues = frame.validSamplesPerChannel * ring.channelCount
            var hasFinite = false
            for (i in 0 until validValues) {
                if (frame.pcm[i].isFinite()) { hasFinite = true; break }
            }
            continuousInvalidFrames = if (hasFinite) 0L
                else continuousInvalidFrames + frame.validSamplesPerChannel
            if (continuousInvalidFrames >= encoder.currentInputSampleRate) {
                throw RecorderException(
                    RecorderErrorCode.ENCODING_FAILED,
                    "Sustained non-finite input PCM",
                )
            }
            // Encoder owns PCM conversion and file I/O.
            // Do not suppress encoding exceptions.
            encoder.append(
                frame.pcm,
                frame.validSamplesPerChannel,
            )

            audioFrames += frame.validSamplesPerChannel
            frames++
            consumed++
        }

        return consumed
    }

    /**
     * Only the Recorder's Writer thread may call this method.
     * On idle, force a checkpoint of the last short PCM block, including
     * any converted samples waiting inside Encoder.
     */
    fun checkpoint(force: Boolean = false) {
        encoder.checkpoint(force = force)
    }

    fun outputFrames() = encoder.outputFrames

    /**
     * Consumer-side statistics.
     *
     * sequenceGaps is diagnostic only.
     * For authoritative dropped-frame counts,
     * use RingBuffer.statistics().droppedFrames.
     */
    fun statistics(): Stats {
        return Stats(
            frames = frames,
            audioFrames = audioFrames,
            sequenceGaps = gaps,
            overflowFlags = overflows,
            partialFrames = partials,
        )
    }
}
