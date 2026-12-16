export function renderSummary(result, maxLines = 30) {
  const surface = result.surface ?? [];
  const internal = result.internal ?? [];
  const actualByAnchor = new Map([...surface, ...internal].map((node) => [node.anchor, node]));
  const index = result.indexSummary ? ` · index ${result.indexSummary.files} files (${result.indexSummary.parsed} parsed, ${result.indexSummary.cached} cached)` : '';
  const counts = result.counts ?? { added: 0, modified: 0 };
  const active = result.planActive ? ` · plan ${result.planId} step ${result.planStep} (active)` : '';
  const baseSource = result.baseSource ? ` (${result.baseSource})` : '';
  const phases = result.phaseSeconds
    ? ` · phases index ${result.phaseSeconds.index} s, engine ${result.phaseSeconds.engine} s, plugins ${result.phaseSeconds.plugins} s`
    : '';
  const lines = [`check · base ${String(result.base).slice(0, 7)}${baseSource} · engine ${result.engine ?? 'gitnexus'} · ${surface.length} surface changed (${counts.added} added, ${counts.modified} modified) · ${internal.length} internal${index}${active}${phases} · ${result.durationSeconds ?? 0} s`];
  const planned = result.planActual ?? [];
  const missing = result.planMissing ?? [];
  const nodes = planned.length || missing.length
    ? [...planned.map((node) => ({ ...node, callers: actualByAnchor.get(node.anchor)?.callers })), ...missing]
    : [...surface, ...internal];
  for (const node of nodes) {
    const marker = node.change === 'added' ? '+' : node.change === 'removed' ? '-' : '~';
    const status = node.status ? ` ${node.status}` : '';
    const callers = node.callers?.length ? ` (callers ${node.callers.length}: ${node.callers.slice(0, 3).map((caller) => caller.anchor).join(', ')})` : '';
    lines.push(`  ${marker} ${node.anchor}${status}${callers}`);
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
