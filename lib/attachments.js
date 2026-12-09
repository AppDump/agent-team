// Attachments: files you drop into the chat, prepared so the agents can actually use them.
//   PDF, images, text  -> read directly by Claude Code's Read tool
//   Word / Excel       -> converted to Markdown (python-docx / openpyxl), original kept
//   Video              -> still frames every few seconds + a transcript of the audio
//   Audio              -> transcript
// Everything is stored in the project's team folder: <team>/attachments/<id>/
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { teamDir } from "./projects.js";

const run = promisify(execFile);
const IS_WIN = process.platform === "win32";

const KINDS = {
  pdf: ["pdf"],
  image: ["png", "jpg", "jpeg", "gif", "webp", "bmp"],
  word: ["docx"],
  excel: ["xlsx", "xlsm"],
  text: ["txt", "md", "csv", "tsv", "json", "log", "xml", "yaml", "yml", "html", "sql", "py", "js", "ts", "cs"],
  video: ["mp4", "mov", "webm", "mkv", "avi", "m4v", "wmv"],
  audio: ["mp3", "wav", "m4a", "ogg", "flac", "aac", "wma"],
};
export function kindOf(name) {
  const ext = path.extname(name).slice(1).toLowerCase();
  for (const [kind, exts] of Object.entries(KINDS)) if (exts.includes(ext)) return kind;
  return "other";
}

export class Attachments {
  constructor({ appRoot, getConfig, onUpdate }) {
    this.appRoot = appRoot;
    this.getConfig = getConfig;
    this.onUpdate = onUpdate;
    this.pending = new Map(); // id -> Promise of the finished manifest
  }

  #dir(project, id) {
    return path.join(teamDir(project), "attachments", id);
  }

  // Streams an upload to disk, then starts preparing it in the background.
  async save(project, originalName, req, maxBytes) {
    const name = cleanName(originalName);
    const id = `${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(4).toString("hex")}`;
    const dir = this.#dir(project, id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);

    let size = 0;
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(file);
      req.on("data", (c) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(); out.destroy(); reject(new Error(`File is larger than ${Math.round(maxBytes / 1e6)} MB.`)); }
      });
      req.on("error", reject);
      out.on("error", reject);
      out.on("finish", resolve);
      req.pipe(out);
    }).catch((e) => { fs.rmSync(dir, { recursive: true, force: true }); throw e; });

    const manifest = { id, name, file, size, kind: kindOf(name), status: "processing", notes: [] };
    this.#write(project, manifest);
    const p = this.#prepare(project, manifest)
      .catch((e) => { manifest.notes.push(`Preparing failed: ${e.message}`); })
      .then(() => { manifest.status = "ready"; this.#write(project, manifest); this.onUpdate?.(project, manifest); return manifest; });
    this.pending.set(`${project.id}/${id}`, p);
    p.finally(() => this.pending.delete(`${project.id}/${id}`));
    return manifest;
  }

  // Waits for any still-processing attachments, then returns their manifests.
  async ready(project, ids = []) {
    const out = [];
    for (const id of ids) {
      const p = this.pending.get(`${project.id}/${id}`);
      out.push(p ? await p : this.get(project, id));
    }
    return out.filter(Boolean);
  }

  get(project, id) {
    if (!/^[\w-]+$/.test(id)) return null;
    try { return JSON.parse(fs.readFileSync(path.join(this.#dir(project, id), "manifest.json"), "utf8")); }
    catch { return null; }
  }

  #write(project, m) {
    fs.writeFileSync(path.join(this.#dir(project, m.id), "manifest.json"), JSON.stringify(m, null, 2), "utf8");
  }

  async #prepare(project, m) {
    const dir = path.dirname(m.file);
    if (m.kind === "word" || m.kind === "excel") {
      const outFile = path.join(dir, `${path.parse(m.name).name}.md`);
      await this.#python(["extract_office.py", m.file, outFile], 120_000);
      m.text = outFile;
    } else if (m.kind === "video") {
      await this.#video(m, dir);
    } else if (m.kind === "audio") {
      // Convert to 16 kHz mono WAV first, the format the transcriber reads most reliably.
      const ffmpeg = findTool("ffmpeg");
      if (!ffmpeg) return this.#transcribe(m, m.file, dir);
      const wav = path.join(dir, "audio.wav");
      await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", m.file, "-vn", "-ac", "1", "-ar", "16000", "-y", wav], { timeout: 600_000 });
      await this.#transcribe(m, wav, dir);
      fs.rmSync(wav, { force: true });
    }
  }

  async #video(m, dir) {
    const ffmpeg = findTool("ffmpeg");
    const ffprobe = findTool("ffprobe");
    if (!ffmpeg || !ffprobe) { m.notes.push("ffmpeg isn't installed, so no frames or transcript were made."); return; }

    const { stdout } = await run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", m.file]);
    const duration = parseFloat(stdout) || 0;
    m.duration = Math.round(duration);

    // About 40 frames across the video, never more often than every 2 seconds.
    const every = Math.max(2, Math.min(30, Math.ceil(duration / 40) || 2));
    const framesDir = path.join(dir, "frames");
    fs.mkdirSync(framesDir, { recursive: true });
    await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", m.file,
      "-vf", `fps=1/${every},scale='min(1280,iw)':-2`, "-q:v", "4", path.join(framesDir, "f_%03d.jpg")],
      { timeout: 600_000 });
    // Rename so each frame says when it was taken: frame_007_at_00m21s.jpg
    const frames = fs.readdirSync(framesDir).filter((f) => f.startsWith("f_")).sort();
    frames.forEach((f, i) => {
      const t = Math.round(i * every + every / 2);
      const stamp = `${String(Math.floor(t / 60)).padStart(2, "0")}m${String(t % 60).padStart(2, "0")}s`;
      fs.renameSync(path.join(framesDir, f), path.join(framesDir, `frame_${String(i + 1).padStart(3, "0")}_at_${stamp}.jpg`));
    });
    m.frames = framesDir;
    m.frameCount = frames.length;
    m.frameEvery = every;

    // Audio track -> transcript (skipped when the video has no sound).
    const wav = path.join(dir, "audio.wav");
    try {
      await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", m.file, "-vn", "-ac", "1", "-ar", "16000", "-y", wav], { timeout: 600_000 });
    } catch { m.notes.push("The video has no audio track."); return; }
    await this.#transcribe(m, wav, dir);
    fs.rmSync(wav, { force: true });
  }

  async #transcribe(m, audioFile, dir) {
    const out = path.join(dir, "transcript.txt");
    try {
      await this.#python(["transcribe.py", audioFile, out], 1_800_000);
      m.transcript = out;
    } catch (e) {
      m.notes.push(/faster_whisper|No module/i.test(e.message)
        ? "No transcript: faster-whisper isn't installed (pip install faster-whisper)."
        : `No transcript: ${e.message.split("\n").slice(-1)[0]}`);
    }
  }

  async #python(args, timeout) {
    const py = this.getConfig().python || (IS_WIN ? "python" : "python3");
    const script = path.join(this.appRoot, "bin", args[0]);
    try {
      await run(py, [script, ...args.slice(1)], { timeout, maxBuffer: 10 * 1024 * 1024, windowsHide: true });
    } catch (e) {
      throw new Error((e.stderr || e.message || "").toString().trim().split("\n").slice(-3).join("\n"));
    }
  }
}

