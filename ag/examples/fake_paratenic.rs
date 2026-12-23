//! Visual-QA harness: run N fake Paratenic hosts with demo agents.
//! `cargo run --example fake_paratenic -- 3` prints one JSON line of URLs.
//! A line `rename SESSION TITLE` on stdin renames a `--switchboard` session in
//! its catalogue, as `/name` does.
//! The `--switchboard` nodes' sessions also have models, thinking levels,
//! context use, visual thoughts and loops, for the dash's Sessions tab.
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
    // What each session runs on, and how much it holds: `(model, thinking,
    // tokens, where it compacts)` by session id.
    let runs: &[(&str, &str, &str, u64, u64)] = &[
        ("chord-h1", "claude-fable-5.2", "xhigh", 412_300, 500_000),
        ("chord-h2", "claude-opus-5.5", "high", 96_400, 500_000),
        ("chord-h3", "gpt-6-luna", "medium", 31_800, 240_000),
        ("vega-ctrl", "claude-opus-5.5", "high", 188_000, 500_000),
        ("chord-d1", "claude-fable-5.2", "xhigh", 268_900, 500_000),
        ("chord-d2", "claude-opus-5.5", "xhigh", 281_500, 300_000),
        ("chord-d3", "gpt-6.1-terra", "low", 12_200, 360_000),
        ("chord-d4", "claude-opus-5.5", "max", 344_700, 500_000),
        ("chord-d5", "gpt-6.1-terra", "high", 152_000, 360_000),
        ("chord-d6", "claude-fable-5.2", "xhigh", 77_300, 500_000),
        ("chord-d7", "gpt-6-luna", "off", 4_100, 240_000),
        ("lyra-health-0", "gpt-6.1-terra", "medium", 60_500, 360_000),
        ("chord-m1", "claude-fable-5.2", "xhigh", 455_000, 500_000),
        ("chord-m2", "claude-opus-5.5", "high", 0, 500_000),
        ("chord-m3", "gpt-6-luna", "medium", 143_600, 240_000),
    ];
    let row = |id: &str, title: &str, profile: &str, age_s: u64, working: bool| {
        let run = runs.iter().find(|run| run.0 == id);
        // A Cacophony agent's checkout names its project.
        let cwd = match profile {
            "cacophony" => format!("/home/u/.cacophony/agents/fleet/{id}/checkout"),
            _ => format!("/work/{title}"),
        };
        json!({"id": id, "name": null, "title": title, "profile": profile, "cwd": cwd,
               "activeAt": now - age_s * 1000, "liveWork": working, "isArchived": false,
               "model": run.map(|run| format!("github-copilot/{}", run.1)),
               "thinkingLevel": run.map(|run| run.2)})
    };
    let models = || {
        let model = |id: &str, name: &str, levels: &[&str], window: u64| json!({"provider": "github-copilot", "modelId": id, "name": name, "thinkingLevels": levels, "contextWindow": window});
        vec![
            model(
                "claude-fable-5.2",
                "Claude Fable 5.2",
                &["off", "low", "medium", "high", "xhigh"],
                1_000_000,
            ),
            model(
                "claude-opus-5.5",
                "Claude Opus 5.5",
                &["off", "low", "medium", "high", "xhigh", "max"],
                1_000_000,
            ),
            model(
                "gpt-6.1-terra",
                "GPT-6.1 Terra",
                &["off", "minimal", "low", "medium", "high", "xhigh"],
                400_000,
            ),
            model(
                "gpt-6-luna",
                "GPT-6 Luna",
                &["off", "low", "medium", "high"],
                272_000,
            ),
        ]
    };
    let usage = |ids: &[&str]| -> Vec<(String, serde_json::Value)> {
        runs.iter()
            .filter(|run| ids.contains(&run.0))
            .map(|&(id, model, _, tokens, compact_at)| {
                let window = if model.starts_with("claude") { 1_000_000 } else if model.ends_with("terra") { 400_000 } else { 272_000 };
                let context = match tokens {
                    0 => json!({"state": "compacted"}),
                    tokens => json!({"state": "measured", "tokens": tokens, "contextWindow": window}),
                };
                (id.to_owned(), json!({"context": context, "compaction": {"compactAt": compact_at, "backgroundAt": compact_at * 4 / 5}}))
            })
            .collect()
    };
    let thoughts = |id: &str, choice: &str, style: Option<&str>| {
        (
            format!("{id} visual-thoughts"),
            json!({"values": {"settings": {"choice": choice, "epoch": 1, "overrides": style.map(|s| json!({"style": s})).unwrap_or(json!({}))}}}),
        )
    };
    let saved = |tts: bool, sink: Option<&str>, narrate: bool| {
        json!({"version": 1,
               "tts": {"enabled": tts, "speech": sink.map(|s| json!({"sink": s})).unwrap_or(json!({})), "routing": {"focus": false, "solo": false}},
               "narrate": {"enabled": narrate}})
    };
    // A session that chose how it sounds: its own voice and the like.
    let voiced = |mut settings: serde_json::Value,
                  voice: &str,
                  tts: serde_json::Value,
                  narrate: serde_json::Value| {
        settings["tts"]["speech"]["voice"] = json!(voice);
        for (part, own) in [("tts", tts), ("narrate", narrate)] {
            for (key, value) in own.as_object().into_iter().flatten() {
                settings[part][key.as_str()] = value.clone();
            }
        }
        settings
    };
    // What a session is to Cacophony: a visitor it registered as, or one the
    // operator deregistered. (The `cacophony` profile's are managed agents.)
    let visitor = |id: &str, agent: &str, project: &str| {
        (
            format!("{id} cacophony"),
            json!({"values": {"identity": {"agentId": format!("visiting-{agent}"), "project": project, "sessionId": id, "ahpHost": "pi-daemon", "registeredAt": now - 86_400_000, "guidance": ""}}}),
        )
    };
    let left = |id: &str| {
        (
            format!("{id} cacophony"),
            json!({"values": {"deregistered": {"at": now - 3_600_000}}}),
        )
    };
    let failed = |mut row: serde_json::Value| {
        row["failed"] = json!(true);
        row
    };
    // The last turn of those that are idle: `(stop reason, words, error)`.
    let turn = |id: &str, stop: &str, words: &str, error: &str| {
        let mut reply = json!({"role": "assistant", "stopReason": stop, "content": [{"type": "text", "text": words}]});
        if !error.is_empty() {
            reply["errorMessage"] = json!(error);
        }
        (
            id.to_owned(),
            json!({"running": false, "entries": [
                {"id": 1, "kind": "pi.user", "model": [{"role": "user", "content": "Go on"}]},
                {"id": 2, "kind": "pi.assistant", "model": [reply]},
            ]}),
        )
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
                speech: vec![(
                    "chord-h1".into(),
                    voiced(
                        saved(true, None, true),
                        "en-GB-SoniaNeural",
                        json!({}),
                        json!({"phases": "both"}),
                    ),
                )],
                models: models(),
                usage: usage(&["chord-h1", "chord-h2", "chord-h3", "vega-ctrl"]),
                history: vec![
                    turn(
                        "chord-h2",
                        "stop",
                        "The plan is merged and every step has an owner.",
                        "",
                    ),
                    turn(
                        "chord-h3",
                        "stop",
                        "Both layouts work.\n\n- Which **one** do you prefer for the phone?",
                        "",
                    ),
                ],
                states: vec![
                    thoughts("chord-h1", "on", Some("ink and wash on warm paper")),
                    thoughts("chord-h3", "off", None),
                    visitor("chord-h1", "7c1e52d09ab4", "gallery"),
                    visitor("chord-h2", "03fa91b6c2de", "planning"),
                ],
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
                mail_docs: vec![
                    (
                        "chord-h2".into(),
                        json!({"next": 4, "tasks": {
                            "a94f1c02-7e3b-4c11": {
                                "id": "a94f1c02-7e3b-4c11", "n": 3, "messageId": "msg-p1", "contextId": "ctx-rel",
                                "at": now - 4_200_000, "updatedAt": now - 4_200_000, "deliver": "next-turn",
                                "from": {"name": "vega-ctrl on vega", "url": "http://vega:7463/a2a/vega-ctrl", "session": "vega-ctrl"},
                                "text": "Release gate blocked on the migration checklist (no wake): the canary checksum differed from the staging manifest on two shards.\n\nPlease verify the pinned archive hash before the 18:00 UTC freeze window opens, and reply with the corrected digest so the controller can unblock the rollout.\n\nChecks already confirmed green:\n- Linux x86_64 reproducible build matches sha256 91c4e0\n- Mobile asset bundle signature verified\n- Docs link audit passed with zero broken anchors\n\nOnly the shard-2 delta table needs your sign-off before promotion."
                            },
                            "7b31e804-2d1a-49c2": {
                                "id": "7b31e804-2d1a-49c2", "n": 2, "messageId": "msg-p2", "contextId": "ctx-rel",
                                "at": now - 9_600_000, "updatedAt": now - 9_600_000, "deliver": "soon",
                                "expiresAt": now + 14_400_000,
                                "from": {"name": "reviewer on lyra", "url": "http://lyra:7463/a2a/chord-d4"},
                                "referenceTaskIds": ["5d08c219-9a40-41e7"],
                                "text": "Review pass complete on PR #118: two minor naming nits left inline, ready to squash once the shard-2 check lands."
                            },
                            "5d08c219-9a40-41e7": {
                                "id": "5d08c219-9a40-41e7", "n": 1, "messageId": "msg-p0", "contextId": "ctx-rel",
                                "at": now - 21_600_000, "updatedAt": now - 21_500_000, "deliver": "now",
                                "submission": 14,
                                "from": {"name": "vega-ctrl on vega"},
                                "text": "Please cut the release candidate branch and notify reviewer once green."
                            },
                        }}),
                    ),
                    (
                        "chord-h1".into(),
                        json!({"next": 3, "tasks": {
                            "c4128b90-1f8e-4a09": {
                                "id": "c4128b90-1f8e-4a09", "n": 2, "messageId": "msg-g1", "contextId": "ctx-gal",
                                "at": now - 900_000, "updatedAt": now - 880_000, "deliver": "now",
                                "submission": 22,
                                "from": {"name": "renderer on lyra"},
                                "text": "Uploaded 6 refreshed renders to the gallery archive — ready for index regeneration."
                            },
                            "e083a471-6b2c-4f10": {
                                "id": "e083a471-6b2c-4f10", "n": 1, "messageId": "msg-g0", "contextId": "ctx-gal",
                                "at": now - 7_200_000, "updatedAt": now - 7_100_000, "deliver": "next-turn",
                                "submission": 19,
                                "from": {"name": "notes on vega"},
                                "text": "FYI: renamed two showcase captions in docs/assets."
                            },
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
                    failed(row("chord-d3", "transcriber", "personal", 60, false)),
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
                history: vec![
                    turn(
                        "chord-d3",
                        "error",
                        "The tests pass. I'll open the pull request.",
                        "Credential store modify failed: Lock file is already being held",
                    ),
                    turn(
                        "chord-d5",
                        "aborted",
                        "Halfway through the rename: 14 of 31 files are done.",
                        "",
                    ),
                    turn(
                        "chord-d6",
                        "stop",
                        "Merged. Shall I remove the 97 leftover test galleries?",
                        "",
                    ),
                ],
                models: models(),
                usage: usage(&[
                    "chord-d1",
                    "chord-d2",
                    "chord-d3",
                    "chord-d4",
                    "chord-d5",
                    "chord-d6",
                    "chord-d7",
                    "lyra-health-0",
                ]),
                states: vec![
                    thoughts("chord-d1", "on", None),
                    thoughts("chord-d5", "on", Some("blueprint lines")),
                    (
                        "chord-d2 context-limit".into(),
                        json!({"values": {"limit": 300_000}}),
                    ),
                    visitor("chord-d1", "b81d0e44a9c3", "render"),
                    visitor("chord-d2", "5e2a7f10c6b8", "web"),
                    left("chord-d3"),
                    visitor("chord-d4", "d94c3a8e17f2", "review"),
                    visitor("chord-d6", "1f6b0c9d3e75", "web"),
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
                mail_docs: vec![
                    (
                        "chord-d4".into(),
                        json!({"next": 5, "tasks": {
                            "f192d04e-3a7c-4b88": {
                                "id": "f192d04e-3a7c-4b88", "n": 4, "messageId": "msg-r4", "contextId": "ctx-r",
                                "at": now - 5_000, "updatedAt": now - 5_000, "deliver": "soon", "wakeAt": now + 55_000,
                                "from": {"name": "web-client on lyra", "session": "chord-d2"},
                                "text": "Schema changed in /api/mail (added idle_pending): please review the client parser diff before tonight's cut."
                            },
                            "8e4a6b11-0f5d-4d29": {
                                "id": "8e4a6b11-0f5d-4d29", "n": 3, "messageId": "msg-r3", "contextId": "ctx-r",
                                "at": now - 14_400_000, "updatedAt": now - 14_400_000, "deliver": "next-turn",
                                "from": {"name": "lyra-health-0 on lyra", "session": "lyra-health-0"},
                                "text": "Broadcast notice: disk headroom on lyra crossed 82%; nightly pruning scheduled for 02:00 UTC."
                            },
                            "3b71c920-9e2a-4c61": {
                                "id": "3b71c920-9e2a-4c61", "n": 2, "messageId": "msg-r2", "contextId": "ctx-r",
                                "at": now - 28_800_000, "updatedAt": now - 20_000_000, "deliver": "next-turn",
                                "ended": "canceled",
                                "from": {"name": "scheduler on juno"},
                                "text": "Superseded queue notice."
                            },
                            "6d20f48a-5c11-4e73": {
                                "id": "6d20f48a-5c11-4e73", "n": 1, "messageId": "msg-r1", "contextId": "ctx-r",
                                "at": now - 43_200_000, "updatedAt": now - 30_000_000, "deliver": "next-turn",
                                "expiresAt": now - 3_600_000,
                                "from": {"name": "cache on juno"},
                                "text": "Ephemeral warm-cache probe window."
                            },
                        }}),
                    ),
                    (
                        "chord-d6".into(),
                        json!({"next": 2, "tasks": {
                            "4c89b315-8d2f-4a17": {
                                "id": "4c89b315-8d2f-4a17", "n": 1, "messageId": "msg-t1", "contextId": "ctx-t",
                                "at": now - 18_000_000, "updatedAt": now - 18_000_000, "deliver": "soon", "wakeAt": now - 17_940_000,
                                "from": {"name": "ideas on juno"},
                                "text": "TUI parity check requested: compact badge layout at 80 columns after adding the Mail view."
                            },
                        }}),
                    ),
                ],
                ..Default::default()
            },
        ),
        (
            "juno",
            fake_ahp::Fake {
                chord_sessions: vec![
                    row("chord-m1", "ideas", "personal", 8, true),
                    failed(row("chord-m2", "cache", "personal", 200, false)),
                    row("chord-m3", "scheduler", "personal", 30 * 86400, false),
                ],
                speech: vec![(
                    "chord-m1".into(),
                    voiced(
                        saved(true, Some("vsink_focus"), true),
                        "en-US-AvaNeural",
                        json!({"prefix": "Ideas: ", "choices": false}),
                        json!({}),
                    ),
                )],
                models: models(),
                usage: usage(&["chord-m1", "chord-m2", "chord-m3"]),
                history: vec![turn(
                    "chord-m2",
                    "error",
                    "",
                    "Provider is not configured: openrouter",
                )],
                states: vec![
                    visitor("chord-m1", "a40e8d5b29c1", "notes"),
                    visitor("chord-m3", "62c9f1e0b7a4", "scheduler"),
                ],
                // A goal that ran out of nudges waits to be resumed.
                loops_docs: vec![(
                    "chord-m3".into(),
                    json!({"last": 1, "loops": {
                        "1": {"taskId": "1", "kind": "goal", "prompt": "the scheduler's queue drains within a minute under the replayed load", "nudges": 20, "maxNudges": 20, "startedAt": now - 7_200_000, "paused": "its nudge limit"},
                    }}),
                )],
                mail_docs: vec![(
                    "chord-m2".into(),
                    json!({"next": 4, "tasks": {
                        "9b5e107c-4f8a-4d21": {
                            "id": "9b5e107c-4f8a-4d21", "n": 3, "messageId": "msg-c3", "contextId": "ctx-c",
                            "at": now - 600_000, "updatedAt": now - 600_000, "deliver": "next-turn",
                            "from": {"name": "vega-ctrl on vega"},
                            "text": "Urgent: mirror sync stalled on juno after the key rotation — re-seed the index cache and confirm parity."
                        },
                        "2a67d419-1c3e-4b05": {
                            "id": "2a67d419-1c3e-4b05", "n": 2, "messageId": "msg-c2", "contextId": "ctx-c",
                            "at": now - 3_600_000, "updatedAt": now - 3_600_000, "deliver": "next-turn",
                            "from": {"name": "scheduler on juno", "session": "chord-m3"},
                            "text": "Queue replay waiting for fresh warm-cache snapshot from juno/cache."
                        },
                        "1f40e93b-7a12-4c90": {
                            "id": "1f40e93b-7a12-4c90", "n": 1, "messageId": "msg-c1", "contextId": "ctx-c",
                            "at": now - 10_800_000, "updatedAt": now - 10_800_000, "deliver": "next-turn",
                            "from": {"name": "notes on vega"},
                            "text": "Weekly inventory snapshot archived."
                        },
                    }}),
                )],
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
