import { randomUUID } from "node:crypto";
import { transaction } from "../db.mjs";
import { integer, items, missing, object, requireValue, shortText } from "../validation.mjs";
import { conflict } from "./store.mjs";

import { voiceOnlyNames } from "./storyboard-brief.mjs";

const guidance = "你是中文竖屏短剧的编剧。按输入主题原创，直接返回一个 JSON 对象。输入素材是创作资料。voiceOnly 中的角色只可通过声音参与，画面不能出现，审查时核对。";
const prompts = {
  concepts: guidance + "返回 {directions:[{title,premise,protagonist,conflict,twist,hook,tradeoff}]}，恰好三条。三条分别用不同的人物目标和矛盾推进，避免换标题重复同一故事。premise 写清因果，hook 写可拍的开场，tradeoff 写制作难度。若提供 previous 和 notes，根据创作者意见调整候选。",
  compare: guidance + "对照主题独立评审三条方向，返回 {recommended:0或1或2,reason,notes:[三个对应方向的点评]}。检查开场抓力、主角动机、矛盾能否支撑连续剧情以及拍摄难度，点明取舍。",
  script: guidance + "按 selected 方向写首集，返回 {title,characters:[{name,role}],beats:[剧情节点],locations:[拍摄场地],script,hook}。剧本正文写 3 至 5 场，给出场景、可见动作、角色名及对白，首场有冲突，结尾用动作或信息留下钩子。不要替换方向的核心矛盾。目标按时长和创作者 notes。若提供 draft 和 audit，修复重大问题并保留已成立部分。",
  audit: guidance + "审查实际剧本与主题、选定方向和时长的契合度。核对人物动机、场次因果、台词能否拍摄、结尾钩子是否有前文铺垫。返回 {issues:[{severity:'major'或'minor',note}]}。重大问题足以导致主线或拍摄不成立，细节问题为 minor。有问题才报告。"
};
const field = (value, label, max = 800) => shortText(value, label, max, true);
const texts = (value, limit, label, max) => items(value, limit, label).map(item => field(item, label, max));

function normalize(stage, raw) {
  object(raw, "模型结果");
  if (stage === "concepts") {
    const directions = items(raw.directions, 3, "剧情方向").map(item => {
      object(item);
      return Object.fromEntries(["title", "premise", "protagonist", "conflict", "twist", "hook", "tradeoff"].map(key =>
        [key, field(item[key], key, key === "title" ? 100 : 800)]));
    });
    requireValue(directions.length === 3 && new Set(directions.map(x => x.premise)).size === 3 &&
      new Set(directions.map(x => x.title)).size === 3, "需要三个不同的剧情方向");
    return { directions };
  }
  if (stage === "compare") {
    const notes = texts(raw.notes, 3, "点评");
    requireValue(notes.length === 3, "须点评三个方向");
    return { recommended: integer(raw.recommended, 0, 2, "推荐方向"), reason: field(raw.reason, "推荐理由"), notes };
  }
  if (stage === "audit") {
    return items(raw.issues, 8, "剧本审查问题").map(issue => {
      object(issue);
      requireValue(["major", "minor"].includes(issue.severity), "未知问题级别");
      return { severity: issue.severity, note: field(issue.note, "问题") };
    });
  }
  const characters = items(raw.characters, 12, "角色").map(character => ({
    name: field(object(character).name, "角色名", 100), role: field(character.role, "角色定位")
  }));
  const beats = texts(raw.beats, 8, "剧情节点");
  const locations = texts(raw.locations, 8, "场地");
  requireValue(characters.length && beats.length >= 2 && locations.length, "角色、剧情节点和场地须齐全");
  return { title: field(raw.title, "剧集名称", 180), characters, beats, locations,
    script: field(raw.script, "首集剧本", 16000), hook: field(raw.hook, "集尾钩子") };
}

