import Foundation

enum RecorderErrorCode: String {
    case INVALID_STATE, INVALID_OPTIONS, PERMISSION_DENIED, PERMISSION_UNKNOWN, INSECURE_CONTEXT
    case MICROPHONE_UNAVAILABLE, DEVICE_DISCONNECTED, STORAGE_FULL, FILE_WRITE_FAILED
    case RECORDING_FAILED, ENCODING_FAILED, UNSUPPORTED_FORMAT, AUDIO_INTERRUPTED
    case BACKGROUND_RESTRICTED, LIMIT_REACHED, MAX_SUSPEND_REACHED, MIN_DURATION_NOT_REACHED
    case UNKNOWN
}

struct RecorderFailure: Error, LocalizedError {
    let code: RecorderErrorCode
    let detail: String
    init(_ code: RecorderErrorCode, _ detail: String) {
        self.code = code
        self.detail = detail
    }
    var errorDescription: String? { detail }
    var event: [String: Any] { ["code": code.rawValue, "detail": detail] }
    static func wrap(_ error: Error, defaultCode: RecorderErrorCode = .RECORDING_FAILED) -> RecorderFailure {
        if let value = error as? RecorderFailure { return value }
        let ns = error as NSError
        // AVFoundation capture failures have their own NSError domain.
        // Cocoa file errors come from this Recorder's WAV/Cache operations.
        let code: RecorderErrorCode
        if ns.domain == NSCocoaErrorDomain {
            code = ns.code == NSFileWriteOutOfSpaceError ? .STORAGE_FULL : .FILE_WRITE_FAILED
        } else {
            code = defaultCode
        }
        return RecorderFailure(code, error.localizedDescription)
    }
}
