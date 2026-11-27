import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Problem } from "../validation.mjs";
import { renderTimeout } from "./render.mjs";
import { maxShotSubtitles } from "./store.mjs";

const runFile = promisify(execFile);
const stamp = /^(\d{2}):([0-5]\d):([0-5]\d)[,.](\d{3})$/u;
const invalid = () => new Problem(422, "invalid_transcript", "转写结果的格式或时码有误，请检查本地识别引擎");

function milliseconds(value) {
  const match = stamp.exec(value);
  if (!match) throw invalid();
  const [hours, minutes, seconds, millis] = match.slice(1).map(Number);
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

export function parseTranscriptSrt(input, durationMs) {
  const normalized = input.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").trim();
  if (!normalized) return [];
  const cues = [];
  for (const block of normalized.split(/\n[ \t]*\n+/u)) {
    const [number, timestamps, ...lines] = block.split("\n");
    const match = timestamps?.trim().split(/\s+-->\s+/u);
    const text = lines.map(line => line.trim()).filter(Boolean).join(" ");
    if (!/^\d+$/u.test(number.trim()) || match?.length !== 2 || !text || text.length > 500) throw invalid();
    const startMs = milliseconds(match[0]), endMs = milliseconds(match[1]);
    if (endMs <= startMs) throw invalid();
    if (startMs < durationMs) cues.push({ startMs, endMs: Math.min(endMs, durationMs), text });
  }
  if (cues.length > maxShotSubtitles) {
    throw new Problem(422, "transcript_too_long", "转写片段过多，请先将原视频拆成较短片段");
  }
  return cues.sort((left, right) => left.startMs - right.startMs);
}

export function createSourceTranscriber(env = process.env, execute = runFile) {
  const cli = env.STORYPILOT_WHISPER_BIN;
  const model = env.STORYPILOT_WHISPER_MODEL;
  const ffmpeg = env.STORYPILOT_FFMPEG || "ffmpeg";
  const language = env.STORYPILOT_WHISPER_LANGUAGE || "auto";
  const ready = Boolean(cli && model);
  return {
    ready,
    async transcribe(filename, durationMs) {
      if (!ready) throw new Problem(503, "transcript_unavailable", "本机尚未配置 Whisper 转写");
      const directory = await mkdtemp(join(tmpdir(), "storypilot-transcript-"));
      const audio = join(directory, "source.wav");
      const output = join(directory, "captions");
      const options = { signal: AbortSignal.timeout(renderTimeout), windowsHide: true, maxBuffer: 512 * 1024 };
      try {
        try {
          await execute(ffmpeg, ["-v", "error", "-nostdin", "-i", resolve(filename), "-map", "0:a:0",
            "-t", String(durationMs / 1000), "-vn", "-ac", "1", "-ar", "16000", "-af", "aresample=16000:async=1:first_pts=0",
            "-c:a", "pcm_s16le", audio], options);
        } catch (error) {
          if (options.signal.aborted) throw new Problem(504, "transcript_timeout", "转写超时，请重试或先缩短原片");
          throw new Problem(422, "unreadable_source_audio", "原片没有可读取的音轨，请检查视频文件");
        }
        try {
          await execute(cli, ["-m", resolve(model), "-f", audio, "-l", language, "-osrt", "-of", output, "-np"], options);
          if ((await stat(output + ".srt")).size > 512 * 1024) throw invalid();
        } catch (error) {
          if (options.signal.aborted) throw new Problem(504, "transcript_timeout", "转写超时，请重试或先缩短原片");
          if (error instanceof Problem) throw error;
          throw new Problem(503, "transcript_engine_failed", "本地转写未完成，请检查 Whisper 程序和模型文件");
        }
        return parseTranscriptSrt(await readFile(output + ".srt", "utf8"), durationMs);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  };
}
