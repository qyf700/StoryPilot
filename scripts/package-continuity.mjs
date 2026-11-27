// Build the single-file offline client from exactly the assets served by the workbench.
import { readFile, writeFile } from "node:fs/promises";
const root=new URL("../",import.meta.url);
const [shell,css,script]=await Promise.all(["StoryPilot.html","public/continuity.css","public/continuity.js"].map(path=>readFile(new URL(path,root),"utf8")));
const html=shell.replace('<link rel="stylesheet" href="public/continuity.css">',()=>"<style>"+css+"</style>")
  .replace('<script defer src="public/continuity.js"></script>',"").replace("</body>",()=>"<script>"+script+"</script></body>");
await writeFile(process.argv[2] || "StoryPilot-Offline.html",html);
