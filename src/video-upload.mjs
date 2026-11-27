import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rm, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { transaction } from "./db.mjs";
import { identifier, integer, missing, Problem, requireValue, shortText } from "./validation.mjs";

const chunkBytes = 4 * 1024 * 1024;
export const videoUploadLimit = 256 * 1024 * 1024;
const pendingLimit = videoUploadLimit * 8;
const lifetime = 24 * 3600_000;

export function createVideoUploads(db, mediaDirectory, importVideo, log, { requireDeclaration = false } = {}) {
  const directory = resolve(dirname(mediaDirectory), basename(mediaDirectory) + "-uploads");
  const busy = new Set();
  db.exec(
    "CREATE TABLE IF NOT EXISTS video_uploads (" +
    "id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_key TEXT NOT NULL, name TEXT NOT NULL, " +
    "declaration TEXT NOT NULL, total INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0, " +
    "touched INTEGER NOT NULL, receipt TEXT, UNIQUE(owner, request_key));" +
    "CREATE TABLE IF NOT EXISTS video_upload_chunks (" +
    "upload_id TEXT NOT NULL REFERENCES video_uploads(id) ON DELETE CASCADE, " +
    "part INTEGER NOT NULL, filename TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(upload_id, part));"
  );
  const find = db.prepare("SELECT * FROM video_uploads WHERE owner=? AND id=?");
  const findKey = db.prepare("SELECT * FROM video_uploads WHERE owner=? AND request_key=?");
  const part = db.prepare("SELECT * FROM video_upload_chunks WHERE upload_id=? AND part=?");
  const remove = db.prepare("DELETE FROM video_uploads WHERE id=?");
  const touch = db.prepare("UPDATE video_uploads SET touched=? WHERE id=?");
  const eraseFiles = id => rm(join(directory, id), { recursive: true, force: true });

  const details = row => ({
    id: row.id, size: row.total, received: row.received, chunkBytes,
    receipt: row.receipt ? JSON.parse(row.receipt) : null
  });
  function owned(owner, id) {
    identifier(id, "上传 ID");
    const row = find.get(owner, id);
    if (!row || row.touched <= Date.now() - lifetime) throw missing("上传任务");
    return row;
  }
  async function withSession(owner, id, work) {
    const row = owned(owner, id);
    if (busy.has(id)) throw new Problem(409, "upload_busy", "这份原片正在上传或导入，请稍后重复操作");
    busy.add(id);
    try {
      touch.run(Date.now(), id);
      return await work(row);
    } finally { busy.delete(id); }
  }

  let cleanup;
  function sweep() {
    if (!cleanup) {
      cleanup = (async () => {
        for (const row of db.prepare("SELECT id FROM video_uploads WHERE touched<=?").all(Date.now() - lifetime)) {
          if (busy.has(row.id)) continue;
          busy.add(row.id);
          try {
            await eraseFiles(row.id);
            remove.run(row.id);
          } catch (error) { log.error({ event: "video_upload_cleanup_failed", error: error.message }); }
          finally { busy.delete(row.id); }
        }
      })().finally(() => { cleanup = null; });
    }
    return cleanup;
  }
  const timer = setInterval(sweep, 3600_000);
  timer.unref();

  async function begin(owner, key, input) {
    requireValue(typeof key === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(key), "请求缺少有效幂等标识");
    const name = shortText(input.name, "文件名", 250, true);
    requireValue(!/[\\/\x00-\x1f]/.test(name) && /\.mp4$/i.test(name), "请选择 MP4 片段");
    const size = integer(input.size, 1, videoUploadLimit, "文件大小");
    let declaration = null;
    if (requireDeclaration || input.source !== undefined || input.rights !== undefined) {
      requireValue(["original", "licensed", "public_domain"].includes(input.rights), "请选择使用授权");
      declaration = { rights: input.rights, source: shortText(input.source, "素材来源", 300, true) };
    }
    const decoded = JSON.stringify(declaration);
    await sweep();
    return transaction(db, () => {
      const old = findKey.get(owner, key);
      if (old) {
        if (old.name !== name || old.total !== size || old.declaration !== decoded) {
          throw new Problem(409, "upload_conflict", "此上传请求已用于另一份素材，请重新选择文件");
        }
        return details(owned(owner, old.id));
      }
      const count = db.prepare("SELECT count(*) AS n FROM video_uploads WHERE owner=? AND receipt IS NULL").get(owner).n;
      const total = db.prepare("SELECT coalesce(sum(total),0) AS n FROM video_uploads WHERE receipt IS NULL").get().n;
      if (count >= 2 || total + size > pendingLimit) {
        throw new Problem(429, "upload_quota", "待完成的上传已达上限。请先完成或取消已有上传");
      }
      const id = randomUUID();
      db.prepare("INSERT INTO video_uploads (id, owner, request_key, name, declaration, total, touched) VALUES (?,?,?,?,?,?,?)")
        .run(id, owner, key, name, decoded, size, Date.now());
      return details(find.get(owner, id));
    });
  }

  async function savePart(req, owner, id, partNumber) {
    return withSession(owner, id, async row => {
      if (row.receipt) { req.resume(); return details(row); }
      const index = integer(partNumber, 0, Math.ceil(row.total / chunkBytes) - 1, "分块序号");
      if (index * chunkBytes > row.received) {
        throw new Problem(409, "upload_offset", "请从服务器已收到的位置继续", { received: row.received });
      }
      const expected = Math.min(chunkBytes, row.total - index * chunkBytes);
      if (req.headers["content-type"]?.toLowerCase() !== "application/octet-stream") {
        throw new Problem(415, "upload_content_type", "分块须使用 application/octet-stream");
      }
      if (req.headers["content-length"] !== undefined && Number(req.headers["content-length"]) !== expected) {
        throw new Problem(400, "upload_chunk_size", "分块字节数与声明不符");
      }
      const folder = join(directory, id);
      await mkdir(folder, { recursive: true });
      const name = randomUUID() + ".part", path = join(folder, name);
      const hash = createHash("sha256");
      try {
        const file = await open(path, "wx");
        try {
          let written = 0;
          for await (const bytes of req.iterator({ destroyOnReturn: false })) {
            if (written + bytes.length > expected) throw new Problem(400, "upload_chunk_size", "分块字节数与声明不符");
            hash.update(bytes);
            for (let offset = 0; offset < bytes.length;) {
              const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset);
              if (!bytesWritten) throw new Error("short disk write");
              offset += bytesWritten;
            }
            written += bytes.length;
          }
          if (written !== expected) throw new Problem(400, "upload_chunk_size", "分块字节数与声明不符");
          await file.sync();
        } finally { await file.close(); }
        const digest = hash.digest("hex");
        return transaction(db, () => {
          const prior = part.get(id, index);
          if (prior) {
            if (prior.digest !== digest) throw new Problem(409, "upload_chunk_conflict", "此分块的已保存内容与重传不同");
            return details(find.get(owner, id));
          }
          const current = find.get(owner, id);
          if (!current || current.received !== index * chunkBytes || current.receipt) {
            throw new Problem(409, "upload_offset", "请从服务器已收到的位置继续", { received: current?.received });
          }
          db.prepare("INSERT INTO video_upload_chunks VALUES (?,?,?,?)").run(id, index, name, digest);
          db.prepare("UPDATE video_uploads SET received=received+?, touched=? WHERE id=?").run(expected, Date.now(), id);
          return details(find.get(owner, id));
        });
      } catch (error) {
        if (req.aborted) throw new Problem(400, "upload_interrupted", "分块上传中断");
        throw error;
      } finally {
        if (part.get(id, index)?.filename !== name) await unlink(path).catch(() => {});
      }
    });
  }

  async function finish(owner, id, claim) {
    return withSession(owner, id, async row => {
      if (row.receipt) return JSON.parse(row.receipt);
      if (row.received !== row.total) throw new Problem(409, "upload_incomplete", "请上传剩余分块后再导入");
      const files = db.prepare("SELECT filename, digest FROM video_upload_chunks WHERE upload_id=? ORDER BY part").all(id);
      const folder = join(directory, id), path = join(folder, randomUUID() + ".mp4");
      try {
        const chunks = async function* () {
          for (const file of files) {
            const hash = createHash("sha256");
            for await (const bytes of createReadStream(join(folder, file.filename))) {
              hash.update(bytes);
              yield bytes;
            }
            if (hash.digest("hex") !== file.digest) {
              throw new Problem(422, "upload_chunk_corrupt", "暂存分块校验失败，请取消后重新上传");
            }
          }
        };
        await pipeline(Readable.from(chunks()), createWriteStream(path, { flags: "wx" }));
        const result = await importVideo({
          path, originalName: row.name, declaration: JSON.parse(row.declaration)
        }, owner, "staged-video-" + id, claim);
        transaction(db, () => {
          db.prepare("UPDATE video_uploads SET receipt=?, touched=? WHERE id=?").run(JSON.stringify(result), Date.now(), id);
          db.prepare("DELETE FROM video_upload_chunks WHERE upload_id=?").run(id);
        });
        await eraseFiles(id).catch(error => log.error({ event: "video_upload_cleanup_failed", error: error.message }));
        return result;
      } finally { await unlink(path).catch(() => {}); }
    });
  }

  return {
    begin, savePart, finish,
    status: (owner, id) => details(owned(owner, id)),
    cancel: (owner, id) => withSession(owner, id, async row => {
      if (row.receipt) throw new Problem(409, "upload_finished", "原片已导入，请在项目列表管理");
      await eraseFiles(id);
      remove.run(id);
      return { cancelled: true };
    }),
    async close() {
      clearInterval(timer);
      await cleanup;
    }
  };
}

