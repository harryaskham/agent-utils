// A single rolling PCM window. Capture is never blocked by a provider, encoder or tool.
// No media or message is created until the delivery boundary takes the window.
const BYTES_PER_MS = 48 * 2 * 2; // 48 kHz stereo PCM16

export function audioBacklog({ settings, send, waitForIdle, interrupt, fail, signal, now = Date.now }) {
  let ring, size = 0, write = 0, total = 0, end = 0, lost = 0;
  let sending, waiting, generation = 0;
  let partial = Buffer.alloc(0);

  function snapshot() {
    const out = Buffer.allocUnsafe(size);
    const first = (write - size + ring.length) % ring.length;
    const n = ring.copy(out, 0, first);
    if (n < size) ring.copy(out, n, 0, size - n);
    return out;
  }
  function reset() {
    generation++;
    write = size = lost = 0;
    ring = undefined;
  }
  function configure() {
    const config = settings();
    if (!config.monitor) {
      if (ring) reset();
      return config;
    }
    const cap = config.backlog * BYTES_PER_MS;
    if (ring?.length !== cap) {
      const previous = size ? snapshot() : null;
      ring = Buffer.allocUnsafe(cap);
      lost += Math.max(0, size - cap);
      size = Math.min(size, cap);
      if (previous) previous.copy(ring, 0, previous.length - size);
      write = size % cap;
    }
    return config;
  }
  const eligible = (config) => !signal.aborted && config.monitor && size >= config.ms * BYTES_PER_MS;

  // At idle the minimum itself is the wake-up. While busy, only the hooks take a
  // window, unless the operator asked for a full-buffer steer or interrupt.
  function schedule() {
    const config = settings();
    if (sending || !eligible(config)) return;
    if (config.overflow !== "latest" && size === ring.length) {
      void flush(config.overflow);
    } else if (!waiting) {
      waiting = Promise.resolve().then(waitForIdle).then((idle) => {
        waiting = null;
        if (idle !== false) return flush("idle");
      }).catch(fail);
    }
  }

  function flush(boundary) {
    const config = settings();
    if (sending || !eligible(config) || (boundary === "tools" && config.send === "queue")) return;
    const pcm = snapshot();
    const start = total - size;
    const duration = size / BYTES_PER_MS;
    const receipt = { duration, lost: lost / BYTES_PER_MS, boundary };
    const gap = lost ? `, dropped ${lost / 4} earlier frames` : "";
    const label = `capture ~${new Date(end - duration).toISOString()} +${Number(duration.toFixed(3))}ms, frames [${start / 4},${total / 4}) @48000Hz${gap}`;
    size = write = lost = 0;
    if (!pcm.some((byte) => byte !== 0)) return;
    const version = generation;
    const valid = () => !signal.aborted && version === generation && settings().monitor;
    sending = Promise.resolve().then(async () => {
      if (boundary === "interrupt" && valid()) await interrupt();
      if (valid()) await send(pcm, label, boundary === "steering" ? "steer" : config.send, valid, receipt);
    }).catch(fail).finally(() => { sending = null; schedule(); });
    return sending;
  }

  function push(input) {
    const config = configure();
    // An OS packet can split a PCM frame; never cut one on a delivery boundary.
    if (partial.length) input = Buffer.concat([partial, input]);
    const aligned = input.length - input.length % 4;
    partial = Buffer.from(input.subarray(aligned));
    input = input.subarray(0, aligned);
    if (!config.monitor) { total += input.length; return; }
    let pos = 0;
    const arrived = now();
    while (pos < input.length) {
      const n = input.copy(ring, write, pos, pos + ring.length - write);
      total += n;
      pos += n;
      write = (write + n) % ring.length;
      size += n;
      if (size > ring.length) { lost += size - ring.length; size = ring.length; }
      end = arrived - (input.length - pos) / BYTES_PER_MS;
      schedule();
    }
  }
  return {
    push, flush,
    changed() { configure(); schedule(); },
    pendingMs: () => Math.floor(size / BYTES_PER_MS),
    close() { reset(); return sending; },
  };
}
