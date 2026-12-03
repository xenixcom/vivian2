import AVFoundation
import Foundation

/** One iOS recording session; App owns History and scans Cache on restart. */
final class Recorder {
    // One native owner for the process lifetime; WebView/Plugin may be recreated.
    static let shared = Recorder()
    typealias Done = (RecorderFailure?) -> Void
    var onEvent: ((String, [String: Any]) -> Void)?
    private let queue = DispatchQueue(label: "vivian.recorder.control")
    private let stateLock = NSLock()
    private var _state = "idle"
    private var cancelRequested = false
    private var options: RecorderOptions?
    private var unavailableEffects: [String] = []
    private var capture: Capture?
    private var ring: RingBuffer?
    private var writer: Writer?
    private var encoder: Encoder?
    private var pausedAt: UInt64 = 0
    private var meterLock = NSLock()
    private var rms = [-120.0, -120.0]
    private var peak = [-120.0, -120.0]
    private var timer: DispatchSourceTimer?
    private var observers: [NSObjectProtocol] = []
    // Only used if the Writer has not exited within its bounded stop wait.
    private var afterWriterExit: (() -> Void)?
    private var resumeCleanupPending = false

    init() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification,
                                            object: nil, queue: nil) { [weak self] notification in
            guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: raw), type == .began else { return }
            self?.queue.async {
                guard self?.state == "recording" else { return }
                self?.handleInputInterruption(.AUDIO_INTERRUPTED, "AVAudioSession interruption began")
            }
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification,
                                            object: nil, queue: nil) { [weak self] notification in
            guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
                  reason == .oldDeviceUnavailable else { return }
            self?.queue.async {
                guard self?.state == "recording" else { return }
                // A route-change notification can be output-only. Do not
                // claim the microphone disconnected while input is available.
                guard AVAudioSession.sharedInstance().currentRoute.inputs.isEmpty else { return }
                self?.handleInputInterruption(.DEVICE_DISCONNECTED, "Audio input route disconnected")
            }
        })
    }
    deinit {
        timer?.cancel()
        observers.forEach { NotificationCenter.default.removeObserver($0) }
    }
    var state: String {
        stateLock.lock(); defer { stateLock.unlock() }
        return _state
    }
    var resolvedOptions: [String: Any] {
        stateLock.lock(); defer { stateLock.unlock() }
        var output = options?.json ?? (try? RecorderOptions.parse(nil, auto: false).json) ?? [:]
        // Capture reports actual native voice-processing availability.
        output["unavailableEffects"] = unavailableEffects
        return output
    }
    private func setState(_ value: String) {
        stateLock.lock(); _state = value; stateLock.unlock()
        emit("state", ["state": value])
    }
    private func emit(_ name: String, _ payload: [String: Any]) {
        if name != "duration" { NSLog("Vivian Recorder: event=%@ payload=%@", name, String(describing: payload)) }
        onEvent?(name, payload)
    }
    private func cancellationPending() -> Bool {
        stateLock.lock(); defer { stateLock.unlock() }
        return cancelRequested
    }
    private func resetCancellation() {
        stateLock.lock(); cancelRequested = false; stateLock.unlock()
    }

    func start(auto: Bool, rawOptions: [String: Any]?, done: @escaping Done) {
        queue.async { [self] in
            // Invalid calls must never tear down an existing session.
            guard state == "idle" else {
                done(RecorderFailure(.INVALID_STATE, "Current state \(state)"))
                return
            }
            var preparingInput: Capture?
            do {
                let selected = try RecorderOptions.parse(rawOptions, auto: auto)
                NSLog("Vivian Recorder: session_start os=%@ quality=%@ volume=%f",
                      ProcessInfo.processInfo.operatingSystemVersionString,
                      String(describing: selected.quality.json), selected.volume)
                // App should scan/cache/move previous recording before calling next start.
                let cache = try workingDirectory()
                for file in try FileManager.default.contentsOfDirectory(at: cache, includingPropertiesForKeys: nil) {
                    try FileManager.default.removeItem(at: file)
                }
                stateLock.lock()
                options = selected
                unavailableEffects = []
                if selected.quality.echoCancellation { unavailableEffects.append("echoCancellation") }
                if selected.quality.noiseSuppression { unavailableEffects.append("noiseSuppression") }
                if selected.quality.autoGainControl { unavailableEffects.append("autoGainControl") }
                stateLock.unlock()
                setState("initializing")
                startTimer()
                if cancellationPending() { throw RecorderFailure(.INVALID_STATE, "Initialization cancelled") }
                let name = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
                let url = cache.appendingPathComponent(name + ".wav")
                NSLog("Vivian Recorder: session_file uri=%@", url.absoluteString)
                let input = Capture()
                preparingInput = input
                let actual = try input.start(selected.quality) { [self] format in
                    NSLog("Vivian Recorder: pipeline_format phase=start input=%dHz/%dch output=%dHz/%dch/16bit",
                          format.sampleRate, format.channelCount, selected.quality.sampleRate, selected.quality.channelCount)
                    let wav = try Encoder(url: url, outputRate: selected.quality.sampleRate,
                                          outputChannels: selected.quality.channelCount,
                                          inputRate: format.sampleRate, inputChannels: format.channelCount,
                                          maxDurationMs: selected.maxDuration)
                    self.encoder = wav
                    let fifo = self.beginWriter(channels: format.channelCount, encoder: wav)
                    input.onPCM = { [weak self] pcm, frames in
                        self?.receivePCM(pcm, frames: frames, ring: fifo, volume: selected.volume)
                    }
                }
                _ = actual
                capture = input
                preparingInput = nil
                stateLock.lock(); unavailableEffects = input.unavailableEffects; stateLock.unlock()
                if cancellationPending() { throw RecorderFailure(.INVALID_STATE, "Initialization cancelled") }
                resetCancellation()
                setState("recording")
                done(nil)
            } catch {
                // Capture.start may have installed a tap before throwing.
                preparingInput?.stop()
                let failure = RecorderFailure.wrap(error)
                // Invalid Options fail directly from idle; only an initialized
                // session needs a visible teardown transition.
                if state != "idle" { setState("canceling") }
                abortSession {
                    if self.state != "idle" { self.setState("idle") }
                    done(failure)
                }
            }
        }
    }

    private func startTimer() {
        guard timer == nil else { return }
        let source = DispatchSource.makeTimerSource(queue: queue)
        source.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
        source.setEventHandler { [weak self] in self?.tick() }
        timer = source
        source.resume()
    }
    private func stopTimer() { timer?.cancel(); timer = nil }

    private func workingDirectory() throws -> URL {
        let root = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("recorder", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }
    private func beginWriter(channels: Int, encoder wav: Encoder) -> RingBuffer {
        let fifo = RingBuffer(channels: channels)
        let consumer = Writer(ring: fifo, encoder: wav)
        ring = fifo
        writer = consumer
        consumer.onFailure = { [weak self, weak consumer] error in
            self?.queue.async {
                guard let self, let consumer, self.writer === consumer, !self.resumeCleanupPending else { return }
                self.failSession(error)
            }
        }
        consumer.onLimit = { [weak self, weak consumer] in
            NSLog("Vivian Recorder: session_limit reason=output_limit")
            self?.queue.async {
                guard let self, let consumer, self.writer === consumer else { return }
                if self.resumeCleanupPending { return }
                guard self.state == "recording" || self.state == "paused" else { return }
                self.stop { _ in }
            }
        }
        consumer.onTerminated = { [weak self, weak consumer] in
            self?.queue.async {
                guard let self, let consumer, self.writer === consumer else { return }
                self.runAfterWriterExit()
            }
        }
        consumer.start()
        return fifo
    }
    private func runAfterWriterExit() {
        guard writer?.isTerminated == true, let completion = afterWriterExit else { return }
        afterWriterExit = nil
        completion()
    }
    private func onWriterExit(_ completion: @escaping () -> Void) {
        afterWriterExit = completion
        // Worker may exit between stop() throwing and storing the callback.
        runAfterWriterExit()
    }
    private func receivePCM(_ pcm: [Float], frames: Int, ring: RingBuffer, volume: Float) {
        // The audio callback captures its own FIFO and immutable gain: no unsynchronised
        // access to Recorder session properties while Stop/Resume changes ownership.
        var scaled = pcm
        if volume != 1 {
            for i in scaled.indices { scaled[i] *= volume }
        }
        ring.offer(scaled, validFrames: frames)
        if meterLock.try() {
            let channels = max(1, scaled.count / max(1, frames))
            for channel in 0..<min(2, channels) {
                var sum = 0.0; var maximum = 0.0
                for index in 0..<frames {
                    let value = Double(scaled[index * channels + channel])
                    if value.isFinite { sum += value * value; maximum = max(maximum, abs(value)) }
                }
                let r = 20 * log10(max(sqrt(sum / Double(max(1, frames))), 1e-6))
                let p = 20 * log10(max(maximum, 1e-6))
                rms[channel] = r; peak[channel] = p
                if channels == 1 { rms[1] = r; peak[1] = p }
            }
            meterLock.unlock()
        }
    }
    func pause(done: @escaping Done) {
        queue.async { [self] in
            guard state == "recording" else { done(RecorderFailure(.INVALID_STATE, "Not recording")); return }
            do { try pauseInternal(); done(nil) }
            catch {
                // Once Capture has stopped, continuing to report "recording"
                // is unsafe. Preserve the existing WAV through one failure path.
                let failure = RecorderFailure.wrap(error)
                failSession(failure, alreadyWaited: true)
                done(failure)
            }
        }
    }
    private func handleInputInterruption(_ code: RecorderErrorCode, _ detail: String) {
        do {
            try pauseInternal()
            emit("error", RecorderFailure(code, detail).event)
        } catch {
            // A failed pause is terminal: preserve the recording and signal
            // the originating interruption, not a fictitious paused state.
            failSession(RecorderFailure(code, "\(detail); pause failed: \(error.localizedDescription)"))
        }
    }
    private func stopInput() {
        capture?.stop(); capture = nil
        ring?.finishProducer()
        if let dropped = ring?.dropCount { NSLog("Vivian Recorder: droppedFrames=%llu", dropped) }
    }
    private func pauseInternal() throws {
        stopInput()
        try writer?.stop()
        writer = nil; ring = nil
        try encoder?.checkpoint(force: true)
        pausedAt = DispatchTime.now().uptimeNanoseconds
        setState("paused")
    }
    func resume(done: @escaping Done) {
        queue.async { [self] in
            guard state == "paused", let selected = options, let wav = encoder else {
                done(RecorderFailure(.INVALID_STATE, "Not paused")); return
            }
            let input = Capture()
            var formatFailure: Error?
            do {
                _ = try input.start(selected.quality) { [self] format in
                    NSLog("Vivian Recorder: pipeline_format phase=resume input=%dHz/%dch output=%dHz/%dch/16bit",
                          format.sampleRate, format.channelCount, selected.quality.sampleRate, selected.quality.channelCount)
                    do { try wav.changeInputFormat(rate: format.sampleRate, channels: format.channelCount) }
                    catch { formatFailure = error; throw error }
                    let fifo = self.beginWriter(channels: format.channelCount, encoder: wav)
                    input.onPCM = { [weak self] pcm, frames in
                        self?.receivePCM(pcm, frames: frames, ring: fifo, volume: selected.volume)
                    }
                }
                capture = input
                stateLock.lock(); unavailableEffects = input.unavailableEffects; stateLock.unlock()
                pausedAt = 0
                setState("recording")
                done(nil)
            } catch {
                // A partially started Capture must never outlive the failed Resume.
                // Keep the earlier WAV and its output format for a subsequent Stop.
                input.stop()
                let failure = RecorderFailure.wrap(error)
                if let formatError = formatFailure {
                    if formatError is WavLimitReached {
                        stop { _ in }
                        done(failure)
                        return
                    }
                    let outputFailure = RecorderFailure.wrap(formatError, defaultCode: .FILE_WRITE_FAILED)
                    if [.FILE_WRITE_FAILED, .STORAGE_FULL, .ENCODING_FAILED].contains(outputFailure.code) {
                        failSession(outputFailure)
                        done(outputFailure)
                        return
                    }
                }
                if let worker = writer {
                    do { try worker.stop() }
                    catch {
                        if !worker.isTerminated {
                            resumeCleanupPending = true
                            onWriterExit { [self] in
                                resumeCleanupPending = false
                                do {
                                    try worker.stop()
                                    writer = nil; ring = nil
                                    if worker.didReachLimit {
                                        stop { _ in }
                                    }
                                } catch {
                                    failSession(error)
                                }
                                done(failure)
                            }
                            return
                        }
                        // A finished Writer may have failed; preserve its WAV.
                        failSession(error)
                        done(failure)
                        return
                    }
                    writer = nil; ring = nil
                    if worker.didReachLimit { stop { _ in } }
                }
                done(failure)
            }
        }
    }
    func stop(done: @escaping Done) {
        queue.async { [self] in
            guard state == "recording" || state == "paused" else {
                done(RecorderFailure(.INVALID_STATE, "Not recording/paused")); return
            }
            setState("stopping")
            do {
                stopInput()
                try writer?.stop()
                writer = nil; ring = nil
                guard let wav = encoder, let selected = options else {
                    throw RecorderFailure(.RECORDING_FAILED, "Missing WAV session")
                }
                let result = try wav.finish()
                NSLog("Vivian Recorder: session_finish reason=stop frames=%llu bytes=%llu uri=%@",
                      result.frames, result.bytes, result.url.absoluteString)
                if result.frames == 0 || result.durationMs < selected.minDuration {
                    try FileManager.default.removeItem(at: result.url)
                    clearSession()
                    setState("idle")
                    done(nil)
                    return
                }
                clearSession()
                // The delivered WAV must be visible before idle allows new Start.
                emit("data", result.event)
                setState("idle")
                done(nil)
            } catch {
                let failure = RecorderFailure.wrap(error)
                preserveSession(failure, alreadyWaited: true)
                done(failure)
            }
        }
    }
    func cancel(duringStart: Bool = false, done: @escaping Done) {
        stateLock.lock()
        let wasInitializing = _state == "initializing" || duringStart
        cancelRequested = true
        stateLock.unlock()
        queue.async { [self] in
            if state == "idle" && wasInitializing && cancellationPending() {
                resetCancellation(); done(nil); return
            }
            guard ["initializing", "recording", "paused"].contains(state) else {
                resetCancellation()
                done(RecorderFailure(.INVALID_STATE, "Cannot cancel in \(state)"))
                return
            }
            setState("canceling")
            abortSession {
                self.resetCancellation()
                self.setState("idle")
                done(nil)
            }
        }
    }
    // Abort never destroys a live Encoder. A slow Writer completes first;
    // the Recorder remains canceling so another Start cannot clear the WAV.
    private func abortSession(_ completed: @escaping () -> Void) {
        NSLog("Vivian Recorder: session_abort state=%@", state)
        stopInput()
        if let worker = writer, !worker.isTerminated {
            do { try worker.stop() } catch {
                if !worker.isTerminated {
                    onWriterExit { [self] in
                        finishAbort()
                        completed()
                    }
                    return
                }
            }
        }
        finishAbort()
        completed()
    }
    private func finishAbort() {
        precondition(writer?.isTerminated != false, "Writer still active")
        writer = nil; ring = nil
        encoder?.abort()
        clearSession()
    }
    private func clearSession() {
        if let wav = encoder { NSLog("Vivian Recorder: session_invalid_samples count=%llu", wav.nonFiniteCount) }
        stopTimer()
        capture = nil; ring = nil; writer = nil; encoder = nil
        afterWriterExit = nil
        pausedAt = 0
        meterLock.lock(); rms = [-120, -120]; peak = [-120, -120]; meterLock.unlock()
    }
    // Terminal errors preserve any complete WAV prefix. A Writer timeout
    // defers file finalization until the same worker really terminates.
    private func preserveSession(_ failure: RecorderFailure, alreadyWaited: Bool = false) {
        stopInput()
        if let worker = writer, !worker.isTerminated {
            if !alreadyWaited {
                do { try worker.stop() } catch { }
            }
            if !worker.isTerminated {
                onWriterExit { [self] in completePreservedSession(failure) }
                return
            }
        }
        completePreservedSession(failure)
    }
    private func completePreservedSession(_ failure: RecorderFailure) {
        precondition(writer?.isTerminated != false, "Writer still active")
        writer = nil; ring = nil
        if let wav = encoder {
            do {
                let result = try wav.finish()
                NSLog("Vivian Recorder: session_finish reason=error frames=%llu bytes=%llu uri=%@",
                      result.frames, result.bytes, result.url.absoluteString)
                if let minDuration = options?.minDuration, minDuration > 0,
                   result.durationMs < minDuration {
                    try? FileManager.default.removeItem(at: result.url)
                } else if result.frames > 0 {
                    emit("data", result.event)
                }
            } catch {
                NSLog("Vivian Recorder: session_finalize_failed %@", error.localizedDescription)
                wav.closePreserving()
            }
        }
        clearSession()
        emit("error", failure.event)
        setState("idle")
    }
    private func failSession(_ error: Error, alreadyWaited: Bool = false) {
        guard state == "recording" || state == "paused" else { return }
        setState("stopping")
        preserveSession(RecorderFailure.wrap(error), alreadyWaited: alreadyWaited)
    }
    private func tick() {
        guard state == "recording" || state == "paused", let selected = options else { return }
        if state == "paused", !resumeCleanupPending, selected.maxSuspend > 0, pausedAt != 0,
            (DispatchTime.now().uptimeNanoseconds - pausedAt) / 1_000_000 >= UInt64(selected.maxSuspend) {
            NSLog("Vivian Recorder: session_limit reason=max_suspend")
            stop { _ in }
            return
        }
        let frames = writer?.outputFrames ?? (encoder?.outputFrames ?? 0)
        let duration = Int(frames * 1000 / UInt64(selected.quality.sampleRate))
        meterLock.lock(); let r = rms; let p = peak; meterLock.unlock()
        emit("duration", ["duration": duration, "rmsDb": r, "peakDb": p])
    }
}
