use crate::{
    Error, Result,
    config::{self, Config, Host},
    model::*,
    speech::{self, SpeechKind},
    store, transport,
};
use mcp_cli::{JsonError, McpServer, StdioServerConfig, ToolRouter};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{runtime::Runtime, sync::mpsc, task::JoinSet};
use tokio_util::sync::CancellationToken;

pub struct Service {
    pub config: Config,
    pub config_path: Option<PathBuf>,
    pub runtime: Runtime,
}
/// A change names its sessions, takes a rule's, or takes them all.
fn one_of(sessions: &[String], all: bool, rule: bool) -> Result<()> {
    match usize::from(!sessions.is_empty()) + usize::from(all) + usize::from(rule) {
        1 => Ok(()),
        _ => Err(Error::Invalid(
            "name the sessions, or give a rule, or all=true for every listed one".into(),
        )),
    }
}

impl Service {
    pub fn new(config: Config, config_path: Option<PathBuf>) -> Result<Self> {
        Ok(Self {
            config,
            config_path,
            runtime: tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()?,
        })
    }
    pub fn hosts(&self, selection: &Selection) -> Result<Vec<Host>> {
        if selection.local && !selection.hosts.is_empty() {
            return Err(Error::Invalid(
                "--local and --host cannot be combined".into(),
            ));
        }
        let mut hosts = if selection.local {
            vec![Host::local()]
        } else if selection.hosts.is_empty() {
            self.config
                .hosts
                .iter()
                .filter(|host| host.enabled)
                .cloned()
                .collect()
        } else {
            selection
                .hosts
                .iter()
                .map(|name| {
                    self.config
                        .hosts
                        .iter()
                        .find(|h| &h.name == name)
                        .cloned()
                        .ok_or_else(|| Error::Invalid(format!("unknown host: {name}")))
                })
                .collect::<Result<Vec<_>>>()?
        };
        hosts.sort_by(|a, b| a.name.cmp(&b.name));
        hosts.dedup_by(|a, b| a.name == b.name);
        for host in &mut hosts {
            host.paths = host.paths.over(&self.config.paths);
        }
        if hosts.is_empty() {
            return Err(Error::Invalid("no enabled hosts".into()));
        }
        Ok(hosts)
    }
    fn one_host(&self, selection: &Selection) -> Result<Host> {
        let mut hosts = self.hosts(selection)?;
        if hosts.len() != 1 {
            return Err(Error::Invalid(
                "select exactly one --host (or --local) for get/info/play".into(),
            ));
        }
        Ok(hosts.remove(0))
    }
    pub fn speech_status(&self, selection: Selection) -> Result<FleetSpeechControl> {
        self.speech_control(selection, vec![], None)
    }
    pub fn speech_mute(&self, input: SpeechControlInput) -> Result<FleetSpeechControl> {
        if !input.confirmed {
            return Err(Error::Invalid("ag_tts_mute requires confirmed=true".into()));
        }
        self.speech_control(input.selection, input.kinds, Some(true))
    }
    pub fn speech_unmute(&self, input: SpeechControlInput) -> Result<FleetSpeechControl> {
        if !input.confirmed {
            return Err(Error::Invalid(
                "ag_tts_unmute requires confirmed=true".into(),
            ));
        }
        self.speech_control(input.selection, input.kinds, Some(false))
    }
    fn speech_control(
        &self,
        selection: Selection,
        kinds: Vec<SpeechKind>,
        muted: Option<bool>,
    ) -> Result<FleetSpeechControl> {
        let kinds = speech::selected_kinds(&kinds)?;
        let hosts = self.hosts(&selection)?;
        self.runtime.block_on(async {
            let mut jobs = JoinSet::new();
            for host in hosts {
                let config = self.config.clone();
                let kinds = kinds.clone();
                jobs.spawn(async move {
                    let result = if host.local {
                        match host.paths.mute() {
                            Ok(path) => {
                                blocking(move || match muted {
                                    Some(value) => speech::set_muted(&path, &kinds, value),
                                    None => speech::read_state(&path),
                                })
                                .await
                            }
                            Err(error) => Err(error),
                        }
                    } else {
                        let action = match muted {
                            Some(true) => "tts-mute",
                            Some(false) => "tts-unmute",
                            None => "tts-status",
                        };
                        let mut args = vec!["node".into(), action.into()];
                        if let Some(path) = &host.paths.tts_mute {
                            args.extend(["--path".into(), path.clone()]);
                        }
                        if muted.is_some() {
                            for kind in kinds {
                                args.extend(["--kind".into(), kind.name().into()]);
                            }
                        }
                        transport::query(&config, &host, &args).await
                    };
                    match result {
                        Ok(data) => NodeSpeechControl {
                            host: host.name,
                            disposition: if muted.is_some() {
                                SpeechDisposition::Applied
                            } else {
                                SpeechDisposition::Observed
                            },
                            data: Some(data),
                            error: None,
                        },
                        Err(error) => NodeSpeechControl {
                            host: host.name,
                            disposition: if muted.is_some() {
                                SpeechDisposition::Unconfirmed
                            } else {
                                SpeechDisposition::Error
                            },
                            data: None,
                            error: Some(JsonError::from_error(&error)),
                        },
                    }
                });
            }
            let mut hosts = vec![];
            while let Some(result) = jobs.join_next().await {
                hosts
                    .push(result.map_err(|e| {
                        Error::Transport(format!("speech policy task failed: {e}"))
                    })?);
            }
            hosts.sort_by(|a, b| a.host.cmp(&b.host));
            Ok(FleetSpeechControl { hosts })
        })
    }
    pub fn tts_list(&self, input: ListInput) -> Result<FleetListing<SpeechRecord>> {
        store::check_limit(input.limit)?;
        let hosts = self.hosts(&input.selection)?;
        self.runtime.block_on(async {
            let mut jobs = JoinSet::new();
            for host in hosts {
                let config = self.config.clone();
                let limit = input.limit;
                jobs.spawn(async move {
                    let result = if host.local {
                        match host.paths.tts() {
                            Ok(path) => blocking(move || store::speech_list(&path, limit)).await,
                            Err(e) => Err(e),
                        }
                    } else {
                        let mut args = vec![
                            "node".into(),
                            "tts-list".into(),
                            "--limit".into(),
                            limit.to_string(),
                        ];
                        if let Some(path) = &host.paths.tts_feed {
                            args.extend(["--path".into(), path.clone()]);
                        }
                        transport::query(&config, &host, &args).await
                    };
                    node_listing(host.name, result)
                });
            }
            collect(jobs).await
        })
    }
    pub fn image_list(&self, input: ListInput) -> Result<FleetListing<ImageRecord>> {
        self.media_list(MediaKind::Image, input)
    }
    pub fn audio_list(&self, input: ListInput) -> Result<FleetListing<AudioRecord>> {
        self.media_list(MediaKind::Audio, input)
    }
    pub fn media_list(
        &self,
        kind: MediaKind,
        input: ListInput,
    ) -> Result<FleetListing<MediaRecord>> {
        store::check_limit(input.limit)?;
        let hosts = self.hosts(&input.selection)?;
        self.runtime.block_on(async {
            let mut jobs = JoinSet::new();
            for host in hosts {
                let config = self.config.clone();
                let limit = input.limit;
                let agent = input.agent.clone();
                jobs.spawn(async move {
                    let result = if host.local {
                        match media_root(kind, &host) {
                            Ok(path) => {
                                blocking(move || {
                                    store::media_list(&path, limit, agent.as_deref(), kind)
                                })
                                .await
                            }
                            Err(e) => Err(e),
                        }
                    } else {
                        let mut args = media_args(kind, "list", &host, None);
                        args.extend(["--limit".into(), limit.to_string()]);
                        if let Some(agent) = agent {
                            args.extend(["--agent".into(), agent]);
                        }
                        transport::query(&config, &host, &args).await
                    };
                    node_listing(host.name, result)
                });
            }
            collect(jobs).await
        })
    }
    pub fn image_info(&self, input: ImageInput) -> Result<ImageRecord> {
        self.media_info(MediaKind::Image, input)
    }
    pub fn audio_info(&self, input: AudioInput) -> Result<AudioRecord> {
        self.media_info(MediaKind::Audio, input)
    }
    pub fn media_info(&self, kind: MediaKind, input: MediaInput) -> Result<MediaRecord> {
        let host = self.one_host(&input.selection)?;
        if host.local {
            store::media_info(&media_root(kind, &host)?, &input.id, kind)
        } else {
            self.runtime.block_on(transport::query(
                &self.config,
                &host,
                &media_args(kind, "info", &host, Some(input.id)),
            ))
        }
    }
    pub fn image_bytes(&self, input: ImageInput) -> Result<Vec<u8>> {
        self.media_bytes(MediaKind::Image, input)
    }
    pub fn audio_bytes(&self, input: AudioInput) -> Result<Vec<u8>> {
        self.media_bytes(MediaKind::Audio, input)
    }
    pub fn media_bytes(&self, kind: MediaKind, input: MediaInput) -> Result<Vec<u8>> {
        let record = self.media_info(kind, input.clone())?;
        let host = self.one_host(&input.selection)?;
        let bytes = if host.local {
            store::media_bytes(&media_root(kind, &host)?, &input.id, kind)?
        } else {
            self.runtime.block_on(transport::capture(
                &self.config,
                &host,
                &media_args(kind, "read", &host, Some(input.id)),
                kind.max_bytes(),
            ))?
        };
        use sha2::{Digest, Sha256};
        if bytes.len() as u64 != record.bytes
            || format!("{:x}", Sha256::digest(&bytes)) != record.sha256
        {
            return Err(Error::Invalid(format!(
                "downloaded {} checksum/size mismatch",
                kind.name()
            )));
        }
        Ok(bytes)
    }
    pub async fn follow(
        &self,
        selection: Selection,
        lines: usize,
        tx: mpsc::Sender<FleetEvent>,
        cancel: CancellationToken,
    ) -> Result<()> {
        follow_hosts(
            self.config.clone(),
            self.hosts(&selection)?,
            lines,
            tx,
            cancel,
        )
        .await
    }
}

