import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {createAccess,readAccessConfig} from "../src/access.mjs";
import {openDatabase} from "../src/db.mjs";
const [cmd,name,...rest]=process.argv.slice(2);
if(!["recover","disable","enable"].includes(cmd)||!name||rest.length)throw Error("用法：account.mjs recover|disable|enable 用户名");
const db=openDatabase(resolve(process.env.STORYPILOT_DATA_DIR||fileURLToPath(new URL("../data",import.meta.url)),"storypilot.sqlite"));
try{
  const access=createAccess(db,readAccessConfig());
  if(!access)throw Error("当前未启用账号");
  console.log(JSON.stringify(access.manage(cmd,name)));
}finally{db.close();}
