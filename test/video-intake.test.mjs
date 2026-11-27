import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.mjs";

test("first visit imports one original clip and opens a playable local edit", async t => {
  const folder = await mkdtemp(join(tmpdir(),"storypilot-first-edit-"));
  const mediaDirectory = join(folder,"media");
  let calls = 0;
  function external() { calls++; throw Error("unexpected provider call"); }
  const app = createApp({dbPath:join(folder,"project.sqlite"),mediaDirectory,workerInterval:25,
    provider:{ready:false,supports:()=>false,submit:external},model:{info:{ready:false},generate:external}});
  let browser;
  t.after(async()=>{await browser?.close(); await app.close(); await rm(folder,{recursive:true,force:true});});
  app.server.listen(0,"127.0.0.1"); await once(app.server,"listening");
  const root = "http://127.0.0.1:" + app.server.address().port;
  const sample = fileURLToPath(new URL("./fixtures/motion-source.mp4",import.meta.url));
  const original = await readFile(sample);
  function submit(key,bytes=original,name="source.mp4") {
    const form = new FormData();
    form.set("file",new Blob([bytes],{type:"video/mp4"}),name);
    return fetch(root+"/api/projects/from-video",{method:"POST",headers:{"Idempotency-Key":key},body:form});
  }
  const projects = async()=>(await fetch(root+"/api/projects")).json();
  assert.equal((await submit("invalid-file",Buffer.from("invalid"))).status,422);
  const audioOnly=join(folder,"audio-only.mp4");
  execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","anullsrc","-t","1","-vn","-c:a","aac",audioOnly]);
  assert.equal((await submit("audio-only",await readFile(audioOnly))).status,422);
  assert.equal((await projects()).length,0);
  let receipt,task;
  if(process.env.STORYPILOT_QA_STUDIO_BROWSER==="1") {
    const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
    browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});
    const page=await browser.newPage();
    await page.goto(root);
    await page.getByRole("button",{name:"用自己的视频开始"}).click();
    await page.getByLabel("选择 MP4 片段").setInputFiles(sample);
    const response=page.waitForResponse(r=>r.url().endsWith("/from-video"));
    await page.getByRole("button",{name:"导入并编辑"}).click();
    receipt=await (await response).json();
    const edit=page.locator('form[data-form="rough-closeup"]');
    await edit.getByLabel("修改要求").fill("最后1秒给右侧一个特写");
    await edit.getByRole("button",{name:"预览修改范围"}).click();
    await edit.getByText(/预计新增视频生成 0 秒/).waitFor();
    const render=page.waitForResponse(r=>r.url().endsWith("/rough-cuts")&&r.status()===202);
    await edit.getByRole("button",{name:"保存并生成粗剪"}).click();
    task=await (await render).json();
    await page.getByRole("button",{name:"播放有声粗剪"}).first().waitFor();
    await page.reload();await page.getByRole("button",{name:"播放有声粗剪"}).first().waitFor();
    const link=root+"/api/projects/"+receipt.projectId+"/production/exports/"+task.id+"/play";
    const play=await fetch(link,{headers:{Range:"bytes=0-31"}});
    assert.equal(play.status,206);assert.equal((await play.arrayBuffer()).byteLength,32);
    assert.equal((await projects()).length,1);
  }
  const previous=(await projects()).length;
  const pair=await Promise.all([submit("same-request"),submit("same-request")]);
  assert.deepEqual(pair.map(r=>r.status),[201,201]);
  const [a,b]=await Promise.all(pair.map(r=>r.json()));
  assert.deepEqual(a,b);assert.equal((await projects()).length,previous+1);
  assert.equal((await submit("same-request",original,"other.mp4")).status,409);
  const base=root+"/api/projects/"+a.projectId+"/production";
  const e=await (await fetch(base+"/episodes/"+a.episodeId)).json();
  assert.deepEqual(e.order,[a.shotId]);
  const shot=e.shots[a.shotId];
  const bytes=await (await fetch(base+"/media/"+shot.selected.video+"/content")).arrayBuffer();
  assert.deepEqual(Buffer.from(bytes),original);
  assert.equal(shot.revision.audioMode,"original");
  if (!browser) assert.equal((await readdir(mediaDirectory)).length,1);
  assert.equal(calls,0);
});
