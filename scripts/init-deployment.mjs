import { readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
const contents=await readFile(new URL("../.env.example",import.meta.url),"utf8");
const [domain]=process.argv.slice(2);
if(!domain || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain))
  throw Error("用法：node scripts/init-deployment.mjs 工作台域名");
const secrets=["STORYPILOT_TIMELINE_GATEWAY_KEY","STORYPILOT_DB_PASSWORD"];
let env=contents;
for(const name of secrets)env=env.replace(new RegExp("^"+name+"=$","m"),name+"="+randomBytes(32).toString("hex"));
env+="\nSTORYPILOT_DOMAIN="+domain+"\nSTORYPILOT_AGENT_KEY="+randomBytes(32).toString("hex")+"\n";
await writeFile(new URL("../.env",import.meta.url),env,{flag:"wx",mode:0o600});
console.log("已生成 .env，请填写模型和计价配置。");
