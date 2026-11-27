import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAccess, readAccessConfig } from "./access.mjs";
import { openDatabase, transaction } from "./db.mjs";
import { createQuotas, readQuotaLimits } from "./quota.mjs";
import { acceptance } from "./acceptance.mjs";
import { projectLifecycle } from "./project-lifecycle.mjs";
import { createJobs } from "./jobs.mjs";
import { createModel } from "./model.mjs";
import { createProduction } from "./production/index.mjs";
import { createSeedanceProvider } from "./production/seedance.mjs";
import { openSample } from "./sample.mjs";
import { createSources } from "./sources.mjs";
import { createStory } from "./story.mjs";
import { createTimelineGateway, timelinePath } from "./timeline-gateway.mjs";
import { identifier, missing, object, Problem, requireValue, shortText } from "./validation.mjs";
import { createVideoUploads } from "./video-upload.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const staticFiles = new Map([
  ["/continuity", ["../StoryPilot.html","text/html; charset=utf-8"]],
  ["/public/continuity.css", ["continuity.css","text/css; charset=utf-8"]],
  ["/public/continuity.js", ["continuity.js","text/javascript; charset=utf-8"]],
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/acceptance.mjs", ["acceptance.mjs","text/javascript; charset=utf-8"]],
  ["/release-evidence.mjs", ["release-evidence.mjs","text/javascript; charset=utf-8"]],
  ...["studio","watch","series"].flatMap(name=>[["/"+name,[name+".html","text/html; charset=utf-8"]],["/"+name+".mjs",[name+".mjs","text/javascript; charset=utf-8"]]]),
  ["/app.mjs", ["app.mjs", "text/javascript; charset=utf-8"]],
  ["/video-upload.mjs", ["video-upload.mjs", "text/javascript; charset=utf-8"]],
  ["/workspace.mjs", ["workspace.mjs", "text/javascript; charset=utf-8"]],
  ["/development.mjs", ["development.mjs", "text/javascript; charset=utf-8"]],
  ["/review.mjs", ["review.mjs", "text/javascript; charset=utf-8"]],
  ["/creator.mjs", ["creator.mjs", "text/javascript; charset=utf-8"]],
  ["/previsualization.mjs", ["previsualization.mjs", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]]
]);

async function requestBody(req, maxBytes = MAX_BODY_BYTES) {
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new Problem(415, "json_required", "请求须使用 application/json");
  }
  const buffers = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) {
      req.resume();
      throw new Problem(413, "body_too_large", "文件超出导入大小上限");
    }
    buffers.push(chunk);
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(buffers).toString("utf8"));
  } catch {
    throw new Problem(400, "invalid_json", "请求 JSON 格式无效");
  }
  return object(parsed);
}

function send(res, status, body, mime = "application/json; charset=utf-8", headers = {}) {
  res.writeHead(status, {
    "Content-Type": mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers
  });
  res.end(mime.startsWith("application/json") ? JSON.stringify(body) : body);
}

function markdown(bundle) {
  const lines = ["# " + bundle.project.title, "", bundle.project.logline, ""];
  for (const episode of bundle.episodes) {
    const heading = `第 ${episode.order} 集 · ${episode.revision.title}`;
    lines.push("## " + heading, "", "定稿 v" + episode.revision.version, "", episode.revision.summary, "");
    if (episode.revision.data.hook) lines.push("集尾钩子　" + episode.revision.data.hook, "");
    for (const scene of episode.scenes) {
      lines.push("### " + scene.revision.title, "", scene.revision.data.location,
        "", scene.revision.body, "");
    }
  }
  if (bundle.omitted.length) {
    lines.push("## 未进入本次制作包的稿件", "", ...bundle.omitted.map(item => "- " + item.title), "");
  }
  return lines.join("\n");
}

