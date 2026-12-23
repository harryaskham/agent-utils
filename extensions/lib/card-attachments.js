// What an agent puts beside its words on a card: the pictures, links and diffs of a finished goal
// or a question (bd-1e8dbf).
//
// An agent writes each as one string, a path or a URL, with a title if it likes:
//   /tmp/after.png    [After](/tmp/after.png)    https://github.com/o/r/pull/53    [Diff](fix.diff)
// The file says what it is. Clients get the shape agreed with pi-daemon's cards:
//   { type: "image", uri, mimeType, size, title?, description? }   uri: the session's own media
//   { type: "link", url, title? }
//   { type: "diff", text, title? }
//
// Nothing here fails the call it belongs to: what cannot be shown is left out and said, in
// `left`, so a goal still ends and a question is still asked.
import path from "node:path";
import { sniffImageMime } from "./shared-images.js";

/** pi-daemon's bridge to a session's media (its src/audio-input.ts): `put(session, bytes, mimeType)`. */
const SESSION_MEDIA = Symbol.for("pi-daemon.sessionMedia");

/** pi-daemon's own limit for one item of session media. */
export const MAX_CARD_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_CARD_DIFF_CHARS = 64 * 1024;
export const MAX_CARD_ATTACHMENTS = 8;
const MAX_TITLE = 200;
/** What clients draw inline. */
const INLINE_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** The tool parameter, for an agent. */
export function attachmentsParameter(what) {
  return {
    type: "array",
    items: { type: "string" },
    description: `${what} Each is an image or .diff file's path, or a URL; [title](path or URL) names it.`,
  };
}

const clean = (value, max) => String(value ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);

/** `[title](target)`, or a bare path or URL, as `{ target, title? }`; undefined for nothing. */
export function parseAttachment(item) {
  // An object is what a model may write from habit.
  if (item !== null && typeof item === "object") {
    const target = clean(item.path ?? item.url ?? item.uri ?? item.href, 4096);
    const title = clean(item.title ?? item.label, MAX_TITLE);
    return target ? { target, ...(title ? { title } : {}) } : undefined;
  }
  const text = clean(item, 4096 + MAX_TITLE);
  const link = /^!?\[([^\]]*)\]\((.+)\)$/.exec(text);
  const target = clean(link === null ? text : link[2].replace(/^<(.*)>$/, "$1"), 4096);
  if (!target) return undefined;
  const title = link === null ? "" : clean(link[1], MAX_TITLE);
  return { target, ...(title ? { title } : {}) };
}

const isUrl = (target) => /^[a-z][a-z0-9+.-]*:\/\//i.test(target);

/** Read a file through the session's own environment (its directory, its machine). */
async function readFile(target, execEnv, context) {
  if (execEnv === undefined || execEnv === null) throw new Error("there is no session directory to read it in");
  const home = target === "~" || target.startsWith("~/");
  if (home && !process.env.HOME) throw new Error("it could not be read");
  const local = home ? path.join(process.env.HOME, target.slice(1)) : target.replace(/^@/, "");
  const file = path.isAbsolute(local) ? local : path.join(execEnv.cwd, local);
  const info = await execEnv.fileInfo(file, context);
  if (!info?.ok) throw new Error("there is no such file");
  if (info.value.size > MAX_CARD_IMAGE_BYTES) throw new Error("it is over 2 MiB");
  const read = await execEnv.readBinaryFile(file, context);
  if (!read?.ok) throw new Error("it could not be read");
  return { file, bytes: Buffer.from(read.value) };
}

async function resolve({ target, title }, execEnv, context, maxDiff) {
  if (isUrl(target)) {
    let url;
    try {
      url = new URL(target);
    } catch {
      throw new Error("it is not a link");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("only http and https links are shown");
    return { type: "link", url: url.href, ...(title ? { title } : {}) };
  }
  const { file, bytes } = await readFile(target, execEnv, context);
  const named = title ?? path.basename(file);
  if (/\.(diff|patch)$/i.test(file)) {
    const text = bytes.toString("utf8");
    return { type: "diff", text: text.length > maxDiff ? `${text.slice(0, maxDiff)}\n… cut here` : text, title: named };
  }
  let mimeType;
  try {
    mimeType = sniffImageMime(bytes, undefined, file);
  } catch {
    mimeType = undefined;
  }
  if (!INLINE_IMAGES.has(mimeType)) throw new Error("only pictures (PNG, JPEG, GIF, WebP), .diff files and links are shown");
  return { type: "image", bytes, mimeType, size: bytes.length, title: named };
}

/**
 * An agent's list, read: `{ attachments, left }`. An image has its `bytes` still, for
 * {@link storeAttachments}. `left` says what was left out and why, one line each.
 */
export async function readAttachments(items, execEnv, context, { max = MAX_CARD_ATTACHMENTS, maxDiff = MAX_CARD_DIFF_CHARS } = {}) {
  const attachments = [];
  const left = [];
  if (items === undefined || items === null) return { attachments, left };
  for (const item of Array.isArray(items) ? items : [items]) {
    const parsed = parseAttachment(item);
    if (parsed === undefined) continue;
    if (attachments.length >= max) {
      left.push(`only the first ${max} are shown`);
      break;
    }
    try {
      attachments.push(await resolve(parsed, execEnv, context, maxDiff));
    } catch (error) {
      if (context?.abortSignal?.aborted) throw error;
      left.push(`${parsed.title ?? parsed.target}: ${error?.message ?? error}`);
    }
  }
  return { attachments, left };
}

/** The session a tool call runs in, as pi-daemon tells its commands; "" where it does not. */
export async function sessionOf(execEnv, context) {
  if (typeof execEnv?.exec !== "function") return "";
  let out = "";
  const result = await execEnv.exec(["sh", "-c", 'printf %s "${PI_DAEMON_SESSION_ID:-}"'], { timeout: 10, onOutput: (text, _context, info) => { if (info?.stream !== "stderr") out += text; } }, context);
  return result?.ok && result.value.exitCode === 0 ? out.trim() : "";
}

/**
 * The attachments as clients read them: each image stored with the session and named by its URI.
 * One that cannot be stored is left out, and said in `left`. `canStore` is false on a host with
 * no way to store them here (every image is then left out, and none is said). `kept` is each
 * given item that made it, with what it became.
 */
export async function storeAttachments(attachments, execEnv, context, { bridge = globalThis[SESSION_MEDIA] } = {}) {
  const stored = [];
  const kept = new Map();
  const left = [];
  const session = typeof bridge?.put === "function" && attachments.some((item) => item.type === "image") ? await sessionOf(execEnv, context) : "";
  const canStore = session !== "";
  for (const item of attachments) {
    if (item.type !== "image") {
      stored.push(item);
      kept.set(item, item);
      continue;
    }
    if (!canStore) continue;
    const { bytes, ...rest } = item;
    try {
      const media = await bridge.put(session, bytes, item.mimeType);
      const shown = { ...rest, uri: media.uri, mimeType: media.mimeType, size: media.size };
      stored.push(shown);
      kept.set(item, shown);
    } catch (error) {
      if (context?.abortSignal?.aborted) throw error;
      left.push(`${item.title}: ${error?.message ?? error}`);
    }
  }
  return { attachments: stored, kept, left, canStore };
}
