// Paired deterministic planning benchmark. Use the same file on both releases.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server.mjs";

const twice = process.argv.includes("--two-replies");
const oldSecond = process.argv.includes("--old-second");
const secondReplies={cases:0,turns:0,simulations:0};
const followup = process.argv.includes("--followup");
const partialEdit = process.argv.includes("--partial-edit");
const parallelEdit = process.argv.includes("--parallel-edit");
const restart = process.argv.includes("--restart");
const legacy = process.argv.includes("--legacy");
const clip = new Blob([await readFile(new URL("../scripts/demo-media/placeholder.mp4", import.meta.url))], {type:"video/mp4"});
const directory = await mkdtemp(join(tmpdir(),"storypilot-compare-"));
const report = {mode:legacy ? "replay" : "recall", cases:0, correct:0, clarifications:0, earlierChosen:0, turns:0, simulations:0, mediaSubmissions:0};
const responses = {cases:0, turns:0, simulations:0};
const labels = ["通过顾客动作揭示疑点","通过店员反应揭示疑点"];
let scenario;
const model = {info:{ready:true},async generate(_,input) {
  assert.equal(input.type,"revision_agent");
  report.turns++;
  if (input.request==="最后一轮仍查镜" && input.clarification?.answer==="继续取证") {
    assert.equal(input.remainingTurns,1);
    return {tool:"inspect_shots",args:{shotNumbers:[1]}};
  }
  if (["持续澄清上限验收","最后一轮仍查镜"].includes(input.request)) return {tool:"finish",args:{decision:"clarify",message:"请确认制作取舍"}};
  const history = input.observations;
  if (twice && input.clarification && !input.clarification.previousReplies?.length)
    return {tool:"finish",args:{decision:"clarify",message:"预算已确认，采用顾客动作还是店员反应？"}};
  if (twice && input.clarification?.previousReplies?.length) {
    assert.equal(input.clarification.previousReplies.length,1);
    assert.equal(input.clarification.previousReplies[0].answer,"预算可放宽到两个视频");
    assert.equal(input.clarification.answer,labels[scenario.prefer]);
  }
  if (!history.length) return {tool:"inspect_shots",args:{shotNumbers:[1,2,3,4]}};
  const shots = history.flatMap(row => row.result.shots ?? []).sort((a,b)=>a.number-b.number);
  const refresh = input.clarification?.refreshShots ?? [];
  if (refresh.some(n => !shots.some(shot => shot.number === n)))
    return {tool:"inspect_shots",args:{shotNumbers:refresh}};
  function simulate(branch) {
    report.simulations++;
    return {tool:"check_patch",args:{label:labels[branch], operations:shots.slice(branch*2,branch*2+2).map(({shotId,revision},i) => ({
      op:"update",shotId,fields:{action:(partialEdit ? revision.action+" " : "") + (branch ? ["店员收起印章。","店员盯着空白签名。"][i] : ["顾客圈出错账。","顾客按住旧收据。"][i])}
    }))}};
  }
  if (refresh.length) {
    const available=history.flatMap(row=>row.result.candidate ?? []);
    const missing=labels.findIndex(label=>!available.some(c=>c.label===label));
    if (missing>=0) return simulate(missing);
    const selected=available.find(c=>c.label===labels[scenario.prefer]);
    return {tool:"finish",args:{decision:"propose",candidateId:selected.id,message:selected.label}};
  }
  if (history.length < 3) return simulate(history.length === 1 ? scenario.first : 1-scenario.first);
  // Both revisions receive the same environment observations and creative preference.
  // v72 can submit an earlier patch by simulating it again.
  const results = history.slice(1,3).map(({result},index) => {
    assert.equal(result.ok,true);
    return {receipt:result,branch:index ? 1-scenario.first : scenario.first,
      video:result.steps.filter(s => s.kind === "video").length};
  });
  const valid = results.filter(r => r.video <= scenario.cap);
  const selection = valid.find(r => r.branch === scenario.prefer) ?? valid[0];
  if (!selection) return {tool:"finish",args:{decision:"clarify",message:"两个方案都超过上限，可以调整重做镜数吗？"}};
  if (legacy && history.length === 3 && selection === results[0]) return simulate(selection.branch);
  return {tool:"finish",args:{decision:"propose",candidateId:selection.receipt.candidate?.id,message:labels[selection.branch]}};
}};
const app = createApp({dbPath:join(directory,"state.db"),mediaDirectory:directory,workerInterval:0,accessConfig:{},model,
  provider:{ready:true,supports:() => true,submit(){report.mediaSubmissions++;throw Error("unexpected submission");}}});
