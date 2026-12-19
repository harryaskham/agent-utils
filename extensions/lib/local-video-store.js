// Video snapshots are scoped to one standalone session. Don't sweep the
// shared voice directory, another Pi session, or the source movie.
import { createHash } from "node:crypto";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { LocalVoiceAudioStore } from "./voice-audio-input.js";

export function videoStoreDirectory(manager) {
  const dir = manager?.getSessionDir?.(), id = manager?.getSessionId?.();
  return dir && id ? join(dir, "video", createHash("sha256").update(id).digest("hex")) : null;
}

export class LocalVideoStore extends LocalVoiceAudioStore {
  maxCachedItems = this.directory ? 32 : 16384;
  #tail = Promise.resolve();
  #items = new Map();
  #loaded = false;
  #size = 0;
  #run(work) {
    const result = this.#tail.then(async () => {
      if (!this.#loaded && this.directory) {
        const files = await readdir(this.directory).catch((error) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        for (const name of files) if (/^[a-f0-9]{64}$/.test(name)) {
          const { size, mtimeMs } = await stat(join(this.directory, name));
          this.#items.set(name, { size, at: mtimeMs });
        }
        this.#size = [...this.#items.values()].reduce((sum, item) => sum + item.size, 0);
        this.#loaded = true;
      }
      return work();
    });
    this.#tail = result.catch(() => {});
    return result;
  }

  put(bytes, mime) {
    return this.#run(async () => {
      const id = createHash("sha256").update(mime).update("\n").update(bytes).digest("hex");
      const old = this.#items.get(id);
      const cap = this.directory ? 1024 ** 3 : 96 * 1024 ** 2;
      if (!old && (this.#size + bytes.length > cap || this.#items.size >= 16384)) throw new Error("Video store full; compact the session");
      const result = await super.put(bytes, mime);
      if (!old) this.#size += result.size;
      this.#items.set(id, { size: result.size, at: Date.now() });
      return result;
    });
  }

  compact(manager) {
    return this.#run(async () => {
      const entries = manager?.getEntries?.();
      if (!entries?.length || !manager.getBranch) return;
      const parents = new Set(entries.map((e) => e.parentId));
      const keep = new Set();
      for (const leaf of entries) {
        if (parents.has(leaf.id) && leaf.id !== manager.getLeafId?.()) continue;
        const branch = manager.getBranch(leaf.id);
        const head = branch.findLast((e) => e.type === "compaction")?.firstKeptEntryId;
        const first = head ? branch.findIndex((e) => e.id === head) : 0;
        for (const entry of branch.slice(Math.max(0, first))) {
          for (const match of JSON.stringify(entry).matchAll(/voice-audio:\/\/([0-9a-f]{64})/g)) keep.add(match[1]);
        }
      }
      for (const [id, { size, at }] of this.#items) {
        if (keep.has(id) || at > Date.now() - 60000) continue;
        if (this.directory) {
          await unlink(join(this.directory, id));
          await unlink(join(this.directory, `${id}.json`));
        }
        this.memory.delete(id);
        this.#size -= size;
        this.#items.delete(id);
      }
    });
  }
}
