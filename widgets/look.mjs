// What a widget looks like, for the agent that made it: opened in this machine's Chromium as an app
// opens it, with the same limits, and photographed. Over DevTools' own pipe, so nothing listens.
import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const ADDRESS = "https://widget.invalid/";
/** How long the browser has to start: seconds on a busy machine that has not run it before. */
const START_MS = 60_000;
/** How long a page has to load, and then to settle, before the picture. */
const LOAD_MS = 12_000;
const SETTLE_MS = 1_500;
const MAX_HEIGHT = 1_600;
/** /web's dark colours. */
const DARK = {
  "--color-background-primary": "#17181b", "--color-background-secondary": "#1c1e22", "--color-background-tertiary": "#23262b", "--color-background-inverse": "#e9e7e2",
  "--color-background-info": "rgba(127, 214, 189, 0.12)", "--color-background-danger": "rgba(242, 139, 128, 0.12)", "--color-background-success": "rgba(143, 214, 162, 0.09)", "--color-background-warning": "rgba(240, 179, 94, 0.12)",
  "--color-text-primary": "#e9e7e2", "--color-text-secondary": "#bdbab3", "--color-text-tertiary": "#8a8882", "--color-text-inverse": "#111214",
  "--color-text-info": "#7fd6bd", "--color-text-danger": "#f28b80", "--color-text-success": "#8fd6a2", "--color-text-warning": "#f0b35e",
  "--color-border-primary": "#31353b", "--color-border-secondary": "#24272c", "--border-radius-sm": "6px", "--border-radius-md": "10px",
  "--font-sans": "system-ui, sans-serif", "--font-mono": "ui-monospace, monospace",
};
const LIGHT = {
  ...DARK,
  "--color-background-primary": "#ffffff", "--color-background-secondary": "#f1efea", "--color-background-tertiary": "#e8e5de", "--color-background-inverse": "#1c1b18",
  "--color-text-primary": "#1c1b18", "--color-text-secondary": "#45433e", "--color-text-tertiary": "#76736c", "--color-text-inverse": "#f6f5f1",
  "--color-text-info": "#0f8a6d", "--color-text-danger": "#b3392c", "--color-text-success": "#2c7a43", "--color-text-warning": "#97610f",
  "--color-border-primary": "#d4d0c6", "--color-border-secondary": "#e4e1d9",
};
export const themeOf = (scheme) => ({ scheme, variables: scheme === "light" ? LIGHT : DARK, full: false });

/** This machine's browser, if it has one. */
export function browserOf(env = process.env) {
  if (env.WIDGETS_BROWSER !== undefined) return env.WIDGETS_BROWSER || undefined;
  for (const name of ["chromium", "google-chrome-stable", "google-chrome", "chromium-browser"]) {
    for (const dir of (env.PATH ?? "").split(delimiter)) {
      if (dir === "") continue;
      try {
        accessSync(join(dir, name), constants.X_OK);
        return join(dir, name);
      } catch {
        // Not there.
      }
    }
  }
  return undefined;
}

