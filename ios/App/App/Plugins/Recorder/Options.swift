import Foundation
import CoreFoundation

struct RecorderPreset {
    var sampleRate: Int
    var channelCount: Int
    var echoCancellation: Bool
    var noiseSuppression: Bool
    var autoGainControl: Bool

    static func named(_ value: String) throws -> RecorderPreset {
        switch value {
        case "low": return .init(sampleRate: 16_000, channelCount: 1,
                                 echoCancellation: true, noiseSuppression: true,
                                 autoGainControl: true)
        case "medium": return .init(sampleRate: 44_100, channelCount: 2,
                                    echoCancellation: false, noiseSuppression: false,
                                    autoGainControl: false)
        case "high": return .init(sampleRate: 48_000, channelCount: 2,
                                  echoCancellation: false, noiseSuppression: false,
                                  autoGainControl: false)
        default: throw RecorderFailure(.INVALID_OPTIONS, "Invalid input.quality")
        }
    }
    var json: [String: Any] {
        ["sampleRate": sampleRate, "channelCount": channelCount,
         "echoCancellation": echoCancellation, "noiseSuppression": noiseSuppression,
         "autoGainControl": autoGainControl]
    }
}

struct RecorderOptions {
    let quality: RecorderPreset
    let volume: Float
    let minDuration: Int
    let maxDuration: Int
    let maxSuspend: Int
    let notifications: [String: Any]
    let keepAwake: Bool

    static let standardTones: [String: String] = [
        "start": "/assets/tones/notifications/start.mp3",
        "pause": "/assets/tones/notifications/pause.mp3",
        "resume": "/assets/tones/notifications/resume.mp3",
        "stop": "/assets/tones/notifications/stop.mp3",
        "error": "/assets/tones/notifications/error.mp3"
    ]

    // JSON values present with the wrong type (including NSNull) are errors,
    // not missing values. This must agree with Android's JSONObject parser.
    private static func object(_ raw: Any?, _ name: String) throws -> [String: Any] {
        guard let raw else { return [:] }
        guard let value = raw as? [String: Any] else {
            throw RecorderFailure(.INVALID_OPTIONS, "Invalid \(name)")
        }
        return value
    }
    private static func number(_ raw: Any?, _ name: String) throws -> Double? {
        guard let raw else { return nil }
        guard let value = raw as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
              value.doubleValue.isFinite else {
            throw RecorderFailure(.INVALID_OPTIONS, "Invalid \(name)")
        }
        return value.doubleValue
    }
    private static func integer(_ raw: Any?, _ name: String) throws -> Int? {
        guard let v = try number(raw, name), v.rounded(.towardZero) == v,
              v >= Double(Int.min), v <= 9_007_199_254_740_991 else {
            if raw == nil { return nil }
            throw RecorderFailure(.INVALID_OPTIONS, "Invalid \(name)")
        }
        return Int(v)
    }
    private static func boolean(_ raw: Any?, _ name: String) throws -> Bool? {
        guard let raw else { return nil }
        guard let value = raw as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else {
            throw RecorderFailure(.INVALID_OPTIONS, "Invalid \(name)")
        }
        return value.boolValue
    }
    private static func string(_ raw: Any?, _ name: String) throws -> String? {
        guard let raw else { return nil }
        guard let value = raw as? String else {
            throw RecorderFailure(.INVALID_OPTIONS, "Invalid \(name)")
        }
        return value
    }

    static func parse(_ raw: [String: Any]?, auto: Bool) throws -> RecorderOptions {
        if auto { throw RecorderFailure(.INVALID_OPTIONS, "Auto recording is not implemented") }
        let obj = raw ?? [:]
        let input = try object(obj["input"], "input")
        let output = try object(obj["output"], "output")
        let format = try string(output["format"], "output.format") ?? "wav"
        if format != "wav" {
            throw RecorderFailure(format == "mp3" || format == "flac" ? .UNSUPPORTED_FORMAT : .INVALID_OPTIONS,
                                  "Unsupported output format")
        }
        var quality = try RecorderPreset.named("medium")
        if let preset = input["quality"] as? String {
            quality = try RecorderPreset.named(preset)
        } else if let rawQuality = input["quality"] {
            let custom = try object(rawQuality, "input.quality")
            if let v = try integer(custom["sampleRate"], "input.quality.sampleRate") { quality.sampleRate = v }
            if let v = try integer(custom["channelCount"], "input.quality.channelCount") { quality.channelCount = v }
            if let v = try boolean(custom["echoCancellation"], "input.quality.echoCancellation") { quality.echoCancellation = v }
            if let v = try boolean(custom["noiseSuppression"], "input.quality.noiseSuppression") { quality.noiseSuppression = v }
            if let v = try boolean(custom["autoGainControl"], "input.quality.autoGainControl") { quality.autoGainControl = v }
        }
        let volume = Float(try number(input["volume"], "input.volume") ?? 1.0)
        let min = try duration(output, "minDuration", defaultValue: 0)
        let max = try duration(output, "maxDuration", defaultValue: 3_600_000)
        let suspend = try duration(output, "maxSuspend", defaultValue: 0)
        if max > 0 && min > max {
            throw RecorderFailure(.INVALID_OPTIONS, "output.minDuration > output.maxDuration")
        }
        guard (4_000...192_000).contains(quality.sampleRate), (1...2).contains(quality.channelCount),
              volume.isFinite && volume >= 0 else {
            throw RecorderFailure(.INVALID_OPTIONS, "Invalid input parameters")
        }
        let maxBytes = Int64(UInt32.max) - 36
        // Avoid overflow: compare in Double, as on Android.
        if max > 0 && Double(max) / 1000 * Double(quality.sampleRate * quality.channelCount * 2) > Double(maxBytes) {
            throw RecorderFailure(.INVALID_OPTIONS, "maxDuration exceeds WAV RIFF limit")
        }
        var notifications: [String: Any] = ["enabled": true, "volume": 0.8, "tones": standardTones]
        let user = try object(obj["notifications"], "notifications")
        if let v = try boolean(user["enabled"], "notifications.enabled") { notifications["enabled"] = v }
        if let v = try number(user["volume"], "notifications.volume") {
            guard (0...1).contains(v) else { throw RecorderFailure(.INVALID_OPTIONS, "Invalid notifications.volume") }
            notifications["volume"] = v
        }
        let toneOverrides = try object(user["tones"], "notifications.tones")
        var tones = standardTones
        for (key, raw) in toneOverrides where standardTones[key] != nil {
            tones[key] = try string(raw, "notifications.tones.\(key)")
        }
        notifications["tones"] = tones
        let keepAwake = try boolean(obj["keepAwake"], "keepAwake") ?? false
        return RecorderOptions(quality: quality, volume: volume, minDuration: min,
                               maxDuration: max, maxSuspend: suspend,
                               notifications: notifications, keepAwake: keepAwake)
    }

    private static func duration(_ obj: [String: Any], _ key: String, defaultValue: Int) throws -> Int {
        guard let value = try integer(obj[key], "output.\(key)") else { return defaultValue }
        guard value >= 0 else { throw RecorderFailure(.INVALID_OPTIONS, "Invalid output.\(key)") }
        return value
    }
    var json: [String: Any] {
        ["input": ["quality": quality.json, "volume": volume],
         "output": ["format": "wav", "minDuration": minDuration,
                    "maxDuration": maxDuration, "maxSuspend": maxSuspend],
         "notifications": notifications, "keepAwake": keepAwake]
    }
}
