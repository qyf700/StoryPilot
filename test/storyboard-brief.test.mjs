import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../src/server.mjs";

const baseline = process.env.STORYPILOT_QA_BRIEF_BASELINE === "1";
const actions = ["店员关门。", "父亲推开店门。", "店员放下听筒。"];
const cleanAction = "听筒旁的指示灯闪烁。";
const dialogue = "父亲（电话音）：先别关门。";
const script = ["店员关门。", dialogue, "店员放下听筒。"].join("\n");
const directions = ["电话", "信封", "招牌"].map(title => ({title, premise: title + "改变店员的决定。",
  protagonist:"店员", conflict:"关店还是等待", twist:"留言来自昨天", hook:"灯亮了", tradeoff:"一个内景"}));

test("creative brief survives adoption and routes only offending shots through bounded correction", async t => {
  const inputs = [];
  let mode = "repair";
  const model = {info:{ready:true}, async generate(_, input) {
    inputs.push(input);
    switch (input.type) {
      case "development_concepts": return {directions};
      case "development_compare": return {recommended:0,reason:"一处内景",notes:["一处内景","道具简单","需要招牌"]};
      case "development_script": return {title:"关店",characters:[{name:"店员",role:"主角"}],
        locations:["店内"],beats:["关门","接听电话"],hook:"灯又亮了",script};
      case "development_audit": return {issues:[]};
      case "storyboard": return {operations:actions.map((action, i) => ({op:"insert",fields:{
        title:"镜头 " + (i+1), action: i === 1 && mode === "clean" ? cleanAction : action, durationMs:2000,
        ...(i === 1 ? {dialogue, quote:dialogue} : {})}}))};
      case "storyboard_correction":
        assert.deepEqual(input.targets.map(x => x.shot), [2]);
        assert.equal(input.findings[0].evidence, "父亲推开店门");
        if (mode === "overscope") return {corrections:[{shot:1,fields:{action:cleanAction}}]};
        return {corrections:[{shot:2,fields:{action:mode === "repeat" ? actions[1] : cleanAction}}]};
      default: throw Error(input.type);
    }
  }};
  const app = createApp({dbPath:":memory:",workerInterval:0,model,accessConfig:{}});
  t.after(() => app.close());
  app.server.listen(0,"127.0.0.1"); await once(app.server,"listening");
  const origin = "http://127.0.0.1:" + app.server.address().port;
  async function request(path, body, status) {
    const res = await fetch(origin + path, body && {method:"POST", headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const value = await res.json();
    assert.equal(res.status, status ?? 200, JSON.stringify(value));
    return value;
  }
  const project = await request("/api/projects", {theme:"一家店接到最后一通电话",notes:"只用内景",voiceOnly:"父亲"},201);
  const root = "/api/projects/" + project.id + "/production";
  const dev = root + "/development/" + project.developmentId;
  const develop = () => app.production.development.runOne();
  await develop(); await develop();
  await request(dev + "/choose",{revisionId:(await request(dev)).revisionId,index:0,notes:"保留电话声"},202);
  await develop(); await develop();
  const ready = await request(dev);
  const {episodeId} = await request(dev + "/adopt",{revisionId:ready.revisionId,title:ready.draft.title,script:ready.draft.script},201);
  const ep = root + "/episodes/" + episodeId;
  const initial = await request(ep);
  async function generateBoard(scenario) {
    mode = scenario;
    const before = inputs.length;
    const {draftId} = await request(ep + "/drafts",{type:"storyboard",baseEpisodeRevisionId:(await request(ep)).episodeRevisionId},202);
    await app.production.runOne();
    const path = root + "/drafts/" + draftId;
    const first = await request(path);
    if (first.state === "generating") await app.production.runOne();
    const board = await request(path);
    return {path,board,calls:inputs.length-before};
  }
  const repaired = await generateBoard("repair");
  const key = {baseEpisodeRevisionId:initial.episodeRevisionId,draftRevisionId:repaired.board.draftRevisionId};
  if (baseline) {
    assert.equal(initial.voiceOnly,undefined);
    assert.equal(repaired.calls,1);
    const applied = await request(repaired.path + "/apply",key);
    assert.equal(applied.shots[applied.order[1]].revision.action,actions[1]);
    return t.diagnostic("v71: 3 shots applied, 1 forbidden visual action, 1 storyboard call");
  }
  assert.deepEqual(initial.voiceOnly,["父亲"]);
  assert.equal(initial.creativeNotes,"只用内景\n保留电话声");
  for (const input of inputs) assert.deepEqual(input.voiceOnly,["父亲"]);
  assert.equal(repaired.calls,2);
  assert.deepEqual(repaired.board.storyboardChecks.map(x => x.findings.length),[1,0]);
  assert.deepEqual(repaired.board.operations.map(op => op.fields.action),[actions[0],cleanAction,actions[2]]);
  const edited = structuredClone(repaired.board.operations);
  edited[1].fields.framePrompt = "父亲的正面特写";
  await request(repaired.path + "/edit",{...key,operations:edited},400);
  const applied = await request(repaired.path + "/apply", key);
  assert.equal(applied.shots[applied.order[1]].revision.dialogue,dialogue);
  assert.equal(applied.shots[applied.order[1]].revision.evidence.quote,dialogue);
  const clean = await generateBoard("clean");
  assert.equal(clean.calls,1); assert.equal(clean.board.state,"open");
  for (const scenario of ["repeat","overscope"]) {
    const rejected = await generateBoard(scenario);
    assert.equal(rejected.calls,2); assert.equal(rejected.board.state,"failed");
    assert.match(rejected.board.error,scenario === "repeat" ? /第 2 镜/ : /被退回/);
  }
  mode = "repair";
  const interrupted = await request(ep + "/drafts",{type:"storyboard",baseEpisodeRevisionId:applied.episodeRevisionId},202);
  await app.production.runOne();
  const beforeRecovery = inputs.length;
  app.db.prepare("UPDATE production_tasks SET lease=?,lease_until=0 WHERE id=?").run("expired-in-flight",interrupted.taskId);
  await app.production.runOne();
  const stopped = await request(root + "/drafts/" + interrupted.draftId);
  assert.equal(stopped.state,"failed"); assert.match(stopped.error,/调用中断/);
  assert.equal(inputs.length,beforeRecovery);
  assert.deepEqual((await request(ep)).order,applied.order);
  t.diagnostic("3 shots, 1 scoped correction, 2 unchanged, dialogue preserved; clean 1 call, repair 2, blocked 2");
});

if (!baseline) test("screen checks separate visual references from speech and reject edits to protected timing", async () => {
  const {inspectStoryboard, applyStoryboardCorrections} = await import("../src/production/storyboard-brief.mjs");
  const episode = {voiceOnly:["父亲"],assets:{dad:{category:"character",name:"父亲"},worker:{category:"character",name:"店员"}}};
  const fields = {action:"店员接电话",framing:"父亲的近景",framePrompt:"父亲打开门",videoPrompt:"跟随父亲移动",
    dialogue,lines:[{speakerAssetId:"dad",text:"先别关门。"}],assetIds:["worker","dad"],quote:dialogue};
  const candidate = {operations:[{op:"insert",fields}]};
  const findings = inspectStoryboard(episode,candidate.operations);
  assert.deepEqual(findings.map(f => f.field),["framing","framePrompt","videoPrompt","assetIds"]);
  assert.throws(() => applyStoryboardCorrections(candidate,findings,{corrections:[{shot:1,fields:{durationMs:3000}}]}),/时长/);
  const repaired = applyStoryboardCorrections(candidate,findings,{corrections:[{shot:1,
    fields:{framing:"近景",framePrompt:"柜台上的听筒",videoPrompt:"镜头缓慢推近",assetIds:["worker"]}}]});
  assert.deepEqual(inspectStoryboard(episode,repaired.operations),[]);
  assert.deepEqual(repaired.operations[0].fields.lines,fields.lines);
});
