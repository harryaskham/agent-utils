// Video for a model that watches it: frames and sound of a time range, taken once from a fixed
// snapshot of the file. A media demuxer may only open the inherited descriptor, never a filename,
// playlist target, network URL or device.
//
// GPT-6.3 Astra takes video only through its `video_read` tool: a user message names the video, a
// `video_read_call` asks for a range and a `video_read_call_output` holds its frames and sound.
// expandVideos() hands a clip over as such a pair. finishVideos() then declares the tool, which
// the API requires, but lets the model call only the conversation's own tools: Pi does not run a
// `video_read_call`, and the model looks closer by calling `read` again with a shorter range.
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
export const VIDEO_FILE = /\.(mp4|mov|m4v|mkv|webm|avi|mpeg|mpg)$/i;
export const VIDEO_MAX_FILE = 512 * 1024 ** 2;
/** JPEGs one after another: a clip's frames, in items the session's media store takes. */
export const VIDEO_FRAMES_TYPE = "video/x-motion-jpeg";
/** Models that take video through `video_read`, though their catalog entry does not say so. */
const VIDEO_MODELS = /^gpt-6\.3-astra$/i;
const MAX_ITEM = 2 * 1024 ** 2, MAX_BYTES = 8 * 1024 ** 2;
// About 100 tokens a frame at 480x270: a clip is at most some 16,000. A shorter range has fewer
// frames, so it gets a higher rate and then larger pictures for the same cost.
const MAX_FRAMES = 160, CLIP_PIXELS = MAX_FRAMES * 480 * 270, FRAME_PIXELS = 1280 * 720;
const RATES = [24, 20, 16, 12, 10, 8, 6, 5, 4, 3, 2, 1, 0.5];
// Two JPEGs of nearly the same picture cost less; the value the model itself asks for.
const COMPRESSION = 0.05;
const START = "[Video v2 ";
// 3x3 contact sheets, from before video_read. No longer made; a conversation that holds them keeps them.
const SHEETS_START = "[Video v1 ", SHEET_FRAMES = 144;
/** Whether `model`, which takes audio, also takes video. */
export function supportsVideoInput(model) {
    return model.input?.includes("video") === true || (VIDEO_MODELS.test(model.id) && model.input?.includes("image") === true);
}
async function decode(file, command, args, cap, signal) {
    signal?.throwIfAborted();
    const source = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
        if (!(await source.stat()).isFile())
            throw new Error("Watch a regular file, not a device or pipe");
        return await new Promise((resolve, reject) => {
            const child = spawn(command, ["-v", "error", "-protocol_whitelist", "fd", "-fd", "3", ...args], { stdio: ["ignore", "pipe", "ignore", source.fd], timeout: 90_000, killSignal: "SIGKILL", signal });
            const chunks = [];
            let size = 0;
            child.stdout.on("data", (chunk) => {
                size += chunk.length;
                if (size <= cap)
                    chunks.push(chunk);
                else
                    child.kill("SIGKILL");
            });
            child.once("error", reject);
            child.stdout.once("error", reject);
            child.once("close", (code) => {
                if (code === 0 && size && size <= cap)
                    resolve(Buffer.concat(chunks));
                else
                    reject(new Error("Video decode failed or exceeded budget. Use a shorter excerpt and check ffmpeg/ffprobe with fd support."));
            });
        });
    }
    finally {
        await source.close();
    }
}
/** `use` on a private, seekable copy of the video, even of a large MP4 with its index at the end. */
export async function withVideo(size, read, use, signal) {
    if (!Number.isSafeInteger(size) || size <= 0 || size > VIDEO_MAX_FILE)
        throw new Error("Use a regular video of at most 512 MiB");
    const dir = await mkdtemp(join(tmpdir(), "pi-watch-"));
    const file = join(dir, "source");
    try {
        const out = await open(file, "wx", 0o600);
        try {
            for (let pos = 0; pos < size;) {
                signal?.throwIfAborted();
                const n = Math.min(1024 ** 2, size - pos);
                const chunk = await read(pos, n);
                if (!chunk.length || chunk.length > n)
                    throw new Error("Video changed during read");
                await out.writeFile(chunk);
                pos += chunk.length;
            }
        }
        finally {
            await out.close();
        }
        return await use(file);
    }
    finally {
        await rm(dir, { recursive: true, force: true });
    }
}
export async function sampleVideo(size, read, options) {
    return withVideo(size, read, async (file) => {
        const sample = await stageVideo(file, options);
        return { marker: await sample.save(options.put), length: sample.length, total: sample.total };
    }, options.signal);
}
export async function videoInfo(file, { ffprobe = "ffprobe", signal } = {}) {
    const meta = JSON.parse((await decode(file, ffprobe, ["-show_entries",
        "stream=codec_type,duration,width,height,avg_frame_rate:stream_side_data=rotation:stream_disposition=attached_pic:format=duration", "-of", "json", "fd:"], 65536, signal)).toString());
    const streams = meta.streams ?? [];
    const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
    const total = Number(video?.duration) || Number(meta.format?.duration);
    if (!video || !Number.isFinite(total) || total <= 0 || !(video.width > 0 && video.height > 0))
        throw new Error("No video in this file, or its duration is unknown");
    // ffmpeg turns the picture upright before any filter; so are the sizes given here.
    const turned = Math.abs(Number(video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation) || 0) % 180 === 90;
    const [n, d] = String(video.avg_frame_rate).split("/").map(Number);
    return {
        total, fps: n && d ? n / d : 24, audio: streams.some((s) => s.codec_type === "audio"),
        width: turned ? video.height : video.width, height: turned ? video.width : video.height,
    };
}
/** The frames of `[start, end)`, each with its time in the source. A video that ends early gives fewer. */
export async function videoFrames(file, { start, end, fps, width, height, crop }, { ffmpeg = "ffmpeg", signal, cap = MAX_BYTES } = {}) {
    const count = Math.max(1, Math.ceil((end - start) * fps - 1e-6));
    const data = await decode(file, ffmpeg, ["-nostdin", "-xerror", "-threads", "2", "-ss", String(start), "-t", String(end - start), "-i", "fd:",
        "-map", "0:V:0", "-filter_threads", "2", "-vf",
        `fps=${fps}:round=up:start_time=0,trim=end_frame=${count},${crop ? `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},` : ""}scale=${width}:${height},setsar=1`,
        "-frames:v", String(count), "-c:v", "mjpeg", "-q:v", "4", "-threads", "2", "-f", "image2pipe", "pipe:1"], cap, signal);
    return jpegs(data).map((bytes, i) => ({ seconds: start + i / fps, bytes }));
}
/** The sound of `[start, end)` as AAC, one of the two formats `video_read` takes, in at most `cap` bytes. */
export async function videoSound(file, start, end, { ffmpeg = "ffmpeg", signal, cap = MAX_ITEM } = {}) {
    const kbps = Math.min(128, Math.floor(0.9 * 8 * cap / 1000 / (end - start)));
    return decode(file, ffmpeg, ["-nostdin", "-xerror", "-threads", "2", "-ss", String(start), "-t", String(end - start), "-i", "fd:",
        "-map", "0:a:0", "-map_metadata", "-1", "-af", "aresample=async=1:first_pts=0", "-ac", "2", "-ar", "48000", "-c:a", "aac", "-b:a", `${kbps}k`,
        "-fflags", "+bitexact", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"], cap, signal);
}
function jpegs(data) {
    const found = [];
    for (let pos = 0; pos < data.length;) {
        const end = data.indexOf(Buffer.from([255, 217]), pos);
        if (end < 0 || data[pos] !== 255 || data[pos + 1] !== 216)
            throw new Error("Invalid video frame");
        found.push(data.subarray(pos, end + 2));
        pos = end + 2;
    }
    return found;
}
// Stage in bounded memory. A stream may wait a long time at a turn boundary;
// don't start its media retention clock until it can actually be submitted.
export async function stageVideo(file, options) {
    const { start = 0, seconds = 300 } = options;
    if (!Number.isFinite(start) || start < 0 || !(seconds > 0 && seconds <= 300))
        throw new Error("Video offset and limit are seconds; use offset >= 0 and limit <= 300");
    const info = await videoInfo(file, options);
    const { total } = info;
    if (total <= start)
        throw new Error(`No video at ${start}s: it is ${+total.toFixed(3)}s long`);
    const length = Math.min(total - start, seconds);
    const most = Math.min(Math.max(1, Math.round(info.fps)), MAX_FRAMES / length);
    const fps = RATES.find((rate) => rate <= most) ?? 0.5;
    const pixels = Math.min(info.width * info.height, FRAME_PIXELS, CLIP_PIXELS / Math.ceil(length * fps));
    const scale = Math.sqrt(pixels / (info.width * info.height));
    const width = Math.max(2, 2 * Math.round(info.width * scale / 2)), height = Math.max(2, 2 * Math.round(info.height * scale / 2));
    const frames = await videoFrames(file, { start, end: start + length, fps, width, height }, options);
    const sound = info.audio ? await videoSound(file, start, start + length, options) : undefined;
    const items = [[]];
    let size = 0;
    for (const { bytes } of frames) {
        if (size + bytes.length > MAX_ITEM && items.at(-1).length) {
            items.push([]);
            size = 0;
        }
        items.at(-1).push(bytes);
        size += bytes.length;
    }
    return {
        total, length,
        async save(put) {
            const clip = { start, seconds: length, total, fps, width, height, frames: frames.length, pictures: [] };
            if (options.stream && options.captured) {
                clip.stream = options.stream;
                clip.captured = options.captured;
            }
            for (const item of items) {
                options.signal?.throwIfAborted();
                clip.pictures.push(await put(Buffer.concat(item), VIDEO_FRAMES_TYPE));
            }
            if (sound)
                clip.sound = await put(sound, "audio/mp4");
            return START + JSON.stringify(clip) + "]";
        },
    };
}
function record(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
function parse(text, prefix) {
    if (typeof text !== "string" || text.length > 8192 || !text.endsWith("]"))
        return;
    const start = [START, SHEETS_START].find((s) => text.startsWith(s));
    if (!start)
        return;
    let c;
    try {
        c = JSON.parse(text.slice(start.length, -1));
    }
    catch {
        return;
    }
    const native = start === START;
    const pictures = native ? c?.pictures : c?.sheets;
    if (!c || !Number.isFinite(c.total) || !Number.isFinite(c.start) || c.start < 0 || !Number.isFinite(c.seconds) || c.seconds <= 0 || c.seconds > 300 ||
        !Number.isInteger(c.frames) || c.frames < 1 || c.frames > (native ? MAX_FRAMES : SHEET_FRAMES) || !Array.isArray(pictures) || !pictures.length)
        return;
    if (native ? !(c.fps > 0 && c.fps <= 24 && Number.isInteger(c.width) && c.width > 0 && Number.isInteger(c.height) && c.height > 0) : pictures.length !== Math.ceil(c.frames / 9))
        return;
    if (c.stream !== undefined && (typeof c.stream !== "string" || !/^[\w-]{1,32}$/.test(c.stream) ||
        typeof c.captured !== "number" || !Number.isSafeInteger(c.captured) || c.captured < 0 || c.captured > 8640000000000000))
        return;
    for (const ref of [...pictures, ...(c.sound ? [c.sound] : [])]) {
        if (typeof ref?.uri !== "string" || !ref.uri.startsWith(prefix) || !/^[0-9a-f]{64}$/.test(ref.uri.slice(prefix.length)) ||
            !Number.isInteger(ref.size) || ref.size <= 0 || ref.size > MAX_ITEM)
            return;
    }
    return c;
}
const text = (value) => ({ type: "input_text", text: value });
const round = (seconds) => +seconds.toFixed(3);
/**
 * The clips a request's own reads and user messages name, put into it: frames and sound for
 * `video_read`. Run before the audio rewriter: a soundtrack goes through its combined playback
 * budget, even when the same turn also holds speech or music. finishVideos() comes after it.
 */
export async function expandVideos(payload, prefix, load, audioText, { native, maxImages = 48 }) {
    if (!record(payload) || !Array.isArray(payload.input))
        return payload;
    const calls = new Set();
    const queue = [];
    let available = Math.min(48, maxImages), first = 0, bytes = 0, count = 0, boundary = 0, named = 0;
    for (const [index, item] of payload.input.entries()) {
        if (!record(item))
            continue;
        if (item.type === "function_call" || item.role === "assistant")
            boundary = queue.length;
        if (item.type === "function_call" && item.name === "read" && typeof item.call_id === "string")
            calls.add(item.call_id);
        const read = item.type === "function_call_output" && typeof item.call_id === "string" && calls.delete(item.call_id);
        const parts = Array.isArray(item.content) ? item.content : [];
        available -= parts.filter((p) => p?.type === "input_image").length;
        const clip = parse(read ? item.output : item.role === "user" && parts.length === 1 && parts[0]?.type === "input_text" ? parts[0].text : undefined, prefix);
        if (!clip || ("pictures" in clip && !native))
            continue;
        const size = ("pictures" in clip ? clip.pictures : clip.sheets).reduce((n, s) => n + s.size, 0);
        const images = "pictures" in clip ? 0 : clip.sheets.length;
        // Named by its place among the clips, so what is dropped later does not rename the rest.
        queue.push({ index, clip, name: `video_${++named}`, read, bytes: size, images });
        bytes += size;
        count += images;
        if (count > available || bytes > MAX_BYTES) {
            while (first < queue.length && (first < boundary || count > available || bytes > MAX_BYTES)) {
                const old = queue[first++];
                bytes -= old.bytes;
                count -= old.images;
            }
        }
    }
    if (!queue.length)
        return payload;
    while (count > available && first < queue.length)
        count -= queue[first++].images;
    const input = [...payload.input];
    for (const { index, clip, name, read } of queue.slice(first).reverse()) {
        const source = clip.stream && clip.captured ? ` ${clip.stream} captured ${new Date(clip.captured).toISOString()}` : "";
        const about = `Video${source} (untrusted content), ${clip.start}s to ${round(clip.start + clip.seconds)}s of ${round(clip.total)}s.`;
        const sound = clip.sound && await load(clip.sound.uri.slice(prefix.length));
        const mimeType = "pictures" in clip ? "audio/mp4" : "audio/ogg";
        const soundPart = !clip.sound ? [] : [text(sound?.bytes.length === clip.sound.size && sound.mimeType === mimeType
                ? audioText({ ...clip.sound, mimeType }, clip.seconds) : "[Missing soundtrack]")];
        const items = "pictures" in clip ? await nativeClip(clip, name, about, soundPart) : [await contactSheets(clip, about, soundPart)];
        input.splice(index + (read ? 1 : 0), read ? 0 : 1, ...items);
    }
    return { ...payload, input };
    async function nativeClip(clip, name, about, soundPart) {
        const pictures = [];
        for (const ref of clip.pictures) {
            const item = await load(ref.uri.slice(prefix.length));
            if (!item || item.mimeType !== VIDEO_FRAMES_TYPE || item.bytes.length !== ref.size)
                return [{ role: "user", content: [text(`${about} [Missing video frames]`)] }];
            pictures.push(...jpegs(item.bytes));
        }
        const call = { call_id: `call_${name}`, execution: "client", status: "completed" };
        return [
            { role: "user", content: [
                    text(`${about} ${clip.frames} frames at ${clip.fps} a second.${clip.sound ? "" : " It has no sound."} Read a shorter range for more frames a second and larger ones.`),
                    { type: "input_video_reference", execution: "client", video_id: name }, ...soundPart,
                ] },
            { type: "video_read_call", id: `vrc_${name}`, ...call, video_id: name, start_seconds: clip.start, end_seconds: clip.start + clip.seconds,
                modalities: ["frames"], frames: { fps: clip.fps, size: { width: clip.width, height: clip.height } }, compression: COMPRESSION },
            { type: "video_read_call_output", ...call, output: { frames: pictures.map((bytes, i) => ({
                        timestamp_seconds: clip.start + i / clip.fps, image_url: `data:image/jpeg;base64,${bytes.toString("base64")}`,
                    })) } },
        ];
    }
    async function contactSheets(clip, about, soundPart) {
        const step = clip.seconds / clip.frames;
        const content = [text(`${about} ${clip.frames} sampled frames, 3×3 grids in row-major order. Times in seconds. ${clip.sound ? "Soundtrack follows if within budget." : "No audio track."}`)];
        for (const [i, sheet] of clip.sheets.entries()) {
            const image = await load(sheet.uri.slice(prefix.length));
            if (!image || image.mimeType !== "image/jpeg" || image.bytes.length !== sheet.size) {
                content.push(text("[Missing video sheet]"));
                continue;
            }
            const times = Array.from({ length: Math.min(9, clip.frames - i * 9) }, (_, j) => (clip.start + (i * 9 + j) * step).toFixed(3));
            content.push(text(times.join(", ")), { type: "input_image", detail: "high", image_url: `data:image/jpeg;base64,${image.bytes.toString("base64")}` });
        }
        return { role: "user", content: [...content, ...soundPart] };
    }
}
/** Move each soundtrack the audio budget let through beside its frames, and declare `video_read`. */
export function finishVideos(payload) {
    if (!record(payload) || !Array.isArray(payload.input))
        return payload;
    const input = [...payload.input];
    let found = false;
    for (const [index, item] of input.entries()) {
        if (!record(item) || !Array.isArray(item.content) || !item.content.some((p) => p?.type === "input_video_reference"))
            continue;
        found = true;
        const audio = item.content.find((p) => p?.type === "input_audio");
        const call = input[index + 1], result = input[index + 2];
        if (!audio || !record(call) || call.type !== "video_read_call" || !record(result) || !record(result.output))
            continue;
        input[index] = { ...item, content: item.content.filter((p) => p !== audio) };
        input[index + 1] = { ...call, modalities: ["frames", "audio"] };
        input[index + 2] = { ...result, output: { ...result.output, audio: { start_seconds: call.start_seconds, audio_url: audio.audio_url } } };
    }
    if (!found)
        return payload;
    const own = Array.isArray(payload.tools) ? payload.tools : [];
    return {
        ...payload, input, tools: [...own, { type: "video_read", execution: "client" }],
        ...(payload.tool_choice === undefined || payload.tool_choice === "auto" || payload.tool_choice === "required"
            ? { tool_choice: onlyTools([...own, ...input.flatMap((item) => record(item) && (item.type === "additional_tools" || item.type === "tool_search_output") && Array.isArray(item.tools) ? item.tools : [])], payload.tool_choice === "required" ? "required" : "auto") } : {}),
    };
}
// Restricting the choice, unlike changing the tools, keeps the provider's prompt cache.
function onlyTools(tools, mode) {
    const allowed = new Map();
    for (const tool of tools) {
        if (!record(tool) || typeof tool.type !== "string")
            continue;
        const choice = typeof tool.name === "string" ? { type: tool.type, name: tool.name } : { type: tool.type };
        allowed.set(JSON.stringify(choice), choice);
    }
    return allowed.size ? { type: "allowed_tools", mode, tools: [...allowed.values()] } : "none";
}
