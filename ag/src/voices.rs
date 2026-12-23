//! The voice a session speaks in where nobody chose one for it: agent-utils
//! gives each session one of a pool by its id, so agents sound apart.
use sha2::{Digest, Sha256};

/// The pool where Pi's settings name none (`agentUtils.tts.voices`):
/// `DEFAULT_SESSION_VOICES` in extensions/lib/tts-identity.js, in its order
/// (test/ag-voices.test.js keeps the two the same).
pub const SESSION_VOICES: [&str; 41] = [
    "de-DE-Klaus:MAI-Voice-2.1-Flash",
    "de-DE-Mia:MAI-Voice-2.1-Flash",
    "en-AU-Isla:MAI-Voice-2.1-Flash",
    "en-US-Ethan:MAI-Voice-2.1-Flash",
    "en-US-Grant:MAI-Voice-2.1-Flash",
    "en-US-Harper:MAI-Voice-2.1-Flash",
    "en-US-Iris:MAI-Voice-2.1-Flash",
    "en-US-Jasper:MAI-Voice-2.1-Flash",
    "en-US-Olivia:MAI-Voice-2.1-Flash",
    "es-MX-Alejo:MAI-Voice-2.1-Flash",
    "es-MX-Valeria:MAI-Voice-2.1-Flash",
    "fr-FR-Marc:MAI-Voice-2.1-Flash",
    "fr-FR-Soleil:MAI-Voice-2.1-Flash",
    "hi-IN-Arjun:MAI-Voice-2.1-Flash",
    "hi-IN-Dhruv:MAI-Voice-2.1-Flash",
    "hi-IN-Kavya:MAI-Voice-2.1-Flash",
    "hi-IN-Priya:MAI-Voice-2.1-Flash",
    "hu-HU-Bence:MAI-Voice-2.1-Flash",
    "hu-HU-Levente:MAI-Voice-2.1-Flash",
    "hu-HU-Lilla:MAI-Voice-2.1-Flash",
    "it-IT-Luca:MAI-Voice-2.1-Flash",
    "it-IT-Rosa:MAI-Voice-2.1-Flash",
    "ko-KR-Haena:MAI-Voice-2.1-Flash",
    "ko-KR-Junho:MAI-Voice-2.1-Flash",
    "nl-NL-Fleur:MAI-Voice-2.1-Flash",
    "nl-NL-Sander:MAI-Voice-2.1-Flash",
    "pt-BR-Caio:MAI-Voice-2.1-Flash",
    "pt-BR-Luana:MAI-Voice-2.1-Flash",
    "pt-BR-Pedro:MAI-Voice-2.1-Flash",
    "pt-BR-Rafael:MAI-Voice-2.1-Flash",
    "pt-PT-Rui:MAI-Voice-2.1-Flash",
    "ro-RO-Andrei:MAI-Voice-2.1-Flash",
    "ro-RO-Elena:MAI-Voice-2.1-Flash",
    "ro-RO-Radu:MAI-Voice-2.1-Flash",
    "ru-RU-Masha:MAI-Voice-2.1-Flash",
    "th-TH-Krit:MAI-Voice-2.1-Flash",
    "th-TH-Nattapong:MAI-Voice-2.1-Flash",
    "tr-TR-Elif:MAI-Voice-2.1-Flash",
    "zh-CN-Bo:MAI-Voice-2.1-Flash",
    "zh-CN-Mei:MAI-Voice-2.1-Flash",
    "zh-CN-Wei:MAI-Voice-2.1-Flash",
];

/// The voice `session` takes from a pool: `resolveSessionSpeechAssignment`.
pub fn of_session(session: &str, pool: &[String]) -> Option<String> {
    let digest = Sha256::digest(format!("{session}\0voice"));
    let first = u64::from_be_bytes(digest[..8].try_into().expect("eight bytes"));
    let at = (first as f64 / u64::MAX as f64 * pool.len() as f64).floor() as usize;
    pool.get(at.min(pool.len().saturating_sub(1))).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sessions_voice_is_the_one_agent_utils_gives_it() {
        // From resolveSessionSpeechAssignment.
        let pool = SESSION_VOICES.map(str::to_owned);
        for (session, voice) in [
            ("chord-1", "hu-HU-Levente:MAI-Voice-2.1-Flash"),
            (
                "chord-869f8fd8d2dfcca8aa346f318dd1e73f",
                "de-DE-Mia:MAI-Voice-2.1-Flash",
            ),
            ("s000", "zh-CN-Bo:MAI-Voice-2.1-Flash"),
            ("planner", "pt-BR-Caio:MAI-Voice-2.1-Flash"),
        ] {
            assert_eq!(
                of_session(session, &pool).as_deref(),
                Some(voice),
                "{session}"
            );
        }
        assert_eq!(of_session("x", &[]), None);
    }
}
