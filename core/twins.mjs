export async function compareTwins(twins, changedAnchors, resolveAnchor) {
  const violations = [];
  const warnings = [];
  const infos = [];
  for (const group of twins.groups ?? []) {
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
