import Foundation

/** Bounded SPSC frame queue. No disk I/O and no waiting on the microphone callback. */
final class RingBuffer {
    struct Frame {
        let samples: [Float]
        let validFrames: Int
        let sequence: UInt64
        let overflowBefore: Bool
    }
    let channelCount: Int
    private let capacity: Int
    private let lock = NSLock()
    private var slots: [Frame?]
    private var head = 0
    private var tail = 0
    private var count = 0
    // These three fields are written by the single Capture producer only.
    private var nextSequence: UInt64
    private var pendingLostFrames: UInt64 = 0
    private var overflowPending = false
    // This counter is guarded by lock. Pending producer-only loss is committed
    // on a subsequent accepted offer or after Capture has stopped.
    private var dropped: UInt64 = 0

    init(channels: Int, capacity: Int = 64, initialSequence: UInt64 = 0) {
        precondition((1...2).contains(channels) && capacity > 0)
        channelCount = channels
        self.capacity = capacity
        slots = [Frame?](repeating: nil, count: capacity)
        nextSequence = initialSequence
    }

    func offer(_ samples: [Float], validFrames: Int) {
        guard validFrames > 0 else { return }
        precondition(samples.count >= validFrames * channelCount, "Incomplete PCM frames")
        // Sequence belongs to the producer, including rejected blocks.
        let sequence = nextSequence
        nextSequence &+= 1
        if !lock.try() {
            // A real-time audio callback must never block behind the consumer.
            pendingLostFrames &+= UInt64(validFrames)
            overflowPending = true
            return
        }
        defer { lock.unlock() }
        dropped &+= pendingLostFrames
        pendingLostFrames = 0
        if count == capacity {
            dropped &+= UInt64(validFrames)
            overflowPending = true
            return
        }
        slots[tail] = Frame(samples: samples, validFrames: validFrames,
                            sequence: sequence, overflowBefore: overflowPending)
        tail = (tail + 1) % capacity
        count += 1
        overflowPending = false
    }

    func poll() -> Frame? {
        lock.lock(); defer { lock.unlock() }
        guard count > 0 else { return nil }
        let item = slots[head]
        slots[head] = nil
        head = (head + 1) % capacity
        count -= 1
        return item
    }

    /** Called only after the producer has stopped, to include a final busy-lock loss. */
    func finishProducer() {
        lock.lock(); defer { lock.unlock() }
        dropped &+= pendingLostFrames
        pendingLostFrames = 0
    }

    var dropCount: UInt64 {
        lock.lock(); defer { lock.unlock() }
        return dropped
    }
}