// What the agent is told about each file.
export function describeForPrompt(list) {
  if (!list.length) return "";
  const lines = ["", "---", "Ninj attached these files (saved on this machine). Look at them before answering:"];
  for (const m of list) {
    lines.push(`- **${m.name}** (${m.kind}, ${fmtSize(m.size)})`);
    lines.push(`  - Original: ${m.file}`);
    if (m.kind === "pdf") lines.push("  - Read it with the Read tool (use the pages parameter for long PDFs).");
    if (m.kind === "image") lines.push("  - View it with the Read tool.");
    if (m.text) lines.push(`  - Converted to Markdown: ${m.text}${m.kind === "excel" ? " (for calculations, load the original with openpyxl or pandas)" : ""}`);
    if (m.frames) lines.push(`  - ${m.frameCount} still frames, one every ${m.frameEvery}s (${fmtDuration(m.duration)} video), in: ${m.frames}. File names show the timestamp; view them with the Read tool.`);
    if (m.transcript) lines.push(`  - Audio transcript with timestamps: ${m.transcript}`);
    for (const n of m.notes || []) lines.push(`  - Note: ${n}`);
  }
  return lines.join("\n");
}

export function publicView(m) {
  return {
    id: m.id, name: m.name, size: m.size, kind: m.kind, status: m.status,
    summary: [
      m.text ? "converted to text" : null,
      m.frameCount ? `${m.frameCount} frames` : null,
      m.transcript ? "transcript" : null,
      ...(m.notes || []),
    ].filter(Boolean).join(" · "),
  };
}

function cleanName(name) {
  const base = path.basename(String(name || "file")).replace(/[^\w.\- ()]+/g, "_").replace(/^\.+/, "").slice(0, 120);
  return base || "file";
}

function fmtSize(n) {
  return n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
}
function fmtDuration(s = 0) {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// Finds ffmpeg/ffprobe on PATH, or where winget puts them (even if PATH is stale).
const toolCache = {};
export function findTool(name) {
  if (name in toolCache) return toolCache[name];
  const exe = IS_WIN ? `${name}.exe` : name;
  const candidates = [];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) if (dir) candidates.push(path.join(dir, exe));
  if (IS_WIN && process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", exe));
    const pkgs = path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Packages");
    try {
      for (const p of fs.readdirSync(pkgs).filter((d) => /ffmpeg/i.test(d))) {
        for (const sub of fs.readdirSync(path.join(pkgs, p))) candidates.push(path.join(pkgs, p, sub, "bin", exe));
      }
    } catch {}
  }
  const found = candidates.find((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } }) || null;
  if (found) toolCache[name] = found;   // don't cache "not found", so a fresh install is picked up
  return found;
}
