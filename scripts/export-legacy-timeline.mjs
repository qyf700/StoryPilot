import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { convertTimelineEpisode } from "../src/production/timeline-seed.mjs";

const [database, output, localAccount, mediaDirectory] = process.argv.slice(2);
if (!database || !output) {
  console.error("Usage: node scripts/export-legacy-timeline.mjs <sqlite-backup> <output.json> [local-account] [media-directory]");
  process.exit(2);
}
if (resolve(database) === resolve(output)) throw new Error("Use a separate path for the output");
const db = new DatabaseSync(database, { readOnly: true });
try {
  db.exec("BEGIN");
  const owned = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storypilot_project_owners'").get();
  const owners = owned ? new Map(db.prepare(`
    SELECT project_id, username FROM storypilot_project_owners JOIN storypilot_users ON user_id = storypilot_users.id
  `).all().map(row => [row.project_id, row.username])) : new Map();
  const episodes = db.prepare("SELECT id, project_id, doc FROM production_episodes ORDER BY project_id, id").all();
  const getMedia = db.prepare("SELECT * FROM production_media WHERE episode_id=? ORDER BY id");
  const projects = new Map();
  for (const row of episodes) {
    const ownerAccount = owners.get(row.project_id) ?? localAccount;
    if (!ownerAccount) throw new Error("Pass a local account for unowned project " + row.project_id);
    if (!projects.has(row.project_id)) projects.set(row.project_id, { id: row.project_id, ownerAccount, episodes: [] });
    projects.get(row.project_id).episodes.push(await convertTimelineEpisode(row, getMedia.all(row.id), { probe: duration, warn: console.error }));
  }
  db.exec("COMMIT");
  writeFileSync(output, JSON.stringify({ schemaVersion: 1, projects: [...projects.values()] }, null, 2) + "\n",
    { flag: "wx", mode: 0o600 });
} finally {
  db.close();
}

function duration(filename) {
  if (!mediaDirectory || basename(filename) !== filename) {
    throw new Error("Missing recorded audio duration. Pass the backup media directory.");
  }
  const stdout = execFileSync(process.env.STORYPILOT_FFPROBE || "ffprobe",
    ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0",
      join(resolve(mediaDirectory), filename)], { encoding: "utf8", timeout: 10000, windowsHide: true });
  const ms = Math.ceil(Number(stdout.trim()) * 1000);
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error("Invalid duration for " + filename);
  return ms;
}
