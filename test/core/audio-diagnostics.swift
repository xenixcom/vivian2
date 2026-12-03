// CoreAudio diagnostics and verified, device-scoped volume/mute transactions.
import Foundation
import CoreAudio

func property<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector,
                 _ scope: AudioObjectPropertyScope, _ element: AudioObjectPropertyElement,
                 _ initial: T) -> T? {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: element)
    guard AudioObjectHasProperty(object, &address) else { return nil }
    var value = initial
    var size = UInt32(MemoryLayout<T>.size)
    let result = withUnsafeMutablePointer(to: &value) { pointer in
        AudioObjectGetPropertyData(object, &address, 0, nil, &size, UnsafeMutableRawPointer(pointer))
    }
    return result == noErr ? value : nil
}
func report(_ label: String, _ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope) {
    guard let device = property(AudioObjectID(kAudioObjectSystemObject), selector, kAudioObjectPropertyScopeGlobal, 0, AudioDeviceID(0)), device != 0 else {
        print("[HOST_AUDIO] \(label) device=unavailable"); return
    }
    print("[HOST_AUDIO] \(label) deviceID=\(device)")
    let rate = property(device, kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, 0, Float64(0))
    print("[HOST_AUDIO] \(label) sampleRate=\(rate.map { String($0) } ?? "unavailable")")
    // Element 0 is master; 1 and 2 cover the two BlackHole 2ch channels.
    for element: AudioObjectPropertyElement in [0, 1, 2] {
        let volume = property(device, kAudioDevicePropertyVolumeScalar, scope, element, Float32(0))
        let mute = property(device, kAudioDevicePropertyMute, scope, element, UInt32(0))
        print("[HOST_AUDIO] \(label) element=\(element) volumeScalar=\(volume.map { String($0) } ?? "unavailable") mute=\(mute.map { String($0) } ?? "unavailable")")
    }
}