export function createApp({
  dbPath = resolve(process.env.STORYPILOT_DATA_DIR || resolve(root, "data"), "storypilot.sqlite"),
  model = createModel(), workerInterval = 850, logger = console,
  mediaDirectory = resolve(dirname(dbPath), "production-media"), provider, videoProvider, renderer, sourceTranscriber,
  accessConfig = readAccessConfig(), quotaLimits = readQuotaLimits(),
  releaseProfile = process.env.STORYPILOT_RELEASE_PROFILE || "production", quickDemo = false,
  timelineEnv = process.env
} = {}) {
  if (!["script", "production"].includes(releaseProfile)) throw new Error("STORYPILOT_RELEASE_PROFILE 须为 script 或 production");
  const db = openDatabase(dbPath);
  const access = createAccess(db, accessConfig);
  const quotas = access && createQuotas(db, quotaLimits);
  const sources = createSources(db);
  const story = createStory(db, sources);
  const jobs = createJobs(db, story, sources, model);
  const production = createProduction({ requireDeclaration:Boolean(accessConfig.publicOrigin), db, story, model, directory: mediaDirectory, provider, videoProvider, renderer, sourceTranscriber });
  const evaluations = acceptance(db);
  const lifecycle = projectLifecycle(db);
  const timeline = createTimelineGateway(db, mediaDirectory, timelineEnv);
  const timelineDist = resolve(root, "timeline-web", "dist");
  const timelineUi = Boolean(timeline && existsSync(resolve(timelineDist, "index.html")));

  db.exec(`CREATE TABLE IF NOT EXISTS production_intakes (
    owner TEXT NOT NULL, request_key TEXT NOT NULL, fingerprint TEXT NOT NULL, doc TEXT NOT NULL,
    PRIMARY KEY (owner, request_key)
  )`);
  const videoUploads = createVideoUploads(db, mediaDirectory, production.importVideoInput, logger,
    { requireDeclaration: Boolean(accessConfig.publicOrigin) });

  async function route(req, res) {
    const host = req.headers.host ?? "";
    const origin = req.headers.origin;
    const allowedOrigin = accessConfig.publicOrigin || "http://" + host;
    const allowedHost = accessConfig.publicOrigin ? host === new URL(allowedOrigin).host
      : /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host);
    if (!allowedHost || (origin && origin !== allowedOrigin) ||
        (accessConfig.publicOrigin && ["POST", "PATCH"].includes(req.method) && origin !== allowedOrigin)) {
      throw new Problem(403, "forbidden_origin", "请求来源与工作台配置不符");
    }
    const url = new URL(req.url, "http://" + host);
    const method = req.method;
    const path = url.pathname.split("/").slice(1);
    const editing = timelinePath(path.slice(0, 7));
    if (!["GET", "POST"].includes(method) && !(method === "PATCH" && editing && path.length === 7)) {
      throw new Problem(405, "method_not_allowed", "请求方法不受支持");
    }
    if (method === "GET" && url.pathname === "/favicon.ico") return res.writeHead(204).end();
    if (timelineUi && method === "GET" && (url.pathname === "/timeline" ||
        /^\/timeline-static\/assets\/[A-Za-z0-9_-]+\.(js|css)$/.test(url.pathname))) {
      const isPage = url.pathname === "/timeline";
      const filename = isPage ? "index.html" : url.pathname.slice("/timeline-static/".length);
      const absolute = resolve(timelineDist, filename);
      if (!existsSync(absolute)) throw missing("剪辑页面");
      const mime = isPage ? "text/html" : filename.endsWith(".css") ? "text/css" : "text/javascript";
      return send(res, 200, readFileSync(absolute), mime + "; charset=utf-8", {
        "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        "Referrer-Policy": "no-referrer"
      });
    }
    if (method === "GET" && staticFiles.has(url.pathname)) {
      const [filename, mime] = staticFiles.get(url.pathname);
      const bytes = readFileSync(resolve(root, "public", filename));
      const content = quickDemo && !access && filename === "index.html"
        ? bytes.toString("utf8").replace("<body>", "<body data-quick-demo>") : bytes;
      const ancestors = filename === "index.html" && url.searchParams.get("embedded") === "timeline" ? "'self'" : "'none'";
      return send(res, 200, content, mime, {
        "Content-Security-Policy": "default-src 'self'; frame-ancestors " + ancestors + "; base-uri 'none'; form-action 'self'",
        "Referrer-Policy": "no-referrer"
      });
    }
    if(path[0]==="screening" && path.length===3)return production.studio.guest({token:path[1],action:path[2],req,res,send,body:requestBody,active:id=>lifecycle.state(id)==="active"});
    const base = path.join("/");
    if (base === "api/health" && method === "GET") return send(res, 200, {
      status: "ok", version: "0.1.0", model: access ? { ready: model.info.ready } : model.info
    });
    if (base === "api/readiness" && method === "GET") {
      const dependencies = { text: model.info.ready, ...production.readiness };
      if (timeline || timelineEnv.STORYPILOT_TIMELINE_REQUIRED === "1") {
        dependencies.timeline = timelineUi && await timeline.ready();
      }
      if (model.directorReady) dependencies.director = await model.directorReady();
      const durableWorkers = workerInterval > 0;
      const ready = dependencies.text && (releaseProfile === "script" || (durableWorkers && Object.values(dependencies).every(Boolean)));
      const profile = quickDemo && !access ? "demo" : releaseProfile;
      return send(res, ready ? 200 : 503, { status: ready ? "ready" : "setup_required", profile, dependencies,
        workersEnabled: durableWorkers });
    }
    if (base === "api/session" && method === "GET") {
      const user = access?.session(req) ?? null;
      return send(res, 200, { required: Boolean(access), user, textConfigured: model.info.ready, timelineEditing: timelineUi });
    }
    if (access && method === "POST" && base === "api/auth/reset") return send(res,200,await access.reset(await requestBody(req)));
    if (access && method === "POST" && ["api/auth/login", "api/auth/register"].includes(base)) {
      const input = await requestBody(req);
      const result = base.endsWith("/login") ? await access.login(req, input) : await access.register(req, input);
      return send(res, 200, { user: result.user }, undefined, { "Set-Cookie": result.cookie });
    }
    if (access && base === "api/auth/logout" && method === "POST") {
      return send(res, 200, { ok: true }, undefined, { "Set-Cookie": access.logout(req) });
    }
    const user = access?.session(req);
    if (access && !user) throw new Problem(401, "login_required", "请先登录工作台");
    const reserve = (kind, count) => { if (user) quotas.reserve(user.id, kind, count); };
    if (base === "api/usage" && method === "GET") return send(res, 200, user ? quotas.status(user.id) : { limits: null });
    if (path[0] === "api" && path[1] === "video-uploads") {
      const owner = user?.id ?? "local";
      if (path.length === 2 && method === "POST") {
        return send(res, 201, await videoUploads.begin(owner, req.headers["idempotency-key"], await requestBody(req, 4096)));
      }
      if (path.length === 3 && method === "GET") return send(res, 200, videoUploads.status(owner, path[2]));
      if (path.length === 4 && method === "POST" && path[3] === "finish") {
        return send(res, 201, await videoUploads.finish(owner, path[2], project => access?.claim(user.id, project)));
      }
      if (path.length === 4 && method === "POST" && path[3] === "cancel") {
        return send(res, 200, await videoUploads.cancel(owner, path[2]));
      }
      if (path.length === 5 && method === "POST" && path[3] === "parts" && /^\d{1,2}$/.test(path[4])) {
        try { return send(res, 200, await videoUploads.savePart(req, owner, path[2], Number(path[4]))); }
        finally { req.resume(); }
      }
      throw missing("上传接口");
    }
    if (base === "api/projects/from-video" && method === "POST") {
      const key = req.headers["idempotency-key"];
      requireValue(typeof key === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(key), "请求缺少有效幂等标识");
      const result = await production.importVideo(req, user?.id ?? "local", key, project => access?.claim(user.id,project));
      return send(res,201,result);
    }
    if (base === "api/projects/from-script" && method === "POST") {
      const input = await requestBody(req);
      const scriptText = shortText(input.scriptText, "剧本", 40000, true);
      const title = shortText(input.title ?? "", "项目名称", 100) || [...scriptText.split("\n")[0]].slice(0, 28).join("");
      const requestKey = req.headers["idempotency-key"];
      requireValue(typeof requestKey === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(requestKey), "请求缺少有效幂等标识");
      const owner = user?.id ?? "local";
      const fingerprint = createHash("sha256").update(JSON.stringify([title, scriptText])).digest("hex");
      const result = transaction(db, () => {
        const prior = db.prepare("SELECT fingerprint, doc FROM production_intakes WHERE owner=? AND request_key=?")
          .get(owner, requestKey);
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new Problem(409, "intake_conflict", "此创建请求已用于另一份剧本");
          return JSON.parse(prior.doc);
        }
        const project = story.createProject({ title, format: "comic" });
        if (access) access.claim(user.id, project.id);
        const episode = production.createEpisode(project.id, { title: "第 1 集", scriptText });
        const result = { project, episodeId: episode.id };
        db.prepare("INSERT INTO production_intakes VALUES (?,?,?,?)").run(owner, requestKey, fingerprint, JSON.stringify(result));
        return result;
      });
      return send(res, 201, result);
    }
    if (base === "api/projects") {
      if (method === "GET") {
        const state = url.searchParams.get("state") ?? "active";
        requireValue(["active","archived","trashed"].includes(state),"未知项目状态");
        return send(res, 200, story.projects(user?.id).filter(p => lifecycle.state(p.id) === state));
      }
      if (method !== "POST") throw missing("项目接口");
      const input = await requestBody(req);
      const project = transaction(db, () => {
        const theme = input.theme === undefined ? null : shortText(input.theme, "主题", 2500, true);
        const next = story.createProject(theme ? { ...input,
          title: input.title || [...theme.split("\n")[0]].slice(0, 28).join(""), format: input.format ?? "comic" } : input);
        if (access) access.claim(user.id, next.id);
        return theme ? { ...next, developmentId: production.development.start(next.id, { ...input, theme }, reserve).id } : next;
      });
      return send(res, 201, project);
    }
    if (base === "api/sample" && method === "POST") {
      if (access) throw missing("示例");
      await requestBody(req);
      return send(res, 200, openSample(db, story, sources));
    }
    if (path[0] !== "api" || path[1] !== "projects" || !path[2]) throw missing("页面");
    const projectId = identifier(path[2], "项目 ID");
    if (access && !access.owns(user.id, projectId)) throw missing("项目");
    const project = story.project(projectId);
    if (path.length === 4 && path[3] === "lifecycle") {
      if (method === "GET") return send(res,200,lifecycle.impact(project));
      if (method === "POST") return send(res,200,lifecycle.change(project,await requestBody(req,4096)));
    }
    if (lifecycle.state(projectId) !== "active") throw missing("当前项目");
    if(path[3]==="series" && path.length===5){
      if(method==="GET" && path[4]==="state")return send(res,200,production.series.getState(projectId));
      if(method==="POST")return send(res,200,await production.series.command(projectId,path[4],await requestBody(req),reserve,user?.id??null));
      throw missing("整剧导演");
    }
    if(path[3]==="studio" && path.length===6)return production.studio.route({e:production.owned(projectId,identifier(path[4])),action:path[5],req,res,send,body:requestBody,reserve});
    if (path.length===4 && path[3]==="acceptance") {
      if (method==="GET") return send(res,200,evaluations.report(projectId));
      if (method==="POST") return send(res,201,evaluations.record(projectId,await requestBody(req,16384)));
    }
    if (editing) {
      if (!timeline) throw missing("时间线接口");
      if (path.length === 7 && !["GET", "PATCH"].includes(method)) {
        throw new Problem(405, "method_not_allowed", "请求方法不受支持");
      }
      return timeline.route({ req, res, send, requestBody, projectId, episodeId: path[5], user,
        projectTitle: project.title, reserve, suffix: path.slice(7), exportRoute: production.timelineExports });
    }
    if (path[3] === "production") {
      return production.route({ req, res, send, requestBody, projectId, method, path: path.slice(4), reserve,
        readTimelineHead: timeline && (id => timeline.head(projectId, id, user)), usage: user ? () => quotas.status(user.id) : null });
    }
    const [, , , section, rawId, action, stepId, operation] = path;
    if (path.length === 3 && method === "GET") return send(res, 200, {
      project, records: story.list(projectId), sources: sources.list(projectId), issues: story.review(projectId), model: model.info
    });

    if (section === "sources") {
      if (!rawId && method === "POST") return send(res, 201, sources.add(projectId, await requestBody(req)));
      if (rawId && !action && method === "GET") {
        return send(res, 200, sources.listChunks(projectId, identifier(rawId, "原文 ID"),
          Number(url.searchParams.get("offset") ?? 0), Number(url.searchParams.get("limit") ?? 10)));
      }
    }
    if (section === "chunks" && rawId && !action && method === "GET") {
      return send(res, 200, sources.chunk(projectId, identifier(rawId, "分片 ID")));
    }
    if (section === "records") {
      if (!rawId && method === "POST") return send(res, 201, story.add(projectId, await requestBody(req)));
      const id = identifier(rawId, "故事记录 ID");
      if (method === "GET" && !stepId) {
        if (!action) return send(res, 200, story.get(projectId, id));
        if (action === "versions") return send(res, 200, story.revisions(projectId, id));
        if (action === "impact") return send(res, 200, story.impact(projectId, id));
      }
      if (method === "POST" && !stepId) {
        const input = await requestBody(req);
        if (action === "versions") return send(res, 201, story.save(projectId, id, input));
        if (action === "approve") return send(res, 200, story.approve(projectId, id, input.revisionId));
        if (action === "restore") return send(res, 201, story.restore(projectId, id, input));
      }
    }
    if (section === "export" && !action && method === "GET") {
      requireValue(["json", "md"].includes(rawId), "请选择 Markdown 或 JSON");
      const bundle = story.productionPackage(projectId);
      const name = "storypilot-" + projectId.slice(0, 8) + "." + rawId;
      const header = { "Content-Disposition": "attachment; filename=\"" + name + "\"" };
      return rawId === "md" ? send(res, 200, markdown(bundle), "text/markdown; charset=utf-8", header)
        : send(res, 200, bundle, "application/json; charset=utf-8", header);
    }
    if (section === "jobs") {
      if (!rawId && method === "GET") return send(res, 200, jobs.list(projectId));
      if (!rawId && method === "POST") return send(res, 202, jobs.enqueue(projectId, await requestBody(req), reserve));
      const id = identifier(rawId, "任务 ID");
      if (!action && method === "GET") return send(res, 200, jobs.info(projectId, id));
      if (action === "steps" && stepId && method === "POST") {
        identifier(stepId, "步骤 ID");
        const input = await requestBody(req);
        if (operation === "retry") return send(res, 202, jobs.retry(projectId, id, stepId, input.acknowledgeUnknown, reserve));
        if (operation === "apply") return send(res, 201, jobs.apply(projectId, id, stepId, input.indexes));
      }
    }
    throw missing("接口");
  }

  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    res.setHeader("X-Request-Id", requestId);
    try {
      await route(req, res);
    } catch (error) {
      const problem = error instanceof Problem ? error : new Problem(500, "internal_error", "保存或读取失败，请查看服务端日志");
      if (!(error instanceof Problem)) logger.error({ event: "request_failed", requestId, error: error.stack });
      if (!res.headersSent) send(res, problem.status, { error: problem.code, message: problem.message, details: problem.details });
    }
  });

  let running;
  let producing;
  let developing;
  let rendering;
  let auditing;
  let writingSeries;
  const seriesActive=(project,owner)=>lifecycle.state(project)==="active" && (!access || owner && access.owns(owner,project) && !db.prepare("SELECT disabled FROM account_controls WHERE user_id=?").get(owner)?.disabled);
  const seriesQuota=(owner,kind,n)=>{if(quotas)quotas.reserve(owner,kind,n);};
  const timer = workerInterval > 0 ? setInterval(() => {
    if (!running) running = jobs.runOne()
      .catch(error => logger.error({ event: "worker_failed", error: error.stack }))
      .finally(() => { running = null; });
    if (!producing) producing = production.runOne()
      .catch(error => logger.error({ event: "production_worker_failed", error: error.stack }))
      .finally(() => { producing = null; });
    if (!developing) developing = production.development.runOne()
      .catch(error => logger.error({ event: "development_worker_failed", error: error.stack }))
      .finally(() => { developing = null; });
    try{production.series.tick(seriesActive,seriesQuota);}
    catch(error){logger.error({event:"series_worker_failed",error:error.message});}
    if(!writingSeries)writingSeries=production.series.writeNext(seriesActive,seriesQuota)
      .catch(error=>logger.error({event:"series_writer_failed",error:error.message})).finally(()=>{writingSeries=null;});
    if (!auditing) auditing=production.studio.runAudit(id=>lifecycle.state(id)==="active")
      .catch(error=>logger.error({event:"audit_worker_failed",error:error.message})).finally(()=>{auditing=null;});
    if (!rendering) rendering = production.runOne(true)
      .catch(error => logger.error({ event: "render_worker_failed", error: error.stack }))
      .finally(() => { rendering = null; });
  }, workerInterval) : null;

  return {
    server, jobs, production, db,
    async close() {
      clearInterval(timer);
      if (server.listening) await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
      await Promise.all([running, producing, developing, rendering, auditing, writingSeries, videoUploads.close()]);
      db.close();
    }
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const port = Number(process.env.STORYPILOT_PORT || 47831);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("STORYPILOT_PORT must be 1024–65535");
  const accessConfig = readAccessConfig();
  const host = process.env.STORYPILOT_BIND_HOST || "127.0.0.1";
  if (!["127.0.0.1", "0.0.0.0"].includes(host) || (host !== "127.0.0.1" && !accessConfig.publicOrigin)) {
    throw new Error("对接容器网络须配置 STORYPILOT_PUBLIC_ORIGIN");
  }
  const app = createApp({ accessConfig, videoProvider: createSeedanceProvider() });
  app.server.on("error", error => {
    console.error(error.message);
    app.close().finally(() => { process.exitCode = 1; });
  });
  app.server.listen(port, host, () => console.log("StoryPilot listening on " + host + ":" + port));
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
    app.close().catch(error => { console.error(error.message); process.exitCode = 1; });
  });
}
