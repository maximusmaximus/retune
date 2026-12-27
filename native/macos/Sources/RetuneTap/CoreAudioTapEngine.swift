import Foundation
#if os(macOS)
import CoreAudio

enum CoreAudioTapError: Error, CustomStringConvertible {
    case osStatus(String, OSStatus)
    var description: String {
        switch self {
        case .osStatus(let step, let status):
            return "\(step) failed with OSStatus \(status)"
        }
    }
}

struct AudioDeviceSummary {
    let id: AudioDeviceID
    let uid: String
    let name: String
    let sampleRate: Double
    let inputChannels: Int
    let outputChannels: Int
}

/// Live macOS 14.2+ system-wide CoreAudio Process Tap engine (zero virtual driver).
/// Captures global stereo output excluding our own PID, mutes the dry duplicate,
/// shifts pitch via `StereoPitchShifter`, and writes straight to the selected/default hardware output.
@available(macOS 14.2, *)
final class CoreAudioTapEngine {
    let shifter: StereoPitchShifter
    let preferredOutputQuery: String?
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private let ioQueue = DispatchQueue(label: "io.openretune.tap.io", qos: .userInteractive)
    private var defaultDeviceListener: AudioObjectPropertyListenerBlock?
    private var running = false
    private(set) var activeOutputName: String = "Default Output"

    init(a4Hz: Double, mode: ShiftMode, fftSize: Int = 2048, outputDeviceQuery: String? = nil) {
        self.preferredOutputQuery = outputDeviceQuery
        let targetDev = (try? Self.resolveOutputDevice(query: outputDeviceQuery)) ?? (try? Self.defaultOutputDeviceID()) ?? AudioDeviceID(kAudioObjectUnknown)
        let rate = targetDev != kAudioObjectUnknown ? ((try? Self.queryNominalSampleRate(targetDev)) ?? 48000.0) : 48000.0
        self.shifter = StereoPitchShifter(sampleRate: rate, ratio: a4Hz / 440.0, mode: mode, enabled: true, fftSize: fftSize)
    }

    static func queryDeviceName(_ devID: AudioDeviceID) -> String {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioObjectPropertyName,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var nameRef: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let st = withUnsafeMutablePointer(to: &nameRef) { ptr in
            AudioObjectGetPropertyData(devID, &addr, 0, nil, &size, ptr)
        }
        return (st == noErr ? nameRef?.takeRetainedValue() as String? : nil) ?? "Device \(devID)"
    }

    static func queryChannelCount(_ devID: AudioDeviceID, scope: AudioObjectPropertyScope) -> Int {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamConfiguration,
            mScope: scope,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(devID, &addr, 0, nil, &size) == noErr, size > 0 else { return 0 }
        let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { raw.deallocate() }
        guard AudioObjectGetPropertyData(devID, &addr, 0, nil, &size, raw) == noErr else { return 0 }
        let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
        return list.reduce(0) { $0 + Int($1.mNumberChannels) }
    }

    static func listAudioDevices() -> [AudioDeviceSummary] {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else {
            return []
        }
        let count = Int(size) / MemoryLayout<AudioDeviceID>.size
        var ids = [AudioDeviceID](repeating: 0, count: count)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else {
            return []
        }
        return ids.map { id in
            AudioDeviceSummary(
                id: id,
                uid: (try? queryDeviceUID(id)) ?? "",
                name: queryDeviceName(id),
                sampleRate: (try? queryNominalSampleRate(id)) ?? 0,
                inputChannels: queryChannelCount(id, scope: kAudioDevicePropertyScopeInput),
                outputChannels: queryChannelCount(id, scope: kAudioDevicePropertyScopeOutput)
            )
        }
    }

    static func resolveOutputDevice(query: String?) throws -> AudioDeviceID {
        guard let q = query?.trimmingCharacters(in: .whitespaces), !q.isEmpty else {
            return try defaultOutputDeviceID()
        }
        let lower = q.lowercased()
        let matches = listAudioDevices().filter {
            $0.outputChannels > 0 && ($0.name.lowercased().contains(lower) || $0.uid.lowercased() == lower)
        }
        guard let found = matches.first else {
            throw CoreAudioTapError.osStatus("Output device '\(q)' not found", kAudioHardwareBadDeviceError)
        }
        return found.id
    }

