// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import AVFoundation
import Foundation

/// Non-intrusive silent audio keep-alive for active AI generations.
///
/// Uses `AVAudioSession` category `.playback` with `[.mixWithOthers]` and loops
/// an in-memory 30-second 8 kHz mono zero-amplitude PCM buffer.
///
/// Thermal & battery safeguards:
/// 1. **30-second low-rate buffer (8 kHz mono)**: cuts loop-boundary wakeups by
///    ~97% compared with a 1-second clip while occupying ~469 KB in memory.
/// 2. **12-minute safety circuit breaker**: automatically terminates the audio
///    lease if a stalled frontend or orphaned request ever forgets to release
///    keep-alive while the phone is in a pocket.
/// 3. **Zero media-center intrusion**: never touches `MPNowPlayingInfoCenter` or
///    `MPRemoteCommandCenter`, so music apps are never paused, never ducked, and
///    keep full ownership of the Lock Screen Now Playing / lyrics card.
final class LukerSilentAudioKeepAlive {
    static let shared = LukerSilentAudioKeepAlive()

    private static let sampleRate: UInt32 = 8_000
    private static let bufferDurationSeconds: UInt32 = 30
    static let maxKeepAliveDuration: TimeInterval = 12 * 60

    private static let silentWavData: Data = buildSilentWavData(
        sampleRate: sampleRate,
        durationSeconds: bufferDurationSeconds
    )

    var onSafetyTimeout: (() -> Void)?

    private var player: AVAudioPlayer?
    private(set) var isRunning = false
    private var observersInstalled = false
    private var safetyTimeoutWorkItem: DispatchWorkItem?

    private init() {}

    /// Starts silent `.mixWithOthers` playback on the main queue if not already active.
    /// - Parameter resetSafetyTimer: Pass `true` only when starting a brand-new
    ///   generation round so streaming token heartbeats cannot extend a stalled
    ///   session past the 12-minute safety ceiling.
    func start(resetSafetyTimer: Bool = false) {
        assert(Thread.isMainThread)
        installObserversIfNeeded()
        if resetSafetyTimer || safetyTimeoutWorkItem == nil {
            armSafetyTimeout()
        }
        if isRunning, let player, player.isPlaying {
            return
        }
        activateAndPlay()
    }

