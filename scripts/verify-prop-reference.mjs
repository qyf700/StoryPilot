import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
const {chromium}=await import(process.env.STORYPILOT_PLAYWRIGHT_MODULE || "playwright");
const browser=await chromium.launch({executablePath:process.env.STORYPILOT_BROWSER_PATH});
const folder=await mkdtemp(join(tmpdir(),"storypilot-reference-"));
try{
 const context=await browser.newContext({offline:true,acceptDownloads:true});
 const page=await context.newPage();await page.goto(process.env.STORYPILOT_QA_CONTINUITY_URL || new URL("../StoryPilot.html",import.meta.url).href);
 await page.fill("#script","小林把车票递给阿青。\n阿青举起它。\n阿青看向窗外。\n小林把车票交给阿青。\n阿青收起它。");
 await page.fill("#cast","小林，阿青");await page.fill("#prop","车票");await page.selectOption("#target","0");await page.selectOption("#owner","小林");await page.fill("#change","小林把车票留在口袋里。");
 await page.click("#analyze");const rows=page.locator(".issue");
 console.log("需要复核的镜头数",await rows.count());
 if(process.env.STORYPILOT_QA_BASELINE){
   assert.equal(await rows.count(),0);await page.click("#adopt");assert.equal(await page.inputValue("#version"),"1");
 }else{
   assert.equal(await rows.count(),1);assert.match(await rows.innerText(),/第 2 镜/);
   await page.click("#adopt");assert.equal(await page.inputValue("#version"),"0");
   await rows.getByRole("button",{name:"指其他物件"}).click();await page.click("#adopt");assert.equal(await page.inputValue("#version"),"1");
   await rows.getByRole("button",{name:"指车票"}).click();await page.click("#adopt");assert.equal(await page.inputValue("#version"),"0");
   assert.match(await rows.innerText(),/需要阿青持有车票/);await rows.getByRole("button",{name:/试用建议/}).click();await page.click("#adopt");
   assert.match(await page.locator("#status").innerText(),/修改 2 镜，沿用 3 镜/);
   const wait=page.waitForEvent("download");await page.click("#save");const file=join(folder,"project.json");await (await wait).saveAs(file);
   await page.reload();await page.locator("#open").setInputFiles(file);await page.waitForFunction(()=>document.querySelector("#version").value==="1");
   assert.match(await page.locator(".issue textarea").inputValue(),/小林举起/);
   for(const [line,count] of [["阿青把它递给小夏。",1],["阿青说：“举起它。”",0],["阿青没有举起它。",0],["阿青举起海报。",0]]){
     await page.fill("#cast","小林，阿青，小夏");
     await page.fill("#script","小林把车票递给阿青。\n"+line);
     await page.click("#analyze");assert.equal(await rows.count(),count,line);
   }
   console.log("两种指代选择、工程恢复和四个边界用例通过");
 }
}finally{await browser.close();await rm(folder,{recursive:true,force:true});}
