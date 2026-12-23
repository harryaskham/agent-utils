// The running Pi's own `read` tool, for hearing audio files with it (lib/audio-file.js).
//
// Compiled Pi resolves a static import of its packages and no dynamic one (lib/pi-host.js), and
// realtime-agent.js must also load where Pi's packages are absent. So the import is alone here.
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { READ_HOST } from "./lib/audio-file.js";

export default function readHostExtension() {
  globalThis[READ_HOST] = { createReadToolDefinition };
}
