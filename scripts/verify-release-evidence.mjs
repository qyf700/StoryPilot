import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { verifyReleaseEvidence } from "../public/release-evidence.mjs";

export { verifyReleaseEvidence };

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const paths = process.argv.slice(2);
    if (paths.length === 0) throw Error("用法：node scripts/verify-release-evidence.mjs release.json project-a.json project-b.json project-c.json");
    const [release, ...reports] = await Promise.all(paths.map(async path =>
      JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/u, ""))));
    const result = verifyReleaseEvidence(release, reports);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ready) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