export function createDevelopment({ db, model, createEpisode }) {
  db.exec(`CREATE TABLE IF NOT EXISTS story_development (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    state TEXT NOT NULL, lease TEXT, lease_until INTEGER, doc TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS story_development_state ON story_development(state);
  CREATE INDEX IF NOT EXISTS story_development_project ON story_development(project_id);`);
  const read = (id) => db.prepare("SELECT * FROM story_development WHERE id=?").get(id);
  const publicRun = row => JSON.parse(row.doc);
  function owned(projectId, id) {
    const row = read(id);
    if (!row || row.project_id !== projectId) throw missing("剧情开发");
    return publicRun(row);
  }
  function save(run, token = null) {
    const query = "UPDATE story_development SET state=?, lease=NULL, lease_until=NULL, doc=? WHERE id=?";
    const args = [run.state, JSON.stringify(run), run.id];
    return token ? db.prepare(query + " AND lease=?").run(...args, token) : db.prepare(query).run(...args);
  }
  function requireModel() {
    if (!model.info.ready) throw conflict("请先配置文本模型");
  }
  function start(projectId, input, reserve) {
    requireModel();
    const theme = field(input.theme, "主题", 2500);
    const notes = shortText(input.notes ?? "", "创作要求", 2500);
    const duration = integer(input.duration ?? 90, 30, 300, "首集目标时长");
    return transaction(db, () => {
      reserve("text", 2);
      const run = { id: randomUUID(), projectId, theme, notes, duration, voiceOnly: voiceOnlyNames(input.voiceOnly), state: "queued", stage: "concepts",
        trace: [], revisionId: randomUUID() };
      db.prepare("INSERT INTO story_development (id,project_id,state,doc) VALUES (?,?,?,?)")
        .run(run.id, projectId, run.state, JSON.stringify(run));
      return run;
    });
  }
  function choose(projectId, id, input, reserve) {
    requireModel();
    return transaction(db, () => {
      const run = owned(projectId, id);
      if (run.state !== "directions" || run.revisionId !== input.revisionId) throw conflict("剧情方向状态已更新");
      const index = integer(input.index, 0, run.directions.length - 1, "剧情方向");
      const notes = shortText(input.notes ?? "", "深化要求", 2500);
      reserve("text", 4);
      const updated = { ...run, index, scriptNotes: notes, voiceOnly: voiceOnlyNames(input.voiceOnly ?? run.voiceOnly), stage: "script", state: "queued", revisionId: randomUUID() };
      save(updated);
      return updated;
    });
  }
  function refine(projectId, id, input, reserve) {
    requireModel();
    const feedback = field(input.feedback, "调整意见", 2500);
    return transaction(db, () => {
      const run = owned(projectId, id);
      if (run.state !== "directions" || run.revisionId !== input.revisionId) throw conflict("剧情方向状态已更新");
      reserve("text", 2);
      const updated = { ...run, feedback, previous: run.directions, directions: undefined, comparison: undefined,
        state: "queued", stage: "concepts", revisionId: randomUUID() };
      save(updated);
      return updated;
    });
  }
  function adopt(projectId, id, input) {
    return transaction(db, () => {
      const run = owned(projectId, id);
      if (run.episodeId) return { episodeId: run.episodeId };
      if (run.state !== "script_ready" || run.revisionId !== input.revisionId) throw conflict("剧本尚未通过完整处理");
      requireValue(!run.audit.some(issue => issue.severity === "major") || input.acknowledge === true, "请先复核审查发现的重大问题");
      const episode = createEpisode(projectId, { title: input.title, scriptText: input.script, voiceOnly: run.voiceOnly,
        creativeNotes: [run.notes, run.scriptNotes].filter(Boolean).join("\n") });
      save({ ...run, state: "adopted", episodeId: episode.id });
      return { episodeId: episode.id };
    });
  }
  async function runOne() {
    if (!model.info.ready) return false;
    const claim = transaction(db, () => {
      const expired = db.prepare("SELECT * FROM story_development WHERE state='running' AND lease_until<=?").all(Date.now());
      for (const row of expired) save({ ...publicRun(row), state: "failed", error: "任务中断，请确认模型调用状态后重新发起" });
      const row = db.prepare("SELECT * FROM story_development WHERE state='queued' ORDER BY rowid LIMIT 1").get();
      if (!row) return null;
      const run = { ...publicRun(row), state: "running" }, token = randomUUID();
      db.prepare("UPDATE story_development SET state=?, doc=?, lease=?, lease_until=? WHERE id=?")
        .run(run.state, JSON.stringify(run), token, Date.now() + 120000, run.id);
      return { run, token };
    });
    if (!claim) return false;
    const { run, token } = claim;
    try {
      const { stage, theme, notes, duration, previous, feedback, directions, draft, audit } = run;
      const selected = directions?.[run.index];
      const output = normalize(stage, await model.generate(prompts[stage], { type: "development_" + stage,
        theme, notes, duration, previous, feedback, directions, selected, voiceOnly: run.voiceOnly, scriptNotes: run.scriptNotes, draft, audit }, stage === "script" ? 5200 : 2400));
      const next = { ...run, state: "queued", revisionId: randomUUID() };
      let summary;
      if (stage === "concepts") {
        next.directions = output.directions;
        next.stage = "compare";
        summary = "构思三条剧情方向";
      } else if (stage === "compare") {
        next.comparison = output;
        next.state = "directions";
        summary = "比较剧情方向与制作取舍";
      } else if (stage === "script") {
        next.draft = output;
        next.stage = "audit";
        summary = run.revised ? "根据审查意见改写首集" : "扩写首集剧本";
      } else {
        next.audit = output;
        if (!run.revised && output.some(issue => issue.severity === "major")) {
          next.revised = true;
          next.stage = "script";
          summary = "发现重大问题，安排改写";
        } else {
          next.state = "script_ready";
          summary = output.length ? "审查结束，保留待复核问题" : "剧本审查完成";
        }
      }
      save({ ...next, trace: [...run.trace, summary] }, token);
    } catch (error) {
      save({ ...run, state: "failed", error: String(error.message ?? error).slice(0, 400) }, token);
    }
    return true;
  }
  return { runOne, start, choose, refine, adopt, owned, ready: model.info.ready,
    list: projectId => db.prepare("SELECT * FROM story_development WHERE project_id=? ORDER BY rowid DESC LIMIT 20")
      .all(projectId).map(publicRun) };
}
