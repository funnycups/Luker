// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import AVFoundation
import Foundation

/// Non-intrusive background audio keep-alive using `.playback` + `[.mixWithOthers]`.
///
/// Plays an in-memory 30-second 8 kHz mono 16-bit all-zero PCM WAV buffer on
/// loop so background generations stay alive without interrupting music or
/// claiming Now Playing / lock-screen media controls.
final class LukerSilentAudioKeepAlive: NSObject {
    private static let sampleRate: UInt32 = 8000
    private static let durationSeconds: UInt32 = 30
    private static let channels: UInt16 = 1
    private static let bitsPerSample: UInt16 = 16

    private lazy var silentWavData: Data = Self.buildSilentWavData()
    private var player: AVAudioPlayer?
    private var isActive = false
    private var isInterrupted = false
    private var observers: [NSObjectProtocol] = []

    override init() {
        super.init()
        registerNotifications()
    }

    deinit {
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
        }
        observers.removeAll()
    }

    func start() {
        isActive = true
        guard !isInterrupted else {
            LukerDebugTrail.shared.append(category: "native", text: "silent audio start deferred while interrupted")
            return
        }
        activateAndPlay()
    }

    func stop() {
        guard isActive || player != nil || isInterrupted else { return }
        isActive = false
        isInterrupted = false
        player?.stop()
        player = nil
        do {
            try AVAudioSession.sharedInstance().setActive(false)
        } catch {
            LukerDebugTrail.shared.append(category: "native", text: "silent audio deactivate error: \(error)")
        }
        LukerDebugTrail.shared.append(category: "native", text: "silent audio keep-alive stopped")
    }

    func reassertMixWithOthersIfNeeded() {
        guard isActive, !isInterrupted else { return }
        activateAndPlay()
    }

    // MARK: - Session & playback

    private func activateAndPlay() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true)
        } catch {
            LukerDebugTrail.shared.append(category: "native", text: "silent audio session setup failed: \(error)")
            return
        }

        do {
            if player == nil {
                let newPlayer = try AVAudioPlayer(data: silentWavData, fileTypeHint: AVFileType.wav.rawValue)
                newPlayer.numberOfLoops = -1
                newPlayer.volume = 0
                newPlayer.prepareToPlay()
                player = newPlayer
            }
            if player?.isPlaying != true {
                player?.play()
                LukerDebugTrail.shared.append(category: "native", text: "silent audio keep-alive started")
            }
        } catch {
            player = nil
            LukerDebugTrail.shared.append(category: "native", text: "silent audio player start failed: \(error)")
        }
    }

    // MARK: - Interruption & route notifications

    private func registerNotifications() {
        let center = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()

        observers.append(center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: session,
            queue: .main
        ) { [weak self] notification in
            self?.handleInterruption(notification)
        })

        observers.append(center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: session,
            queue: .main
        ) { [weak self] _ in
            self?.handleRouteChange()
        })

        observers.append(center.addObserver(
            forName: AVAudioSession.silenceSecondaryAudioHintNotification,
            object: session,
            queue: .main
        ) { [weak self] notification in
            self?.handleSilenceSecondaryAudioHint(notification)
        })

        observers.append(center.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: session,
            queue: .main
        ) { [weak self] _ in
            self?.handleMediaServicesReset()
        })
    }

    private func handleInterruption(_ notification: Notification) {
        guard let userInfo = notification.userInfo,
              let rawType = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: rawType) else {
            return
        }

        switch type {
        case .began:
            isInterrupted = true
            LukerDebugTrail.shared.append(category: "native", text: "audio session interruption began")
        case .ended:
            isInterrupted = false
            let rawOptions = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let options = AVAudioSession.InterruptionOptions(rawValue: rawOptions)
            let shouldResume = options.contains(.shouldResume)
            LukerDebugTrail.shared.append(
                category: "native",
                text: "audio session interruption ended shouldResume=\(shouldResume) active=\(isActive)"
            )
            if isActive && shouldResume {
                activateAndPlay()
            }
        @unknown default:
            break
        }
    }

    private func handleRouteChange() {
        guard isActive, !isInterrupted else { return }
        reassertMixWithOthersIfNeeded()
    }

    private func handleSilenceSecondaryAudioHint(_ notification: Notification) {
        guard let userInfo = notification.userInfo,
              let rawType = userInfo[AVAudioSessionSilenceSecondaryAudioHintTypeKey] as? UInt,
              let type = AVAudioSession.SilenceSecondaryAudioHintType(rawValue: rawType) else {
            return
        }
        if type == .end, isActive, !isInterrupted {
            reassertMixWithOthersIfNeeded()
        }
    }

    private func handleMediaServicesReset() {
        player = nil
        guard isActive, !isInterrupted else { return }
        activateAndPlay()
    }

    // MARK: - In-memory silent WAV generator

    private static func buildSilentWavData() -> Data {
        let bytesPerSample = UInt32(bitsPerSample / 8)
        let dataSize = sampleRate * UInt32(channels) * bytesPerSample * durationSeconds
        let chunkSize = 36 + dataSize
        let byteRate = sampleRate * UInt32(channels) * bytesPerSample
        let blockAlign = channels * (bitsPerSample / 8)

        var wav = Data(capacity: 44 + Int(dataSize))
        wav.append(contentsOf: "RIFF".utf8)
        wav.appendLE(chunkSize)
        wav.append(contentsOf: "WAVE".utf8)
        wav.append(contentsOf: "fmt ".utf8)
        wav.appendLE(UInt32(16)) // PCM subchunk size
        wav.appendLE(UInt16(1))  // PCM linear quantization
        wav.appendLE(channels)
        wav.appendLE(sampleRate)
        wav.appendLE(byteRate)
        wav.appendLE(blockAlign)
        wav.appendLE(bitsPerSample)
        wav.append(contentsOf: "data".utf8)
        wav.appendLE(dataSize)
        wav.append(Data(count: Int(dataSize)))
        return wav
    }
}

private extension Data {
    mutating func appendLE(_ value: UInt16) {
        var little = value.littleEndian
        Swift.withUnsafeBytes(of: &little) { append(contentsOf: $0) }
    }

    mutating func appendLE(_ value: UInt32) {
        var little = value.littleEndian
        Swift.withUnsafeBytes(of: &little) { append(contentsOf: $0) }
    }
}
