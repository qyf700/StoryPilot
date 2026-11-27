// Browser-only release check. Run explicitly with the same Chromium configuration as test:browser.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile,mkdtemp,rm } from "node:fs/promises";
import { once } from "node:events";
import { createApp } from "../src/server.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
{
 const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE||"playwright");
 const folder=await mkdtemp(join(tmpdir(),"sp-offline-"));
 const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});
 try{
  const context=await browser.newContext({offline:true,acceptDownloads:true});const page=await context.newPage();
  let external=0;page.on("request",r=>{if(/^https?:/.test(r.url()))external++;});
  await page.goto(process.env.STORYPILOT_QA_CONTINUITY_URL || new URL("../StoryPilot.html",import.meta.url).href);
  const click=async id=>page.locator("#"+id).click();
  await click("analyze");assert.equal(await page.locator(".issue").count(),1);
  assert.match(await page.locator(".issue").innerText(),/第 4 镜/);
  await click("adopt");assert.equal(await page.locator("#version").inputValue(),"0");
  await page.getByRole("button",{name:/试用建议/}).click();
  assert.match(await page.locator(".issue textarea").inputValue(),/^顾客翻开账本/);
  await page.locator(".issue textarea").fill("店员指着收据上重复的金额。");
  await click("adopt");assert.match(await page.locator("#status").innerText(),/修改 2 镜，沿用 4 镜/);
  const file=async(id,name)=>{const wait=page.waitForEvent("download",{timeout:65000});await click(id);const d=await wait;const path=join(folder,name);await d.saveAs(path);return path;};
  const json=await file("save","project.json");await page.reload();await page.locator("#open").setInputFiles(json);
  await page.waitForFunction(()=>document.querySelector("#version").value==="1");
  const text=await readFile(await file("text","second.txt"),"utf8");assert.match(text,/藏进/);assert.match(text,/重复的金额/);
  await page.selectOption("#version","0");assert.match(await readFile(await file("text","first.txt"),"utf8"),/交给店员/);
  // Replace all example entities, check an uncertain mention and transfer back to the original holder.
  await page.fill("#script","小云把钥匙递给阿柏。\n两人经过门口的钥匙招牌。\n小云把钥匙递给阿柏。\n阿柏举起钥匙。");
  await page.fill("#cast","小云，阿柏");await page.fill("#prop","钥匙");await page.selectOption("#target","0");await page.selectOption("#owner","小云");
  await page.fill("#change","小云把钥匙收好。");await click("analyze");
  assert.equal(await page.locator(".issue").count(),1);assert.match(await page.locator(".issue").innerText(),/文字不足/);
  await page.locator(".issue input").check();await click("adopt");assert.equal(await page.locator("#version").inputValue(),"1");
  const video=await file("export","result.webm");
  const probe=JSON.parse(execFileSync("ffprobe",["-v","error","-select_streams","v:0","-show_entries","stream=width,height:packet=pts_time","-of","json",video]));
  const pts=probe.packets.map(p=>Number(p.pts_time));assert.equal(probe.streams[0].width,360);assert.equal(probe.streams[0].height,640);
  assert.ok(Math.max(...pts)>=11 && Math.max(...pts)<15,"expected about 12 s");assert.equal(external,0);
  const app=createApp({dbPath:join(folder,"workbench.sqlite"),mediaDirectory:join(folder,"media"),accessConfig:{},workerInterval:40});
  try{
    app.server.listen(0,"127.0.0.1");await once(app.server,"listening");const origin="http://127.0.0.1:"+app.server.address().port;
    const studio=await browser.newPage();await studio.goto(origin);await studio.getByRole("link",{name:"剧情改版台"}).click();
    await studio.locator("#analyze").click();await studio.getByRole("button",{name:/试用建议/}).click();await studio.locator("#adopt").click();
    await studio.locator("#studio").click();await studio.getByRole("link",{name:"打开新建的制作工程"}).waitFor();
    await studio.locator("#studio").click();
    const opened=studio.context().waitForEvent("page");await studio.getByRole("link",{name:"打开新建的制作工程"}).click();
    const project=await opened;await project.waitForURL("**/?project=*");
    const params=new URL(project.url()).searchParams,prod=origin+"/api/projects/"+params.get("project")+"/production";
    const record=await(await fetch(prod+"/episodes/"+params.get("episode"))).json();
    assert.match(record.script.text,/顾客翻开账本/);assert.equal(record.script.text.split("\n").length,6);
    assert.equal((await(await fetch(origin+"/api/projects")).json()).length,1);
    await project.getByRole("button",{name:"从剧本拆镜并生成有声粗剪"}).click();
    await project.getByRole("link",{name:"下载粗剪 MP4"}).first().waitFor({timeout:60000});
    const url=await project.getByRole("link",{name:"下载粗剪 MP4"}).first().getAttribute("href");
    const response=await fetch(new URL(url,origin));assert.equal(response.status,200);
    const data=Buffer.from(await response.arrayBuffer());assert.equal(data.toString("ascii",4,8),"ftyp");
  }finally{await app.close();}
  console.log(JSON.stringify({sampleChanged:2,sampleReused:4,customShots:4,videoPackets:pts.length,lastFrameSeconds:Math.max(...pts),externalRequests:external}));
 }finally{await browser.close();await rm(folder,{recursive:true,force:true});}
}
