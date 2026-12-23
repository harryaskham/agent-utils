//! What a change made in Sessions was before: enough to put back a model and
//! thinking level, a name, or an archived session. Kept in ag's own state
//! (`sessions-undo.json`), the last [`KEEP`] for a week, so the dash's Undo
//! and `ag sessions undo` reach the same ones.
use crate::{Error, Result, doctor::now_ms};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

const KEEP: usize = 20;
const KEEP_MS: u64 = 7 * 86_400_000;

/// One session as it was, and as the change left it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Was {
    pub key: String,
    pub profile: String,
    /// A model or thinking level changed: both as they were.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run: Option<Run>,
    /// Its title, and what it was renamed to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<(String, String)>,
    pub archived: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Run {
    pub model: Option<String>,
    pub thinking: Option<String>,
    /// What the change asked for: put back only while it is still so.
    pub to_model: Option<String>,
    pub to_thinking: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Change {
    pub id: String,
    pub at_ms: u64,
    /// What was done, as its receipts say it.
    pub what: String,
    pub sessions: Vec<Was>,
}

fn path() -> PathBuf {
    crate::paratenic::state_root().join("sessions-undo.json")
}

fn read(path: &Path) -> Vec<Change> {
    let mut all: Vec<Change> = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    all.retain(|change| now_ms().saturating_sub(change.at_ms) < KEEP_MS);
    all
}

fn write(path: &Path, all: &[Change]) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let failed = |e: std::io::Error| Error::Transport(format!("{}: {e}", path.display()));
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(failed)?;
    }
    let part = path.with_extension(format!("{}.part", std::process::id()));
    std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&part)
        .and_then(|mut file| file.write_all(&serde_json::to_vec(all)?))
        .and_then(|()| std::fs::rename(&part, path))
        .map_err(failed)
}

/// Keep a change; its id, or none where nothing can be put back.
pub fn keep(what: String, sessions: Vec<Was>) -> Option<String> {
    keep_in(&path(), what, sessions)
}
fn keep_in(path: &Path, what: String, sessions: Vec<Was>) -> Option<String> {
    if sessions.is_empty() {
        return None;
    }
    let id = uuid::Uuid::new_v4().simple().to_string()[..12].to_owned();
    let mut all = read(path);
    all.push(Change {
        id: id.clone(),
        at_ms: now_ms(),
        what,
        sessions,
    });
    let from = all.len().saturating_sub(KEEP);
    match write(path, &all[from..]) {
        Ok(()) => Some(id),
        Err(error) => {
            eprintln!("ag: this change cannot be undone: {error}");
            None
        }
    }
}

/// The change by this id, or the last one; it is not kept any longer.
pub fn take(id: Option<&str>) -> Result<Change> {
    take_from(&path(), id)
}
fn take_from(path: &Path, id: Option<&str>) -> Result<Change> {
    let mut all = read(path);
    let at = match id {
        Some(id) => all.iter().position(|change| change.id == id),
        None => all.len().checked_sub(1),
    }
    .ok_or_else(|| Error::Invalid("there is no such change to undo".into()))?;
    let change = all.remove(at);
    write(path, &all)?;
    Ok(change)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_changes_are_kept_and_each_is_undone_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ag/undo.json");
        let was = |key: &str| Was {
            key: key.into(),
            archived: true,
            ..Was::default()
        };
        assert_eq!(keep_in(&path, "archive".into(), vec![]), None);
        let first = keep_in(&path, "archive".into(), vec![was("a/1")]).unwrap();
        for i in 0..KEEP - 1 {
            keep_in(&path, "archive".into(), vec![was(&format!("a/{i}"))]).unwrap();
        }
        assert_eq!(
            take_from(&path, Some(&first)).unwrap().sessions,
            [was("a/1")]
        );
        assert!(take_from(&path, Some(&first)).is_err());
        let last = take_from(&path, None).unwrap();
        assert_eq!(last.sessions, [was(&format!("a/{}", KEEP - 2))]);
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        // One too old is gone.
        let mut all = read(&path);
        all.iter_mut().for_each(|c| c.at_ms = 1);
        write(&path, &all).unwrap();
        assert!(take_from(&path, None).is_err());
    }
}
