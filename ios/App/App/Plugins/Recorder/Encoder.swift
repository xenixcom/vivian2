import Foundation

struct WavLimitReached: Error {}

/** Writer-owned streaming Float32 -> PCM16 WAV encoder. A single file for each session. */
final class Encoder {
    struct Result {
        let url: URL
        let bytes: UInt64
        let frames: UInt64
        let sampleRate: Int
        let channelCount: Int
        var durationMs: Int { Int(frames * 1000 / UInt64(sampleRate)) }
        var fileSize: UInt64 { bytes + 44 }
        var event: [String: Any] {
            ["uri": url.absoluteString, "size": fileSize, "duration": durationMs,
             "mimeType": "audio/wav", "sampleRate": sampleRate,
             "sampleSize": 16, "channelCount": channelCount]
        }
    }
    private let url: URL
    let sampleRate: Int
    let channelCount: Int
    private var inputRate: Int
    private var inputChannels: Int
    private var handle: FileHandle?
    private var bytes: UInt64 = 0
    private var limitReached = false
    private var rollbackFailed = false
    private var headerWriteFailed = false
    private var checkpointed: UInt64 = 0
    private var scratch = Data()
    private var inputFrames: UInt64 = 0
    private var nextOutput: UInt64 = 0
    private var previous: (Float, Float) = (0, 0)
    private let filterLength = 129
    private var filter: [Double] = []
    private var history: [Float] = [Float](repeating: 0, count: 129 * 2)
    private var historyPosition = 0
    private(set) var nonFiniteCount: UInt64 = 0
    private let maxBytes: UInt64 = UInt64(UInt32.max) - 36
    private let durationLimitBytes: UInt64?

