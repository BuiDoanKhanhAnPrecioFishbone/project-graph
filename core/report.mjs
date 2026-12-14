export function renderSummary(result, maxLines = 30) {
  const lines = [`check · base ${result.base} · engine ${result.engine ?? 'gitnexus'} · ${result.surface.length} surface changed (${result.counts.added} added, ${result.counts.modified} modified) · ${result.internal.length} internal · ${result.durationSeconds ?? 0} s`];
  const nodes = [...result.planActual, ...result.planMissing];
  for (const node of nodes) {
    const marker = node.change === 'added' ? '+' : node.change === 'removed' ? '-' : '~';
    const status = node.status ? ` ${node.status}` : '';
    lines.push(`  ${marker} ${node.anchor}${status}`);
  }
  for (const node of result.changedInternalTwins ?? []) {
    const marker = node.change === 'added' ? '+' : '~';
    lines.push(`  ${marker} ${node.anchor} (twin ${node.twinId})`);
  }
  for (const warning of result.warnings) lines.push(`  ! ${warning}`);
  for (const info of result.infos) lines.push(`  i ${info}`);
  lines.push(...(result.pluginLines ?? []));
  const extra = Math.max(0, lines.length - (maxLines - 1));
  if (extra) {
    lines.splice(maxLines - 1);
    lines.push(`  ... and ${extra} more`);
  }
  lines.push(`anchors: ${result.anchorResolved}/${result.anchorTotal} resolve · exit ${result.exitCode} (${result.exitCode === 0 ? 'clean' : result.exitCode === 1 ? 'warn' : result.exitCode === 3 ? 'violation' : 'error'})`);
  return lines.slice(0, maxLines).join('\n');
}
