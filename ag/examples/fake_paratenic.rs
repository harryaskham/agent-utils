//! Visual-QA harness: run N fake Paratenic hosts with demo agents.
//! `cargo run --example fake_paratenic -- 3` prints one JSON line of URLs.
//! A line `rename SESSION TITLE` on stdin renames a `--switchboard` session in
//! its catalogue, as `/name` does.
#[path = "../tests/support/fake_ahp.rs"]
mod fake_ahp;

type State = std::sync::Arc<std::sync::Mutex<fake_ahp::Fake>>;

/// Demo nodes for the switchboard: `[{name, url}]`, and each node's state.
fn switchboard_nodes() -> (Vec<serde_json::Value>, Vec<State>) {
    use serde_json::json;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let row = |id: &str, title: &str, profile: &str, age_s: u64, working: bool| {
        json!({"id": id, "name": null, "title": title, "profile": profile, "cwd": format!("/work/{title}"),
               "activeAt": now - age_s * 1000, "liveWork": working, "isArchived": false})
    };
    let saved = |tts: bool, sink: Option<&str>, narrate: bool| {
        json!({"version": 1,
               "tts": {"enabled": tts, "speech": sink.map(|s| json!({"sink": s})).unwrap_or(json!({})), "routing": {"focus": false, "solo": false}},
               "narrate": {"enabled": narrate}})
    };
    let nodes: Vec<(&str, fake_ahp::Fake)> = vec![
        (
            "vega",
            fake_ahp::Fake {
                chord_sessions: vec![
                    row("chord-h1", "gallery", "personal", 5, true),
                    row("chord-h2", "planner", "personal", 40, false),
                    row("chord-h3", "notes", "personal", 300, false),
                    row("vega-ctrl", "vega-ctrl", "cacophony", 90, true),
                ],
                speech: vec![("chord-h1".into(), saved(true, None, true))],
                // One node's Durable session asks; the others' question is answered.
                answered: vec!["12".into()],
                loops_docs: vec![
                    (
                        "chord-h1".into(),
                        json!({"last": 2, "loops": {
                            "1": {"taskId": "1", "prompt": "Check the gallery sync and say what changed since the last look.", "intervalSecs": 600, "startedAt": now - 250_000, "deliverAs": "followUp"},
                            "2": {"taskId": "2", "kind": "goal", "prompt": "every viewer passes its browser checks at phone and desktop sizes", "nudges": 3, "maxNudges": 50, "startedAt": now - 900_000},
                        }}),
                    ),
                    (
                        "vega-ctrl".into(),
                        json!({"last": 1, "loops": {
                            "1": {"taskId": "1", "prompt": "Controller sweep: read the board, hand out what is ready, and report anything stuck for more than an hour.", "intervalSecs": 1800, "startedAt": now - 1_200_000, "deliverAs": "steer"},
                        }}),
                    ),
                ],
                ..Default::default()
            },
        ),
        (
            "lyra",
            fake_ahp::Fake {
                chord_sessions: vec![
                    row("chord-d1", "renderer", "personal", 2, true),
                    row("chord-d2", "web-client", "personal", 20, true),
                    row("chord-d3", "transcriber", "personal", 60, false),
                    row("chord-d4", "reviewer", "personal", 120, false),
                    row("chord-d5", "synth", "personal", 400, false),
                    row("chord-d6", "tui-client", "personal", 700, false),
                    row("chord-d7", "usage", "personal", 900, false),
                    row("lyra-health-0", "lyra-health-0", "cacophony", 30, true),
                ],
                speech: vec![
                    ("chord-d2".into(), saved(false, None, true)),
                    ("lyra-health-0".into(), saved(false, None, false)),
                ],
                answered: vec!["12".into()],
                loops_docs: vec![
                    (
                        "chord-d1".into(),
                        json!({"last": 3, "loops": {
                            "1": {"taskId": "1", "prompt": "Render the nightly preview set and share the three that changed most.", "intervalSecs": 10_800, "startedAt": now - 4_000_000, "deliverAs": "followUp"},
                            "2": {"taskId": "2", "kind": "cron", "prompt": "Morning summary of what shipped overnight.", "cron": {"expression": "0 9 * * 1-5", "timeZone": "Europe/London"}, "nextAt": now + 50_000_000},
                            "3": {"taskId": "3", "kind": "after", "prompt": "Re-run the slow suite once the cache is warm.", "nextAt": now + 1_500_000},
                        }}),
                    ),
                    (
                        "chord-d4".into(),
                        json!({"last": 1, "loops": {
                            "1": {"taskId": "1", "prompt": "Review queue: take the oldest open change, read it fully, and leave findings.", "intervalSecs": 540, "startedAt": now - 100_000, "deliverAs": "followUp"},
                        }}),
                    ),
                ],
                voice: vec![(
                    "chord-d3".into(),
                    json!({"settings": {}, "seq": 2, "call": {
                        "number": 1, "kind": "call", "mode": "vad", "startedAt": now - 240_000, "phase": "listening",
                        "talking": false, "muted": false, "sent": 3, "end": null, "label": "transcriber",
                        "input": {"device": "source.bt"},
                        "overlay": {"alias": "bt", "voice": {}, "output": {"sink": "vsink_call", "tts": true}}}}),
                )],
                ..Default::default()
            },
        ),
        (
            "juno",
            fake_ahp::Fake {
                chord_sessions: vec![
                    row("chord-m1", "ideas", "personal", 8, true),
                    row("chord-m2", "cache", "personal", 200, false),
                    row("chord-m3", "scheduler", "personal", 1500, false),
                ],
                speech: vec![("chord-m1".into(), saved(true, Some("vsink_focus"), true))],
                ..Default::default()
            },
        ),
    ];
    nodes
        .into_iter()
        .map(|(name, fake)| {
            let (address, state) = fake_ahp::fake_host_with(fake_ahp::Fake {
                pi_daemon: true,
                bridge: Some(false),
                ..fake
            });
            (
                json!({"name": name, "url": format!("ws://{address}")}),
                state,
            )
        })
        .unzip()
}