    init(url: URL, outputRate: Int, outputChannels: Int, inputRate: Int, inputChannels: Int,
         maxDurationMs: Int = 0) throws {
        guard (4_000...192_000).contains(outputRate), (1...2).contains(outputChannels) else {
            throw RecorderFailure(.INVALID_OPTIONS, "Invalid WAV target format")
        }
        self.url = url
        self.sampleRate = outputRate
        self.channelCount = outputChannels
        self.inputRate = inputRate
        self.inputChannels = inputChannels
        self.durationLimitBytes = maxDurationMs > 0
            ? ((UInt64(maxDurationMs) * UInt64(outputRate) + 999) / 1000) * UInt64(outputChannels * 2)
            : nil
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard FileManager.default.createFile(atPath: url.path, contents: nil) else {
            throw RecorderFailure(.FILE_WRITE_FAILED, "Cannot create WAV")
        }
        do {
            self.handle = try FileHandle(forWritingTo: url)
            try writeHeader(0)
            designFilter()
        } catch {
            try? handle?.close()
            try? FileManager.default.removeItem(at: url)
            throw error
        }
    }
    var outputFrames: UInt64 { bytes / UInt64(channelCount * 2) }
    var currentInputRate: Int { inputRate }
    private func clean(_ value: Float) -> Float {
        guard value.isFinite else { nonFiniteCount += 1; return 0 }
        return value
    }
    private func designFilter() {
        filter.removeAll(keepingCapacity: true)
        guard inputRate > sampleRate else { return }
        let cutoff = 0.46 * Double(sampleRate) / Double(inputRate)
        let center = Double(filterLength - 1) / 2.0
        var sum = 0.0
        for i in 0..<filterLength {
            let x = Double(i) - center
            let sinc = x == 0 ? 2.0 * cutoff : sin(2 * .pi * cutoff * x) / (.pi * x)
            let window = 0.42 - 0.5 * cos(2 * .pi * Double(i) / Double(filterLength - 1)) +
                         0.08 * cos(4 * .pi * Double(i) / Double(filterLength - 1))
            let value = sinc * window
            filter.append(value); sum += value
        }
        filter = filter.map { $0 / sum }
    }
    private func filtered(_ left: Float, _ right: Float) -> (Float, Float) {
        if filter.isEmpty { return (left, right) }
        history[2 * historyPosition] = left
        history[2 * historyPosition + 1] = right
        var a = 0.0; var b = 0.0
        var position = historyPosition
        for coefficient in filter {
            a += Double(history[position * 2]) * coefficient
            b += Double(history[position * 2 + 1]) * coefficient
            position -= 1
            if position < 0 { position = filterLength - 1 }
        }
        historyPosition += 1
        if historyPosition == filterLength { historyPosition = 0 }
        return (Float(a), Float(b))
    }
    private func emit(_ left: Float, _ right: Float) throws {
        if channelCount == 1 {
            try appendSample(inputChannels == 2 ? (left + right) * 0.5 : left)
        } else {
            try appendSample(left)
            try appendSample(right)
        }
    }
    private func appendSample(_ raw: Float) throws {
        let value = clean(raw)
        let clipped = max(-1.0, min(1.0, value))
        let pcm = Int16(clamping: Int((Double(clipped) * 32768.0).rounded()))
        let sample = UInt16(bitPattern: pcm)
        scratch.append(UInt8(sample & 0xff))
        scratch.append(UInt8((sample >> 8) & 0xff))
        if let limit = durationLimitBytes, bytes + UInt64(scratch.count) >= limit {
            try flush()
            limitReached = true
            throw WavLimitReached()
        }
        if scratch.count >= 8192 { try flush() }
    }
    private func flush() throws {
        guard !scratch.isEmpty else { return }
        if bytes + UInt64(scratch.count) > maxBytes {
            scratch.removeAll(keepingCapacity: true)
            limitReached = true
            throw WavLimitReached()
        }
        guard let handle else { throw RecorderFailure(.FILE_WRITE_FAILED, "Encoder closed") }
        do {
            try handle.write(contentsOf: scratch)
        } catch {
            scratch.removeAll(keepingCapacity: true)
            limitReached = true
            do {
                try handle.truncate(atOffset: 44 + bytes)
                try handle.seek(toOffset: 44 + bytes)
            } catch {
                rollbackFailed = true
                NSLog("Vivian Recorder: failed to restore WAV after partial write: %@", error.localizedDescription)
            }
            throw error
        }
        bytes += UInt64(scratch.count)
        scratch.removeAll(keepingCapacity: true)
    }
    func append(_ samples: [Float], frames: Int) throws {
        guard frames >= 0 && frames * inputChannels <= samples.count else {
            throw RecorderFailure(.ENCODING_FAILED, "Incomplete interleaved PCM frame")
        }
        if inputRate == sampleRate && inputChannels == channelCount {
            for i in 0..<(frames * inputChannels) { try appendSample(samples[i]) }
            return
        }
        for n in 0..<frames {
            let at = n * inputChannels
            let l = clean(samples[at]); let r = inputChannels == 2 ? clean(samples[at + 1]) : l
            let now = filtered(l, r)
            if inputFrames == 0 {
                previous = now
                try emit(now.0, now.1)
                nextOutput += 1
            } else {
                while Double(nextOutput) * Double(inputRate) / Double(sampleRate) <= Double(inputFrames) {
                    let fraction = Float(max(0, min(1, Double(nextOutput) * Double(inputRate) / Double(sampleRate) - Double(inputFrames - 1))))
                    try emit(previous.0 + (now.0 - previous.0) * fraction,
                             previous.1 + (now.1 - previous.1) * fraction)
                    nextOutput += 1
                }
                previous = now
            }
            inputFrames += 1
        }
    }
    private func flushSegment() throws {
        if inputFrames > 0 && (inputRate != sampleRate || inputChannels != channelCount) {
            let target = UInt64((Double(inputFrames) * Double(sampleRate) / Double(inputRate)).rounded())
            while nextOutput < target {
                try emit(previous.0, previous.1)
                nextOutput += 1
            }
        }
        try flush()
    }
    func changeInputFormat(rate: Int, channels: Int) throws {
        guard (4_000...192_000).contains(rate), (1...2).contains(channels) else {
            throw RecorderFailure(.INVALID_OPTIONS, "Invalid resumed Capture format")
        }
        try flushSegment()
        inputRate = rate; inputChannels = channels
        inputFrames = 0; nextOutput = 0; previous = (0, 0)
        history = [Float](repeating: 0, count: filterLength * 2)
        historyPosition = 0
        designFilter()
    }
    func checkpoint(force: Bool = false) throws {
        if force { try flush() }
        else if bytes + UInt64(scratch.count) - checkpointed < UInt64(sampleRate * channelCount * 2) { return }
        try flush()
        guard bytes > checkpointed else { return }
        do { try writeHeader(bytes) }
        catch { headerWriteFailed = true; throw error }
        handle?.synchronizeFile()
        checkpointed = bytes
    }
    func finish() throws -> Result {
        guard !rollbackFailed else {
            throw RecorderFailure(.FILE_WRITE_FAILED, "Unable to restore WAV after a partial write")
        }
        if !limitReached && !headerWriteFailed {
            do { try flushSegment() } catch is WavLimitReached { }
        }
        do { try writeHeader(bytes) }
        catch { headerWriteFailed = true; throw error }
        handle?.synchronizeFile()
        try handle?.close()
        handle = nil
        return Result(url: url, bytes: bytes, frames: bytes / UInt64(channelCount * 2),
                      sampleRate: sampleRate, channelCount: channelCount)
    }
    func closePreserving() {
        if !rollbackFailed && !headerWriteFailed { try? checkpoint(force: true) }
        try? handle?.close()
        handle = nil
    }
    func abort() {
        try? handle?.close(); handle = nil
        try? FileManager.default.removeItem(at: url)
    }
    private func writeHeader(_ dataBytes: UInt64) throws {
        guard let handle, dataBytes <= maxBytes else {
            throw RecorderFailure(.FILE_WRITE_FAILED, "Invalid WAV header size")
        }
        var header = Data()
        func tag(_ name: String) { header.append(contentsOf: name.utf8) }
        func u16(_ n: UInt16) { header.append(UInt8(n & 255)); header.append(UInt8((n >> 8) & 255)) }
        func u32(_ n: UInt32) { for i in 0..<4 { header.append(UInt8((n >> (i * 8)) & 255)) } }
        tag("RIFF"); u32(UInt32(dataBytes + 36)); tag("WAVE")
        tag("fmt "); u32(16); u16(1); u16(UInt16(channelCount)); u32(UInt32(sampleRate))
        u32(UInt32(sampleRate * channelCount * 2)); u16(UInt16(channelCount * 2)); u16(16)
        tag("data"); u32(UInt32(dataBytes))
        try handle.seek(toOffset: 0)
        try handle.write(contentsOf: header)
        try handle.seekToEnd()
    }
}
