import test from "node:test";
import assert from "node:assert/strict";
import {revisionTurn} from "../src/production/revision-agent.mjs";

test("no-change requires at least one observed shot or nonempty matching script excerpt",async()=>{
  const turn=observations=>revisionTurn({episode:{scripts:[{text:"有人走近。"}],order:[]},agent:{observations},
    model:{generate:async()=>({tool:"finish",args:{decision:"no_change",message:"审看完成"}})},validate:()=>({})});
  for(const result of [{ok:true,found:false,text:""},{ok:true,found:true,text:"  "},{ok:false,found:true,text:"有人走近。"}]){
    assert.equal((await turn([{tool:"read_script",result}])).result.ok,false);
  }
  assert.equal((await turn([{tool:"inspect_shots",result:{ok:true,shots:[]}}])).result.ok,false);
  assert.equal((await turn([{tool:"read_script",result:{ok:true,found:true,text:"有人走近。"}}])).decision,"no_change");
  assert.equal((await turn([{tool:"inspect_shots",result:{ok:true,shots:[{number:1}]}}])).decision,"no_change");
});
