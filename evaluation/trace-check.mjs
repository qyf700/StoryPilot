// The test double records the actual generate() calls. Compare those observations with
// independently fetched, already committed production records, including the last call.
const expectedTool={inspect:"inspect_shots",badInspect:"inspect_shots",hit:"read_script",miss:"read_script",empty:"read_script",
  same:"check_patch",patch:"check_patch",unknown:"invalid",propose:"finish",clarify:"finish",noChange:"finish"};
export function checkTrace(trace,observed,{taskId,draftId,episodeId,projectId,decision}){
  if(trace.traceId!==taskId||trace.draftId!==draftId||trace.episodeId!==episodeId||trace.projectId!==projectId)
    throw Error("Director trace correlation mismatch");
  if(trace.coverage!=="complete"||trace.turns.length!==observed.length)
    throw Error("Director trace is incomplete");
  const last=decision==="failed"?"turn_limit":decision;
  if(trace.endReason!==last)throw Error("Director termination mismatch");
  for(const [i,step] of trace.turns.entries()){
    const expected=observed[i],receipt=observed[i+1]?.prior;
    if(step.turn!==i+1||step.operationId!==expected.operationId||step.tool!==expectedTool[expected.op]||
      (receipt && (receipt.ok!==step.ok || receipt.tool!==step.tool))||
      step.modelMs<0||!Number.isFinite(step.modelMs)||!Number.isFinite(step.durationMs)||step.durationMs<step.modelMs||
      !Number.isFinite(Date.parse(step.startedAt)))throw Error("Unexpected production turn "+(i+1));
    const expectedEvidence={miss:"miss",hit:"excerpt",empty:"empty"}[expected.op];
    if(step.evidence!==expectedEvidence)throw Error("Evidence result mismatch");
    if(i===trace.turns.length-1 && step.endReason!==last)throw Error("Missing terminal turn");
  }
}

export function checkLegacyRows(rows,observed,result) {
  const emitted=result==="failed"?observed:observed.slice(0,-1);
  if(rows.length!==emitted.length||rows.some((step,i)=>step.tool!==expectedTool[emitted[i].op]||
    (observed[i+1]?.prior && step.ok!==observed[i+1].prior.ok)))throw Error("Legacy row alignment mismatch");
  return rows.length;
}
