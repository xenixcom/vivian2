
package io.labx.vivian.plugins.recorder

import java.util.concurrent.atomic.AtomicLong

/**
 * Bounded Single-Producer / Single-Consumer Float32 PCM queue.
 *
 * Input:
 * - Interleaved Float32 PCM.
 * - Only one active producer at a time.
 *
 * Output:
 * - Fixed-size frames, with valid sample count.
 * - Only one active consumer at a time.
 *
 * The producer never waits and never overwrites unread frames.
 * When full, the newest complete frame is dropped.
 *
 * Sample count means individual Float32 values,
 * not per-channel audio frames.
 */
class RingBuffer(
    val channelCount: Int,
    val frameSamplesPerChannel: Int = 512,
    val capacityFrames: Int = 64,
) {

    init {
        require(channelCount in 1..2) {
            "Only mono/stereo supported"
        }

        require(frameSamplesPerChannel > 0) {
            "frameSamplesPerChannel must be positive"
        }

        require(capacityFrames >= 2) {
            "capacityFrames must be >= 2"
        }

        require(
            frameSamplesPerChannel <=
                Int.MAX_VALUE / channelCount
        ) {
            "PCM frame size overflow"
        }

        require(
            capacityFrames.toLong() *
                frameSamplesPerChannel *
                channelCount <= Int.MAX_VALUE
        ) {
            "RingBuffer capacity too large"
        }
    }

    companion object {
        const val FLAG_PARTIAL = 1
        const val FLAG_OVERFLOW = 2
    }

    // ========================================================
    // Frame / Statistics
    // ========================================================

    data class Frame(
        /**
         * 16-bit sequence number, modulo 65536.
         *
         * Dropped frames also consume sequence numbers.
         */
        val sequence: Int,

        val flags: Int,

        /** Valid audio frames per channel. */
        val validSamplesPerChannel: Int,

        /**
         * Interleaved Float32 PCM.
         *
         * Always fixed-size; unused tail samples are zero.
         */
        val pcm: FloatArray,
    )

    data class Statistics(
        val offeredFrames: Long,
        val enqueuedFrames: Long,
        val droppedFrames: Long,
        val consumedFrames: Long,
        val queuedFrames: Int,
    )

    // ========================================================
    // Internal Storage
    // ========================================================

    private class Slot(size: Int) {
        val pcm = FloatArray(size)
        var sequence = 0
        var flags = 0
        var valid = 0
    }

    val samplesPerFrame =
        frameSamplesPerChannel * channelCount

    private val slots = Array(capacityFrames) {
        Slot(samplesPerFrame)
    }

    private val pending = FloatArray(samplesPerFrame)

    // Producer-owned state.
    private var pendingSize = 0
    private var nextSequence = 0
    private var pendingOverflow = false

    /**
     * Atomic counters provide visibility across threads.
     *
     * written is published only after the Slot contents
     * have been fully updated.
     *
     * read is published only after the Consumer has copied
     * the Slot contents.
     */
    private val written = AtomicLong(0)
    private val read = AtomicLong(0)

    private val offered = AtomicLong(0)
    private val dropped = AtomicLong(0)

    // ========================================================
    // Producer
    // ========================================================

    /**
     * Append interleaved PCM samples.
     *
     * Must be called by a single active producer.
     *
     * Returns the number of complete frames enqueued
     * during this call, excluding dropped frames.
     *
     * Input samples are copied before returning.
     */
    fun write(
        input: FloatArray,
        offset: Int = 0,
        sampleCount: Int = input.size - offset,
    ): Int {
        require(
            offset >= 0 &&
                sampleCount >= 0 &&
                offset <= input.size - sampleCount
        ) {
            "Invalid PCM range"
        }

        require(sampleCount % channelCount == 0) {
            "Input must contain complete channel groups"
        }

        var index = offset
        val end = offset + sampleCount
        var added = 0

        while (index < end) {
            val n = minOf(
                samplesPerFrame - pendingSize,
                end - index,
            )

            input.copyInto(
                destination = pending,
                destinationOffset = pendingSize,
                startIndex = index,
                endIndex = index + n,
            )

            pendingSize += n
            index += n

            if (pendingSize == samplesPerFrame) {
                if (offer(frameSamplesPerChannel, 0)) {
                    added++
                }

                pendingSize = 0
            }
        }

        return added
    }

    /**
     * Publish the final partial frame, if any.
     *
     * Must run only after the last write and after
     * the previous producer has stopped.
     *
     * A control thread may take over producer ownership
     * once the Capture thread has fully terminated.
     *
     * Returns false if there are no pending samples
     * or if the queue is full.
     */
    fun flush(): Boolean {
        if (pendingSize == 0) {
            return false
        }

        val valid = pendingSize / channelCount

        pending.fill(
            element = 0f,
            fromIndex = pendingSize,
            toIndex = samplesPerFrame,
        )

        val accepted = offer(
            valid = valid,
            flags = FLAG_PARTIAL,
        )

        pendingSize = 0

        return accepted
    }

    /**
     * Publish a complete or partial frame.
     *
     * Producer only.
     * Never blocks and never overwrites unread data.
     */
    private fun offer(
        valid: Int,
        flags: Int,
    ): Boolean {
        offered.incrementAndGet()

        val sequence = nextSequence
        nextSequence = (nextSequence + 1) and 0xffff

        val w = written.get()

        if (w - read.get() >= capacityFrames) {
            dropped.incrementAndGet()
            pendingOverflow = true
            return false
        }

        val slot = slots[
            (w % capacityFrames).toInt()
        ]

        pending.copyInto(slot.pcm)

        slot.sequence = sequence
        slot.flags =
            flags or
                (if (pendingOverflow) FLAG_OVERFLOW else 0)

        slot.valid = valid
        pendingOverflow = false

        // Publish after writing all Slot fields.
        written.set(w + 1)

        return true
    }

    // ========================================================
    // Consumer
    // ========================================================

    /**
     * Return one frame, or null when empty.
     *
     * Consumer only.
     *
     * PCM is copied before freeing the Slot,
     * so the Producer cannot overwrite data
     * still being used by the Consumer.
     */
    fun poll(): Frame? {
        val r = read.get()

        if (r >= written.get()) {
            return null
        }

        val slot = slots[
            (r % capacityFrames).toInt()
        ]

        val frame = Frame(
            sequence = slot.sequence,
            flags = slot.flags,
            validSamplesPerChannel = slot.valid,
            pcm = slot.pcm.copyOf(),
        )

        // Free the Slot only after copying its contents.
        read.set(r + 1)

        return frame
    }

    // ========================================================
    // Statistics
    // ========================================================

    /**
     * Snapshot of queue counters.
     *
     * During concurrent access, individual counters may
     * represent slightly different instants.
     *
     * For final statistics, stop the producer and
     * drain the consumer before reading.
     */
    fun statistics(): Statistics {
        val w = written.get()
        val r = read.get()

        val total = offered.get()
        val lost = dropped.get()

        return Statistics(
            offeredFrames = total,
            enqueuedFrames = total - lost,
            droppedFrames = lost,
            consumedFrames = r,
            queuedFrames = (w - r).toInt(),
        )
    }
}
