import Foundation

/** Single consumer; only this thread calls Encoder.append/checkpoint while active. */
final class Writer {
    private let ring: RingBuffer
    private let encoder: Encoder
    private let lock = NSLock()
    private let finished = DispatchSemaphore(value: 0)
    private var stopping = false
    private var failure: Error?
    private var reachedLimit = false
    private var progress: UInt64 = 0
    private var isStarted = false
    private var terminated = false
    var onTerminated: (() -> Void)?
    private var expectedSequence: UInt64?
    private var sequenceGaps: UInt64 = 0
    private var overflowSignals: UInt64 = 0
    private var continuousInvalidFrames: UInt64 = 0
    private var inputFrames: UInt64 = 0
    var onFailure: ((Error) -> Void)?
    var onLimit: (() -> Void)?

    init(ring: RingBuffer, encoder: Encoder) {
        self.ring = ring
        self.encoder = encoder
        self.progress = encoder.outputFrames
    }

    func start() {
        isStarted = true
        Thread { [self] in
            defer {
                NSLog("Vivian Recorder: writer_end inputFrames=%llu outputFrames=%llu sequenceGaps=%llu overflowMarkers=%llu",
                      inputFrames, encoder.outputFrames, sequenceGaps, overflowSignals)
                lock.lock(); terminated = true; lock.unlock()
                finished.signal()
                onTerminated?()
            }
            do {
                while true {
                    if let frame = ring.poll() {
                        if let expected = expectedSequence {
                            let gap = frame.sequence &- expected
                            if gap > 0 { sequenceGaps &+= gap }
                        }
                        expectedSequence = frame.sequence &+ 1
                        if frame.overflowBefore { overflowSignals &+= 1 }
                        // Encoder sanitizes occasional invalid samples. Sustained
                        // all-invalid capture is terminal, preserving prior WAV.
                        let hasFinite = frame.samples.prefix(frame.validFrames * ring.channelCount)
                            .contains(where: { $0.isFinite })
                        continuousInvalidFrames = hasFinite ? 0 : continuousInvalidFrames + UInt64(frame.validFrames)
                        if continuousInvalidFrames >= UInt64(encoder.currentInputRate) {
                            throw RecorderFailure(.ENCODING_FAILED, "Sustained non-finite input PCM")
                        }
                        try encoder.append(frame.samples, frames: frame.validFrames)
                        inputFrames &+= UInt64(frame.validFrames)
                        try encoder.checkpoint()
                        lock.lock(); progress = encoder.outputFrames; lock.unlock()
                    } else {
                        lock.lock(); let done = stopping; lock.unlock()
                        if done { break }
                        Thread.sleep(forTimeInterval: 0.005)
                    }
                }
            } catch is WavLimitReached {
                lock.lock(); reachedLimit = true; lock.unlock()
                onLimit?()
            } catch {
                lock.lock(); failure = error; lock.unlock()
                onFailure?(error)
            }
        }.start()
    }

    // A timeout is not a stop barrier. The Encoder must remain owned until
    // this worker has *actually* exited (including after a failure).
    var isTerminated: Bool {
        lock.lock(); defer { lock.unlock() }
        return terminated
    }
    var didReachLimit: Bool {
        lock.lock(); defer { lock.unlock() }
        return reachedLimit
    }
    func stop(timeout: DispatchTime = .now() + .seconds(5)) throws {
        lock.lock()
        let active = isStarted
        stopping = true
        let exited = terminated
        lock.unlock()
        guard active else { return }
        if !exited && finished.wait(timeout: timeout) != .success && !isTerminated {
            throw RecorderFailure(.RECORDING_FAILED, "Writer did not terminate")
        }
        lock.lock()
        isStarted = false
        let error = failure
        lock.unlock()
        if sequenceGaps > 0 || overflowSignals > 0 {
            NSLog("Vivian Recorder: PCM sequence gaps=%llu overflow markers=%llu", sequenceGaps, overflowSignals)
        }
        if let error { throw error }
    }
    var outputFrames: UInt64 {
        lock.lock(); defer { lock.unlock() }
        return progress
    }
}