    /// Stops silent playback, cancels the safety fuse, and deactivates the audio session cleanly.
    func stop() {
        assert(Thread.isMainThread)
        cancelSafetyTimeout()
        guard isRunning || player != nil else { return }
        isRunning = false
        player?.stop()
        player = nil
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            // If WebKit itself is still playing media (e.g. TTS audio), iOS
            // keeps the shared session active; ignoring Busy here is expected.
            LukerDebugTrail.shared.append(
                category: "native",
                text: "silentAudio session deactivate deferred: \(error.localizedDescription)"
            )
        }
        LukerDebugTrail.shared.append(category: "native", text: "silentAudio keep-alive stopped")
    }

    /// Re-asserts `.playback` + `[.mixWithOthers]` if WebKit's shared
    /// `AudioSessionIOS` altered global `AVAudioSession` category/options when
    /// spinning up or suspending a `WebContent` `AudioContext`.
    func reassertMixWithOthersIfNeeded() {
        assert(Thread.isMainThread)
        guard isRunning else { return }
        let session = AVAudioSession.sharedInstance()
        let needsCategoryRestore = session.category != .playback || !session.categoryOptions.contains(.mixWithOthers)
        if needsCategoryRestore {
            do {
                try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
                try session.setActive(true, options: [])
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "silentAudio reasserted .playback + .mixWithOthers after WebKit session change"
                )
            } catch {
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "silentAudio reassert failed: \(error.localizedDescription)"
                )
            }
        }
        if let player {
            if !player.isPlaying {
                _ = player.play()
            }
        } else {
            activateAndPlay()
        }
    }

    private func armSafetyTimeout() {
        cancelSafetyTimeout()
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.safetyTimeoutWorkItem = nil
            guard self.isRunning || self.player != nil else { return }
            NSLog("[LukerSilentAudio] 12-minute max keep-alive safety circuit breaker tripped; stopping audio lease.")
            LukerDebugTrail.shared.append(
                category: "native",
                text: "silentAudio 12m safety circuit breaker tripped"
            )
            self.stop()
            self.onSafetyTimeout?()
        }
        safetyTimeoutWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.maxKeepAliveDuration, execute: item)
    }

    private func cancelSafetyTimeout() {
        safetyTimeoutWorkItem?.cancel()
        safetyTimeoutWorkItem = nil
    }

    private func activateAndPlay() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true, options: [])

            let audioPlayer: AVAudioPlayer
            if let existing = player {
                audioPlayer = existing
            } else {
                let created = try AVAudioPlayer(data: Self.silentWavData, fileTypeHint: AVFileType.wav.rawValue)
                created.numberOfLoops = -1
                // All PCM samples in silentWavData are 0x0000, so 0 * 0.01 == 0
                // (100% digital silence) while keeping a non-zero player gain
                // so the audio daemon never prunes the stream in background.
                created.volume = 0.01
                created.prepareToPlay()
                self.player = created
                audioPlayer = created
            }

            if audioPlayer.play() {
                isRunning = true
                if safetyTimeoutWorkItem == nil {
                    armSafetyTimeout()
                }
                LukerDebugTrail.shared.append(
                    category: "native",
                    text: "silentAudio keep-alive started (30s 8kHz mixWithOthers)"
                )
            } else {
                isRunning = false
                cancelSafetyTimeout()
                LukerDebugTrail.shared.append(category: "native", text: "silentAudio player.play() returned false")
            }
        } catch {
            isRunning = false
            cancelSafetyTimeout()
            NSLog("[LukerSilentAudio] Failed to start silent keep-alive: %@", String(describing: error))
            LukerDebugTrail.shared.append(category: "native", text: "silentAudio start failed: \(error)")
        }
    }

    private func installObserversIfNeeded() {
        guard !observersInstalled else { return }
        observersInstalled = true
        let center = NotificationCenter.default
        center.addObserver(
            self,
            selector: #selector(handleAudioInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance()
        )
        center.addObserver(
            self,
            selector: #selector(handleMediaServicesReset(_:)),
            name: AVAudioSession.mediaServicesWereResetNotification,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(handleAudioRouteOrHintChange(_:)),
            name: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance()
        )
        center.addObserver(
            self,
            selector: #selector(handleAudioRouteOrHintChange(_:)),
            name: AVAudioSession.silenceSecondaryAudioHintNotification,
            object: AVAudioSession.sharedInstance()
        )
    }

    @objc private func handleAudioRouteOrHintChange(_ notification: Notification) {
        DispatchQueue.main.async { [weak self] in
            self?.reassertMixWithOthersIfNeeded()
        }
    }

    @objc private func handleAudioInterruption(_ notification: Notification) {
        let typeValue = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isRunning else { return }
            guard let typeValue, let type = AVAudioSession.InterruptionType(rawValue: typeValue) else { return }
            if type == .ended {
                LukerDebugTrail.shared.append(category: "native", text: "silentAudio resuming after interruption")
                self.activateAndPlay()
            }
        }
    }

    @objc private func handleMediaServicesReset(_ notification: Notification) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isRunning else { return }
            self.player = nil
            LukerDebugTrail.shared.append(category: "native", text: "silentAudio rebuilding after mediaServicesReset")
            self.activateAndPlay()
        }
    }

    /// Builds a minimal RIFF/WAVE PCM buffer filled with zero-amplitude samples.
    private static func buildSilentWavData(sampleRate: UInt32, durationSeconds: UInt32) -> Data {
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let bytesPerSample = UInt32(channels) * UInt32(bitsPerSample / 8)
        let numSamples = sampleRate * durationSeconds
        let dataChunkSize = numSamples * bytesPerSample
        let byteRate = sampleRate * bytesPerSample
        let blockAlign = channels * (bitsPerSample / 8)
        let riffChunkSize = 36 + dataChunkSize

        var data = Data(capacity: Int(44 + dataChunkSize))
        data.append(contentsOf: "RIFF".utf8)
        data.appendLittleEndian(riffChunkSize)
        data.append(contentsOf: "WAVE".utf8)
        data.append(contentsOf: "fmt ".utf8)
        data.appendLittleEndian(UInt32(16)) // PCM fmt chunk size
        data.appendLittleEndian(UInt16(1))  // AudioFormat = 1 (PCM)
        data.appendLittleEndian(channels)
        data.appendLittleEndian(sampleRate)
        data.appendLittleEndian(byteRate)
        data.appendLittleEndian(blockAlign)
        data.appendLittleEndian(bitsPerSample)
        data.append(contentsOf: "data".utf8)
        data.appendLittleEndian(dataChunkSize)
        data.append(Data(count: Int(dataChunkSize)))
        return data
    }
}

private extension Data {
    mutating func appendLittleEndian(_ value: UInt16) {
        var le = value.littleEndian
        Swift.withUnsafeBytes(of: &le) { append(contentsOf: $0) }
    }

    mutating func appendLittleEndian(_ value: UInt32) {
        var le = value.littleEndian
        Swift.withUnsafeBytes(of: &le) { append(contentsOf: $0) }
    }
}