fn main() {
    let count: usize = std::env::args()
        .nth(1)
        .and_then(|n| n.parse().ok())
        .unwrap_or(1);
    let urls: Vec<String> = (0..count)
        .map(|i| {
            let (address, _) = fake_ahp::fake_host_with(fake_ahp::Fake {
                demo: i == 0,
                ..Default::default()
            });
            format!("ws://{address}/ahp")
        })
        .collect();
    // `--pi-daemon`: also a pi-daemon host (an ask_user question and a TUI Pi).
    let pi_daemon = std::env::args().any(|a| a == "--pi-daemon").then(|| {
        let (address, _) = fake_ahp::fake_host_with(fake_ahp::Fake {
            pi_daemon: true,
            ..Default::default()
        });
        format!("ws://{address}")
    });
    // `--switchboard`: three pi-daemons with speaking and listening sessions
    // (`/chord`: saved /tts and /narrate settings, a live call), for the
    // dash's Switchboard tab. Their speech commands change what they report.
    let (switchboard, states) = if std::env::args().any(|a| a == "--switchboard") {
        switchboard_nodes()
    } else {
        (vec![], vec![])
    };
    println!(
        "{}",
        serde_json::json!({"urls": urls, "pi_daemon": pi_daemon, "switchboard": switchboard, "token": fake_ahp::TOKEN})
    );
    for line in std::io::stdin().lines().map_while(Result::ok) {
        let mut words = line.splitn(3, ' ');
        let (Some("rename"), Some(session), Some(title)) =
            (words.next(), words.next(), words.next())
        else {
            continue;
        };
        for state in &states {
            for row in &mut state.lock().unwrap().chord_sessions {
                if row["id"] == session {
                    row["title"] = title.trim().into();
                }
            }
        }
    }
    loop {
        std::thread::park();
    }
}
