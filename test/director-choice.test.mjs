import assert from "node:assert/strict";
import test from "node:test";
import { revisionTurn } from "../src/production/revision-agent.mjs";

const episode = { scripts:[{text:"顾客查账。"}], order:["first"],shots:{first:{revisions:[{title:"查账"}]}} };
const patch = action => [{op:"update",shotId:"first",fields:{action}}];
function simulated(id, video, blockers=[]) {
  return {tool:"check_patch",result:{ok:true,operations:patch(id),
    candidate:{id,label:id,video,media:video,manual:0,blockers,shotNumbers:[1]}}};
}
async function run(tool,args,observations,more={}) {
  return revisionTurn({episode,request:"让观众看出问题",maxVideoRegenerations:0,agent:{observations,patch:patch("last")},
    model:{generate:async()=>({tool,args})},validate:value=>value,...more});
}
test("director can recall only an eligible candidate from this run and needs distinct proposals",async()=>{
  const first = simulated("captions",0), over = simulated("video",1), blocked = simulated("missing",0,["缺少首帧"]);
  for (const [rows,id,expected] of [
    [[first],"captions",/两种/], [[first,over],"video",/上限/], [[first,blocked],"missing",/制作阻断/],
    [[first,over],"made-up",/本次模拟/]
  ]) {
    const denied = await run("finish",{decision:"propose",message:"提交",candidateId:id},rows);
    assert.equal(denied.result.ok,false);assert.match(denied.result.message,expected);
  }
  const result = await run("finish",{decision:"propose",message:"保留画面",candidateId:"captions"},[first,over]);
  assert.deepEqual(result.operations,first.result.operations);
  assert.equal(result.comparison.selectedId,"captions");
});
test("renaming an existing simulated outcome does not create a second option",async()=>{
  const history = [{tool:"inspect_shots",result:{ok:true,shots:[{shotId:"first"}]}},simulated("A",0)];
  const denied = await run("check_patch",{label:"换个名字",operations:patch("A")},history,{
    checkPatch:()=>({changed:true,steps:[],simulation:{id:"A"}})
  });
  assert.equal(denied.result.ok,false);assert.match(denied.result.message,/相同改动/);
});

test("a resumed director must refresh changed evidence and cannot select a withdrawn candidate",async()=>{
  const continuation={refreshShots:[1], receipts:[simulated("retained",0)], droppedOptions:["withdrawn"]};
  const finish = (decision,id,observations) => run("finish",{decision,candidateId:id,message:"核对后提交"},observations,{continuation});
  for(const decision of ["propose","no_change"]) {
    const refused=await finish(decision,"retained",[simulated("other",0)]);
    assert.equal(refused.result.ok,false);
    assert.match(refused.result.message,/重新读取/);
  }
  const read={tool:"inspect_shots",result:{ok:true,shots:[{number:1,shotId:"first"}]}};
  const one=await finish("propose","retained",[read]);
  assert.match(one.result.message,/两种/);
  const renewed=simulated("renewed",0);
  const stale=await finish("propose","withdrawn",[read,renewed]);
  assert.match(stale.result.message,/本次模拟/);
  const selected=await finish("propose","renewed",[read,renewed]);
  assert.deepEqual(selected.operations,renewed.result.operations);
});