/** A JPEG of `html` in a window of `width`, what went wrong as it opened, and how tall it is. `until`: an error it is given time to come to. */
export async function lookAt({ browser, html, csp, width, height, signal, until }) {
  const profile = mkdtempSync(join(tmpdir(), "widget-look-"));
  const child = spawn(
    browser,
    ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-dev-shm-usage", "--enable-unsafe-swiftshader", "--mute-audio", "--hide-scrollbars", "about:blank"],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], detached: true },
  );
  const [, , , to, from] = child.stdio;
  const waiting = new Map();
  const listeners = new Set();
  let last = 0;
  let ended;
  const fail = (error) => {
    ended ??= error;
    for (const { reject } of waiting.values()) reject(ended);
    waiting.clear();
  };
  child.on("error", fail);
  child.on("exit", () => fail(new Error("The browser ended.")));
  to.on("error", fail);
  let rest = "";
  from.setEncoding("utf8");
  from.on("data", (chunk) => {
    const parts = (rest + chunk).split("\0");
    rest = parts.pop();
    for (const part of parts) {
      const message = JSON.parse(part);
      const waiter = waiting.get(message.id);
      waiting.delete(message.id);
      if (waiter !== undefined) message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result);
      else for (const listener of listeners) listener(message);
    }
  });
  const call = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      if (ended !== undefined) return reject(ended);
      waiting.set((last += 1), { resolve, reject });
      to.write(`${JSON.stringify({ id: last, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`);
    });
  let late = setTimeout(() => fail(new Error("The browser took too long to start.")), START_MS);
  const stop = () => fail(new Error("Stopped."));
  signal?.addEventListener("abort", stop);
  try {
    const { targetInfos } = await call("Target.getTargets");
    const { sessionId } = await call("Target.attachToTarget", { targetId: targetInfos.find((each) => each.type === "page").targetId, flatten: true });
    clearTimeout(late);
    late = setTimeout(() => fail(new Error("The page took too long.")), LOAD_MS + SETTLE_MS + 15_000);
    const page = (method, params) => call(method, params, sessionId);
    const errors = new Set();
    const loaded = new Promise((resolve) => {
      setTimeout(resolve, LOAD_MS).unref();
      listeners.add(({ method, params }) => {
        if (method === "Page.loadEventFired") resolve();
        else if (method === "Fetch.requestPaused") {
          const { requestId, request } = params;
          const answer = request.url === ADDRESS
            ? page("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/html; charset=utf-8" }, { name: "content-security-policy", value: csp }], body: Buffer.from(html).toString("base64") })
            : page("Fetch.continueRequest", { requestId });
          answer.catch(() => undefined);
        } else if (method === "Runtime.exceptionThrown") errors.add(params.exceptionDetails.exception?.description?.split("\n")[0] ?? params.exceptionDetails.text);
        else if (method === "Runtime.consoleAPICalled" && params.type === "error") errors.add(params.args.map((each) => each.value ?? each.description ?? "").join(" "));
        else if (method === "Log.entryAdded" && params.entry.level === "error") errors.add(`${params.entry.text}${params.entry.url && !params.entry.text.includes(params.entry.url) ? ` ${params.entry.url}` : ""}`);
      });
    });
    await Promise.all([page("Page.enable"), page("Runtime.enable"), page("Log.enable"), page("Fetch.enable", { patterns: [{ urlPattern: `${ADDRESS}*` }] })]);
    const size = (tall) => page("Emulation.setDeviceMetricsOverride", { width, height: tall, deviceScaleFactor: 1, mobile: width < 600 });
    await size(height ?? 160);
    await page("Page.navigate", { url: ADDRESS });
    await loaded;
    for (let left = LOAD_MS; until !== undefined && left > 0 && ![...errors].some((each) => until.test(each)); left -= 100) await new Promise((resolve) => setTimeout(resolve, 100));
    const measure = async () => (await page("Runtime.evaluate", { expression: "document.body ? Math.ceil(Math.max(document.body.getBoundingClientRect().bottom, document.body.scrollHeight)) : 0", returnByValue: true })).result.value;
    let tall = height;
    if (tall === undefined) await size((tall = Math.min(MAX_HEIGHT, Math.max(48, await measure()))));
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    if (height === undefined) await size((tall = Math.min(MAX_HEIGHT, Math.max(48, await measure()))));
    const { result } = await page("Runtime.evaluate", { expression: "JSON.stringify([document.documentElement.scrollWidth, Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)])", returnByValue: true });
    const [wide, content] = JSON.parse(result.value);
    const { data } = await page("Page.captureScreenshot", { format: "jpeg", quality: 80 });
    return { data, errors: [...errors].slice(0, 20).map((each) => each.slice(0, until === undefined ? 600 : 6_000)), width: wide, height: tall, content };
  } finally {
    clearTimeout(late);
    signal?.removeEventListener("abort", stop);
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once("exit", resolve));
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
