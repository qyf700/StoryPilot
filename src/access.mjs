import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { transaction } from "./db.mjs";
import { Problem } from "./validation.mjs";
import { createInvitations } from "./invitations.mjs";

const derive = promisify(scrypt);
const week = 7 * 24 * 60 * 60;
const digest = value => createHash("sha256").update(value).digest();
const sessionHash = token => digest(token).toString("hex");
const invalid = () => new Problem(401, "invalid_credentials", "账号或密码不正确");

export function readAccessConfig(env = process.env) {
  const inviteCode = env.STORYPILOT_INVITE_CODE || "";
  const inviteMode = env.STORYPILOT_INVITE_MODE || (inviteCode ? "shared" : "off");
  if (!["off", "shared", "managed"].includes(inviteMode)) throw new Error("STORYPILOT_INVITE_MODE 无效");
  const value = env.STORYPILOT_PUBLIC_ORIGIN || "";
  let publicOrigin = "";
  if (value) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.origin !== value) {
      throw new Error("STORYPILOT_PUBLIC_ORIGIN 必须是 HTTPS origin，末尾不要加斜线");
    }
    publicOrigin = url.origin;
  }
  if (publicOrigin && inviteMode === "off") throw new Error("公网访问需配置 STORYPILOT_INVITE_MODE 或 STORYPILOT_INVITE_CODE");
  if (inviteMode === "shared" && (inviteCode.length < 24 || inviteCode.length > 256)) {
    throw new Error("请配置长度为 24–256 的 STORYPILOT_INVITE_CODE");
  }
  return { inviteCode, publicOrigin, inviteMode };
}

function credentials(input) {
  const username = typeof input.username === "string" ? input.username.trim().toLowerCase() : "";
  const password = input.password;
  if (!/^[a-z0-9][a-z0-9._-]{2,47}$/.test(username) ||
      typeof password !== "string" || password.length < 12 || password.length > 128) {
    throw new Problem(422, "invalid_credentials_format", "用户名须为 3–48 个英文字母、数字或 ._-，密码须为 12–128 个字符");
  }
  return { username, password };
}

