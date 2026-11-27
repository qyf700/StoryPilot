import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readAccessConfig } from "../src/access.mjs";
import { openDatabase } from "../src/db.mjs";
import { createInvitations } from "../src/invitations.mjs";
import { identifier } from "../src/validation.mjs";

const [command, ...args] = process.argv.slice(2);
try {
  if (!["create", "list", "revoke"].includes(command) ||
      (command === "create" && args.length > 3) ||
      (command === "list" && args.length) || (command === "revoke" && args.length !== 1)) {
    throw new Error("用法：node scripts/invite.mjs create [备注] [名额] [有效小时] | list | revoke <ID>");
  }
  const { inviteMode, publicOrigin } = readAccessConfig();
  if (inviteMode !== "managed") throw new Error("请启用 STORYPILOT_INVITE_MODE=managed");
  const defaultDirectory = fileURLToPath(new URL("../data", import.meta.url));
  const db = openDatabase(resolve(process.env.STORYPILOT_DATA_DIR || defaultDirectory, "storypilot.sqlite"));
  try {
    const invites = createInvitations(db);
    if (command === "create") {
      const [label, seats = "1", hours = "72"] = args;
      const { token, ...invite } = invites.create({ label, maxUses: Number(seats), hours: Number(hours) });
      const origin = publicOrigin || "http://127.0.0.1:" + (process.env.STORYPILOT_PORT || "47831");
      console.log(JSON.stringify({ ...invite, link: origin + "/#invite=" + token }, null, 2));
    } else if (command === "list") {
      console.log(JSON.stringify(invites.list(), null, 2));
    } else {
      const id = identifier(args[0], "邀请 ID");
      invites.revoke(id);
      console.log(JSON.stringify({ id, status: "revoked" }));
    }
  } finally { db.close(); }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
