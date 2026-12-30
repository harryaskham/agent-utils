// The document a widget runs as: its own HTML, with `pi` before anything of it (`inside.js`).
// The page has these functions too: `server.mjs` writes them into it.

/** `inside` is that script's source; `start` what it begins with. What follows it stays on its last line, so that an error can name the line of the widget's own HTML. */
export function documentOf(html, inside, start) {
  const lines = inside.split("\n").length - 1;
  const script = `<script>(${inside})(${JSON.stringify({ ...start, lines }).replaceAll("<", "\\u003c")})<\/script>`;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0];
  return (doctype ?? "<!doctype html>") + script + html.slice(doctype?.length ?? 0);
}

/** The HTML of a widget of native parts. `renderer` is dist/draw.js, `widget` its name and its parts. */
export function partsHtml(widget, renderer) {
  const style = `:root {
    --a2ui-color-background: var(--color-background-primary); --a2ui-color-on-background: var(--color-text-primary);
    --a2ui-color-surface: var(--color-background-secondary); --a2ui-color-on-surface: var(--color-text-primary);
    --a2ui-color-primary: var(--color-text-info); --a2ui-color-on-primary: var(--color-background-primary);
    --a2ui-color-secondary: var(--color-background-tertiary); --a2ui-color-on-secondary: var(--color-text-primary);
    --a2ui-color-input: var(--color-background-tertiary); --a2ui-color-on-input: var(--color-text-primary);
    --a2ui-color-border: var(--color-border-primary); --a2ui-border-radius: var(--border-radius-sm, 6px);
    --a2ui-text-caption-color: var(--color-text-tertiary); --a2ui-font-size: 14px;
    --a2ui-font-size-xs: 12px; --a2ui-font-size-s: 13px; --a2ui-label-font-weight: 500;
    --a2ui-slider-margin: 0; --a2ui-button-margin: 0; --a2ui-checkbox-margin: 0; --a2ui-card-margin: 0;
    --a2ui-column-gap: 14px; --a2ui-row-gap: 10px; --a2ui-list-gap: 10px; --a2ui-list-padding: 0; --a2ui-card-padding: 14px;
    --a2ui-choicepicker-chip-font-size: 13px; --a2ui-choicepicker-gap: 8px; --a2ui-choicepicker-chip-padding: 6px 12px;
  }
  main { padding: 14px 16px; }`;
  // (Not written out: the page has this in a script of its own, which a comment's start would not let end.)
  const inScript = (text) => text.replaceAll("<\/script", "<\\/script").replaceAll(`<${"!--"}`, "\\x3c!--");
  const { name, components } = widget;
  // A2UI's renderer writes an icon as its name, which this font draws as the icon. Without it, it stays a word.
  const icons = components.some(({ component }) => component === "Icon")
    ? '<link rel="stylesheet" href="https://fonts.googleapis.com/icon?family=Material+Icons&display=block">'
    : "";
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">${icons}<style>${style}</style><main></main><script>${inScript(renderer)}<\/script><script>drawParts(${JSON.stringify({ name, components }).replaceAll("<", "\\u003c")})<\/script>`;
}
