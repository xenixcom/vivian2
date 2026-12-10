import AVFoundation
import Foundation

/** AVAudioEngine microphone input; produces interleaved Float32 to the ring. */
final class Capture {
    struct Format { let sampleRate: Int; let channelCount: Int }
    var onPCM: (([Float], Int) -> Void)?
    private var engine: AVAudioEngine?
    private(set) var unavailableEffects: [String] = []
    private var isTapping = false

    func start(_ preset: RecorderPreset, onPrepared: (Format) throws -> Void) throws -> Format {
        guard engine == nil else { throw RecorderFailure(.INVALID_STATE, "Capture is already active") }
        let session = AVAudioSession.sharedInstance()
        let wantsVoice = preset.echoCancellation || preset.noiseSuppression || preset.autoGainControl
        try session.setCategory(wantsVoice ? .playAndRecord : .record,
                                mode: wantsVoice ? .voiceChat : .default)
        try? session.setPreferredSampleRate(Double(preset.sampleRate))
        try? session.setPreferredInputNumberOfChannels(preset.channelCount)
        try session.setActive(true)
        let audio = AVAudioEngine()
        let input = audio.inputNode
        // Low/voice requests native processing; medium/high must stay unprocessed.
        // A voice-processing node can change the input format: query it afterwards.
        var voiceEnabled = false
        var agcEnabled = false
        if wantsVoice {
            if #available(iOS 13.0, *) {
                do {
                    try input.setVoiceProcessingEnabled(true)
                    voiceEnabled = input.isVoiceProcessingEnabled
                    agcEnabled = voiceEnabled && input.isVoiceProcessingAGCEnabled
                } catch {
                    NSLog("VIVIAN Capture: iOS voice processing unavailable: %@", error.localizedDescription)
                }
            }
            if !voiceEnabled {
                // Keep capturing cleanly when voice-processing hardware is missing.
                try? session.setCategory(.record, mode: .default)
            }
        }
        unavailableEffects = []
        if preset.echoCancellation && !voiceEnabled { unavailableEffects.append("echoCancellation") }
        if preset.noiseSuppression && !voiceEnabled { unavailableEffects.append("noiseSuppression") }
        if preset.autoGainControl && !agcEnabled { unavailableEffects.append("autoGainControl") }
        let format = input.outputFormat(forBus: 0)
        let channels = min(Int(format.channelCount), 2)
        guard channels > 0 && format.sampleRate > 0 && format.commonFormat == .pcmFormatFloat32 else {
            try? session.setActive(false)
            throw RecorderFailure(.MICROPHONE_UNAVAILABLE, "Unsupported AVAudioEngine input PCM format")
        }
        do {
            try onPrepared(Format(sampleRate: Int(format.sampleRate.rounded()), channelCount: channels))
        } catch {
            try? session.setActive(false)
            throw error
        }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let callback = self?.onPCM, let pcm = buffer.floatChannelData else { return }
            let n = Int(buffer.frameLength)
            if n <= 0 { return }
            var interleaved = [Float](repeating: 0, count: n * channels)
            // AVAudioEngine normally supplies non-interleaved Float32, but
            // the same input may be interleaved on another audio route.
            for frame in 0..<n {
                for channel in 0..<channels {
                    interleaved[frame * channels + channel] = format.isInterleaved
                        ? pcm[0][frame * Int(format.channelCount) + channel]
                        : pcm[channel][frame]
                }
            }
            callback(interleaved, n)
        }
        isTapping = true
        do {
            try audio.start()
        } catch {
            input.removeTap(onBus: 0)
            isTapping = false
            try? session.setActive(false)
            throw error
        }
        engine = audio
        return Format(sampleRate: Int(format.sampleRate.rounded()), channelCount: channels)
    }

    func stop() {
        guard let audio = engine else { return }
        audio.stop()
        if isTapping { audio.inputNode.removeTap(onBus: 0); isTapping = false }
        engine = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
