import AVFoundation
import Capacitor
import Foundation
import CoreFoundation
import UIKit

/** VIVIAN Local Capacitor Plugin: same public API/event payloads as Android. */
@objc(RecorderPlugin)
public class RecorderPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RecorderPlugin"
    public let jsName = "Recorder"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getOptions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermissions", returnType: CAPPluginReturnPromise)
    ]
    private let recorder = Recorder.shared
    private let commandLock = NSLock()
    private var commandInFlight = false
    private var pendingStartCall: CAPPluginCall?
    private var pendingInitializationCancel: CAPPluginCall?

    override public func load() {
        super.load()
        recorder.onEvent = { [weak self] type, data in
            DispatchQueue.main.async {
                self?.notifyListeners(type, data: data)
                if type == "state", let state = data["state"] as? String {
                    UIApplication.shared.isIdleTimerDisabled =
                        (state == "recording" || state == "paused") &&
                        (self?.recorder.resolvedOptions["keepAwake"] as? Bool ?? false)
                }
            }
        }
    }
    private func complete(_ call: CAPPluginCall, _ failure: RecorderFailure?) {
        DispatchQueue.main.async {
            self.commandLock.lock()
            if self.pendingStartCall === call && self.pendingInitializationCancel != nil {
                // Start and its permitted Cancel race as one atomic operation.
                // The Cancel callback settles both Promises after teardown.
                self.commandLock.unlock()
                return
            }
            if self.pendingStartCall === call { self.pendingStartCall = nil }
            self.commandInFlight = false
            self.commandLock.unlock()
            if let failure { call.reject(failure.detail, failure.code.rawValue) }
            else { call.resolve() }
        }
    }
    private func perform(_ call: CAPPluginCall, isStart: Bool = false,
                         _ run: (@escaping Recorder.Done) -> Void) {
        commandLock.lock()
        let busy = commandInFlight
        if !busy {
            commandInFlight = true
            if isStart { pendingStartCall = call }
        }
        commandLock.unlock()
        guard !busy else { call.reject("Recorder operation pending", RecorderErrorCode.INVALID_STATE.rawValue); return }
        run { [weak self] error in self?.complete(call, error) }
    }
    @objc public func start(_ call: CAPPluginCall) {
        // Do not lose explicit JSON type errors through optional convenience getters.
        let auto: Bool
        if let raw = call.options["auto"] {
            guard let value = raw as? NSNumber,
                  CFGetTypeID(value) == CFBooleanGetTypeID() else {
                call.reject("Invalid auto", RecorderErrorCode.INVALID_OPTIONS.rawValue)
                return
            }
            auto = value.boolValue
        } else { auto = false }
        let rawOptions: [String: Any]?
        if let raw = call.options["options"] {
            guard let value = raw as? [String: Any] else {
                call.reject("Invalid options", RecorderErrorCode.INVALID_OPTIONS.rawValue)
                return
            }
            rawOptions = value
        } else { rawOptions = nil }
        if auto {
            call.reject("Auto mode is not implemented", RecorderErrorCode.INVALID_OPTIONS.rawValue)
            return
        }
        func proceed() {
            perform(call, isStart: true) { [self] done in
                recorder.start(auto: auto, rawOptions: rawOptions, done: done)
            }
        }
        let permission = AVAudioSession.sharedInstance().recordPermission
        if permission == .granted { proceed() }
        else if permission == .denied {
            call.reject("Microphone permission denied", RecorderErrorCode.PERMISSION_DENIED.rawValue)
        } else {
            AVAudioSession.sharedInstance().requestRecordPermission { granted in
                DispatchQueue.main.async {
                    if granted { proceed() }
                    else { call.reject("Microphone permission denied", RecorderErrorCode.PERMISSION_DENIED.rawValue) }
                }
            }
        }
    }
    @objc public func pause(_ call: CAPPluginCall) { perform(call) { [self] done in recorder.pause(done: done) } }
    @objc public func resume(_ call: CAPPluginCall) { perform(call) { [self] done in recorder.resume(done: done) } }
    @objc public func stop(_ call: CAPPluginCall) { perform(call) { [self] done in recorder.stop(done: done) } }
    @objc public func cancel(_ call: CAPPluginCall) {
        commandLock.lock()
        let pendingStart = commandInFlight && pendingStartCall != nil
        let duplicate = pendingInitializationCancel != nil
        if pendingStart && !duplicate { pendingInitializationCancel = call }
        commandLock.unlock()
        if duplicate {
            call.reject("Initialization Cancel already pending", RecorderErrorCode.INVALID_STATE.rawValue)
        } else if pendingStart {
            // Request cancellation *now*, before the serial Recorder.start queue
            // completes initialization. Do not wait for the 'initializing' event.
            recorder.cancel(duringStart: true) { [weak self] error in
                DispatchQueue.main.async {
                    guard let self else { return }
                    self.commandLock.lock()
                    let start = self.pendingStartCall
                    self.pendingStartCall = nil
                    self.pendingInitializationCancel = nil
                    self.commandInFlight = false
                    self.commandLock.unlock()
                    start?.reject("Initialization cancelled", RecorderErrorCode.INVALID_STATE.rawValue)
                    if let error { call.reject(error.detail, error.code.rawValue) }
                    else { call.resolve() }
                }
            }
        } else {
            perform(call) { [self] done in recorder.cancel(done: done) }
        }
    }
    @objc public func getState(_ call: CAPPluginCall) { call.resolve(["state": recorder.state]) }
    @objc public func getOptions(_ call: CAPPluginCall) {
        call.resolve(recorder.resolvedOptions)
    }
    @objc override public func checkPermissions(_ call: CAPPluginCall) {
        let status: String
        switch AVAudioSession.sharedInstance().recordPermission {
        case .granted: status = "granted"
        case .denied: status = "denied"
        case .undetermined: status = "prompt"
        @unknown default: status = "prompt"
        }
        call.resolve(["microphone": status])
    }
    @objc override public func requestPermissions(_ call: CAPPluginCall) {
        AVAudioSession.sharedInstance().requestRecordPermission { [weak self] _ in
            DispatchQueue.main.async { self?.checkPermissions(call) }
        }
    }
}