try {
  app.server.listen(0,"127.0.0.1"); await once(app.server,"listening");
  const origin = "http://127.0.0.1:"+app.server.address().port;
  async function api(path,body) {
    const multipart = body instanceof FormData;
    const response = await fetch(origin+path,body && {method:"POST",headers:multipart ? {} : {"Content-Type":"application/json"},
      body:multipart ? body : JSON.stringify(body)});
    const result = await response.json(); assert.ok(response.ok,JSON.stringify(result)); return result;
  }
  const project = await api("/api/projects",{title:"比较返工方案",format:"comic"});
  const root = "/api/projects/"+project.id+"/production";
  for (let mask=0;mask<16;mask++) {
    const script = ["顾客进门。","顾客翻开账页。","店员递笔。","店员收起账本。"];
    if (parallelEdit) script.push("门外的雨停了。");
    let episode = await api(root+"/episodes",{title:"素材组合 "+mask,scriptText:script.join("\n")});
    const path = root+"/episodes/"+episode.id;
    episode = await api(path+"/shot-edits",{baseEpisodeRevisionId:episode.episodeRevisionId,
      operations:script.map((action,i)=>({op:"insert",fields:{title:"镜头 "+(i+1),action}}))});
    for (let i=0;i<4;i++) {
      if (!(mask & (1<<i))) continue;
      const targetId = episode.order[i], form = new FormData();
      form.set("file",clip,"scene.mp4");form.set("targetId",targetId);form.set("slot","video");
      form.set("baseEpisodeRevisionId",episode.episodeRevisionId);
      const media = await api(path+"/uploads",form);
      episode = await api(root+"/shots/"+targetId+"/selection",{baseEpisodeRevisionId:episode.episodeRevisionId,slot:"video",mediaVersionId:media.id});
    }
    let expectedRevision = episode.episodeRevisionId;
    for (const cap of [0,1,2]) for (const prefer of [0,1]) for (const first of [0,1]) {
      scenario={cap,prefer,first};
      const costs = [0,1].map(branch => [0,1].filter(i => mask & (1<<(2*branch+i))).length);
      const expected = [prefer,1-prefer].find(branch => costs[branch]<=cap);
      const handle = await api(path+"/drafts",{type:"revision",request:labels[prefer]+"，最多重做 "+cap+" 个视频",
        baseEpisodeRevisionId:episode.episodeRevisionId,maxVideoRegenerations:cap});
      for (let turn=0;turn<6;turn++) await app.production.runOne();
      const draft = await api(root+"/drafts/"+handle.draftId);
      assert.equal(draft.state,"open",draft.error);
      assert.equal(draft.decision,expected===undefined ? "clarify" : "propose");
      const expectedShots = expected===undefined ? [] : episode.order.slice(2*expected,2*expected+2);
      assert.deepEqual(draft.operations.map(op=>op.shotId),expectedShots);
      if (expected===undefined) report.clarifications++;
      else if(expected===first) report.earlierChosen++;
      if (!legacy) {
        assert.deepEqual(draft.comparison.candidates.map(c => c.video),[costs[first],costs[1-first]]);
        const trace = await api(root+"/drafts/"+handle.draftId+"/agent-trace");
        assert.equal(trace.turns.at(-1).selectedCandidateId,draft.comparison.selectedId);
        assert.deepEqual(trace.turns.filter(s=>s.tool==="check_patch").map(s=>s.candidateId),draft.comparison.candidates.map(c=>c.id));
      }
      if (followup && expected===undefined) {
        const touched = responses.cases % 2 ? 2 : 0;
        if ((parallelEdit || partialEdit) && !twice) {
          episode=await api(path+"/shot-edits",{baseEpisodeRevisionId:expectedRevision,
            operations:[{op:"update",shotId:episode.order[partialEdit ? touched : 4],fields:{action:"门外响起第 "+(responses.cases+1)+" 声钟响。"}}]});
          expectedRevision=episode.episodeRevisionId;
        }
        const before = {turns:report.turns,simulations:report.simulations};
        const answer = twice ? "预算可放宽到两个视频" : "可以重做两个视频，优先"+labels[prefer];
        const reply = {answer,maxVideoRegenerations:2,draftRevisionId:draft.draftRevisionId};
        scenario.cap=2;
        let next;
        if (restart) {
          if (parallelEdit || partialEdit) await assert.rejects(api(root+"/drafts/"+draft.id+"/resume",reply),/剧集版本已变化/);
          next = await api(path+"/drafts",{type:"revision",request:draft.request+"\n补充说明："+answer,
            baseEpisodeRevisionId:episode.episodeRevisionId,maxVideoRegenerations:2});
        } else {
          const endpoint=root+"/drafts/"+draft.id+"/resume";
          const attempts=await Promise.all([api(endpoint,reply),api(endpoint,reply)]);
          assert.deepEqual(attempts[0],attempts[1]);next=attempts[0];
          await assert.rejects(api(endpoint,{...reply,answer:"换一个意见"}),/已有答复/);
        }
        for (let turn=0;turn<6;turn++) await app.production.runOne();
        if (twice) {
          const middle=await api(root+"/drafts/"+next.draftId);
          assert.equal(middle.decision,"clarify");
          const second={answer:labels[prefer],maxVideoRegenerations:2,draftRevisionId:middle.draftRevisionId};
          if (partialEdit) {
            episode=await api(path+"/shot-edits",{baseEpisodeRevisionId:expectedRevision,
              operations:[{op:"update",shotId:episode.order[touched],fields:{action:"响起第 "+(responses.cases+1)+" 声钟响。"}}]});
            expectedRevision=episode.episodeRevisionId;
          }
          const turns=report.turns,simulations=report.simulations;
          const endpoint=root+"/drafts/"+middle.id+"/resume";
          if (oldSecond) {
            await assert.rejects(api(endpoint,second),/无法续接/);
            next=await api(path+"/drafts",{type:"revision",request:[draft.request,answer,second.answer].join("\n"),
              baseEpisodeRevisionId:episode.episodeRevisionId,maxVideoRegenerations:2});
          } else {
            const replies=await Promise.all([api(endpoint,second),api(endpoint,second)]);
            assert.deepEqual(replies[0],replies[1]);next=replies[0];
          }
          for(let turn=0;turn<6;turn++) await app.production.runOne();
          const trace=await api(root+"/drafts/"+next.draftId+"/agent-trace");
          if (!oldSecond) {
            assert.equal(trace.parentDraftId,middle.id);assert.equal(trace.chainRoot,draft.id);
            assert.equal(trace.chainTurns,draft.trace.length+middle.trace.length+trace.turns.length);
            assert.equal(trace.chainLimit,12);
          }
          secondReplies.cases++;secondReplies.turns+=report.turns-turns;secondReplies.simulations+=report.simulations-simulations;
        }
        const continued=await api(root+"/drafts/"+next.draftId);
        assert.equal(continued.decision,"propose",continued.error);
        assert.deepEqual(continued.operations.map(op=>op.shotId),episode.order.slice(2*prefer,2*prefer+2));
        if (!restart && !oldSecond) {
          if (parallelEdit) assert.deepEqual(continued.changedShots,[5]);
          assert.equal(continued.reusedReceipts,partialEdit ? 2 : 3);
          if (partialEdit) {
            assert.deepEqual(continued.changedShots,[touched+1]);
            assert.deepEqual(continued.droppedOptions,[labels[touched/2]]);
            const prior=draft.comparison.candidates, proposed=continued.comparison.candidates;
            for (const previous of prior) {
              const current=proposed.find(c=>c.label===previous.label);
              assert.equal(current.id===previous.id, previous.label!==labels[touched/2]);
            }
            assert.deepEqual(continued.trace.map(row=>row.tool),["inspect_shots","check_patch","finish"]);
          }
          assert.equal(continued.trace.length,partialEdit ? 3 : 1);
          const trace=await api(root+"/drafts/"+next.draftId+"/agent-trace");
          if (!twice) assert.equal(trace.parentDraftId,draft.id);assert.equal(trace.turns[0].turn,1);
          assert.equal(continued.comparison.selectedId,continued.comparison.candidates.find(c=>c.label===labels[prefer]).id);
        }
        responses.cases++;responses.turns+=report.turns-before.turns;responses.simulations+=report.simulations-before.simulations;
      }
      report.cases++;report.correct++;
    }
    assert.equal((await api(path)).episodeRevisionId,expectedRevision);
  }
  const pairedReport={...report};
  if (followup && !restart) {
    const [episode]=await api(root+"/episodes");
    const path=root+"/episodes/"+episode.id;
    scenario={cap:0,prefer:0,first:0};
    const {draftId}=await api(path+"/drafts",{type:"revision",request:"让观众看出问题",maxVideoRegenerations:0,
      baseEpisodeRevisionId:episode.episodeRevisionId});
    for(let i=0;i<6;i++) await app.production.runOne();
    const stale=await api(root+"/drafts/"+draftId);
    assert.equal(stale.decision,"clarify");
    if (parallelEdit) {
      const prior=await api(path);
      const reversed=await api(path+"/shot-edits",{baseEpisodeRevisionId:prior.episodeRevisionId,
        operations:[{op:"reorder",order:[...prior.order].reverse()}]});
      const reply={draftRevisionId:stale.draftRevisionId,answer:"先按新镜序分析",maxVideoRegenerations:2};
      const turnsBefore=report.turns;
      await assert.rejects(api(root+"/drafts/"+draftId+"/resume",reply),/镜序/);
      assert.equal(report.turns,turnsBefore);
      await api(path+"/shot-edits",{baseEpisodeRevisionId:reversed.episodeRevisionId,operations:[{op:"reorder",order:prior.order}]});
    }
    const state=await api(path);
    await api(path+"/shot-edits",{baseEpisodeRevisionId:state.episodeRevisionId,
      operations:[0,2].map(i=>({op:"update",shotId:state.order[i],fields:{action:"顾客推开门。"}}))});
    await assert.rejects(api(root+"/drafts/"+draftId+"/resume",{draftRevisionId:stale.draftRevisionId,answer:"可以重做",maxVideoRegenerations:2}),/剧集版本已变化/);
  }
  if (twice && !oldSecond) {
    const [ep]=await api(root+"/episodes");
    for (const goal of ["持续澄清上限验收","最后一轮仍查镜"]) {
      let job=await api(root+"/episodes/"+ep.id+"/drafts",{type:"revision",request:goal,
        baseEpisodeRevisionId:ep.episodeRevisionId,maxVideoRegenerations:0});
      const start=report.turns;
      for (let i=1;i<=12;i++) {
        await app.production.runOne();
        const endpoint=root+"/drafts/"+job.draftId;
        const parent=await api(endpoint);
        if (i===12 && goal==="最后一轮仍查镜") {
          assert.equal(parent.state,"failed");assert.equal(parent.trace.at(-1).endReason,"turn_limit");break;
        }
        assert.equal(parent.decision,"clarify");
        const answer={draftRevisionId:parent.draftRevisionId,answer:i===11?"继续取证":"第 "+i+" 次回复",maxVideoRegenerations:0};
        if (i<12) job=await api(endpoint+"/resume",answer);
        else await assert.rejects(api(endpoint+"/resume",answer),/累计轮次上限/);
      }
      await app.production.runOne();assert.equal(report.turns-start,12);
    }
  }
  assert.equal(report.mediaSubmissions,0);
  console.log(JSON.stringify({...pairedReport,...(followup && {responses}),...(twice && {secondReplies})}));
} finally {await app.close();await rm(directory,{recursive:true,force:true});}
