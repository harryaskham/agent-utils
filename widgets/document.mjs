// The document a widget runs as: its own HTML, with `pi` before anything of it (`inside.js`).
// The page has this function too: `server.mjs` writes it into it.

/** `inside` is that script's source; `start` what it begins with. What follows it stays on its last line, so that an error can name the line of the widget's own HTML. */
export function documentOf(html, inside, start) {
  const lines = inside.split("\n").length - 1;
  const script = `<script>(${inside})(${JSON.stringify({ ...start, lines }).replaceAll("<", "\\u003c")})<\/script>`;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0];
  return (doctype ?? "<!doctype html>") + script + html.slice(doctype?.length ?? 0);
}
