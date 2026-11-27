import { transaction } from "../db.mjs";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { deflateRaw, inflateRaw } from "node:zlib";

const pack = promisify(deflateRaw);
const unpack = promisify(inflateRaw);
const digest = (video, audio, timing = "") => createHash("sha256").update(video).update(audio).update(timing ?? "").digest("hex");

export function createRoughCache(db) {
  transaction(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS rough_cut_segments (
    episode_id TEXT NOT NULL REFERENCES production_episodes(id) ON DELETE CASCADE,
    shot_id TEXT NOT NULL, signature TEXT NOT NULL, checksum TEXT NOT NULL,
    video BLOB NOT NULL, audio BLOB NOT NULL, timing TEXT, PRIMARY KEY(episode_id,shot_id)
  ) WITHOUT ROWID`);
    db.exec(`CREATE TABLE IF NOT EXISTS rough_source_tracks (
      media_id TEXT PRIMARY KEY REFERENCES production_media(id) ON DELETE CASCADE,
      has_audio INTEGER NOT NULL CHECK(has_audio IN (0,1))
    ) WITHOUT ROWID`);
    if (!db.prepare("PRAGMA table_info(rough_cut_segments)").all().some(col => col.name === "timing")) {
      db.exec("ALTER TABLE rough_cut_segments ADD COLUMN timing TEXT");
    }
  });
  const read = db.prepare("SELECT checksum, video, audio, timing FROM rough_cut_segments WHERE episode_id=? AND shot_id=? AND signature=?");
  const replace = db.prepare("INSERT OR REPLACE INTO rough_cut_segments (episode_id,shot_id,signature,checksum,video,audio,timing) VALUES (?,?,?,?,?,?,?)");
  const track = db.prepare("SELECT has_audio FROM rough_source_tracks WHERE media_id=?");
  return {
    audioTrack(mediaId) {
      const row=track.get(mediaId);
      return row && Boolean(row.has_audio);
    },
    rememberAudioTrack(mediaId,present) {
      db.prepare("INSERT OR IGNORE INTO rough_source_tracks VALUES (?,?)").run(mediaId,Number(present));
    },
    async get(episodeId, shotId, signature, samples) {
      const row = read.get(episodeId, shotId, signature);
      if (!row || digest(row.video, row.audio, row.timing) !== row.checksum) return null;
      try {
        const pcm = await unpack(row.audio, { maxOutputLength: samples * 2 });
        return pcm.length === samples * 2 ? { video: row.video, pcm, timing: JSON.parse(row.timing ?? "[]") } : null;
      } catch { return null; }
    },
    async put(episodeId, shotId, signature, video, pcm, timing = []) {
      const audio = await pack(pcm);
      const encoded = JSON.stringify(timing);
      replace.run(episodeId, shotId, signature, digest(video, audio, encoded), video, audio, encoded);
    }
  };
}