export function createAccess(db, config) {
  config = readAccessConfig({
    STORYPILOT_INVITE_CODE: config.inviteCode,
    STORYPILOT_PUBLIC_ORIGIN: config.publicOrigin,
    STORYPILOT_INVITE_MODE: config.inviteMode
  });
  if (config.inviteMode === "off") return null;
  db.exec(`
    CREATE TABLE IF NOT EXISTS storypilot_users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS storypilot_sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES storypilot_users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS storypilot_sessions_expiry ON storypilot_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS storypilot_project_owners (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES storypilot_users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS storypilot_projects_by_user ON storypilot_project_owners(user_id);
  `);
  db.exec(`CREATE TABLE IF NOT EXISTS account_controls (
    user_id TEXT PRIMARY KEY REFERENCES storypilot_users(id), disabled INTEGER NOT NULL DEFAULT 0,
    reset_hash TEXT, reset_expires INTEGER)`);
  const controls = id => db.prepare("SELECT * FROM account_controls WHERE user_id=?").get(id);
  const managed = config.inviteMode === "managed";
  const invites = managed ? createInvitations(db) : null;
  const inviteHash = managed ? null : digest(config.inviteCode);
  const invalidInvite = () => new Problem(403, "invalid_invite", "邀请码无效、已过期或名额已用完");
  const secure = Boolean(config.publicOrigin);
  const cookieName = secure ? "__Host-storypilot" : "storypilot_session";
  const dummySalt = randomBytes(16).toString("hex");
  const dummyHash = randomBytes(32);
  const accountAttempts = new Map();
  let windowStart = 0, total = 0, pending = 0;

  async function passwordHash(password, salt, username) {
    const now = Date.now();
    if (now - windowStart >= 60000) {
      windowStart = now;
      total = 0;
      accountAttempts.clear();
    }
    const accountTotal = accountAttempts.get(username) ?? 0;
    if (total >= 60 || accountTotal >= 8 || pending >= 2) {
      throw new Problem(429, "authentication_throttled", "登录请求过多，请稍后重试");
    }
    total++;
    accountAttempts.set(username, accountTotal + 1);
    pending++;
    try {
      return await derive(password, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 * 1024 });
    } finally { pending--; }
  }

  function readToken(req) {
    const prefix = cookieName + "=";
    const token = req.headers.cookie?.split(";").map(value => value.trim())
      .find(value => value.startsWith(prefix))?.slice(prefix.length);
    return /^[a-f0-9]{64}$/.test(token ?? "") ? token : null;
  }
  function session(req) {
    const token = readToken(req);
    if (!token) return null;
    return db.prepare(`SELECT u.id, u.username FROM storypilot_sessions s
      JOIN storypilot_users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND NOT EXISTS (SELECT 1 FROM account_controls c WHERE c.user_id=u.id AND c.disabled=1)`)
      .get(sessionHash(token), Date.now()) ?? null;
  }
  function revoke(req) {
    const token = readToken(req);
    if (token) db.prepare("DELETE FROM storypilot_sessions WHERE token_hash=?").run(sessionHash(token));
  }
  function cookie(token, seconds) {
    return cookieName + "=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + seconds + (secure ? "; Secure" : "");
  }
  function signIn(req, user) {
    const token = randomBytes(32).toString("hex");
    transaction(db, () => {
      revoke(req);
      db.prepare("DELETE FROM storypilot_sessions WHERE expires_at<=?").run(Date.now());
      db.prepare("INSERT INTO storypilot_sessions VALUES (?,?,?)").run(sessionHash(token), user.id, Date.now() + week * 1000);
    });
    return { user, cookie: cookie(token, week) };
  }

  return {
    session,
    manage(command,name) {
      const username=String(name).trim().toLowerCase();
      return transaction(db,()=>{
        const user=db.prepare("SELECT id FROM storypilot_users WHERE username=?").get(username);
        if(!user)throw Error("找不到账号");
        db.prepare("INSERT OR IGNORE INTO account_controls(user_id) VALUES(?)").run(user.id);
        if(command==="recover"){
          if(controls(user.id).disabled)throw Error("该账号已停用");
          const token=randomBytes(32).toString("hex");
          db.prepare("UPDATE account_controls SET reset_hash=?,reset_expires=? WHERE user_id=?")
            .run(sessionHash(token),Date.now()+30*60000,user.id);
          return {username,token,expiresMinutes:30};
        }
        if(!["disable","enable"].includes(command))throw Error("账号操作无效");
        db.prepare("UPDATE account_controls SET disabled=?,reset_hash=NULL,reset_expires=NULL WHERE user_id=?")
          .run(Number(command==="disable"),user.id);
        db.prepare("DELETE FROM storypilot_sessions WHERE user_id=?").run(user.id);
        return {username,disabled:command==="disable"};
      });
    },
    async reset(input) {
      const {username,password}=credentials(input);
      if(typeof input.token!=="string" || !/^[a-f0-9]{64}$/.test(input.token))throw invalid();
      const user=db.prepare("SELECT id FROM storypilot_users WHERE username=?").get(username);
      const tokenHash=sessionHash(input.token), control=user && controls(user.id);
      if(!control || control.disabled || control.reset_hash!==tokenHash || control.reset_expires<=Date.now())throw invalid();
      const salt=randomBytes(16).toString("hex"),hash=await passwordHash(password,salt,username);
      return transaction(db,()=>{
        const changed=db.prepare("UPDATE account_controls SET reset_hash=NULL,reset_expires=NULL WHERE user_id=? AND reset_hash=? AND reset_expires>? AND disabled=0")
          .run(user.id,tokenHash,Date.now()).changes;
        if(!changed)throw invalid();
        db.prepare("UPDATE storypilot_users SET salt=?,password_hash=? WHERE id=?").run(salt,hash.toString("hex"),user.id);
        db.prepare("DELETE FROM storypilot_sessions WHERE user_id=?").run(user.id);
        return {ok:true};
      });
    },
    logout(req) {
      revoke(req);
      return cookie("", 0);
    },
    async register(req, input) {
      const { username, password } = credentials(input);
      const invite = input.inviteCode;
      if (typeof invite !== "string" || invite.length > 256 ||
          !(managed ? invites.accepts(invite) : timingSafeEqual(digest(invite), inviteHash))) throw invalidInvite();
      const salt = randomBytes(16).toString("hex");
      const hash = await passwordHash(password, salt, username);
      const user = { id: randomUUID(), username };
      return transaction(db, () => {
        if (managed && !invites.consume(invite)) throw invalidInvite();
        const changed = db.prepare("INSERT OR IGNORE INTO storypilot_users VALUES (?,?,?,?)")
          .run(user.id, username, salt, hash.toString("hex")).changes;
        if (!changed) throw new Problem(409, "username_taken", "该用户名已被使用");
        return signIn(req, user);
      });
    },
    async login(req, input) {
      const { username, password } = credentials(input);
      const record = db.prepare("SELECT * FROM storypilot_users WHERE username=?").get(username);
      const candidate = await passwordHash(password, record?.salt ?? dummySalt, username);
      const known = record ? Buffer.from(record.password_hash, "hex") : dummyHash;
      if (!timingSafeEqual(candidate, known) || !record) throw invalid();
      return transaction(db,()=>{
        const current=db.prepare("SELECT password_hash FROM storypilot_users WHERE id=?").get(record.id);
        if(controls(record.id)?.disabled || current?.password_hash!==record.password_hash)throw invalid();
        return signIn(req, { id: record.id, username });
      });
    },
    owns(userId, projectId) {
      return Boolean(db.prepare("SELECT 1 FROM storypilot_project_owners WHERE project_id=? AND user_id=?").get(projectId, userId));
    },
    claim(userId, projectId) {
      db.prepare("INSERT INTO storypilot_project_owners VALUES (?,?)").run(projectId, userId);
    }
  };
}
