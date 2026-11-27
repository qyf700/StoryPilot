import {revisionTurn} from "./revision-agent.mjs";

const elapsed = start => Math.round((performance.now() - start) * 100) / 100;

// Count only a turn committed by the Worker holding the lease. A stable model operation
// ID can be used to correlate repeated attempts at this logical turn with a gateway.
export async function observeDirectorTurn(input) {
  const timer = performance.now();
  const span = {turn:input.agent.observations.length+1, startedAt:new Date().toISOString(), modelMs:null};
  let modelFailed = false;
  const model = {async generate(...args) {
    const start = performance.now();
    span.operationId = args[4];
    try { return await input.model.generate(...args); }
    catch (error) { modelFailed = true; throw error; }
    finally { span.modelMs = elapsed(start); }
  }};
  let answer;
  try {
    answer = await revisionTurn({...input,model});
  } catch (error) {
    Object.assign(span,{tool:"none",ok:false,outcome:modelFailed?"model_error":"execution_error",durationMs:elapsed(timer)});
    return {span,error};
  }
  span.durationMs = elapsed(timer);
  span.tool = answer.done ? "finish" : answer.tool;
  span.ok = Boolean(answer.done || answer.result?.ok);
  if (answer.done) {
    span.outcome = answer.decision;
    if (answer.comparison?.selectedId) span.selectedCandidateId = answer.comparison.selectedId;
    if (answer.timelineCandidate) {
      span.selectedCandidateId = answer.timelineCandidate.id;
      span.editKind = answer.timelineCandidate.kind;
    }
  } else if (!answer.result.ok) {
    span.outcome = "rejected";
    span.errorCode = answer.code;
  } else if (span.tool === "read_script") {
    const {found,text} = answer.result;
    span.evidence = !found ? "miss" : text.trim() ? "excerpt" : "empty";
    span.outcome = "returned";
  } else {
    if (span.tool === "inspect_shots") span.shotsRead = answer.result.shots.length;
    if (span.tool === "check_timeline_edit") {
      span.editKind = answer.result.candidate.kind;
      span.candidateId = answer.result.candidate.id;
      span.plannedSteps = 0;
      span.videoRegenerations = 0;
    }
    if (span.tool === "check_patch") {
      span.plannedSteps = answer.result.steps.length;
      if (answer.result.candidate) {
        span.candidateId = answer.result.candidate.id;
        span.videoRegenerations = answer.result.candidate.video;
      }
    }
    span.outcome = "returned";
  }
  return {answer,span};
}

// Older free-text summaries may contain project text and lack timing or a final turn.
// Keep them in the original UI. The downloadable schema contains only named fields.
export function directorTrace(draft,projectId) {
  const turns = (draft.trace??[]).filter(s=>Number.isInteger(s.turn)).map(s=>{
    const fields = ["turn","startedAt","operationId","tool","ok","outcome","errorCode","evidence","shotsRead","plannedSteps","editKind","candidateId","videoRegenerations","selectedCandidateId","modelMs","durationMs","endReason"];
    return Object.fromEntries(fields.filter(key=>s[key]!==undefined).map(key=>[key,s[key]]));
  });
  const fullStart = draft.traceVersion===1 && turns.every((s,i)=>s.turn===i+1);
  const end = turns.at(-1)?.endReason??null;
  const coverage = !fullStart ? (turns.length?"partial":"unavailable") :
    end ? "complete" : draft.state==="generating" ? "in_progress" : "partial";
  return {schemaVersion:1,traceId:draft.taskId,draftId:draft.id,episodeId:draft.episodeId,projectId,
    episodeRevisionId:draft.baseEpisodeRevisionId,coverage,endReason:end,turns,
    ...(draft.continuedFrom && {parentDraftId:draft.continuedFrom, ...(draft.chainRoot && {chainRoot:draft.chainRoot,chainTurns:draft.previousTurns+turns.length,chainLimit:draft.chainLimit}),reusedReceipts:draft.reusedReceipts}),
    ...(draft.maxVideoRegenerations !== undefined && {maxVideoRegenerations:draft.maxVideoRegenerations}),
    summary:{committedTurns:turns.length,rejected:turns.filter(s=>s.outcome==="rejected").length,
      emptyReads:turns.filter(s=>s.evidence==="miss"||s.evidence==="empty").length,
      modelMs:+turns.reduce((sum,s)=>sum+(s.modelMs??0),0).toFixed(2)}};
}

export function directorMetrics(drafts,projectId) {
  const traces=drafts.map(d=>directorTrace(d,projectId));
  const rows=traces.flatMap(t=>t.turns), times=rows.map(s=>s.modelMs).filter(Number.isFinite).sort((a,b)=>a-b);
  const byTool={};
  for(const row of rows){
    const tool=byTool[row.tool]??={turns:0,rejected:0,errors:0};
    tool.turns++;
    if(row.outcome==="rejected")tool.rejected++;
    if(["model_error","execution_error"].includes(row.outcome))tool.errors++;
  }
  const percentile=p=>times.length?times[Math.ceil(times.length*p)-1]:null;
  return {drafts:traces.length,completed:traces.filter(t=>t.coverage==="complete").length,
    incomplete:traces.filter(t=>["partial","unavailable"].includes(t.coverage)).length,
    running:traces.filter(t=>t.coverage==="in_progress").length,turns:rows.length,byTool,
    modelLatency:{count:times.length,p50Ms:percentile(.5),p95Ms:percentile(.95)},
    recent:traces.map(t=>({draftId:t.draftId,traceId:t.traceId,coverage:t.coverage,endReason:t.endReason,...t.summary}))};
}
