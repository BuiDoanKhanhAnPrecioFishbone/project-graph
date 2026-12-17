function anchorParts(anchor) {
  const hash = String(anchor).indexOf('#');
  if (hash < 0) return null;
  return { filePath: String(anchor).slice(0, hash), symbol: String(anchor).slice(hash + 1) };
}

export function mirrorCounterparts(anchor, group) {
  const parts = anchorParts(anchor);
  if (!parts || !Array.isArray(group?.mirror)) return [];
  const source = group.mirror.find((prefix) => parts.filePath.startsWith(prefix));
  if (!source) return [];
  return group.mirror
    .filter((prefix) => prefix !== source)
    .map((prefix) => `${prefix}${parts.filePath.slice(source.length)}#${parts.symbol}`);
}

export function twinGroupForAnchor(anchor, twins = { groups: [] }) {
  return (twins.groups ?? []).find((group) =>
    (group.members ?? []).includes(anchor) ||
    (Array.isArray(group.mirror) && group.mirror.some((prefix) => anchorParts(anchor)?.filePath.startsWith(prefix))));
}

export function areTwinAnchors(left, right, twins = { groups: [] }) {
  if (left === right) return false;
  for (const group of twins.groups ?? []) {
    if ((group.members ?? []).includes(left) && (group.members ?? []).includes(right)) return true;
    if (mirrorCounterparts(left, group).includes(right) || mirrorCounterparts(right, group).includes(left)) return true;
  }
  return false;
}

export async function compareTwins(twins, changedAnchors, resolveAnchor) {
  const violations = [];
  const warnings = [];
  const infos = [];
  for (const group of twins.groups ?? []) {
    if (Array.isArray(group.mirror)) {
      if (group.policy === 'keep-in-sync') {
        for (const anchor of changedAnchors) {
          if (!group.mirror.some((prefix) => anchorParts(anchor)?.filePath.startsWith(prefix))) continue;
          const counterparts = mirrorCounterparts(anchor, group);
          const resolved = [];
          for (const counterpart of counterparts) {
            if ((await resolveAnchor(counterpart))?.resolved) resolved.push(counterpart);
          }
          if (!resolved.length) {
            warnings.push(`twin ${group.id}: no counterpart for ${anchor}`);
          } else {
            const unchanged = resolved.filter((counterpart) => !changedAnchors.has(counterpart));
            if (unchanged.length) {
              warnings.push(`twin ${group.id}: 1/${resolved.length + 1} changed (unchanged: ${unchanged.join(', ')})`);
            }
          }
        }
      } else if (group.policy === 'consolidate') {
        for (const anchor of changedAnchors) {
          if (group.mirror.some((prefix) => anchorParts(anchor)?.filePath.startsWith(prefix))) {
            infos.push(`twin ${group.id}: consolidate pending`);
            break;
          }
        }
      }
      continue;
    }
    for (const anchor of group.members ?? []) {
      const resolved = await resolveAnchor(anchor);
      if (!resolved?.resolved) violations.push(`twin ${group.id}: unresolved member anchor ${anchor}`);
    }
    const changed = (group.members ?? []).filter((anchor) => changedAnchors.has(anchor));
    if (group.policy === 'keep-in-sync' && changed.length && changed.length < group.members.length) {
      const unchanged = group.members.filter((anchor) => !changedAnchors.has(anchor));
      warnings.push(`twin ${group.id}: ${changed.length}/${group.members.length} changed (unchanged: ${unchanged.join(', ')})`);
    } else if (group.policy === 'consolidate' && changed.length) {
      infos.push(`twin ${group.id}: consolidate pending`);
    }
  }
  return { violations, warnings, infos, exitCode: violations.length ? 3 : warnings.length ? 1 : 0 };
}
