import { randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { copyFile, link, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import { crc32 } from "node:zlib";
import { Problem, requireValue, shortText } from "../validation.mjs";

export const mediaLimit = 32 * 1024 * 1024;

function mp4Duration(bytes) {
  function find(start, end, type) {
    for (let at = start; at + 8 <= end;) {
      let length = bytes.readUInt32BE(at);
      const tag = bytes.toString("ascii", at + 4, at + 8);
      let header = 8;
      if (length === 1 && at + 16 <= end) {
        length = Number(bytes.readBigUInt64BE(at + 8)); header = 16;
      }
      if (!length) length = end - at;
      if (length < header || at + length > end) return null;
      if (tag === type) return [at + header, at + length];
      at += length;
    }
    return null;
  }
  const moov = find(0, bytes.length, "moov");
  const mvhd = moov && find(...moov, "mvhd");
  if (!mvhd) return null;
  const [at, end] = mvhd;
  const v = bytes[at];
  const offset = at + (v === 1 ? 20 : 12);
  if (![0, 1].includes(v) || end < offset + (v ? 12 : 8)) return null;
  const scale = bytes.readUInt32BE(offset);
  const ticks = v ? Number(bytes.readBigUInt64BE(offset + 4)) : bytes.readUInt32BE(offset + 4);
  if (!scale || !ticks) return null;
  return Math.round(ticks * 1000 / scale);
}

function mediaFormat(bytes, slot) {
  if (slot === "frame" || slot === "referenceImage") {
    if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) && bytes.toString("ascii", 12, 16) === "IHDR") return ["image/png", "png", null];
    if (bytes.length > 4 && bytes[0] === 255 && bytes[1] === 216 && bytes.at(-2) === 255 && bytes.at(-1) === 217) return ["image/jpeg", "jpg", null];
    if (bytes.length >= 20 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return ["image/webp", "webp", null];
  }
  if (slot === "video" && bytes.toString("ascii", 4, 8) === "ftyp") {
    const duration = mp4Duration(bytes);
    if (duration > 0 && duration <= 120000) return ["video/mp4", "mp4", duration];
  }
  if (["audio", "speech", "music"].includes(slot)) {
    if (bytes.length >= 44 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WAVE") return ["audio/wav", "wav", null];
    if (bytes.length >= 16 && (bytes.toString("ascii", 0, 3) === "ID3" || (bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0))) return ["audio/mpeg", "mp3", null];
  }
  throw new Problem(422, "unsupported_media", "请使用 PNG、JPEG、WebP、MP4 或 WAV/MP3，并检查文件内容与时长");
}

export async function limitedBytes(stream, limit) {
  const parts = [];
  let length = 0;
  for await (const part of stream) {
    length += part.length;
    if (length > limit) throw new Problem(413, "media_too_large", "素材超出大小上限");
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts);
}

export async function readUpload(req, requireDeclaration = false) {
  const contentType = req.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data;")) throw new Problem(415, "multipart_required", "上传须使用 multipart/form-data");
  let form;
  const body = await limitedBytes(req.iterator({ destroyOnReturn: false }), mediaLimit + 65536).catch(error => { req.resume(); throw error; });
  try {
    form = await new Response(body, { headers: { "Content-Type": contentType } }).formData();
  } catch {
    throw new Problem(400, "invalid_upload", "无法读取上传数据");
  }
  const file = form.get("file");
  requireValue(file && typeof file.arrayBuffer === "function", "请选择上传文件");
  let declaration = null;
  if (requireDeclaration || form.has("rights") || form.has("source")) {
    const rights = form.get("rights");
    requireValue(["original","licensed","public_domain"].includes(rights),"请选择使用授权");
    declaration = {rights, source:shortText(form.get("source"),"素材来源",300,true)};
  }
  return { declaration, originalName:file.name, targetId: form.get("targetId"), slot: form.get("slot"), baseEpisodeRevisionId: form.get("baseEpisodeRevisionId"),
    bytes: Buffer.from(await file.arrayBuffer()) };
}

export function createFiles(directory) {
  return {
    path: name => join(directory, name),
    async save(bytes, slot, measure) {
      requireValue(bytes.length > 0 && bytes.length <= mediaLimit, "素材须小于 32 MB");
      const [mime, ext, durationMs] = mediaFormat(bytes, slot);
      await mkdir(directory, { recursive: true });
      const filename = randomUUID() + "." + ext;
      await writeFile(join(directory, filename), bytes, { flag: "wx" });
      try { return { filename, mime, durationMs: measure ? await measure(join(directory, filename)) : durationMs }; }
      catch (error) { await unlink(join(directory, filename)).catch(() => {}); throw error; }
    },
    async saveVideoAtPath(source, measure) {
      const file = await open(source, "r");
      try {
        const header = Buffer.alloc(8);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        if (bytesRead !== header.length || header.toString("ascii", 4, 8) !== "ftyp") {
          throw new Problem(422, "unsupported_media", "请选择有效的 MP4 文件");
        }
      } finally { await file.close(); }
      const durationMs = await measure(source);
      await mkdir(directory, { recursive: true });
      const filename = randomUUID() + ".mp4";
      const target = join(directory, filename);
      try { await link(source, target); }
      catch (error) {
        if (!["EXDEV", "EPERM", "ENOSYS", "ENOTSUP"].includes(error.code)) throw error;
        await copyFile(source, target, constants.COPYFILE_EXCL);
      }
      return { filename, mime: "video/mp4", durationMs };
    },
    remove: name => unlink(join(directory, name)).catch(() => {}),
    async deliver(req, res, filename, mime, attachment) {
      const path = join(directory, filename);
      let size;
      try { size = (await stat(path)).size; } catch { throw new Problem(404, "media_missing", "素材文件不存在"); }
      const headers = { "Content-Type": mime, "Accept-Ranges": "bytes", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
      if (attachment) {
        const fallback = attachment.replace(/[^\x20-\x7e]|["\\]/g, "_");
        const encoded = encodeURIComponent(attachment).replace(/['()*]/g, char => "%" + char.charCodeAt(0).toString(16));
        headers["Content-Disposition"] = "attachment; filename=\"" + fallback + "\"; filename*=UTF-8''" + encoded;
      }
      let start = 0, end = size - 1;
      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (match && (match[1] || match[2])) {
          start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
          end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end;
        }
        if (!match || (!match[1] && !match[2]) || start > end || start >= size) {
          res.writeHead(416, { "Content-Range": "bytes */" + size }).end();
          return;
        }
        headers["Content-Range"] = "bytes " + start + "-" + end + "/" + size;
      }
      headers["Content-Length"] = end - start + 1;
      res.writeHead(range ? 206 : 200, headers);
      if (!size) return res.end();
      await finished(createReadStream(path, { start, end }).on("error", error => res.destroy(error)).pipe(res));
    }
  };
}

function header(size, signature) {
  const bytes = Buffer.alloc(size);
  bytes.writeUInt32LE(signature);
  return bytes;
}

export async function writeZip(files, exportId, entries) {
  const name = exportId + ".zip";
  const path = files.path(name);
  await mkdir(join(path, ".."), { recursive: true });
  const tmp = path + "." + randomUUID() + ".tmp";
  const out = createWriteStream(tmp, { flags: "wx" });
  const done = finished(out);
  done.catch(() => {});
  let offset = 0;
  const directory = [];
  const append = async buffer => {
    if (!out.write(buffer)) await once(out, "drain");
    offset += buffer.length;
  };
  try {
    for (const entry of entries) {
      const label = Buffer.from(entry.name);
      const bytes = entry.filename ? await readFile(files.path(entry.filename)) : Buffer.from(entry.text);
      if (offset + bytes.length > 1024 * 1024 * 1024) throw new Problem(413, "export_too_large", "制作包超过 1 GiB");
      const checksum = crc32(bytes);
      const row = header(46, 0x02014b50);
      row.writeUInt16LE(20, 4); row.writeUInt16LE(20, 6); row.writeUInt16LE(0x800, 8);
      row.writeUInt16LE(33, 14);
      row.writeUInt32LE(checksum, 16); row.writeUInt32LE(bytes.length, 20); row.writeUInt32LE(bytes.length, 24);
      row.writeUInt16LE(label.length, 28); row.writeUInt32LE(offset, 42);
      directory.push(row, label);
      const local = header(30, 0x04034b50);
      local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6); local.writeUInt16LE(33, 12);
      local.writeUInt32LE(checksum, 14); local.writeUInt32LE(bytes.length, 18); local.writeUInt32LE(bytes.length, 22);
      local.writeUInt16LE(label.length, 26);
      await append(local); await append(label); await append(bytes);
    }
    const location = offset;
    for (const part of directory) await append(part);
    const trailer = header(22, 0x06054b50);
    trailer.writeUInt16LE(entries.length, 8); trailer.writeUInt16LE(entries.length, 10);
    trailer.writeUInt32LE(offset - location, 12); trailer.writeUInt32LE(location, 16);
    await append(trailer);
    out.end();
    await done;
    await rename(tmp, path);
    return name;
  } catch (error) {
    out.destroy();
    await done.catch(() => {});
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

export function makeProvider(env = process.env) {
  let endpoint;
  if (env.STORYPILOT_MEDIA_URL) {
    const url = new URL(env.STORYPILOT_MEDIA_URL);
    if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) {
      throw new Error("STORYPILOT_MEDIA_URL must be HTTPS or local HTTP");
    }
    endpoint = url.href.replace(/\/$/, "");
  }
  const headers = env.STORYPILOT_MEDIA_KEY ? { Authorization: "Bearer " + env.STORYPILOT_MEDIA_KEY } : {};
  async function request(path, options = {}) {
    const response = await fetch(endpoint + path, { ...options, headers: { ...headers, ...options.headers },
      signal: AbortSignal.timeout(30000), redirect: "error" });
    if (!response.ok) {
      const error = new Error("媒体服务返回 HTTP " + response.status);
      error.definitive = response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status);
      throw error;
    }
    return response;
  }
  return {
    ready: Boolean(endpoint),
    motionReference:env.STORYPILOT_MOTION_REFERENCE==="1",
    reportsSubmission: true,
    async submit(job, refs, onSubmit) {
      const attachments = [];
      for (const { versionId, path, mime } of refs) {
        attachments.push({ versionId, mime, dataBase64: (await readFile(path)).toString("base64") });
      }
      const body = JSON.stringify({ kind: job.kind, input: job.input, ...(job.draftProfile?{profile:job.draftProfile}:{}), attachments });
      onSubmit?.();
      const result = await (await request("/jobs", { method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": job.id },
        body })).json();
      if (typeof result.jobId !== "string" || !result.jobId) throw new Error("媒体服务未返回任务编号");
      return result.jobId;
    },
    async status(jobId) {
      const value = await (await request("/jobs/" + encodeURIComponent(jobId))).json();
      if (!["queued", "running", "succeeded", "failed"].includes(value.status)) throw new Error("媒体服务返回了未知状态");
      return value;
    },
    async download(jobId) {
      const result = await request("/jobs/" + encodeURIComponent(jobId) + "/result");
      return limitedBytes(result.body, mediaLimit);
    }
  };
}
