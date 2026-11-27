import { Problem } from "./validation.mjs";

const defaults = { text: 100, image: 30, video: 10 };

export function readQuotaLimits(env = process.env) {
  return Object.fromEntries(Object.entries(defaults).map(([kind, fallback]) => {
    const name = "STORYPILOT_DAILY_" + kind.toUpperCase() + "_LIMIT";
    const value = env[name] === undefined || env[name] === "" ? fallback : Number(env[name]);
    if (!Number.isSafeInteger(value) || value < 0 || value > 100000) throw new Error(name + " 必须为 0–100000 的整数");
    return [kind, value];
  }));
}

export function createQuotas(db, limits, clock = () => new Date()) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storypilot_usage (
      user_id TEXT NOT NULL REFERENCES storypilot_users(id) ON DELETE CASCADE,
      day TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('text','image','video')),
      count INTEGER NOT NULL CHECK(count>0), PRIMARY KEY(user_id,day,kind)
    );
  `);
  const read = db.prepare("SELECT kind,count FROM storypilot_usage WHERE user_id=? AND day=?");
  const upsert = db.prepare(`INSERT INTO storypilot_usage VALUES (?,?,?,?)
    ON CONFLICT(user_id,day,kind) DO UPDATE SET count=count+excluded.count
    WHERE count+excluded.count<=?`);
  function dayAndReset() {
    const day = clock().toISOString().slice(0, 10);
    const resetAt = new Date(Date.parse(day + "T00:00:00.000Z") + 86400000).toISOString();
    return { day, resetAt };
  }
  return {
    status(userId) {
      const { day, resetAt } = dayAndReset();
      const used = Object.fromEntries(read.all(userId, day).map(row => [row.kind, row.count]));
      return { resetAt, limits: Object.fromEntries(Object.entries(limits).map(([kind, limit]) =>
        [kind, { limit, used: used[kind] ?? 0, remaining: Math.max(0, limit - (used[kind] ?? 0)) }])) };
    },
    reserve(userId, kind, count) {
      if (!count) return;
      const { day, resetAt } = dayAndReset();
      const limit = limits[kind];
      if (count > limit || !upsert.run(userId, day, kind, count, limit).changes) {
        throw new Problem(429, "daily_quota_exceeded", "今日生成额度不足", { kind, resetAt, limit });
      }
    }
  };
}
