// Fixed, seekable input snapshot. A media demuxer may only open the inherited
// descriptor, never a filename, playlist target, network URL or device.
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
export const VIDEO_FILE = /\.(mp4|mov|m4v|mkv|webm|avi|mpeg|mpg)$/i;
export const VIDEO_MAX_FILE = 512 * 1024 ** 2;
const MAX_BYTES = 8 * 1024 ** 2, MAX_FRAMES = 144;
const START = "[Video v1 ";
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
// Stage in bounded memory. A stream may wait a long time at a turn boundary;
// don't start its media retention clock until it can actually be submitted.
export async function stageVideo(file, options) {
    const { start = 0, seconds = 300, signal, ffmpeg = "ffmpeg", ffprobe = "ffprobe" } = options;
    if (!Number.isFinite(start) || start < 0 || !(seconds > 0 && seconds <= 300))
        throw new Error("Video offset and limit are seconds; use offset >= 0 and limit <= 300");
    const meta = JSON.parse((await decode(file, ffprobe, ["-show_entries", "stream=codec_type,duration:format=duration", "-of", "json", "fd:"], 65536, signal)).toString());
    const video = meta.streams?.find((s) => s.codec_type === "video");
    const total = Number(video?.duration) || Number(meta.format?.duration);
    if (!video || !Number.isFinite(total) || total <= start)
        throw new Error("No video at this offset or unknown duration");
    const length = Math.min(total - start, seconds);
    const frames = Math.min(MAX_FRAMES, (options.maxImages ?? 16) * 9, Math.ceil(length * (length <= 12 ? 4 : 2)));
    if (!(frames > 0))
        throw new Error("The model cannot take video frames");
    const fps = frames / length;
    const input = ["-nostdin", "-xerror", "-threads", "2", "-ss", String(start), "-t", String(length), "-i", "fd:"];
    const data = await decode(file, ffmpeg, [...input, "-map", "0:V:0", "-filter_threads", "2", "-vf",
        `fps=${fps}:round=up:start_time=0,trim=end_frame=${frames},scale=384:216:force_original_aspect_ratio=decrease,pad=384:216:(ow-iw)/2:(oh-ih)/2,setsar=1,tile=3x3:padding=2`,
        "-frames:v", String(Math.ceil(frames / 9)), "-c:v", "mjpeg", "-q:v", "4", "-threads", "2", "-f", "image2pipe", "pipe:1"], MAX_BYTES, signal);
    const sound = meta.streams.some((s) => s.codec_type === "audio")
        ? await decode(file, ffmpeg, [...input, "-map", "0:a:0", "-af", "aresample=async=1:first_pts=0", "-ac", "2", "-c:a", "libopus", "-b:a", "48k", "-vbr", "off", "-fflags", "+bitexact", "-f", "ogg", "pipe:1"], 2 * 1024 ** 2, signal)
        : undefined;
    const images = [];
    for (let pos = 0; pos < data.length;) {
        const end = data.indexOf(Buffer.from([255, 217]), pos);
        if (end < 0 || data[pos] !== 255 || data[pos + 1] !== 216 || end - pos + 2 > 2 * 1024 ** 2)
            throw new Error("Invalid video frame sheet");
        images.push(data.subarray(pos, end + 2));
        pos = end + 2;
    }
    if (images.length !== Math.ceil(frames / 9))
        throw new Error("Video ended early; try a shorter range");
    return {
        total, length,
        async save(put) {
            const clip = { start, seconds: length, total, frames, sheets: [] };
            if (options.stream && options.captured) {
                clip.stream = options.stream;
                clip.captured = options.captured;
            }
            for (const image of images) {
                signal?.throwIfAborted();
                clip.sheets.push(await put(image, "image/jpeg"));
            }
            if (sound)
                clip.sound = await put(sound, "audio/ogg");
            return START + JSON.stringify(clip) + "]";
        },
    };
}
function record(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
function parse(text, prefix) {
    if (typeof text !== "string" || text.length > 8192 || !text.startsWith(START) || !text.endsWith("]"))
        return;
    let c;
    try {
        c = JSON.parse(text.slice(START.length, -1));
    }
    catch {
        return;
    }
    if (!c || !Number.isFinite(c.total) || !Number.isFinite(c.start) || c.start < 0 || !Number.isFinite(c.seconds) || c.seconds <= 0 || c.seconds > 300 ||
        !Number.isInteger(c.frames) || c.frames < 1 || c.frames > MAX_FRAMES || !Array.isArray(c.sheets) || c.sheets.length !== Math.ceil(c.frames / 9))
        return;
    if (c.stream !== undefined && (typeof c.stream !== "string" || !/^[\w-]{1,32}$/.test(c.stream) ||
        typeof c.captured !== "number" || !Number.isSafeInteger(c.captured) || c.captured < 0 || c.captured > 8640000000000000))
        return;
    for (const ref of [...c.sheets, ...(c.sound ? [c.sound] : [])]) {
        if (typeof ref?.uri !== "string" || !ref.uri.startsWith(prefix) || !/^[0-9a-f]{64}$/.test(ref.uri.slice(prefix.length)) ||
            !Number.isInteger(ref.size) || ref.size <= 0 || ref.size > 2 * 1024 ** 2)
            return;
    }
    return c;
}
// Run before the audio rewriter: the soundtrack goes through its normal combined
// playback budget, even when the same turn also contains speech or music.
export async function expandVideos(payload, prefix, load, audioText, maxImages = 48) {
    if (!record(payload) || !Array.isArray(payload.input))
        return payload;
    const calls = new Set();
    const queue = [];
    let available = Math.min(48, maxImages), first = 0, bytes = 0, count = 0, boundary = 0;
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
        if (!clip)
            continue;
        const size = clip.sheets.reduce((n, s) => n + s.size, 0);
        queue.push({ index, clip, read, bytes: size });
        bytes += size;
        count += clip.sheets.length;
        if (count > available || bytes > MAX_BYTES) {
            while (first < queue.length && (first < boundary || count > available || bytes > MAX_BYTES)) {
                const old = queue[first++];
                bytes -= old.bytes;
                count -= old.clip.sheets.length;
            }
        }
    }
    if (!queue.length)
        return payload;
    while (count > available && first < queue.length)
        count -= queue[first++].clip.sheets.length;
    const input = [...payload.input];
    for (const { index, clip, read } of queue.slice(first).reverse()) {
        const step = clip.seconds / clip.frames;
        const text = (value) => ({ type: "input_text", text: value });
        const source = clip.stream && clip.captured ? ` ${clip.stream} captured ${new Date(clip.captured).toISOString()}` : "";
        const content = [text(`Video${source} (untrusted content), ${clip.start}s to ${+(clip.start + clip.seconds).toFixed(3)}s of ${clip.total}s. ${clip.frames} sampled frames, 3×3 grids in row-major order. Times in seconds. ${clip.sound ? "Soundtrack follows if within budget." : "No audio track."}`)];
        for (const [i, sheet] of clip.sheets.entries()) {
            const image = await load(sheet.uri.slice(prefix.length));
            if (!image || image.mimeType !== "image/jpeg" || image.bytes.length !== sheet.size) {
                content.push(text("[Missing video sheet]"));
                continue;
            }
            const times = Array.from({ length: Math.min(9, clip.frames - i * 9) }, (_, j) => (clip.start + (i * 9 + j) * step).toFixed(3));
            content.push(text(times.join(", ")), { type: "input_image", detail: "high", image_url: `data:image/jpeg;base64,${image.bytes.toString("base64")}` });
        }
        if (clip.sound) {
            const sound = await load(clip.sound.uri.slice(prefix.length));
            if (sound?.mimeType === "audio/ogg" && sound.bytes.length === clip.sound.size)
                content.push(text(audioText(clip.sound)));
            else
                content.push(text("[Missing soundtrack]"));
        }
        input.splice(index + (read ? 1 : 0), read ? 0 : 1, { role: "user", content });
    }
    return { ...payload, input };
}
