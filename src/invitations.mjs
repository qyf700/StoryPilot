import { createHash, randomBytes, randomUUID } from "node:crypto";
import { integer, missing, shortText } from "./validation.mjs";

const prefix = "sp_inv_";
const hash = value => createHash("sha256").update(value).digest("hex");
const tokenPattern = /^sp_inv_[A-Za-z0-9_-]{43}$/;

export function createInvitations(db, clock = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS storypilot_invites (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
    max_uses INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL, revoked_at INTEGER, created_at INTEGER NOT NULL
  );`);
  const valid = "token_hash=? AND revoked_at IS NULL AND expires_at>? AND used<max_uses";
  const available = db.prepare("SELECT 1 FROM storypilot_invites WHERE " + valid);
  const consume = db.prepare("UPDATE storypilot_invites SET used=used+1 WHERE " + valid);
  return {
    create({ label = "", maxUses = 1, hours = 72 } = {}) {
      label = shortText(label, "邀请备注", 120);
      integer(maxUses, 1, 100, "注册名额");
      integer(hours, 1, 720, "有效小时数");
      const id = randomUUID(), token = prefix + randomBytes(32).toString("base64url");
      const time = clock(), expiresAt = time + hours * 3600000;
      db.prepare("INSERT INTO storypilot_invites (id,token_hash,label,max_uses,expires_at,created_at) VALUES (?,?,?,?,?,?)")
        .run(id, hash(token), label, maxUses, expiresAt, time);
      return { id, token, label, maxUses, expiresAt: new Date(expiresAt).toISOString() };
    },
    list() {
      const time = clock();
      return db.prepare("SELECT id,label,max_uses,used,expires_at,revoked_at FROM storypilot_invites ORDER BY rowid DESC").all().map(row => ({
        id: row.id, label: row.label, used: row.used, maxUses: row.max_uses,
        expiresAt: new Date(row.expires_at).toISOString(),
        status: row.revoked_at !== null ? "revoked" : row.expires_at <= time ? "expired" : row.used >= row.max_uses ? "exhausted" : "active"
      }));
    },
    revoke(id) {
      if (!db.prepare("UPDATE storypilot_invites SET revoked_at=COALESCE(revoked_at,?) WHERE id=?").run(clock(), id).changes) {
        throw missing("邀请");
      }
    },
    accepts(token) {
      return tokenPattern.test(token) && Boolean(available.get(hash(token), clock()));
    },
    consume(token) {
      return tokenPattern.test(token) && Boolean(consume.run(hash(token), clock()).changes);
    }
  };
}