    static func defaultOutputDeviceID() throws -> AudioDeviceID {
        var devID = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let st = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &devID)
        guard st == noErr else { throw CoreAudioTapError.osStatus("kAudioHardwarePropertyDefaultOutputDevice", st) }
        return devID
    }

    static func queryDeviceUID(_ devID: AudioDeviceID) throws -> String {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var uidRef: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let st = withUnsafeMutablePointer(to: &uidRef) { ptr in
            AudioObjectGetPropertyData(devID, &addr, 0, nil, &size, ptr)
        }
        guard st == noErr, let uid = uidRef?.takeRetainedValue() as String? else {
            throw CoreAudioTapError.osStatus("kAudioDevicePropertyDeviceUID", st)
        }
        return uid
    }

    static func queryNominalSampleRate(_ devID: AudioDeviceID) throws -> Double {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var rate = 48000.0
        var size = UInt32(MemoryLayout<Double>.size)
        let st = AudioObjectGetPropertyData(devID, &addr, 0, nil, &size, &rate)
        guard st == noErr else { throw CoreAudioTapError.osStatus("kAudioDevicePropertyNominalSampleRate", st) }
        return rate
    }

    static func translateSelfProcessObject() -> [AudioObjectID] {
        var objID = AudioObjectID(kAudioObjectUnknown)
        var pid = getpid()
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let st = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &addr,
            UInt32(MemoryLayout<pid_t>.size),
            &pid,
            &size,
            &objID
        )
        return (st == noErr && objID != kAudioObjectUnknown) ? [objID] : []
    }

    func start() throws {
        stop()
        let outDev = try Self.resolveOutputDevice(query: preferredOutputQuery)
        let outUID = try Self.queryDeviceUID(outDev)
        activeOutputName = Self.queryDeviceName(outDev)
        let excluded = Self.translateSelfProcessObject()

        // Exclude our own PID so retuned output never feeds back into the tap.
        let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: excluded)
        desc.name = "retune-system-tap"
        desc.uuid = UUID()
        desc.isPrivate = true
        desc.muteBehavior = .mutedWhenTapped

        var createdTap = AudioObjectID(kAudioObjectUnknown)
        let tapStatus = AudioHardwareCreateProcessTap(desc, &createdTap)
        guard tapStatus == noErr else {
            throw CoreAudioTapError.osStatus("AudioHardwareCreateProcessTap", tapStatus)
        }
        tapID = createdTap

        let aggDict: [String: Any] = [
            kAudioAggregateDeviceNameKey: "retune-private-aggregate",
            kAudioAggregateDeviceUIDKey: "io.openretune.aggregate.\(UUID().uuidString)",
            kAudioAggregateDeviceMainSubDeviceKey: outUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [
                [kAudioSubDeviceUIDKey: outUID]
            ],
            kAudioAggregateDeviceTapListKey: [
                [
                    kAudioSubTapUIDKey: desc.uuid.uuidString,
                    kAudioSubTapDriftCompensationKey: true
                ]
            ]
        ]

        var createdAgg = AudioObjectID(kAudioObjectUnknown)
        let aggStatus = AudioHardwareCreateAggregateDevice(aggDict as CFDictionary, &createdAgg)
        guard aggStatus == noErr else {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = AudioObjectID(kAudioObjectUnknown)
            throw CoreAudioTapError.osStatus("AudioHardwareCreateAggregateDevice", aggStatus)
        }
        aggregateID = createdAgg

        let shifterRef = self.shifter
        var procID: AudioDeviceIOProcID?
        let ioStatus = AudioDeviceCreateIOProcIDWithBlock(&procID, aggregateID, ioQueue) { _, inData, _, outData, _ in
            let inList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
            let outList = UnsafeMutableAudioBufferListPointer(outData)
            guard !inList.isEmpty, !outList.isEmpty else { return }

            let inBuf0 = inList[0]
            let outBuf0 = outList[0]
            guard let inRaw0 = inBuf0.mData, let outRaw0 = outBuf0.mData else { return }
            let inCh = Int(inBuf0.mNumberChannels)
            let outCh = Int(outBuf0.mNumberChannels)
            let frames = Int(outBuf0.mDataByteSize) / max(1, MemoryLayout<Float>.size * max(1, outCh))

            if inList.count >= 2 && outList.count >= 2,
               let inRaw1 = inList[1].mData,
               let outRaw1 = outList[1].mData {
                // Non-interleaved stereo buffers.
                let inL = inRaw0.assumingMemoryBound(to: Float.self)
                let inR = inRaw1.assumingMemoryBound(to: Float.self)
                let outL = outRaw0.assumingMemoryBound(to: Float.self)
                let outR = outRaw1.assumingMemoryBound(to: Float.self)
                let n = min(frames, Int(inBuf0.mDataByteSize) / MemoryLayout<Float>.size)
                for i in 0..<n {
                    let (yL, yR) = shifterRef.processFrame(left: inL[i], right: inR[i])
                    outL[i] = yL
                    outR[i] = yR
                }
            } else {
                // Interleaved stereo/mono buffer layout.
                let inPtr = inRaw0.assumingMemoryBound(to: Float.self)
                let outPtr = outRaw0.assumingMemoryBound(to: Float.self)
                let inFrames = Int(inBuf0.mDataByteSize) / max(1, MemoryLayout<Float>.size * max(1, inCh))
                let n = min(frames, inFrames)
                for i in 0..<n {
                    let l = inPtr[i * inCh]
                    let r = inCh > 1 ? inPtr[i * inCh + 1] : l
                    let (yL, yR) = shifterRef.processFrame(left: l, right: r)
                    if outCh >= 2 {
                        outPtr[i * outCh] = yL
                        outPtr[i * outCh + 1] = yR
                        for c in 2..<outCh { outPtr[i * outCh + c] = 0 }
                    } else if outCh == 1 {
                        outPtr[i] = 0.5 * (yL + yR)
                    }
                }
            }
        }
        guard ioStatus == noErr, let activeProc = procID else {
            AudioHardwareDestroyAggregateDevice(aggregateID)
            AudioHardwareDestroyProcessTap(tapID)
            aggregateID = AudioObjectID(kAudioObjectUnknown)
            tapID = AudioObjectID(kAudioObjectUnknown)
            throw CoreAudioTapError.osStatus("AudioDeviceCreateIOProcIDWithBlock", ioStatus)
        }
        ioProcID = activeProc

        let startStatus = AudioDeviceStart(aggregateID, activeProc)
        guard startStatus == noErr else {
            stop()
            throw CoreAudioTapError.osStatus("AudioDeviceStart", startStatus)
        }
        running = true
        installOutputDeviceWatcher()
    }

    private func installOutputDeviceWatcher() {
        guard defaultDeviceListener == nil else { return }
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            guard let self, self.running else { return }
            print("\nDefault output changed — re-attaching CoreAudio Process Tap...")
            do {
                try self.start()
            } catch {
                fputs("Failed to follow new output device: \(error)\n", stderr)
            }
        }
        defaultDeviceListener = block
        AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, DispatchQueue.main, block)
    }

    func stop() {
        running = false
        if let proc = ioProcID, aggregateID != kAudioObjectUnknown {
            AudioDeviceStop(aggregateID, proc)
            AudioDeviceDestroyIOProcID(aggregateID, proc)
            ioProcID = nil
        }
        if aggregateID != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(aggregateID)
            aggregateID = AudioObjectID(kAudioObjectUnknown)
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = AudioObjectID(kAudioObjectUnknown)
        }
    }

    deinit {
        if let listener = defaultDeviceListener {
            var addr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, DispatchQueue.main, listener)
            defaultDeviceListener = nil
        }
        stop()
    }
}
#endif
