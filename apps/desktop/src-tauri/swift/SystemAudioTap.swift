import CoreAudio
import AudioToolbox
import Foundation
import os

/// Ultra-lightweight macOS 14.2+ Core Audio Global Process Tap helper.
/// Captures all system/meeting output audio (Discord, Zoom, Meet, Chrome, Teams, Slack, etc.)
/// without third-party virtual drivers (no BlackHole) and without Screen Recording permission.
///
/// Key protections against double audio, pitch shift & long-call clock drift:
/// 1. Excludes Fennec's own PID(s) so local playback/alerts never loop back into the tap.
/// 2. Reads `ActualSampleRate` / `NominalSampleRate` instead of misleading `StreamFormat` (`48000`
///    when hardware runs `44100` — which previously caused 8.125% speed-up & 4+ min drift/hr).
/// 3. Explicitly zeroes `outOutputData` on the IOProc so the aggregate device emits zero audio.
/// 4. Listens for live sample-rate & default-output device changes (e.g. AirPods / Bluetooth).

final class GlobalSystemAudioTap {
    private var tapID: AudioObjectID = kAudioObjectUnknown
    private var aggregateDeviceID: AudioObjectID = kAudioObjectUnknown
    private var ioProcID: AudioDeviceIOProcID?
    private let ioQueue = DispatchQueue(label: "com.voicelog.sysaudio.ioproc", qos: .userInteractive)
    private let lifecycleQueue = DispatchQueue(label: "com.voicelog.sysaudio.lifecycle")

    // Protected by rateLock for safe live updates when device/clock changes mid-call
    private var rateLock = os_unfair_lock_s()
    private var sourceSampleRate: Double = 44100.0
    private var phase: Double = 0.0
    private var lastSample: Float = 0.0
    private let targetSampleRate: Double = 16000.0
    private let stdoutFD: Int32 = FileHandle.standardOutput.fileDescriptor
    private let excludedPIDs: [pid_t]

    private var listenerTokens: [(AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)] = []

    init(excludedPIDs: [pid_t]) {
        self.excludedPIDs = excludedPIDs
    }

