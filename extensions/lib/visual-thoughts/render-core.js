// Visual thoughts: the renderer, run on a worker thread (render-worker.js) or, failing that, in
// the calling thread. It decodes and fits images, renders transition frames, and encodes both
// for the terminal: raw RGBA written to a temporary file the terminal reads and deletes (`t=t`,
// when the terminal is on this machine), else zlib-compressed RGBA inline (`o=z`). The main
// thread only forwards the result, so a 60 fps crossfade costs it a few hundred bytes a frame.
//
// Frame files are never left to the terminal alone: a file still there `FILE_GRACE_MS` after it
// was written is deleted here, and at most `MAX_OUTSTANDING_FILES` wait at once. A terminal that
// does not delete them (one that reads `t=t` and keeps the file, as a multiplexer passing images
// on may, or one that never reads them) makes the renderer switch to inline frames for good.
import { closeSync, fstatSync, ftruncateSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { createTransitionRenderer, planTransition } from "./effects.js";
import { decodeImage, encodeBackdropPng, prepareBackdrop } from "./raster.js";

/** How long a frame file may wait for the terminal before the renderer deletes it. */
export const FILE_GRACE_MS = 5_000;
/** Frame files waiting at once, at most (each up to a few MB): the oldest goes first. */
export const MAX_OUTSTANDING_FILES = 48;
/**
 * A deleted frame file is kept open this long before it is emptied and closed: the terminal may
 * still have it mapped (kitty deletes it before it is done with the bytes).
 */
export const FILE_RELEASE_MS = 500;
/** Files found undeleted after their grace (and none deleted by the terminal) before frames go inline. */
const UNCONSUMED_LIMIT = 3;

/** Largest hold image (device pixels): a still image needs no more than the screen or its source. */
const MAX_HOLD_PIXELS = 4_200_000;

/**
 * The hold size for a source on an area (device pixels): the area's aspect, no larger than the
 * area, the source's visible part (cover crops it) or MAX_HOLD_PIXELS.
 */
export function holdSize(source, area, fit = "cover") {
  const aspect = area.width / area.height;
  let width = area.width;
  let height = area.height;
  // Source pixels across the visible part: cover shows a crop, contain/stretch the whole image.
  const visibleWidth = fit === "cover" ? Math.min(source.width, source.height * aspect) : source.width;
  const scale = Math.min(1, visibleWidth / width, Math.sqrt(MAX_HOLD_PIXELS / (width * height)));
  width = Math.max(16, Math.round(width * scale));
  height = Math.max(16, Math.round(width / aspect));
  return { width, height };
}

/** The transition size for an area: its aspect, at most `pixels`. */
export function transitionSize(area, pixels = 400_000) {
  const scale = Math.min(1, Math.sqrt(pixels / (area.width * area.height)));
  return { width: Math.max(16, Math.floor(area.width * scale)), height: Math.max(16, Math.floor(area.height * scale)) };
}

/**
 * The renderer's state and message handler. `handle(message)` returns the reply, synchronously.
 * Each message names its context (`ctx`: one per backdrop, so one renderer serves every pane);
 * a context has its own area, look, images and transition.
 */
export function createRenderCore({ dir, transport = "file", pid = process.pid, now = () => Date.now(), timers = { setInterval, clearInterval } } = {}) {
  const contexts = new Map();
  let fileSeq = 0;
  let medium = transport;
  /**
   * Frame files still held open, oldest first: { path, fd, at, goneAt }. macOS writes a file's
   * bytes to the disk when it is closed, deleted or not, so a frame closed at once costs its full
   * size in disk writes (1.6 MB a frame, tens of GB an hour). Held open until the terminal has
   * deleted it and emptied before the close, it never leaves memory.
   */
  const held = [];
  const files = { written: 0, consumed: 0, unconsumed: 0, fellBack: false };
  let sweeper = null;
  const waiting = () => held.reduce((count, file) => count + (file.goneAt === null ? 1 : 0), 0);

  function remove(file, at) {
    files.unconsumed += 1;
    file.goneAt = at;
    try { rmSync(file.path, { force: true }); } catch {}
  }

  /** Files the terminal took are noted; those past their grace (or beyond the cap) are deleted here; deleted ones are let go. */
  function sweep(all = false) {
    const at = now();
    for (const file of held) {
      if (file.goneAt !== null) continue;
      let gone = true;
      try { gone = fstatSync(file.fd).nlink === 0; } catch {}
      if (gone) {
        file.goneAt = at;
        files.consumed += 1;
      }
    }
    let excess = waiting() - MAX_OUTSTANDING_FILES;
    for (const file of held) {
      if (file.goneAt !== null) continue;
      if (all || excess > 0 || at - file.at >= FILE_GRACE_MS) {
        remove(file, at);
        excess -= 1;
      }
    }
    for (let i = 0; i < held.length;) {
      const file = held[i];
      const settled = file.goneAt !== null && at - file.goneAt >= FILE_RELEASE_MS;
      if (!settled && !all) { i += 1; continue; }
      held.splice(i, 1);
      if (settled) try { ftruncateSync(file.fd, 0); } catch {}
      try { closeSync(file.fd); } catch {}
    }
    if (!files.fellBack && medium === "file" && files.consumed === 0 && files.unconsumed >= UNCONSUMED_LIMIT) {
      medium = "stream";
      files.fellBack = true;
    }
    if (!held.length && sweeper) { timers.clearInterval(sweeper); sweeper = null; }
  }

  function context(name = "default") {
    let state = contexts.get(name);
    if (!state) {
      state = { images: new Map(), area: null, txPixels: 400_000, display: { fit: "cover", feather: 0.12, opacity: 0.3, luminanceAlpha: 0 }, current: null };
      contexts.set(name, state);
    }
    return state;
  }

  function encode({ width, height, rgba }) {
    if (medium === "file") {
      sweep();
      fileSeq += 1;
      const path = join(dir, `tty-graphics-protocol-vt-${pid}-${fileSeq}.rgba`);
      const fd = openSync(path, "w", 0o600);
      held.push({ path, fd, at: now(), goneAt: null });
      writeFileSync(fd, rgba);
      files.written += 1;
      if (!sweeper) {
        sweeper = timers.setInterval(() => sweep(), 1_000);
        sweeper?.unref?.();
      }
      return { medium: "t", path, width, height };
    }
    return { medium: "d", data: deflateSync(rgba, { level: 1 }).toString("base64"), compressed: true, width, height };
  }

  function ensure(state, id) {
    const { images, area, txPixels, display } = state;
    const image = images.get(id);
    if (!image) throw new Error(`no image ${id}`);
    if (!area) throw new Error("no display area yet");
    if (!image.hold || !image.tx) {
      const source = decodeImage(image.png);
      image.source = { width: source.width, height: source.height };
      if (!image.hold) image.hold = prepareBackdrop(source, { ...holdSize(source, area, display.fit), ...display });
      if (!image.tx) image.tx = prepareBackdrop(source, { ...transitionSize(area, txPixels), ...display });
    }
    return image;
  }

  const handlers = {
    /** Display geometry and look; prepared rasters for another size or look are dropped. */
    configure(state, { area: nextArea, txPixels: nextTx, fit, feather, opacity, luminanceAlpha = 0 }) {
      const { area, txPixels, display } = state;
      const changed = !area || nextArea.width !== area.width || nextArea.height !== area.height || nextTx !== txPixels
        || fit !== display.fit || feather !== display.feather || opacity !== display.opacity || luminanceAlpha !== display.luminanceAlpha;
      state.area = { width: Math.max(16, Math.round(nextArea.width)), height: Math.max(16, Math.round(nextArea.height)) };
      if (Number.isFinite(nextTx)) state.txPixels = nextTx;
      state.display = { fit, feather, opacity, luminanceAlpha };
      if (changed) for (const image of state.images.values()) { image.hold = null; image.tx = null; }
      return { changed };
    },
    /** An image to show: kept (as PNG) and prepared now; replies with its hold payload. */
    add(state, { id, png }) {
      state.images.set(id, { png: Buffer.from(png) });
      return handlers.hold(state, { id });
    },
    /** The hold image's payload (again: a terminal that freed it needs it re-sent). */
    hold(state, { id }) {
      const image = ensure(state, id);
      return { id, payload: encode(image.hold) };
    },
    drop(state, { id }) {
      state.images.delete(id);
      return { id };
    },
    /** Start a transition (`from` may be null): later `frame`s render it. */
    begin(state, { seq, from, to, effect, seed }) {
      const b = ensure(state, to);
      const a = from && state.images.has(from) ? ensure(state, from) : null;
      const plan = planTransition({ width: b.tx.width, height: b.tx.height, effect, seed });
      state.current = { seq, renderer: createTransitionRenderer(plan, a?.tx || null, b.tx), out: new Uint8Array(b.tx.width * b.tx.height * 4) };
      return { seq, effect: plan.effect, width: b.tx.width, height: b.tx.height };
    },
    frame(state, { seq, k, t }) {
      const { current } = state;
      if (!current || current.seq !== seq) return { seq, k, stale: true };
      const started = performance.now();
      const { plan } = current.renderer;
      current.renderer.frame(t, current.out);
      const payload = encode({ width: plan.width, height: plan.height, rgba: current.out });
      return { seq, k, payload, ms: performance.now() - started };
    },
    end(state, { seq }) {
      if (state.current?.seq === seq) state.current = null;
      return { seq };
    },
    /** A PNG no larger than `maxBytes`: the same image, scaled down as little as that takes. */
    fitPng(_state, { png, maxBytes }) {
      const bytes = Buffer.from(png);
      if (bytes.length <= maxBytes) return { png: bytes };
      const source = decodeImage(bytes);
      let scale = Math.min(1, Math.sqrt(maxBytes / bytes.length) * 0.95);
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const width = Math.max(16, Math.round(source.width * scale));
        const height = Math.max(16, Math.round(source.height * scale));
        const out = encodeBackdropPng(prepareBackdrop(source, { width, height, fit: "stretch", feather: 0, opacity: 1 }), { level: 6 });
        if (out.length <= maxBytes) return { png: out, width, height };
        scale *= Math.sqrt(maxBytes / out.length) * 0.95;
      }
      throw new Error("could not fit the image within the size limit");
    },
    /** The context's backdrop is gone: forget everything it had. */
    release(state, message) {
      contexts.delete(message.ctx ?? "default");
      return {};
    },
  };

  return {
    /** Frame files: written, taken by the terminal, deleted here; whether frames went inline. */
    files: () => ({ ...files, outstanding: waiting(), medium }),
    /** Delete every frame file still waiting (closing). */
    dispose() { sweep(true); },
    handle(message) {
      if (message?.type === "files") return { type: "files", ref: message.ref, ...files, outstanding: waiting(), medium };
      const handler = handlers[message?.type];
      if (!handler) return { type: "error", ref: message?.ref, error: `unknown message ${message?.type}` };
      try {
        return { type: message.type, ref: message.ref, ...handler(context(message.ctx), message) };
      } catch (error) {
        return { type: "error", ref: message.ref, error: error?.message || String(error) };
      }
    },
  };
}
