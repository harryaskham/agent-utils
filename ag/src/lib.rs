#![forbid(unsafe_code)]

pub mod answers;
pub mod audio_play;
pub mod board;
pub mod canvas;
pub mod choices_tui;
pub mod chord;
pub mod config;
pub mod dash;
pub mod dash_tts;
pub mod defaults;
pub mod doctor;
pub mod error;
pub mod gallery;
pub mod http;
pub mod keys;
pub mod loops;
pub mod mail;
pub mod model;
pub mod paratenic;
pub mod rule;
pub mod service;
pub mod sessions;
pub mod speech;
pub mod stopped;
pub mod store;
pub mod switchboard;
pub mod thumbs;
pub mod transport;
pub mod ui;
pub mod undo;
pub mod voices;
pub use error::{Error, Result};

pub fn terminal_text(value: &str) -> String {
    value
        .chars()
        .flat_map(|c| {
            if c.is_control() {
                c.escape_default().collect::<Vec<_>>()
            } else {
                vec![c]
            }
        })
        .collect()
}