/// Shared async collector for CLI and dashboard. Callers own its lifetime and
/// resolved host selection; no nested runtime or per-browser subprocess.
pub async fn follow_hosts(
    config: Config,
    hosts: Vec<Host>,
    lines: usize,
    tx: mpsc::Sender<FleetEvent>,
    cancel: CancellationToken,
) -> Result<()> {
    store::check_limit(lines)?;
    let mut jobs = JoinSet::new();
    for host in hosts {
        let config = config.clone();
        let tx = tx.clone();
        let cancel = cancel.clone();
        jobs.spawn(async move {
            let (node_tx, mut node_rx) = mpsc::channel(16);
            let forwarding_cancel = cancel.clone(); let name = host.name.clone();
            let forward = tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = forwarding_cancel.cancelled() => break,
                        event = node_rx.recv() => {
                            let Some(event) = event else { break; };
                            tokio::select! {
                                _ = forwarding_cancel.cancelled() => break,
                                result = tx.send(FleetEvent { host: name.clone(), event }) => if result.is_err() { forwarding_cancel.cancel(); break; },
                            }
                        }
                    }
                }
            });
            let mut cursor = None;
            let mut delay = config.reconnect_seconds;
            loop {
                let since = std::time::Instant::now();
                let result = if host.local {
                    match host.paths.tts() {
                        Ok(path) => local_tail(path, lines, &mut cursor, config.poll_ms, &node_tx, &cancel).await,
                        Err(e) => Err(e),
                    }
                } else { transport::stream(&config, &host, lines, &mut cursor, &node_tx, &cancel).await };
                if cancel.is_cancelled() { break; }
                let message = result.err().map(|e| e.to_string()).unwrap_or_else(|| "stream ended".into());
                // It had been connected: the first tries are soon again.
                if since.elapsed() > Duration::from_secs(60) { delay = config.reconnect_seconds; }
                // A phone that has not answered the first tries is asked at its next turn.
                let wait = if host.mobile() && delay >= 60 { transport::until_mobile_turn(std::time::SystemTime::now()) } else { Duration::from_secs(delay) };
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = node_tx.send(TailEvent::Status { state: "offline".into(), message: format!("{}; retrying in {}s", message.chars().take(500).collect::<String>(), wait.as_secs()) }) => (),
                }
                tokio::select! { _ = cancel.cancelled() => break, _ = tokio::time::sleep(wait) => () }
                delay = (delay * 2).min(60);
            }
            drop(node_tx);
            let _ = forward.await;
        });
    }
    drop(tx);
    while let Some(result) = jobs.join_next().await {
        result.map_err(|e| Error::Transport(format!("tail task failed: {e}")))?;
    }
    Ok(())
}

pub async fn local_tail(
    path: PathBuf,
    lines: usize,
    cursor: &mut Option<Cursor>,
    poll_ms: u64,
    tx: &mpsc::Sender<TailEvent>,
    cancel: &CancellationToken,
) -> Result<()> {
    let mut wake = FeedWake::new(&path);
    let mut reader = store::TailReader::new(path, lines, *cursor)?;
    loop {
        let (next_reader, events) = blocking(move || {
            let events = reader.poll()?;
            Ok((reader, events))
        })
        .await?;
        reader = next_reader;
        for event in events {
            if let Some(next) = event.cursor() {
                *cursor = Some(next);
            }
            tokio::select! {
                _ = cancel.cancelled() => return Ok(()),
                result = tx.send(event) => result.map_err(|_| Error::Transport("tail consumer closed".into()))?,
            }
        }
        if wake.wait(poll_ms, cancel).await {
            return Ok(());
        }
    }
}