struct AudioFailure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}
struct Identity: Codable {
    let direction: String
    let id: UInt32
    let uid: String
}
struct Control: Codable {
    let kind: String
    let element: UInt32
    let value: Double
    let writable: Bool
}
struct Snapshot: Codable {
    let direction: String
    let id: UInt32
    let uid: String
    let controls: [Control]
}
struct Write: Codable {
    let direction: String
    let id: UInt32
    let uid: String
    let kind: String
    let element: UInt32
    let value: Double
}
func scope(_ direction: String) throws -> AudioObjectPropertyScope {
    if direction == "input" { return kAudioDevicePropertyScopeInput }
    if direction == "output" { return kAudioDevicePropertyScopeOutput }
    throw AudioFailure("Invalid audio direction")
}
func uid(_ device: AudioDeviceID) throws -> String {
    var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal, mElement: 0)
    var value: CFString? = nil
    var size = UInt32(MemoryLayout<CFString?>.size)
    let status = AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value)
    guard status == noErr, let result = value else { throw AudioFailure("Cannot read UID of device \(device): \(status)") }
    return result as String
}
func defaultIdentity(_ direction: String) throws -> Identity {
    let selector = direction == "input" ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice
    guard let device = property(AudioObjectID(kAudioObjectSystemObject), selector, kAudioObjectPropertyScopeGlobal, 0, AudioDeviceID(0)), device != 0 else {
        throw AudioFailure("No default \(direction) device")
    }
    return Identity(direction: direction, id: device, uid: try uid(device))
}
func verify(_ identity: Identity) throws {
    guard try uid(identity.id) == identity.uid else { throw AudioFailure("Audio device identity changed: \(identity.direction) \(identity.id)") }
}
func channelCount(_ device: AudioDeviceID, _ scope: AudioObjectPropertyScope) throws -> UInt32 {
    var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: scope, mElement: 0)
    var size: UInt32 = 0
    let status = AudioObjectGetPropertyDataSize(device, &address, 0, nil, &size)
    guard status == noErr, size >= UInt32(MemoryLayout<AudioBufferList>.size) else { throw AudioFailure("Cannot read channel configuration for device \(device): \(status)") }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    let result = AudioObjectGetPropertyData(device, &address, 0, nil, &size, raw)
    guard result == noErr else { throw AudioFailure("Cannot read channel configuration: \(result)") }
    let buffers = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    return buffers.reduce(UInt32(0)) { $0 + $1.mNumberChannels }
}
func selector(_ kind: String) throws -> AudioObjectPropertySelector {
    if kind == "volume" { return kAudioDevicePropertyVolumeScalar }
    if kind == "mute" { return kAudioDevicePropertyMute }
    throw AudioFailure("Invalid audio control kind")
}
func readControl(_ identity: Identity, _ kind: String, _ element: UInt32) throws -> Control? {
    let sel = try selector(kind), sc = try scope(identity.direction)
    var address = AudioObjectPropertyAddress(mSelector: sel, mScope: sc, mElement: element)
    guard AudioObjectHasProperty(identity.id, &address) else { return nil }
    var settable = DarwinBoolean(false)
    let writableStatus = AudioObjectIsPropertySettable(identity.id, &address, &settable)
    guard writableStatus == noErr else { throw AudioFailure("Cannot query \(kind) writability: \(writableStatus)") }
    let value: Double
    if kind == "volume" {
        guard let v = property(identity.id, sel, sc, element, Float32(0)), v.isFinite, v >= 0, v <= 1 else { throw AudioFailure("Cannot read scalar volume") }
        value = Double(v)
    } else {
        guard let v = property(identity.id, sel, sc, element, UInt32(0)), v <= 1 else { throw AudioFailure("Cannot read mute state") }
        value = Double(v)
    }
    return Control(kind: kind, element: element, value: value, writable: settable.boolValue)
}
func snapshot(_ identity: Identity) throws -> Snapshot {
    try verify(identity)
    let channels = try channelCount(identity.id, scope(identity.direction))
    var controls: [Control] = []
    for element in 0...channels {
        for kind in ["volume", "mute"] {
            if let c = try readControl(identity, kind, element) { controls.append(c) }
        }
    }
    return Snapshot(direction: identity.direction, id: identity.id, uid: identity.uid, controls: controls)
}
func writeControl(_ write: Write) throws {
    let identity = Identity(direction: write.direction, id: write.id, uid: write.uid)
    try verify(identity)
    guard write.value.isFinite, write.value >= 0, write.value <= 1,
          write.kind != "mute" || write.value == 0 || write.value == 1 else { throw AudioFailure("Invalid audio value") }
    guard let current = try readControl(identity, write.kind, write.element), current.writable else { throw AudioFailure("Audio property no longer writable") }
    if abs(current.value - write.value) <= (write.kind == "volume" ? 0.0001 : 0) { return }
    var address = AudioObjectPropertyAddress(mSelector: try selector(write.kind), mScope: try scope(write.direction), mElement: write.element)
    let status: OSStatus
    if write.kind == "volume" {
        var v = Float32(write.value)
        status = AudioObjectSetPropertyData(write.id, &address, 0, nil, UInt32(MemoryLayout<Float32>.size), &v)
    } else {
        var v = UInt32(write.value)
        status = AudioObjectSetPropertyData(write.id, &address, 0, nil, UInt32(MemoryLayout<UInt32>.size), &v)
    }
    guard status == noErr else { throw AudioFailure("Cannot set \(write.direction) \(write.kind) element \(write.element): \(status)") }
}
func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    return try JSONDecoder().decode(type, from: Data(json.utf8))
}
do {
    let args = Array(CommandLine.arguments.dropFirst())
    if args.isEmpty {
        report("input", kAudioHardwarePropertyDefaultInputDevice, kAudioDevicePropertyScopeInput)
        report("output", kAudioHardwarePropertyDefaultOutputDevice, kAudioDevicePropertyScopeOutput)
    } else if args[0] == "snapshot", args.count <= 2 {
        let identities: [Identity]
        if args.count == 2 { identities = try decode([Identity].self, args[1]) }
        else { identities = try [defaultIdentity("input"), defaultIdentity("output")] }
        let values = try identities.map { try snapshot($0) }
        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
        print(String(decoding: try encoder.encode(values), as: UTF8.self))
    } else if args[0] == "write", args.count == 2 {
        let writes = try decode([Write].self, args[1])
        var failures: [String] = []
        // Attempt every recorded property even if one fails, so restoration is best effort.
        for w in writes { do { try writeControl(w) } catch { failures.append(String(describing: error)) } }
        if !failures.isEmpty { throw AudioFailure(failures.joined(separator: "; ")) }
    } else { throw AudioFailure("Usage: audio-diagnostics.swift [snapshot [identitiesJSON] | write writesJSON]") }
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
