import UIKit
import AVFoundation
import AudioToolbox

// Standalone simulator probe, NOT the Recorder plugin.
@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    private let probe = AudioProbe()
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default", sessionRole: session.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
    func applicationDidEnterBackground(_ application: UIApplication) { probe.log("background") }
    func applicationWillEnterForeground(_ application: UIApplication) { probe.log("foreground") }
    func applicationDidBecomeActive(_ application: UIApplication) { probe.log("active") }
    func applicationWillResignActive(_ application: UIApplication) { probe.log("inactive") }
    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey:Any] = [:]) -> Bool {
        if url.scheme == "minitest" && url.host == "stop" { probe.log("stop_requested"); probe.stop(); return true }
        return false
    }
    func start() { probe.start() }
    func note(_ message: String) { probe.log(message) }
    func stop() { probe.stop() }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private func note(_ message: String) { (UIApplication.shared.delegate as? AppDelegate)?.note(message) }
    func sceneDidEnterBackground(_ scene: UIScene) { note("background") }
    func sceneWillEnterForeground(_ scene: UIScene) { note("foreground") }
    func sceneDidBecomeActive(_ scene: UIScene) { note("active") }
    func sceneWillResignActive(_ scene: UIScene) { note("inactive") }
    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        if URLContexts.contains(where: { $0.url.scheme == "minitest" && $0.url.host == "stop" }) {
            note("stop_requested")
            (UIApplication.shared.delegate as? AppDelegate)?.stop()
        }
    }
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        let controller = UIViewController()
        controller.view.backgroundColor = .white
        let title = UILabel(frame: CGRect(x: 20,y: 120,width: 340,height: 90))
        title.text = "Mini Audio Probe — test fixture only"
        title.numberOfLines = 0
        controller.view.addSubview(title)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
        (UIApplication.shared.delegate as? AppDelegate)?.start()
    }
}

final class AudioProbe {
    private let engine = AVAudioEngine()
    private var output: AVAudioFile?
    private var active = false
    private var stopMonitor: Timer?
    private var stopRequest: URL { workDir.appendingPathComponent("stop.request") }
    private var workDir: URL {
        let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        return documents.appendingPathComponent("minitest", isDirectory: true)
    }
    private let lock = NSLock()
    func log(_ message: String) {
        lock.lock(); defer { lock.unlock() }
        do {
            try FileManager.default.createDirectory(at: workDir, withIntermediateDirectories: true)
            let url = workDir.appendingPathComponent("events.txt")
            let data = Data("\(ISO8601DateFormatter().string(from: Date()))\t\(message)\n".utf8)
            if FileManager.default.fileExists(atPath: url.path) {
                let handle = try FileHandle(forWritingTo: url)
                defer { try? handle.close() }
                try handle.seekToEnd(); try handle.write(contentsOf: data)
            } else { try data.write(to: url) }
        } catch { NSLog("MiniTest event: %@", String(describing:error)) }
    }
    func start() {
        if active { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playAndRecord, mode: .measurement, options: [.mixWithOthers])
            try session.setActive(true)
        } catch { log("session_error \(error)"); return }
        session.requestRecordPermission { [weak self] granted in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.log(granted ? "permission_granted" : "permission_denied")
                if granted { self.startEngine() }
            }
        }
    }
    private func startEngine() {
        if active { return }
        do {
            try FileManager.default.createDirectory(at: workDir, withIntermediateDirectories: true)
            let node = engine.inputNode
            let format = node.outputFormat(forBus: 0)
            if format.sampleRate <= 0 || format.channelCount == 0 { log("capture_error invalid_input_format"); return }
            // Always write a PCM16 WAV regardless of the Simulator input-node format.
            // AVAudioFile handles conversion from the tap's actual processing format.
            let wavSettings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatLinearPCM),
                AVSampleRateKey: format.sampleRate,
                AVNumberOfChannelsKey: Int(format.channelCount),
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsFloatKey: false,
                AVLinearPCMIsBigEndianKey: false,
                AVLinearPCMIsNonInterleaved: false
            ]
            let file = try AVAudioFile(
                forWriting: workDir.appendingPathComponent("capture.wav"),
                settings: wavSettings,
                commonFormat: format.commonFormat,
                interleaved: format.isInterleaved
            )
            output = file
            node.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
                guard let self = self else { return }
                do { try self.output?.write(from: buffer) }
                catch { self.log("capture_write_error \(error)") }
            }
            // Ignore stale requests from previous simulator runs.
            try? FileManager.default.removeItem(at: stopRequest)
            engine.prepare()
            try engine.start()
            active = true
            let audioSession = AVAudioSession.sharedInstance()
            let inputGain = audioSession.isInputGainSettable ? String(audioSession.inputGain) : "unavailable_or_fixed"
            let inputs = audioSession.currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ",")
            let outputs = audioSession.currentRoute.outputs.map { $0.portType.rawValue }.joined(separator: ",")
            log("audio_diagnostics outputVolume=\(audioSession.outputVolume) inputGain=\(inputGain) inputGainSettable=\(audioSession.isInputGainSettable) inputs=\(inputs) outputs=\(outputs)")
            log("capture_started rate=\(format.sampleRate) channels=\(format.channelCount)")
            stopMonitor?.invalidate()
            stopMonitor = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] timer in
                guard let self = self else { timer.invalidate(); return }
                if FileManager.default.fileExists(atPath: self.stopRequest.path) {
                    self.log("stop_requested")
                    try? FileManager.default.removeItem(at: self.stopRequest)
                    self.stop()
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now()+25) { [weak self] in self?.stop() }
        } catch {
            log("capture_error \(error)")
            engine.inputNode.removeTap(onBus: 0)
            output = nil
        }
    }
    func stop() {
        guard active else { return }
        stopMonitor?.invalidate()
        stopMonitor = nil
        log("capture_stopping")
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        output = nil
        active = false
        log("capture_finished")
    }
}