/// A follower whose feed is watched still rereads it this often, for changes no event reports.
pub const FEED_BACKSTOP: Duration = Duration::from_secs(30);

/// What wakes a tail to read its feed again (bd-ae7e2b). On Linux, inotify on the feed's
/// directory: an idle follower then sleeps until the feed changes (or, at most,
/// [`FEED_BACKSTOP`]), instead of rereading it every `poll_ms`. Elsewhere, or while the
/// directory cannot be watched (not created yet), the `poll_ms` timer.
pub struct FeedWake {
    #[cfg(target_os = "linux")]
    path: PathBuf,
    #[cfg(target_os = "linux")]
    watch: Option<feed_watch::Watch>,
}

impl FeedWake {
    pub fn new(path: &Path) -> Self {
        #[cfg(not(target_os = "linux"))]
        let _ = path;
        Self {
            #[cfg(target_os = "linux")]
            path: path.to_path_buf(),
            #[cfg(target_os = "linux")]
            watch: None,
        }
    }

    /// Whether the feed is watched for changes (else read every `poll_ms`).
    pub fn watching(&self) -> bool {
        #[cfg(target_os = "linux")]
        return self.watch.is_some();
        #[cfg(not(target_os = "linux"))]
        false
    }

    /// Wait until the feed may have changed; true when cancelled.
    pub async fn wait(&mut self, poll_ms: u64, cancel: &CancellationToken) -> bool {
        #[cfg(target_os = "linux")]
        {
            if self.watch.is_none() {
                self.watch = feed_watch::Watch::new(&self.path).ok();
            }
            if let Some(watch) = &mut self.watch {
                let backstop = tokio::time::sleep(FEED_BACKSTOP);
                tokio::pin!(backstop);
                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => return true,
                        _ = &mut backstop => return false,
                        changed = watch.changed() => match changed {
                            Ok(true) => return false,
                            Ok(false) => continue,
                            // The directory went away, or the watch failed: read now, then watch
                            // again (or fall back to the timer while that cannot be done).
                            Err(_) => { self.watch = None; return false; }
                        },
                    }
                }
            }
        }
        tokio::select! {
            _ = cancel.cancelled() => true,
            _ = tokio::time::sleep(Duration::from_millis(poll_ms)) => false,
        }
    }
}

#[cfg(target_os = "linux")]
mod feed_watch {
    use nix::sys::inotify::{AddWatchFlags, InitFlags, Inotify};
    use std::{
        ffi::OsString,
        io,
        os::fd::{AsFd, AsRawFd, RawFd},
        path::Path,
    };
    use tokio::io::unix::AsyncFd;

    struct Fd(Inotify);
    impl AsRawFd for Fd {
        fn as_raw_fd(&self) -> RawFd {
            self.0.as_fd().as_raw_fd()
        }
    }

    /// inotify on the directory of one file: a rotated or recreated feed is still seen.
    pub struct Watch {
        fd: AsyncFd<Fd>,
        name: OsString,
    }

    impl Watch {
        pub fn new(path: &Path) -> io::Result<Self> {
            let name = path
                .file_name()
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidInput, "feed path has no file name")
                })?
                .to_os_string();
            let dir = path
                .parent()
                .filter(|dir| !dir.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            let inotify = Inotify::init(InitFlags::IN_NONBLOCK | InitFlags::IN_CLOEXEC)?;
            inotify.add_watch(
                dir,
                AddWatchFlags::IN_MODIFY
                    | AddWatchFlags::IN_CLOSE_WRITE
                    | AddWatchFlags::IN_CREATE
                    | AddWatchFlags::IN_DELETE
                    | AddWatchFlags::IN_MOVED_FROM
                    | AddWatchFlags::IN_MOVED_TO
                    | AddWatchFlags::IN_ATTRIB
                    | AddWatchFlags::IN_DELETE_SELF
                    | AddWatchFlags::IN_MOVE_SELF,
            )?;
            Ok(Self {
                fd: AsyncFd::new(Fd(inotify))?,
                name,
            })
        }

        /// Wait for events: true when one is about the feed (or events were lost), false when
        /// all were about other files. An error when the directory itself went away.
        pub async fn changed(&mut self) -> io::Result<bool> {
            let mut guard = self.fd.readable().await?;
            match guard.get_inner().0.read_events() {
                Ok(events) => {
                    let mut feed = false;
                    for event in &events {
                        if event.mask.intersects(
                            AddWatchFlags::IN_IGNORED
                                | AddWatchFlags::IN_DELETE_SELF
                                | AddWatchFlags::IN_MOVE_SELF,
                        ) {
                            return Err(io::Error::other("feed directory is gone"));
                        }
                        if event.mask.contains(AddWatchFlags::IN_Q_OVERFLOW)
                            || event.name.as_ref().is_none_or(|name| *name == self.name)
                        {
                            feed = true;
                        }
                    }
                    Ok(feed)
                }
                Err(nix::errno::Errno::EAGAIN) => {
                    guard.clear_ready();
                    Ok(false)
                }
                Err(error) => Err(error.into()),
            }
        }
    }
}
fn media_root(kind: MediaKind, host: &Host) -> Result<PathBuf> {
    match kind {
        MediaKind::Image => host.paths.images(),
        MediaKind::Audio => host.paths.audio(),
    }
}
/// Private peer protocol: `ag node image-list|audio-info|…` on the target.
fn media_args(kind: MediaKind, verb: &str, host: &Host, id: Option<String>) -> Vec<String> {
    let mut args = vec!["node".into(), format!("{}-{verb}", kind.name())];
    let root = match kind {
        MediaKind::Image => &host.paths.image_dir,
        MediaKind::Audio => &host.paths.audio_dir,
    };
    if let Some(path) = root {
        args.extend(["--root".into(), path.clone()]);
    }
    if let Some(id) = id {
        args.extend(["--id".into(), id]);
    }
    args
}
fn node_listing<T>(host: String, result: Result<Listing<T>>) -> NodeListing<T> {
    match result {
        Ok(data) => NodeListing {
            host,
            data: Some(data),
            error: None,
        },
        Err(error) => NodeListing {
            host,
            data: None,
            error: Some(JsonError::from_error(&error)),
        },
    }
}
async fn collect<T: Send + 'static>(mut jobs: JoinSet<NodeListing<T>>) -> Result<FleetListing<T>> {
    let mut hosts = vec![];
    while let Some(result) = jobs.join_next().await {
        hosts.push(result.map_err(|e| Error::Transport(format!("query task failed: {e}")))?);
    }
    hosts.sort_by(|a, b| a.host.cmp(&b.host));
    Ok(FleetListing { hosts })
}
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| Error::Transport(format!("reader task failed: {e}")))?
}

