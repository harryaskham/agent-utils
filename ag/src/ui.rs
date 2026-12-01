//! The shared look of ag's pages. One stylesheet (tokens, type, controls),
//! one script (icons, theme, the frame bridge) and the typefaces are composed
//! into every page, the dash and each generated viewer, so that a page is a
//! single self-contained document that also works opened from a file.
use base64::Engine;
use std::sync::LazyLock;

const CSS: &str = include_str!("../ui/ui.css");
const JS: &str = include_str!("../ui/ui.js");
/// Atkinson Hyperlegible Next and Mono (OFL 1.1, `fonts/LICENSE.txt`):
/// weights 400–800, a Latin subset. Other scripts fall back to the system's.
const SANS: &[u8] = include_bytes!("../fonts/atkinson-next.woff2");
const MONO: &[u8] = include_bytes!("../fonts/atkinson-mono.woff2");

/// Where a page's `<style>` takes the shared stylesheet.
const CSS_MARK: &str = "/*ag:css*/";
/// Where a page's `<script>` takes the shared script.
const JS_MARK: &str = "/*ag:js*/";

static STYLE: LazyLock<String> = LazyLock::new(|| {
    let face = |family: &str, bytes: &[u8]| {
        format!(
            "@font-face{{font-family:\"{family}\";font-weight:400 800;font-style:normal;font-display:swap;src:url(data:font/woff2;base64,{}) format(\"woff2\")}}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        )
    };
    format!(
        "{}{}{CSS}",
        face("Atkinson Hyperlegible Next", SANS),
        face("Atkinson Hyperlegible Mono", MONO)
    )
});

/// A page template with the shared stylesheet and script in place of its
/// marks. A template without a mark is returned with that part unchanged.
pub fn compose(template: &str) -> String {
    template
        .replacen(CSS_MARK, &STYLE, 1)
        .replacen(JS_MARK, JS, 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_takes_the_shared_style_script_and_type_once() {
        let page = compose("<style>/*ag:css*/a{}</style><script>/*ag:js*/go()</script>");
        assert!(!page.contains(CSS_MARK) && !page.contains(JS_MARK));
        assert!(page.contains("Atkinson Hyperlegible Next"));
        assert!(page.contains("data:font/woff2;base64,"));
        assert!(page.contains("a{}</style>") && page.ends_with("go()</script>"));
        // Nothing in the shared parts can end a page's style or script early,
        // or be mistaken for a viewer's manifest slot.
        for part in [CSS, JS] {
            assert!(!part.contains("</style") && !part.contains("</script"));
            assert!(!part.contains("__MANIFEST__"));
        }
        assert_eq!(compose("plain"), "plain");
    }
}
