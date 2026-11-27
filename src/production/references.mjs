import { matchesReferenceMedia, shotAssetVersions } from "./store.mjs";

const viewNames = { front: "正面", side: "侧面", full: "全身" };
export const referenceName = (name, view) => viewNames[view] ? name + "（" + viewNames[view] + "）" : name;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const word = /[\p{L}\p{N}_]/u;
const normalize = text => text.normalize("NFKC").toLowerCase();

function* nameMatches(text, name, identities) {
  const needsBoundary = !cjk.test(name);
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + name.length)) {
    const end = at + name.length;
    if (!needsBoundary || (!word.test(text[at - 1] ?? "") && !word.test(text[end] ?? ""))) yield { at, end, identities };
  }
}

export function referenceBindings(episode, shot, media) {
  return shotAssetVersions(episode, shot).map(({ assetId, versionId, view }, index) => {
    const asset = episode.assets[assetId];
    const selected = media(versionId);
    const valid = matchesReferenceMedia(episode, assetId, selected);
    const name = asset?.name ?? "未知素材";
    return { assetId, name: referenceName(name, view),
      slot: index + 1, versionId: valid ? selected.id : null, view };
  });
}

// Use visual text only. A speaker can be off camera, and a name in dialogue can refer to anyone.
export function referenceCoverage(episode, shot, media) {
  const revision = shot.revisions.at(-1);
  const bound = new Set(revision.assetIds);
  const visual = [revision.action, revision.framePrompt].map(text => normalize(text ?? ""));
  const names = new Map();
  for (const asset of Object.values(episode.assets)) {
    if (asset.category !== "character") continue;
    for (const label of new Set([asset.name, ...(asset.aliases ?? [])])) {
      const name = normalize(label);
      if ([...name].length < 2) continue;
      if (!names.has(name)) names.set(name, new Map());
      names.get(name).set(asset.id, label);
    }
  }

  const suggestions = new Map();
  for (const text of visual) {
    const matches = [...names].flatMap(([name, identities]) => [...nameMatches(text, name, identities)])
      .sort((a, b) => (b.end - b.at) - (a.end - a.at) || a.at - b.at);
    const accepted = [];
    for (const match of matches) {
      if (accepted.some(other => other.at <= match.at && match.end <= other.end)) continue;
      accepted.push(match);
      if (match.identities.size !== 1) continue;
      const [assetId, mention] = match.identities.entries().next().value;
      if (!bound.has(assetId)) suggestions.set(assetId, { assetId, name: episode.assets[assetId].name, mention });
    }
  }

  return {
    shotId: shot.id,
    bindings: referenceBindings(episode, shot, media),
    suggestions: [...suggestions.values()]
  };
}