    private func getDefaultOutputDeviceID() -> AudioObjectID? {
        var devID: AudioObjectID = kAudioObjectUnknown
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        if AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &devID) != noErr
            || devID == kAudioObjectUnknown
        {
            addr.mSelector = kAudioHardwarePropertyDefaultSystemOutputDevice
            guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &devID) == noErr,
                  devID != kAudioObjectUnknown
            else {
                return nil
            }
        }
        return devID
    }

    private func getDeviceUID(_ devID: AudioObjectID) -> String? {
        var uid: Unmanaged<CFString>?
        var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        var uidAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        guard AudioObjectGetPropertyData(devID, &uidAddr, 0, nil, &uidSize, &uid) == noErr,
              let cfUid = uid?.takeRetainedValue()
        else {
            return nil
        }
        return cfUid as String
    }

    private func readSampleRate(_ devID: AudioObjectID) -> Double? {
        var rate: Float64 = 0
        var size = UInt32(MemoryLayout<Float64>.size)

        // Prefer Actual/NominalSampleRate: Aggregate tap `kAudioDevicePropertyStreamFormat` can report
        // 48000 while IOProc actually runs at hardware 44100!
        for sel in [kAudioDevicePropertyActualSampleRate, kAudioDevicePropertyNominalSampleRate] {
            var addr = AudioObjectPropertyAddress(
                mSelector: sel,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            if AudioObjectGetPropertyData(devID, &addr, 0, nil, &size, &rate) == noErr, rate >= 8000.0 {
                return rate
            }
        }

        var asbd = AudioStreamBasicDescription()
        var asbdSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var formatAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamFormat,
            mScope: kAudioDevicePropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        if AudioObjectGetPropertyData(devID, &formatAddr, 0, nil, &asbdSize, &asbd) == noErr,
           asbd.mSampleRate >= 8000.0
        {
            return asbd.mSampleRate
        }
        return nil
    }

    private func translateExcludedProcesses() -> [AudioObjectID] {
        var objects: [AudioObjectID] = []
        let allPids = Array(Set(excludedPIDs + [getpid()]))
        for var pid in allPids where pid > 0 {
            var procObj: AudioObjectID = kAudioObjectUnknown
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
                &procObj
            )
            if st == noErr && procObj != kAudioObjectUnknown {
                objects.append(procObj)
            }
        }
        return objects
    }

    private func setSourceSampleRate(_ newRate: Double) {
        guard newRate >= 8000.0 else { return }
        os_unfair_lock_lock(&rateLock)
        self.sourceSampleRate = newRate
        os_unfair_lock_unlock(&rateLock)
    }

    private func getSourceSampleRate() -> Double {
        os_unfair_lock_lock(&rateLock)
        let r = self.sourceSampleRate
        os_unfair_lock_unlock(&rateLock)
        return r
    }

    private func attachListener(
        objectID: AudioObjectID,
        selector: AudioObjectPropertySelector,
        handler: @escaping () -> Void
    ) {
        var addr = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { _, _ in
            handler()
        }
        if AudioObjectAddPropertyListenerBlock(objectID, &addr, lifecycleQueue, block) == noErr {
            listenerTokens.append((objectID, addr, block))
        }
    }

    private func detachAllListeners() {
        for (objID, var addr, block) in listenerTokens {
            AudioObjectRemovePropertyListenerBlock(objID, &addr, lifecycleQueue, block)
        }
        listenerTokens.removeAll()
    }

    func start() throws {
        guard #available(macOS 14.2, *) else {
            throw NSError(
                domain: "VoiceLogSystemTap",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Core Audio Process Taps require macOS 14.2 or newer."]
            )
        }

        // 1. Describe a global system-audio tap excluding Fennec itself so playback never loops
        let excludedObjects = translateExcludedProcesses()
        let tapDesc = CATapDescription(stereoGlobalTapButExcludeProcesses: excludedObjects)
        let tapUUID = UUID()
        tapDesc.uuid = tapUUID
        tapDesc.name = "Fennec System Audio Tap"
        tapDesc.isPrivate = true
        tapDesc.muteBehavior = .unmuted // User continues hearing the call normally

        var createdTapID: AudioObjectID = kAudioObjectUnknown
        let tapStatus = AudioHardwareCreateProcessTap(tapDesc, &createdTapID)
        guard tapStatus == noErr else {
            throw NSError(
                domain: "VoiceLogSystemTap",
                code: Int(tapStatus),
                userInfo: [
                    NSLocalizedDescriptionKey:
                        "AudioHardwareCreateProcessTap failed (OSStatus \(tapStatus)). Grant System Audio Recording permission in System Settings > Privacy & Security."
                ]
            )
        }
        self.tapID = createdTapID

        // 2. Bind the process tap to a private HAL Aggregate Device clocked by the default output device
        let outDevID = getDefaultOutputDeviceID()
        let outputUID = outDevID.flatMap { getDeviceUID($0) }

        let aggUID = "com.fennec.tap.agg.\(UUID().uuidString)"
        let tapSubEntry: [String: Any] = [
            kAudioSubTapUIDKey as String: tapUUID.uuidString,
            kAudioSubTapDriftCompensationKey as String: true,
        ]
        var aggDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey as String: "Fennec Tap Device",
            kAudioAggregateDeviceUIDKey as String: aggUID,
            kAudioAggregateDeviceIsPrivateKey as String: true,
            kAudioAggregateDeviceIsStackedKey as String: false,
            kAudioAggregateDeviceTapAutoStartKey as String: false,
            kAudioAggregateDeviceTapListKey as String: [tapSubEntry],
        ]

        if let outputUID = outputUID {
            aggDesc[kAudioAggregateDeviceMainSubDeviceKey as String] = outputUID
            aggDesc[kAudioAggregateDeviceClockDeviceKey as String] = outputUID
            aggDesc[kAudioAggregateDeviceSubDeviceListKey as String] = [
                [kAudioSubDeviceUIDKey as String: outputUID]
            ]
        }

        var createdAggID: AudioObjectID = kAudioObjectUnknown
        let aggStatus = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &createdAggID)
        guard aggStatus == noErr else {
            stop()
            throw NSError(
                domain: "VoiceLogSystemTap",
                code: Int(aggStatus),
                userInfo: [NSLocalizedDescriptionKey: "AudioHardwareCreateAggregateDevice failed (OSStatus \(aggStatus))."]
            )
        }
        self.aggregateDeviceID = createdAggID

        // 3. Query real hardware/aggregate sample rate (Actual/Nominal first — never 48k ASBD mismatch!)
        if let aggRate = readSampleRate(createdAggID) {
            setSourceSampleRate(aggRate)
        } else if let dev = outDevID, let outRate = readSampleRate(dev) {
            setSourceSampleRate(outRate)
        }

        // Listen for mid-call sample-rate changes (e.g. AirPods SCO / Discord format changes)
        attachListener(objectID: createdAggID, selector: kAudioDevicePropertyNominalSampleRate) { [weak self] in
            guard let self = self, self.aggregateDeviceID != kAudioObjectUnknown else { return }
            if let r = self.readSampleRate(self.aggregateDeviceID) {
                self.setSourceSampleRate(r)
                fputs("RATE_UPDATE rate=\(Int(r))\n", stderr)
                fflush(stderr)
            }
        }
        attachListener(objectID: createdAggID, selector: kAudioDevicePropertyActualSampleRate) { [weak self] in
            guard let self = self, self.aggregateDeviceID != kAudioObjectUnknown else { return }
            if let r = self.readSampleRate(self.aggregateDeviceID) {
                self.setSourceSampleRate(r)
            }
        }
        attachListener(
            objectID: AudioObjectID(kAudioObjectSystemObject),
            selector: kAudioHardwarePropertyDefaultOutputDevice
        ) { [weak self] in
            guard let self = self else { return }
            fputs("OUTPUT_SWITCH resetting tap\n", stderr)
            fflush(stderr)
            self.restart()
        }

        // 4. Register lightweight IOProc block: downmix + resample -> 16 kHz mono Float32, and
        // explicitly zero outOutputData so the aggregate device never emits sound to speakers!
        var procID: AudioDeviceIOProcID?
        let ioStatus = AudioDeviceCreateIOProcIDWithBlock(&procID, createdAggID, ioQueue) {
            [weak self] _, inInputData, _, outOutputData, _ in
            guard let self = self else { return }
            let obl = UnsafeMutableAudioBufferListPointer(outOutputData)
            for buf in obl {
                if let ptr = buf.mData, buf.mDataByteSize > 0 {
                    memset(ptr, 0, Int(buf.mDataByteSize))
                }
            }
            self.handleInputBufferList(inInputData)
        }
        guard ioStatus == noErr, let validProcID = procID else {
            stop()
            throw NSError(
                domain: "VoiceLogSystemTap",
                code: Int(ioStatus),
                userInfo: [NSLocalizedDescriptionKey: "AudioDeviceCreateIOProcIDWithBlock failed (OSStatus \(ioStatus))."]
            )
        }
        self.ioProcID = validProcID

        let startStatus = AudioDeviceStart(createdAggID, validProcID)
        guard startStatus == noErr else {
            stop()
            throw NSError(
                domain: "VoiceLogSystemTap",
                code: Int(startStatus),
                userInfo: [NSLocalizedDescriptionKey: "AudioDeviceStart failed (OSStatus \(startStatus))."]
            )
        }

        fputs("READY rate=\(Int(getSourceSampleRate())) excludedPids=\(excludedObjects.count)\n", stderr)
        fflush(stderr)
    }

    private func restart() {
        stop()
        do {
            try start()
        } catch {
            fputs("ERROR restart: \(error.localizedDescription)\n", stderr)
            fflush(stderr)
        }
    }

    private func handleInputBufferList(_ bufferListPtr: UnsafePointer<AudioBufferList>) {
        let bufferList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: bufferListPtr))
        guard !bufferList.isEmpty else { return }

        var monoSamples: [Float] = []

        if bufferList.count == 1 {
            let buf = bufferList[0]
            guard let mData = buf.mData, buf.mDataByteSize > 0 else { return }
            let ch = max(1, Int(buf.mNumberChannels))
            let totalFloats = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
            let frameCount = totalFloats / ch
            let floatPtr = mData.assumingMemoryBound(to: Float.self)
            monoSamples.reserveCapacity(frameCount)
            let invCh = 1.0 / Float(ch)
            for f in 0..<frameCount {
                var sum: Float = 0.0
                let base = f * ch
                for c in 0..<ch {
                    sum += floatPtr[base + c]
                }
                monoSamples.append(sum * invCh)
            }
        } else {
            let firstBuf = bufferList[0]
            let frameCount = Int(firstBuf.mDataByteSize) / MemoryLayout<Float>.size
            guard frameCount > 0 else { return }
            monoSamples = [Float](repeating: 0.0, count: frameCount)
            let invBufs = 1.0 / Float(bufferList.count)
            for buf in bufferList {
                guard let mData = buf.mData else { continue }
                let floatPtr = mData.assumingMemoryBound(to: Float.self)
                let count = min(frameCount, Int(buf.mDataByteSize) / MemoryLayout<Float>.size)
                for f in 0..<count {
                    monoSamples[f] += floatPtr[f] * invBufs
                }
            }
        }

        guard !monoSamples.isEmpty else { return }

        // Lightweight linear resampler -> 16 kHz mono Float32 using true actual hardware rate
        let curRate = getSourceSampleRate()
        let step = curRate / targetSampleRate
        var outSamples: [Float] = []
        outSamples.reserveCapacity(Int(Double(monoSamples.count) / step) + 2)

        var pos = phase
        let countDouble = Double(monoSamples.count)
        while pos < countDouble {
            let idx = Int(pos)
            let frac = Float(pos - Double(idx))
            let s0: Float = (idx == 0) ? lastSample : monoSamples[idx - 1]
            let s1: Float = monoSamples[min(idx, monoSamples.count - 1)]
            outSamples.append(s0 + (s1 - s0) * frac)
            pos += step
        }
        phase = pos - countDouble
        if let tail = monoSamples.last {
            lastSample = tail
        }

        if !outSamples.isEmpty {
            outSamples.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.baseAddress else { return }
                var remaining = rawBuf.count
                var offset = 0
                while remaining > 0 {
                    let written = Darwin.write(stdoutFD, base.advanced(by: offset), remaining)
                    if written <= 0 {
                        break
                    }
                    remaining -= written
                    offset += written
                }
            }
        }
    }

    func stop() {
        detachAllListeners()
        if let proc = ioProcID, aggregateDeviceID != kAudioObjectUnknown {
            AudioDeviceStop(aggregateDeviceID, proc)
            AudioDeviceDestroyIOProcID(aggregateDeviceID, proc)
            ioProcID = nil
        }
        if aggregateDeviceID != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(aggregateDeviceID)
            aggregateDeviceID = kAudioObjectUnknown
        }
        if #available(macOS 14.2, *), tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = kAudioObjectUnknown
        }
    }
}

var parsedExcludedPIDs: [pid_t] = []
var argIdx = 1
while argIdx < CommandLine.arguments.count {
    if CommandLine.arguments[argIdx] == "--exclude-pid", argIdx + 1 < CommandLine.arguments.count {
        if let pidVal = Int32(CommandLine.arguments[argIdx + 1]) {
            parsedExcludedPIDs.append(pidVal)
        }
        argIdx += 2
        continue
    }
    argIdx += 1
}

let tap = GlobalSystemAudioTap(excludedPIDs: parsedExcludedPIDs)

signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)
signal(SIGPIPE, SIG_IGN)

let sigIntSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
let sigTermSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
let shutdown: () -> Void = {
    tap.stop()
    exit(0)
}
sigIntSrc.setEventHandler(handler: shutdown)
sigTermSrc.setEventHandler(handler: shutdown)
sigIntSrc.resume()
sigTermSrc.resume()

do {
    try tap.start()
    dispatchMain()
} catch {
    fputs("ERROR: \(error.localizedDescription)\n", stderr)
    fflush(stderr)
    tap.stop()
    exit(1)
}
