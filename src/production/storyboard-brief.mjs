import { items, requireValue, shortText } from "../validation.mjs";

export function voiceOnlyNames(value = []) {
  const names = typeof value === "string" ? value.split(/[、,，]/).map(s => s.trim()).filter(Boolean) : value;
  return [...new Set(items(names, 8, "画外角色").map(name => shortText(name, "角色名", 40, true)))];
}

const visualFields = ["action", "framing", "framePrompt", "videoPrompt", "assetIds"];
export function inspectStoryboard(episode, operations) {
  const findings = [];
  operations.forEach(({ fields }, index) => {
    for (const name of episode.voiceOnly ?? []) {
      for (const field of visualFields) {
        const evidence = field === "assetIds"
          ? (fields.assetIds ?? []).map(key => episode.assets[key]).find(a => a?.category === "character" && a.name === name)?.name
          : fields[field]?.split(/[。！？；\n]/).find(part => part.includes(name));
        if (evidence) findings.push({ shot: index + 1, field, name, evidence: evidence.slice(0, 220) });
      }
    }
  });
  return findings;
}

export function findingMessage(finding) {
  const labels = {action:"画面动作",framing:"景别",framePrompt:"首帧描述",videoPrompt:"视频动作",assetIds:"画面参考角色"};
  return "第 " + finding.shot + " 镜的" + labels[finding.field] + "仍含画外角色「" + finding.name + "」：" + finding.evidence;
}

export function applyStoryboardCorrections(candidate, findings, answer) {
  const targets = new Set(findings.map(f => f.shot));
  const corrections = items(answer?.corrections, targets.size, "分镜修订");
  const operations = structuredClone(candidate.operations);
  for (const correction of corrections) {
    requireValue(targets.delete(correction?.shot), "只可修订被退回的镜头，每镜一次");
    const fields = correction.fields;
    requireValue(fields && typeof fields === "object" && Object.keys(fields).length &&
      Object.keys(fields).every(key => visualFields.includes(key)), "只可修订画面和画面参考，保留对白、原文和时长");
    Object.assign(operations[correction.shot - 1].fields, fields);
  }
  requireValue(targets.size === 0, "缺少被退回镜头的修订");
  return { ...candidate, operations };
}
