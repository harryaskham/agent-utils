import AgKit
import AVFoundation
import MediaPlayer
import Observation

/// Plays one shared clip at a time; the keyboard's media keys and Control Centre work it too.
@Observable
final class Player {
    private(set) var clip: Media?
    private(set) var playing = false
    private(set) var loading = false
    private(set) var seconds = 0.0
    private(set) var length = 0.0
    @ObservationIgnored private var player: AVPlayer?
    @ObservationIgnored private var ticks: Any?
    @ObservationIgnored private var ended: (any NSObjectProtocol)?
    @ObservationIgnored private var keyed = false
    /// What a clip that ended is followed by.
    @ObservationIgnored var next: ((Media) -> Media?)?

    func play(_ m: Media, _ dash: Dash) async {
        stop()
        clip = m; loading = true
        guard let net = dash.net else { loading = false; return }
        let file: URL
        do { file = try await Files.clip(net, m) } catch { if clip == m { loading = false; clip = nil }; dash.say(DashError.of(error, net.at).text, bad: true); return }
        guard clip == m else { return }
        let asset = AVURLAsset(url: file)
        guard (try? await asset.load(.isPlayable)) == true, clip == m else {
            if clip == m { clip = nil; loading = false; dash.say("macOS can't play \(m.mime)", bad: true) }
            return
        }
        length = (try? await asset.load(.duration).seconds) ?? 0
        guard clip == m else { return }
        let p = AVPlayer(playerItem: AVPlayerItem(asset: asset))
        player = p; loading = false
        ticks = p.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 5), queue: .main) { [weak self] t in MainActor.assumeIsolated { self?.seconds = t.seconds } }
        ended = NotificationCenter.default.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: p.currentItem, queue: .main) { [weak self, weak dash] _ in
            MainActor.assumeIsolated {
                guard let self, let dash else { return }
                if let after = self.next?(m) { Task { await self.play(after, dash) } } else { self.playing = false; self.seek(0); self.tell() }
            }
        }
        keys()
        p.play(); playing = true
        tell()
    }

    func toggle() {
        guard let player else { return }
        if playing { player.pause() } else { player.play() }
        playing.toggle()
        tell()
    }
    func seek(_ to: Double) { seconds = to; player?.seek(to: CMTime(seconds: to, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero); tell() }
    func stop() {
        player?.pause()
        if let ticks { player?.removeTimeObserver(ticks) }
        if let ended { NotificationCenter.default.removeObserver(ended) }
        player = nil; ticks = nil; ended = nil; clip = nil; playing = false; loading = false; seconds = 0; length = 0
        if keyed { MPNowPlayingInfoCenter.default().nowPlayingInfo = nil; MPNowPlayingInfoCenter.default().playbackState = .stopped }
    }

    private func tell() {
        guard let clip else { return }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [MPMediaItemPropertyTitle: clip.name, MPMediaItemPropertyArtist: "\(clip.agent) · \(clip.host)", MPMediaItemPropertyPlaybackDuration: length,
                                                           MPNowPlayingInfoPropertyElapsedPlaybackTime: seconds, MPNowPlayingInfoPropertyPlaybackRate: playing ? 1.0 : 0.0]
        MPNowPlayingInfoCenter.default().playbackState = playing ? .playing : .paused
    }
    /// The media keys are asked for only once something has been played.
    private func keys() {
        guard !keyed else { return }
        keyed = true
        let c = MPRemoteCommandCenter.shared()
        let toggle: @Sendable (MPRemoteCommandEvent) -> MPRemoteCommandHandlerStatus = { [weak self] _ in Task { @MainActor in self?.toggle() }; return .success }
        c.togglePlayPauseCommand.addTarget(handler: toggle); c.playCommand.addTarget(handler: toggle); c.pauseCommand.addTarget(handler: toggle)
        c.changePlaybackPositionCommand.addTarget { [weak self] e in
            guard let at = (e as? MPChangePlaybackPositionCommandEvent)?.positionTime else { return .commandFailed }
            Task { @MainActor in self?.seek(at) }
            return .success
        }
    }
}
