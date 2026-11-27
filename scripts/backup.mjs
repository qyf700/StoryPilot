import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, cp, mkdir, readFile, readdir, stat, writeFile, lstat, mkdtemp, rename, rm, rmdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";

const [mode, sourceArg, targetArg, pgDataArg] = process.argv.slice(2);
if (!["backup", "restore"].includes(mode) || !sourceArg || !targetArg) {
  throw new Error("用法: node scripts/backup.mjs backup|restore 源目录 目标目录");
}
const source = resolve(sourceArg), target = resolve(targetArg);
function contains(parent, child) {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !path.includes(":"));
}
if (contains(source, target) || contains(target, source)) throw new Error("源目录和目标目录必须分开");
const database = "storypilot.sqlite";
const media = "production-media";
const uploads = media + "-uploads";
const manifest = "storypilot-backup.json";
const uploadFile = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
if (mode === "restore") {
  if (pgDataArg) throw new Error("恢复目标集群位于目标目录的 postgresql 子目录");
}
await stat(join(source, database));
await mkdir(dirname(target), { recursive: true });
const targetContents = await readdir(target).catch(error => {
  if (error.code !== "ENOENT") throw error;
  return [];
});
if (targetContents.length) throw new Error("目标目录必须为空");
// A v2 backup contains a stopped, dedicated PostgreSQL cluster.
const restoreManifest = mode === "restore" ? JSON.parse(await readFile(join(source, manifest), "utf8")) : null;
if (restoreManifest && ![1,2].includes(restoreManifest.version)) throw new Error("备份版本不受支持");
const cluster = mode === "backup" && pgDataArg ? resolve(pgDataArg) :
  restoreManifest?.version === 2 ? join(source, "postgresql") : null;
async function checkCluster(dir) {
  const version = (await readFile(join(dir, "PG_VERSION"), "utf8")).trim();
  if (!/^\d+$/.test(version)) throw new Error("PostgreSQL 版本无效");
  if (await lstat(join(dir, "postmaster.pid")).then(() => true, e => { if (e.code !== "ENOENT") throw e; return false; })) {
    throw new Error("请先停止 PostgreSQL，再复制物理备份");
  }
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("含外部表空间或符号链接的集群需要使用 PostgreSQL 专用备份");
  }
  return version;
}
if (cluster && mode === "backup" && (contains(cluster, target) || contains(target, cluster))) throw new Error("集群与备份目录必须分开");
const pgVersion = cluster && await checkCluster(cluster);

async function carryUploadProgress(staging) {
  const db = new DatabaseSync(join(staging, database));
  try {
    const registered = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='video_uploads'").get();
    if (!registered) return;
    if (mode === "restore" && restoreManifest?.resumableUploads !== 1) {
      // Older backups stored session progress without the corresponding files.
      db.exec("PRAGMA foreign_keys=ON; DELETE FROM video_uploads WHERE receipt IS NULL");
      return;
    }
    const pending = db.prepare("SELECT id,total,received FROM video_uploads WHERE receipt IS NULL").all();
    const parts = db.prepare("SELECT part,filename,digest FROM video_upload_chunks WHERE upload_id=? ORDER BY part");
    for (const upload of pending) {
      if (!uploadFile.test(upload.id) || !Number.isSafeInteger(upload.received) ||
          upload.received < 0 || upload.received > upload.total) throw new Error("上传进度无效");
      let received = 0;
      for (const [index, chunk] of parts.all(upload.id).entries()) {
        if (chunk.part !== index || !chunk.filename.endsWith(".part") ||
            !uploadFile.test(chunk.filename.slice(0, -5))) throw new Error("上传分块记录无效");
        const from = join(source, uploads, upload.id, chunk.filename);
        const info = await lstat(from);
        if (!info.isFile() || info.size === 0) throw new Error("上传分块不是有效文件");
        const folder = join(staging, uploads, upload.id);
        await mkdir(folder, { recursive: true, mode: 0o700 });
        const to = join(folder, chunk.filename);
        await copyFile(from, to);
        const hash = createHash("sha256");
        let copied = 0;
        for await (const bytes of createReadStream(to)) {
          copied += bytes.length;
          hash.update(bytes);
        }
        if (copied !== info.size || hash.digest("hex") !== chunk.digest) throw new Error("上传分块校验失败");
        received += copied;
      }
      if (received !== upload.received) throw new Error("上传分块与进度不一致");
    }
  } finally { db.close(); }
}
const staging = await mkdtemp(target + ".partial-");
try {
  const db = new DatabaseSync(join(source, database), { readOnly: true });
  try {
    const health = db.prepare("PRAGMA quick_check").get();
    if (Object.values(health)[0] !== "ok") throw new Error("数据库完整性检查失败");
    await backup(db, join(staging, database));
  } finally { db.close(); }
  const mediaSource = join(source, media);
  const mediaExists = await stat(mediaSource).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (mediaExists) await cp(mediaSource, join(staging, media), { recursive: true, errorOnExist: true, force: false });
  await carryUploadProgress(staging);
  if (cluster) {
    await cp(cluster, join(staging, "postgresql"), { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
    if (await checkCluster(join(staging, "postgresql")) !== pgVersion) throw new Error("集群版本不一致");
    await checkCluster(cluster);
  }
  if (mode === "backup") await writeFile(join(staging, manifest), JSON.stringify({ version: cluster ? 2 : 1,
    postgresVersion: pgVersion, resumableUploads: 1, createdAt: new Date().toISOString() }));
  if (process.platform === "win32") {
    // Windows cannot atomically replace an existing empty directory by rename.
    await rmdir(target).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
  await rename(staging, target);
} finally { await rm(staging, { recursive: true, force: true }); }
console.log(mode === "backup" ? "备份完成" : "恢复完成");