impl Service {
    pub fn paratenic_targets(
        &self,
        selection: &Selection,
    ) -> Result<Vec<(Host, Option<crate::paratenic::Endpoint>)>> {
        crate::paratenic::endpoints(&self.config, &self.hosts(selection)?)
    }
    /// [`Self::paratenic_targets`] plus each node's pi-daemon (choices only).
    pub fn choice_targets(
        &self,
        selection: &Selection,
    ) -> Result<Vec<(Host, Option<crate::paratenic::Endpoint>)>> {
        crate::paratenic::choice_endpoints(&self.config, &self.hosts(selection)?)
    }
    pub fn choices(
        &self,
        input: crate::paratenic::ChoicesInput,
    ) -> Result<crate::paratenic::FleetChoices> {
        let targets = self.choice_targets(&input.selection)?;
        Ok(self.runtime.block_on(crate::paratenic::fleet_choices(
            &self.config,
            targets,
            input.all,
        )))
    }
    pub fn answer(
        &self,
        input: crate::paratenic::AnswerInput,
    ) -> Result<crate::paratenic::AnswerReceipt> {
        if !input.confirmed {
            return Err(Error::Invalid(
                "ag_choices_answer answers a live agent; confirmed=true is required".into(),
            ));
        }
        let endpoint = self.endpoint_for(&input.host)?;
        self.runtime
            .block_on(crate::paratenic::answer(&self.config, &endpoint, input))
    }
    /// A picture shown with a question of `ag choices list`.
    pub fn choice_media(&self, host: &str, session: &str, uri: &str) -> Result<(Vec<u8>, String)> {
        let endpoint = self.endpoint_for(host)?;
        self.runtime
            .block_on(crate::paratenic::media(&endpoint, session, uri))
    }
    pub fn endpoint_for(&self, host: &str) -> Result<crate::paratenic::Endpoint> {
        // A choice's host is a node name, `<node>-pi-daemon` (that node's
        // pi-daemon) or `<node>-pi-bridge` (its TUI Pis, through the bridge);
        // each resolves through the node's choice targets.
        let configured = |name: &str| self.config.hosts.iter().any(|h| h.name == name);
        let node = crate::paratenic::ENDPOINT_SUFFIXES
            .iter()
            .find_map(|suffix| host.strip_suffix(suffix))
            .filter(|node| !node.is_empty() && !configured(host))
            .unwrap_or(host);
        let selection = if node == "local" && !configured("local") {
            Selection {
                hosts: vec![],
                local: true,
            }
        } else {
            Selection {
                hosts: vec![node.to_owned()],
                local: false,
            }
        };
        self.choice_targets(&selection)?
            .into_iter()
            .find(|(h, _)| h.name == host)
            .and_then(|(_, endpoint)| endpoint)
            .ok_or_else(|| Error::Config(format!("no AHP endpoint for host {host}")))
    }
    /// Each selected node with its Paratenic, pi-daemon and bridge endpoints.
    pub fn node_targets(
        &self,
        selection: &Selection,
    ) -> Result<Vec<(Host, crate::paratenic::NodeEndpoints)>> {
        crate::paratenic::node_endpoints(&self.config, &self.hosts(selection)?)
    }
    pub fn doctor(&self, input: crate::doctor::DoctorInput) -> Result<crate::doctor::DoctorReport> {
        let targets = self.node_targets(&input.selection)?;
        Ok(self
            .runtime
            .block_on(crate::doctor::report(&self.config, targets)))
    }
    pub fn loops(&self, input: crate::loops::LoopsInput) -> Result<crate::loops::FleetLoops> {
        let targets = self.node_targets(&input.selection)?;
        Ok(self.runtime.block_on(crate::loops::fleet_loops(targets)))
    }
    /// Stop a loop, schedule or goal, or resume a paused goal, in one session.
    pub fn loops_send(
        &self,
        input: crate::loops::LoopsSendInput,
    ) -> Result<crate::switchboard::Receipt> {
        let (host, _) = crate::switchboard::agent_key(&input.agent)?;
        let endpoint = self
            .node_targets(&input.selection)?
            .into_iter()
            .find(|(h, _)| h.name == host)
            .and_then(|(_, endpoints)| endpoints.daemon)
            .ok_or_else(|| Error::Config(format!("no pi-daemon is configured for {host}")))?;
        self.runtime.block_on(crate::loops::send(&endpoint, &input))
    }
    /// The selected nodes' pi-daemon sessions and their runtime settings.
    pub fn fleet(&self, selection: &Selection) -> Result<crate::sessions::Fleet> {
        if !self.config.sessions.enabled {
            return Err(Error::Config("sessions.enabled is false".into()));
        }
        let targets = self
            .node_targets(selection)?
            .into_iter()
            .map(|(host, endpoints)| (host, endpoints.daemon))
            .collect();
        Ok(crate::sessions::Fleet::new(
            targets,
            self.config.sessions.window_minutes,
        ))
    }
    pub fn sessions(
        &self,
        input: crate::sessions::SessionsInput,
    ) -> Result<crate::sessions::Sessions> {
        let fleet = self.fleet(&input.selection)?;
        if let Some(rule) = &input.rule {
            let rule = crate::rule::Rule::parse(rule)?;
            let mut found = self.runtime.block_on(Self::matching(&fleet, &rule));
            if input.stopped {
                found.sessions.retain(|s| s.stopped.is_some());
            }
            return Ok(found);
        }
        if input.stopped {
            return Ok(self.runtime.block_on(fleet.stopped()));
        }
        let read = if input.full {
            self.runtime.block_on(fleet.refresh())
        } else {
            self.runtime.block_on(fleet.watched())
        };
        Ok((*read).clone())
    }
    /// The sessions a rule picks, reading what it asks of each until no more
    /// can be told.
    async fn matching(
        fleet: &crate::sessions::Fleet,
        rule: &crate::rule::Rule,
    ) -> crate::sessions::Sessions {
        let mut found = fleet.matching(rule, crate::sessions::RULE_READS).await;
        for _ in 0..10 {
            let before = found.untold;
            if before == 0 {
                break;
            }
            found = fleet.matching(rule, crate::sessions::RULE_READS).await;
            if found.untold >= before {
                break;
            }
        }
        found
    }
    /// The sessions a change by rule is for: those the caller has seen.
    async fn by_rule(
        fleet: &crate::sessions::Fleet,
        rule: &str,
        expect: Option<usize>,
    ) -> Result<Vec<String>> {
        let rule = crate::rule::Rule::parse(rule)?;
        if rule.is_empty() {
            return Err(Error::Invalid(
                "an empty rule picks every session: use all=true".into(),
            ));
        }
        let found = Self::matching(fleet, &rule).await;
        if expect != Some(found.sessions.len()) {
            let names: Vec<String> = found
                .sessions
                .iter()
                .take(20)
                .map(|s| format!("{}/{}", s.host, s.title))
                .collect();
            return Err(Error::Invalid(format!(
                "nothing was changed: the rule picks {} session{}, and expect has to say so. {}{}{}",
                found.sessions.len(),
                if found.sessions.len() == 1 { "" } else { "s" },
                names.join(", "),
                match found.sessions.len().saturating_sub(names.len()) {
                    0 => String::new(),
                    more => format!(" and {more} more"),
                },
                match found.untold {
                    0 => String::new(),
                    n => format!(" ({n} more could not be read)"),
                },
            )));
        }
        Ok(found.sessions.into_iter().map(|s| s.key).collect())
    }
    pub fn sessions_set(
        &self,
        input: crate::sessions::SessionsSetInput,
    ) -> Result<crate::switchboard::SendReceipt> {
        use crate::sessions::{SetInput, resolve};
        if !input.confirmed {
            return Err(Error::Invalid(
                "confirmed=true is required: this changes what agents run on and cost".into(),
            ));
        }
        one_of(&input.sessions, input.all, input.rule.is_some())?;
        let fleet = self.fleet(&input.selection)?;
        self.runtime.block_on(async {
            let seen = fleet.targets_for_change().await;
            let sessions = if let Some(rule) = &input.rule {
                Self::by_rule(&fleet, rule, input.expect).await?
            } else if input.all {
                seen.sessions.iter().map(|s| s.key.clone()).collect()
            } else {
                input
                    .sessions
                    .iter()
                    .map(|name| resolve(&seen, name))
                    .collect::<Result<Vec<_>>>()?
            };
            fleet
                .set(&SetInput {
                    sessions,
                    model: input.model.clone(),
                    thinking: input.thinking.clone(),
                    context: input.context.clone(),
                    compact: input.compact,
                    thoughts: input.thoughts.clone(),
                    thoughts_style: input.thoughts_style.clone(),
                    cacophony: input.cacophony.clone(),
                    confirmed: true,
                })
                .await
        })
    }
    pub fn sessions_act(
        &self,
        input: crate::sessions::SessionsActInput,
    ) -> Result<crate::switchboard::SendReceipt> {
        use crate::sessions::{ActInput, resolve};
        if !input.confirmed {
            return Err(Error::Invalid(
                "confirmed=true is required: this interrupts or instructs agents".into(),
            ));
        }
        if input.action.trim() == "undo" {
            let fleet = self.fleet(&input.selection)?;
            return self.runtime.block_on(fleet.undo(input.text.as_deref()));
        }
        one_of(&input.sessions, input.all, input.rule.is_some())?;
        if input.rule.is_some() && input.action.trim() == "rename" {
            return Err(Error::Invalid("name the session to rename".into()));
        }
        if input.all && matches!(input.action.trim(), "archive" | "rename") {
            return Err(Error::Invalid(format!(
                "name the sessions to {}",
                input.action.trim()
            )));
        }
        let fleet = self.fleet(&input.selection)?;
        self.runtime.block_on(async {
            let sessions = if let Some(rule) = &input.rule {
                Self::by_rule(&fleet, rule, input.expect).await?
            } else if input.all && matches!(input.action.trim(), "continue" | "leave") {
                // Every one that stopped short, of those a push may be enough
                // for: never every session of the fleet.
                let go_on = input.action.trim() == "continue";
                fleet
                    .stopped()
                    .await
                    .sessions
                    .iter()
                    .filter(|s| {
                        s.stopped
                            .as_ref()
                            .is_some_and(|stop| !stop.seen && (stop.next == "continue" || !go_on))
                    })
                    .map(|s| s.key.clone())
                    .collect()
            } else {
                let seen = fleet.targets_for_change().await;
                match input.all {
                    true => seen.sessions.iter().map(|s| s.key.clone()).collect(),
                    false => input
                        .sessions
                        .iter()
                        .map(|name| resolve(&seen, name))
                        .collect::<Result<Vec<_>>>()?,
                }
            };
            if sessions.is_empty() {
                return Ok(crate::switchboard::SendReceipt::default());
            }
            fleet
                .act(&ActInput {
                    sessions,
                    action: input.action.clone(),
                    text: input.text.clone(),
                    when_busy: input.when_busy.clone(),
                    title: input.title.clone(),
                    confirmed: true,
                })
                .await
        })
    }

    /// The selected nodes' pi-daemon A2A mailboxes.
    pub fn mail_fleet(&self, selection: &Selection) -> Result<crate::mail::MailFleet> {
        if !self.config.mail.enabled {
            return Err(Error::Config("mail.enabled is false".into()));
        }
        let targets = self
            .node_targets(selection)?
            .into_iter()
            .map(|(host, endpoints)| (host, endpoints.daemon))
            .collect();
        Ok(crate::mail::MailFleet::new(targets))
    }
    pub fn mail(&self, input: crate::mail::MailInput) -> Result<crate::mail::MailBoard> {
        let fleet = self.mail_fleet(&input.selection)?;
        Ok((*self.runtime.block_on(fleet.refresh())).clone())
    }
    pub fn mail_show(
        &self,
        input: crate::mail::MailShowInput,
    ) -> Result<crate::mail::MailMessageDetail> {
        let fleet = self.mail_fleet(&input.selection)?;
        self.runtime.block_on(async {
            if input.session.contains('/') {
                if let Ok(detail) = fleet.show(&input.session, &input.task_id).await {
                    return Ok(detail);
                }
            }
            let seen = fleet.refresh().await;
            let key = crate::mail::resolve(&seen, &input.session)?;
            fleet.show(&key, &input.task_id).await
        })
    }
    pub fn mail_act(
        &self,
        input: crate::mail::MailActInput,
    ) -> Result<crate::switchboard::SendReceipt> {
        use crate::mail::{ActInput, TaskRef, resolve};
        if !input.confirmed {
            return Err(Error::Invalid(
                "confirmed=true is required to wake agents or cancel held mail".into(),
            ));
        }
        if input.all_idle && input.action.trim() != "wake" {
            return Err(Error::Invalid(
                "all_idle=true is only supported for action=wake".into(),
            ));
        }
        let fleet = self.mail_fleet(&input.selection)?;
        self.runtime.block_on(async {
            let seen = fleet.refresh().await;
            let sessions = if input.all_idle {
                if !input.sessions.is_empty() {
                    return Err(Error::Invalid(
                        "name the sessions, or all_idle=true, not both".into(),
                    ));
                }
                seen.mailboxes
                    .iter()
                    .filter(|m| m.idle_pending)
                    .map(|m| m.key.clone())
                    .collect()
            } else {
                input
                    .sessions
                    .iter()
                    .map(|name| resolve(&seen, name))
                    .collect::<Result<Vec<_>>>()?
            };
            let items = input
                .items
                .iter()
                .map(|r| {
                    Ok(TaskRef {
                        session: resolve(&seen, &r.session)?,
                        task_id: r.task_id.clone(),
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            fleet
                .act(&ActInput {
                    sessions,
                    action: input.action.clone(),
                    task_id: input.task_id.clone(),
                    items,
                    note: input.note.clone(),
                    confirmed: true,
                })
                .await
        })
    }
    /// The switchboard over the selected nodes' pi-daemons, with the shared roster.
    pub fn board(&self, selection: &Selection) -> Result<crate::switchboard::Board> {
        if !self.config.switchboard.enabled {
            return Err(Error::Config("switchboard.enabled is false".into()));
        }
        let targets = self
            .node_targets(selection)?
            .into_iter()
            .map(|(host, endpoints)| (host, endpoints.daemon))
            .collect();
        Ok(crate::switchboard::Board::new(
            self.config.clone(),
            targets,
            Some(crate::switchboard::roster_path()),
        ))
    }
    pub fn switchboard(
        &self,
        input: crate::switchboard::SwitchboardInput,
    ) -> Result<crate::switchboard::Switchboard> {
        let board = self.board(&input.selection)?;
        Ok((*self.runtime.block_on(board.refresh())).clone())
    }
    pub fn switchboard_send(
        &self,
        input: crate::switchboard::SwitchboardSendInput,
    ) -> Result<crate::switchboard::SendReceipt> {
        use crate::switchboard::{SendInput, resolve, resolve_source};
        if !input.confirmed {
            return Err(Error::Invalid(
                "confirmed=true is required: this changes what agents say and hear".into(),
            ));
        }
        let board = self.board(&input.selection)?;
        self.runtime.block_on(async {
            let seen = board.refresh().await;
            let agents = input
                .agents
                .iter()
                .map(|name| resolve(&seen, name))
                .collect::<Result<Vec<_>>>()?;
            let source = input
                .source
                .as_deref()
                .map(|name| resolve_source(&seen, name))
                .transpose()?;
            board
                .send(&SendInput {
                    agents,
                    command: input.command.clone(),
                    args: input.args.clone(),
                    exclusive: input.exclusive,
                    source,
                    confirmed: true,
                })
                .await
        })
    }
    pub fn switchboard_set(
        &self,
        input: crate::switchboard::SwitchboardSetInput,
    ) -> Result<crate::switchboard::SendReceipt> {
        use crate::switchboard::{SetInput, resolve};
        if !input.confirmed {
            return Err(Error::Invalid(
                "confirmed=true is required: this changes how agents sound".into(),
            ));
        }
        let board = self.board(&input.selection)?;
        self.runtime.block_on(async {
            let seen = board.refresh().await;
            let agents = input
                .agents
                .iter()
                .map(|name| resolve(&seen, name))
                .collect::<Result<Vec<_>>>()?;
            if !input.follow.is_empty() {
                if input.tts != Default::default() || input.narrate != Default::default() {
                    return Err(Error::Invalid(
                        "follow brings agents back to a default: it sets nothing else".into(),
                    ));
                }
                return board
                    .follow(&crate::defaults::FollowInput {
                        settings: input.follow.clone(),
                        agents,
                        expect: input.expect,
                    })
                    .await;
            }
            board
                .set(&SetInput {
                    agents,
                    tts: input.tts.clone(),
                    narrate: input.narrate.clone(),
                    confirmed: true,
                })
                .await
        })
    }
    /// Change what agents that keep nothing of their own do.
    pub fn switchboard_default(
        &self,
        input: &crate::defaults::DefaultInput,
    ) -> Result<crate::defaults::DefaultReceipt> {
        let board = self.board(&Selection::default())?;
        self.runtime.block_on(board.change_default(input))
    }
    pub fn switchboard_probe(
        &self,
        input: crate::switchboard::SwitchboardProbeInput,
    ) -> Result<crate::switchboard::SendReceipt> {
        if !input.confirmed {
            return Err(Error::Invalid(
                "confirmed=true is required: a probe shows as a notice in each session".into(),
            ));
        }
        let board = self.board(&input.selection)?;
        self.runtime.block_on(async {
            let seen = board.refresh().await;
            let agents = if input.agents.is_empty() {
                seen.agents
                    .iter()
                    .filter(|a| {
                        !a.gone && (a.tts.basis == "assumed" || a.narrate.basis == "assumed")
                    })
                    .map(|a| a.key.clone())
                    .collect()
            } else {
                input
                    .agents
                    .iter()
                    .map(|name| crate::switchboard::resolve(&seen, name))
                    .collect::<Result<Vec<_>>>()?
            };
            if agents.is_empty() {
                return Ok(crate::switchboard::SendReceipt::default());
            }
            board.probe(&agents).await
        })
    }
    /// Pin the roster to the agents live now, and return the board.
    pub fn switchboard_repin(
        &self,
        input: crate::switchboard::SwitchboardInput,
    ) -> Result<crate::switchboard::Switchboard> {
        let board = self.board(&input.selection)?;
        board.repin();
        Ok((*self.runtime.block_on(board.refresh())).clone())
    }
}

pub fn router() -> ToolRouter<Service> {
    let mut router = ToolRouter::new();
    router.add_typed_tool_with_output_schema("ag_tts_status", "Read node-wide runtime speech mute policy on selected/all enabled nodes. Does not change session settings or audio.", Service::speech_status);
    router.add_typed_tool_with_output_schema("ag_tts_mute", "Mute selected speech kinds on selected/all enabled nodes. Empty kinds means read, tts, narrate and choices. Requires confirmed=true after operator approval. Acknowledges the policy file, not synchronous audio quiescence; errors may be unconfirmed, so reconcile with ag_tts_status.", Service::speech_mute);
    router.add_typed_tool_with_output_schema("ag_tts_unmute", "Unmute selected speech kinds on selected/all enabled nodes. Empty kinds unmutes all four. Requires confirmed=true after operator approval. Allows future speech without replaying muted backlog; does not enable disabled session settings.", Service::speech_unmute);
    router.add_typed_tool_with_output_schema("ag_tts_list", "Read recent speech requests from configured nodes concurrently. Finite snapshot, ≤1000 records per node; failures are reported per node.", Service::tts_list);
    router.add_typed_tool_with_output_schema("ag_image_pull", "Incrementally cache all registered images from selected/all enabled nodes via rsync and generate a private local HTML gallery. No browser launch. Requires confirmed=true for local cache writes. offline=true reads the existing cache without network. Node failures retain cached images and are explicit in the receipt.", Service::image_gallery);
    router.add_typed_tool_with_output_schema("ag_image_list", "List recent durable shared-image metadata across configured nodes. ≤1000 records per node; filter by exact agent name or archive directory.", Service::image_list);
    router.add_typed_tool_with_output_schema("ag_image_info", "Get one image's metadata from an explicitly selected node. Use id from ag_image_list; never resolves paths outside its archive.", Service::image_info);
    router.add_typed_tool_with_output_schema("ag_audio_pull", "Incrementally cache all explicitly shared audio clips (audio_share) from selected/all enabled nodes via rsync and generate a private local HTML player. No browser launch or playback. Requires confirmed=true for local cache writes. offline=true reads the existing cache without network.", Service::audio_gallery);
    router.add_typed_tool_with_output_schema("ag_audio_list", "List recent shared-audio clip metadata across configured nodes (title, description, duration when known). ≤1000 records per node; filter by exact agent name or archive directory. Not the speech/TTS feed.", Service::audio_list);
    router.add_typed_tool_with_output_schema("ag_audio_info", "Get one shared-audio clip's metadata from an explicitly selected node. Use id from ag_audio_list.", Service::audio_info);
    router.add_typed_tool_with_output_schema("ag_canvas_pull", "List every Cursive fleet node's canvases through the gateway daemon (canvases.gateway: one HTTP listing; this machine's cursive --remote over SSH is the fallback for configured nodes) and export only new or changed ones as SVG into a private cache, then write a local viewer. No browser launch. Requires confirmed=true for local cache writes. offline=true rebuilds the viewer from the cache; force=true re-exports everything. Unreachable nodes keep cached renders and are explicit in the receipt.", Service::canvas_pull);
    router.add_typed_tool_with_output_schema("ag_canvas_list", "List cached Cursive canvases across the fleet from the last pull (no network): node, id, revision, objects, update time, render path, Cursive's cached OCR preview and the text drawn on each canvas (bounded). query matches ids and canvas text.", Service::canvas_list);
    router.add_typed_tool_with_output_schema("ag_sync", "Run every media sync pathway at once (images and shared audio by default; kinds narrows) for selected/all enabled nodes, regenerating both local viewers. Requires confirmed=true. Per-pathway failures are reported without hiding the other pathway.", Service::sync);
    router.add_typed_tool_with_output_schema("ag_choices_list", "List pending agent elicitations (interactive_choice, async_choice and RPC dialogs) across the fleet from each node's AHP hosts' SessionState.inputNeeded: its pi-daemon (Durable sessions, ask_user), its pi-daemon bridge (TUI Pis) and Paratenic when it runs; each is independent. Read-only. all=true includes stale and non-chat entries (tool confirmations/auth) with reasons.", Service::choices);
    router.add_typed_tool_with_output_schema("ag_choices_answer", "Answer one pending elicitation through its AHP host (host = node, <node>-pi-daemon or <node>-pi-bridge) with chat/inputCompleted. Requires confirmed=true after operator approval. Pass revision from ag_choices_list to refuse a changed request. state=indeterminate means no authoritative echo arrived; re-list instead of retrying.", Service::answer);
    router.add_typed_tool_with_output_schema("ag_loops_list", "List the loops, schedules and goals (/loop, /after, /cron, /goal) live in each node's pi-daemon sessions, read from their agent-utils.loops documents over /chord. Read-only; unarchived and working sessions, including long-idle sessions; unreachable nodes are reported quietly.", Service::loops);
    router.add_typed_tool_with_output_schema("ag_loops_send", "Stop a loop, schedule or goal, or resume a paused goal, in one pi-daemon session: agent is HOST/SESSION and number the loop's number, both as ag_loops_list gives them; action is stop or resume. Sent as the session's own command (/loop stop, /after cancel, /cron stop, /goal stop, /goal resume), only where the session lists it. Requires confirmed=true after operator approval. The receipt carries what the session answered.", Service::loops_send);
    router.add_typed_tool_with_output_schema("ag_sessions", "Every live pi-daemon session across the fleet with its runtime settings: model and thinking level, context (tokens now, the model's window, where it compacts, the session's own /context limit), visual thoughts (on, off or auto, and its own style) and what it is to Cacophony (a visiting agent with its id and project, a managed agent, or deregistered). Also each node's models. All unarchived sessions, including long-idle ones. Large nodes return settings_pending and context_pending when details have not been checked. full=true requests an expensive exhaustive read. rule picks sessions: 'model:neon idle:>14d name:*(imported) -node:ms-mac' (terms model, name, node, project, profile, thinking, state, idle, context, or a plain word; - excludes, a comma gives alternatives), asking agents for a model or context only where the rest of the rule leaves it open; untold counts those it could not ask. stopped=true lists only the agents that stopped short: failed (its last run did, and why), cut (someone stopped it part-way) or asked (it ended on a question in words only), each with its last words; next says what it needs (continue, another model, or a reply), seen that the operator left it. Read over each node's pi-daemon /chord. Read-only.", Service::sessions);
    router.add_typed_tool_with_output_schema("ag_sessions_set", "Change pi-daemon sessions' runtime settings: model (provider/model, one the node lists), thinking (a level the model has), context (500k, 1.2m, off), compact=true (compact now), thoughts (on, off, auto), thoughts_style (text; empty for none), cacophony (register: as a Cacophony visiting agent, in the project its checkout's git remotes match; deregister: remove that registration, after which the session stays unregistered until registered again; managed agents are left alone). sessions are HOST/SESSION keys, HOST/TITLE or unique titles; all=true addresses every listed session of the selected nodes instead, and rule those it picks: list them with ag_sessions first and give their number as expect, or nothing changes. undo in the answer puts a model or thinking level back (ag_sessions_act action=undo). Requires confirmed=true after operator approval: it changes what agents on other machines run on and cost. Each part of the change has its own receipt per session; a command is sent only where the session lists it. A Cacophony agent's model changes in its runtime only: Cacophony's record keeps the old one.", Service::sessions_set);
    router.add_typed_tool_with_output_schema("ag_sessions_act", "Act on pi-daemon sessions: action=message sends text to their agents (when_busy=steer, the default, has a working agent read it at its next step; queue waits for its turn to end; text starting with a session's own command, such as /loop 10m check the inbox, a skill or a prompt template, runs it there; pi-daemon's built-in commands, unknown commands and ! shell commands are refused), stop ends the turn in progress, jobs stops their background jobs (/jobs kill all), continue tells agents that are not working to go on (all=true: every one that stopped short and only needs a push), leave marks them as fine to stay stopped, archive archives them, rename gives one session a title, undo puts back the last change of a model, thinking level or name, or what was archived (text: an earlier one, by its undo id). sessions are HOST/SESSION keys, HOST/TITLE or unique titles; all=true addresses every listed session of the selected nodes (not for archive or rename), rule those it picks (with expect, as ag_sessions_set). Requires confirmed=true after operator approval: it interrupts or instructs agents on other machines. One receipt per session.", Service::sessions_act);
    router.add_typed_tool_with_output_schema("ag_mail", "Every active pi-daemon A2A mailbox across the fleet: all unarchived sessions with held or settled mail, including idle agents. For each mailbox: working vs idle, pending held count, read/canceled/expired counts, oldest/newest pending wait time, distinct senders, and previews of held and recent messages showing delivery (now, soon, next-turn). Held soon has a scheduled wake only with wake_at_ms; otherwise it waits for another turn. Read over each node's pi-daemon /chord in bounded batches. Read-only.", Service::mail);
    router.add_typed_tool_with_output_schema("ag_mail_show", "Read the full untruncated text and metadata of one A2A mail message from a pi-daemon session's mailbox (session is HOST/SESSION, HOST/TITLE or unique title; task_id is the full id or unique prefix). Read-only.", Service::mail_show);
    router.add_typed_tool_with_output_schema("ag_mail_act", "Act on held pi-daemon A2A mail: action=wake starts a turn on sessions that hold unread mail so pi-daemon delivers every non-expired held message into that turn (optional task_id highlights one held message; optional note; all_idle=true wakes every idle mailbox with unread mail); action=cancel cancels one held message (sessions=[one], task_id=ID) or specific items ([{session, task_id}]) via /mail cancel without waking an idle agent; action=cancel_all cancels every held message in the named sessions without waking them. Requires confirmed=true after operator approval. One receipt per target.", Service::mail_act);
    router.add_typed_tool_with_output_schema("ag_switchboard", "The speech switchboard: every Pulse sink and microphone the fleet's settings name or agents use, and each unarchived pi-daemon session's routes: /tts and /narrate (on or off, which sink, and whether that is reported by the session, set in its saved settings, its live call's output, or assumed from the fleet's defaults) and its live /call, /stt or /ptt (microphone, phase). defaults lists each speech default and how many agents follow it, keep a copy of today's, or differ. Agents are listed in roster order (stable slots). Read over each node's pi-daemon /chord and, here, pactl. Read-only.", Service::switchboard);
    router.add_typed_tool_with_output_schema("ag_switchboard_send", "Send a speech command to agents on the switchboard: command is tts, narrate, call, stt or ptt, and args what follows it (off, on, sink=NAME, an alias such as bt, hangup, mute, unmute, talk, send). agents are HOST/SESSION keys, HOST/TITLE, unique titles or roster slots. exclusive=true first ends the other agents' voice input on source, so one agent listens at a time. Requires confirmed=true after operator approval: it changes what agents on other machines say and hear. Each receipt carries what the session answered.", Service::switchboard_send);
    router.add_typed_tool_with_output_schema("ag_switchboard_set", "Change how agents on the switchboard speak, without changing whether they do: tts {voice (a voice's name; none: the provider's own), speed (0.25–4), style (a style, auto, or none), prefix and suffix (said around each message; empty for none), choices (whether the agent's questions are spoken)} and narrate {phases (before, after, both), speed, style, prefix, suffix, reasoning_summaries}. Only what is given changes. follow (such as ['tts priority']) instead brings agents back to the fleet's default, those named or all that keep their own, with expect their number (copies plus differ in ag_switchboard's defaults). agents are HOST/SESSION keys, HOST/TITLE, unique titles or roster slots. Each is the session's own /tts or /narrate command, sent only where the session lists it; a silent session is silent again after (/tts off), and a session whose state is only assumed is asked first (/tts status). Requires confirmed=true after operator approval: it changes how agents on other machines sound. Each receipt carries what the session answered.", Service::switchboard_set);
    router.add_typed_tool_with_output_schema("ag_doctor", "Read-only fleet health: SSH/ag reachability, pi-daemon and bridge catalogues and /readyz, optional Paratenic catalogue and /status, speech feed recency and mute policy, gallery cache freshness. Bounded per node; failures are per check.", Service::doctor);
    router.add_typed_tool(
        "ag_hosts_list",
        "List configured nodes and effective paths; no network I/O.",
        |s: &Service, input: Selection| s.hosts(&input),
    );
    router.add_typed_tool(
        "config_status",
        "Report configuration path and validity.",
        |s: &Service, input: configurable_cli::ConfigPathInput| {
            config::manager()
                .status(input.path.as_deref().or(s.config_path.as_deref()))
                .map_err(|e| Error::Config(e.to_string()))
        },
    );
    router.add_typed_tool(
        "config_validate",
        "Validate configuration without modifying it.",
        |s: &Service, input: configurable_cli::ConfigPathInput| {
            let path = input.path.as_deref().or(s.config_path.as_deref());
            config::load(path)?;
            config::manager()
                .status(path)
                .map_err(|e| Error::Config(e.to_string()))
        },
    );
    router.add_typed_tool(
        "config_schema",
        "Return the canonical configuration schema.",
        |_: &Service, _: configurable_cli::ConfigPathInput| -> Result<serde_json::Value> {
            Ok(serde_json::from_str(
                &config::manager()
                    .schema_json()
                    .map_err(|e| Error::Config(e.to_string()))?,
            )?)
        },
    );
    router.add_typed_tool(
        "config_init",
        "Create a private default config. Requires confirmed=true. Preserves managed symlinks.",
        |s: &Service, input: configurable_cli::ConfigInitInput| -> Result<serde_json::Value> {
            if !input.confirmed {
                return Err(Error::Invalid("config_init requires confirmed=true".into()));
            }
            let manager = config::manager();
            let path = manager.resolve_path(input.path.as_deref().or(s.config_path.as_deref()));
            manager
                .init(&path, input.force)
                .map_err(|e| Error::Config(e.to_string()))?;
            Ok(serde_json::json!({"path":path,"initialized":true}))
        },
    );
    router
}
pub fn server() -> McpServer<Service> {
    McpServer::new(
        StdioServerConfig {
            server_name: "ag".into(),
            server_version: env!("CARGO_PKG_VERSION").into(),
        },
        router(),
    )
    .with_max_frame_bytes(MAX_RECORD_BYTES)
}
