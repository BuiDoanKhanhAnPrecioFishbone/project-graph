#!/usr/bin/env node

import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, relative, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectDiff } from './git-diff.mjs';
import { readGraphConfig, matchesGlob } from './config.mjs';
import { runCheck } from './check.mjs';
import { baseFor, gitRef } from './base.mjs';
import { readPlan, planStep } from './plan.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));

const isTestPath = (file, config = {}) =>
  matchesGlob(String(file).replaceAll('\\', '/'), config.testGlobs ?? []);

const fileOf = (anchor) => String(anchor ?? '').includes('#') ? String(anchor).split('#')[0] : null;
const shortName = (anchor) => String(anchor ?? '').includes('#') ? String(anchor).split('#').pop() : String(anchor ?? '');

function git(root, args) {
  const result = spawnSync('git', args, {
    cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`);
  return result.stdout;
}

function patchText(root, base) {
  const raw = git(root, ['diff', '--unified=3', base, '--']);
  const untracked = {};
  for (const file of git(root, ['ls-files', '--others', '--exclude-standard']).split(/\r?\n/).filter(Boolean)) {
    if (existsSync(join(root, ...file.split('/')))) untracked[file] = readFileSync(join(root, ...file.split('/')), 'utf8');
  }
  return { raw, untracked };
}

export function parseViewPatch(text, untracked = {}) {
  const files = [];
  let current = null;
  let oldLine = 0;
  let newLine = 0;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const header = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      const file = header[2] === '/dev/null' ? header[1] : header[2];
      current = { file, hunks: [], add: 0, del: 0, isNew: false, removed: false };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('new file')) current.isNew = true;
    if (line.startsWith('deleted file')) current.removed = true;
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      current.hunks.push({ head: hunk[3].trim(), lines: [] });
      continue;
    }
    const target = current.hunks.at(-1);
    if (!target || line.startsWith('---') || line.startsWith('+++') || line.startsWith('index ') || line.startsWith('\\')) continue;
    const type = line[0];
    const body = line.slice(1);
    if (type === '+') {
      target.lines.push(['+', null, newLine, body]);
      newLine++;
      current.add++;
    } else if (type === '-') {
      target.lines.push(['-', oldLine, null, body]);
      oldLine++;
      current.del++;
    } else if (type === ' ') {
      target.lines.push([' ', oldLine, newLine, body]);
      oldLine++;
      newLine++;
    }
  }
  for (const [file, content] of Object.entries(untracked)) {
    const lines = String(content).split(/\r?\n/);
    const count = content.endsWith('\n') ? lines.length - 1 : lines.length;
    files.push({
      file,
      hunks: [{ head: '', lines: lines.slice(0, count).map((line, index) => ['+', null, index + 1, line]) }],
      add: count,
      del: 0,
      isNew: true,
      removed: false,
    });
  }
  for (const file of files) for (const hunk of file.hunks) {
    const positions = linePosition(hunk.lines);
    hunk.lines.forEach((line, index) => { line[2] = positions[index]; });
  }
  return files;
}

function linePosition(lines) {
  const positions = lines.map((line) => line[2]);
  let next = null;
  for (let index = lines.length - 1; index >= 0; index--) {
    if (positions[index] != null) next = positions[index];
    else positions[index] = next ?? ((lines.findLast?.((line) => line[2] != null)?.[2] ?? 1) + 1);
  }
  return positions;
}

function nestedSymbols(nodes) {
  const functions = nodes.filter((node) => node.kind === 'Function' || node.kind === 'Method');
  for (const node of nodes) {
    node.nestedIn = functions
      .filter((parent) => parent !== node && parent.file === node.file && parent.start <= node.start &&
        parent.end >= node.end && (parent.start < node.start || parent.end > node.end))
      .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0]?.id ?? null;
  }
}

function ownerFor(nodes) {
  return (file, position) => {
    let best = null;
    for (const node of nodes) {
      if (node.file !== file || node.kind === 'Route' || node.nestedIn || node.start == null) continue;
      if (position >= node.start && position <= node.end &&
        (!best || (node.end - node.start) < (best.end - best.start))) best = node;
    }
    return best?.id ?? null;
  };
}

export function buildBlocks(files, nodes) {
  const normalized = nodes.map((node) => ({ ...node }));
  nestedSymbols(normalized);
  const owner = ownerFor(normalized);
  const blocks = [];
  const orphan = [];
  const lineTotal = files.reduce((sum, file) => sum + (file.hunks ?? []).reduce(
    (fileSum, hunk) => fileSum + hunk.lines.filter((line) => line[0] !== ' ').length, 0,
  ), 0);
  for (const file of files) for (const hunk of file.hunks ?? []) {
    const lines = hunk.lines;
    const positions = linePosition(lines);
    const owners = lines.map((line, index) => line[0] === ' ' ? null : owner(file.file, positions[index]));
    let index = 0;
    while (index < lines.length) {
      if (lines[index][0] === ' ') { index++; continue; }
      const itemOwner = owners[index];
      let end = index + 1;
      while (end < lines.length) {
        if (lines[end][0] !== ' ') {
          if (owners[end] !== itemOwner) break;
          end++;
          continue;
        }
        let next = end;
        while (next < lines.length && lines[next][0] === ' ') next++;
        if (next < lines.length && next - end <= 4 && owners[next] === itemOwner) { end = next; continue; }
        break;
      }
      let from = index;
      while (from > 0 && index - from < 2 && lines[from - 1][0] === ' ') from--;
      let to = end;
      while (to < lines.length && to - end < 2 && lines[to][0] === ' ') to++;
      const changed = lines.slice(index, end).filter((line) => line[0] !== ' ');
      const block = {
        file: file.file,
        owner: itemOwner,
        at: positions[index],
        lines: lines.slice(from, to),
        add: changed.filter((line) => line[0] === '+').length,
        del: changed.filter((line) => line[0] === '-').length,
      };
      blocks.push(block);
      if (!itemOwner) orphan.push(block);
      index = end;
    }
  }
  return { blocks, orphan, lineTotal };
}

export function placedLineCount(items) {
  const seen = new Set();
  let count = 0;
  for (const item of items) for (const block of item.blocks ?? []) {
    if (seen.has(block)) continue;
    seen.add(block);
    count += block.add + block.del;
  }
  return count;
}

function itemGroup(item) {
  if (item.plan === 'planned not done') return 0;
  if (item.plan === 'planned') return 1;
  if (item.other) return 4;
  if (item.test) return 3;
  return 2;
}

export function buildReviewItems({ nodes = [], orphan = [], files = [] }) {
  const items = [];
  const routesByHandler = new Map(nodes.filter((node) => node.kind === 'Route' && node.handler)
    .map((node) => [node.handler, node.id]));
  for (const node of nodes) {
    if (node.kind === 'Method' && routesByHandler.has(node.id)) continue;
    if (node.kind === 'Route' || node.blocks?.length || node.plan === 'planned not done' ||
      node.warn?.length || (node.plan === 'planned' && !node.nestedIn)) items.push(node);
  }
  const orphanByFile = new Map();
  for (const block of orphan) {
    if (!orphanByFile.has(block.file)) orphanByFile.set(block.file, []);
    orphanByFile.get(block.file).push(block);
  }
  const fileInfo = new Map(files.map((file) => [file.file, file]));
  const codeRest = [...orphanByFile.entries()].filter(([file]) => !fileInfo.get(file)?.test);
  if (codeRest.length) items.push({
    id: 'rest:code', name: 'Imports and other top-level lines', kind: 'Lines', file: null,
    change: 'modified', plan: 'outside', test: false, blocks: codeRest.flatMap(([, blocks]) => blocks),
    callers: [], warn: [], members: [], other: true, rest: true,
  });
  for (const [file, blocks] of orphanByFile) {
    if (!fileInfo.get(file)?.test) continue;
    items.push({
      id: `file:${file}`, name: file.split('/').pop(), kind: 'Test cases', file, change: 'modified',
      plan: 'not planned', test: true, blocks, callers: [], warn: [], members: [], other: false, rest: true,
    });
  }
  return items
    .sort((a, b) => itemGroup(a) - itemGroup(b) ||
      (itemGroup(a) === 1 ? (a.planOrder ?? 0) - (b.planOrder ?? 0) :
        String(a.file ?? '').localeCompare(String(b.file ?? '')) || (a.start ?? 0) - (b.start ?? 0)));
}

function planNodes(check, plan, stepNumber, config) {
  const raw = [...(check.surface ?? []), ...(check.internal ?? [])];
  const step = plan ? planStep(plan, stepNumber) : null;
  const selected = new Map();
  for (const kind of ['add', 'modify', 'remove']) {
    for (const anchor of step?.delta?.[kind] ?? []) selected.set(anchor, kind);
  }
  const actual = new Map([...(check.planActual ?? [])].map((node) => [node.anchor, node]));
  const nodes = raw.map((node) => {
    const file = String(node.filePath ?? node.file ?? '').replaceAll('\\', '/');
    const status = actual.get(node.anchor)?.status;
    const planned = plan ? ((status === 'planned' || selected.has(node.anchor)) ? 'planned' : 'not planned') : 'planned';
    const callers = [...new Map((node.callers ?? []).map((caller) => [
      caller.anchor, { id: caller.anchor, line: caller.line, test: isTestPath(fileOf(caller.anchor) ?? '', config) },
    ])).values()];
    return {
      id: node.anchor, name: node.name, kind: node.kind, method: node.method ?? null, file,
      start: node.startLine == null ? null : Number(node.startLine), end: node.endLine == null ? null : Number(node.endLine),
      change: node.change, surface: !!node.surface, test: isTestPath(file, config),
      plan: planned, planOrder: selected.has(node.anchor) ? [...selected.keys()].indexOf(node.anchor) : -1,
      callers, blocks: [], warn: [], members: [], handler: node.handler ?? null,
    };
  });
  for (const [anchor, kind] of selected) if (!nodes.some((node) => node.id === anchor)) {
    nodes.push({
      id: anchor, name: shortName(anchor), kind: '?', file: fileOf(anchor), start: null, end: null,
      change: kind, plan: 'planned not done', planOrder: [...selected.keys()].indexOf(anchor),
      callers: [], blocks: [], warn: [], members: [], test: isTestPath(fileOf(anchor) ?? '', config),
    });
  }
  for (const missing of check.planMissing ?? []) {
    const node = nodes.find((item) => item.id === missing.anchor);
    if (node) node.plan = 'planned not done';
  }
  nestedSymbols(nodes);
  return nodes;
}

function addWarnings(nodes, check, record) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const warnings = [...(check.warnings ?? []), ...(record?.duplicateWarnings ?? []), ...(record?.twinWarnings ?? [])];
  const twinWarnings = [
    ...(record?.twinWarnings ?? []),
    ...(check.warnings ?? []).filter((warning) => /^twin\b/.test(warning)),
  ];
  for (const warning of warnings) {
    const caller = /^caller not reviewed: (\S+) is called by (\d+) unchanged/.exec(warning);
    if (caller && byId.has(caller[1])) byId.get(caller[1]).warn.push({
      kind: 'caller', text: `${caller[2]} callers did not change. Check they still work with the new code.`,
    });
  }
  for (const warning of warnings) {
    const shapeDuplicate = /^dup (\S+) ~ (\S+) \(same shape ([\d.]+), names differ\.\)$/.exec(warning);
    if (shapeDuplicate && byId.has(shapeDuplicate[1])) byId.get(shapeDuplicate[1]).warn.push({
      kind: 'dup', text: `Looks like ${shapeDuplicate[2]} (same shape ${shapeDuplicate[3]}, names differ).`, other: shapeDuplicate[2],
    });
    const duplicate = /^dup (\S+) ~ (\S+) \(body ([\d.]+)\)/.exec(warning);
    if (duplicate && byId.has(duplicate[1])) byId.get(duplicate[1]).warn.push({
      kind: 'dup', text: `Looks like ${duplicate[2]} (body ${duplicate[3]}).`, other: duplicate[2],
    });
  }
  for (const warning of twinWarnings) {
    const anchor = String(warning).match(/(\S+#\S+)/)?.[1];
    if (anchor && byId.has(anchor)) byId.get(anchor).warn.push({ kind: 'twin', text: String(warning) });
  }
}

export function buildViewData({ check, plan = null, stepNumber = null, files, patchFiles, config, head = 'working tree' }) {
  const selectedStep = plan ? planStep(plan, stepNumber) : { n: stepNumber ?? 1, title: 'Working tree', delta: {} };
  const nodes = planNodes(check, plan, selectedStep.n, config);
  const ownership = buildBlocks(patchFiles, nodes);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const block of ownership.blocks) if (block.owner && byId.has(block.owner)) byId.get(block.owner).blocks.push(block);
  const routes = nodes.filter((node) => node.kind === 'Route');
  for (const route of routes) {
    const handler = route.handler ? byId.get(route.handler.includes('#') ? route.handler : `${route.file}#${route.handler}`) : null;
    if (handler) {
      route.handler = handler.id;
      handler.route = route.id;
      route.blocks = handler.blocks;
    }
  }
  for (const node of nodes) {
    node.members = nodes.filter((member) => member !== node && member.file === node.file &&
      member.start != null && member.start >= node.start && member.end <= node.end &&
      member.kind !== 'Route' && node.kind !== 'Route').map((member) => member.id);
  }
  addWarnings(nodes, { ...check, warnings: check.warnings ?? [] }, check.record);
  const edges = (check.edges ?? []).filter((edge) => nodes.some((node) => node.id === edge.from) &&
    nodes.some((node) => node.id === edge.to) && edge.from !== edge.to)
    .map((edge) => ({ from: edge.from, to: edge.to, kind: edge.kind }));
  const fileRows = files.map((file) => ({ file: file.file, add: file.add, del: file.del, isNew: file.isNew, test: isTestPath(file.file, config) }));
  const reviewItems = buildReviewItems({ nodes, orphan: ownership.orphan, files: fileRows });
  const flowIds = [...new Map((check.plugins ?? []).flatMap((plugin) => plugin.flowsTouched ?? []).map((flow) => [flow.id, flow])).values()];
  const steps = (plan?.steps ?? []).map((step) => ({
    n: step.n, title: step.title, planned: ['add', 'modify', 'remove'].reduce((sum, key) => sum + (step.delta?.[key] ?? []).length, 0),
  }));
  const duplicateLocations = Object.fromEntries((check.duplicateItems ?? [])
    .filter((item) => item.existingAnchor && item.existingFile)
    .map((item) => [item.existingAnchor, {
      file: item.existingFile, start: item.existingStart, end: item.existingEnd,
    }]));
  return {
    planId: plan?.id ?? null, goal: plan?.goal ?? null, steps,
    step: { n: selectedStep.n, title: selectedStep.title, base: check.base, head, baseSource: check.baseSource, exit: check.exitCode, seconds: check.durationSeconds },
    nodes, edges, files: fileRows, orphan: ownership.orphan, duplicateLocations, items: reviewItems.map((item) => ({
      id: item.id, plan: item.plan, test: item.test, warn: item.warn ?? [],
    })), lineTotal: ownership.lineTotal, linePlaced: placedLineCount(reviewItems),
    lineOrphan: ownership.orphan.reduce((sum, block) => sum + block.add + block.del, 0),
    flows: { touched: flowIds, predicted: selectedStep.flows ?? [] },
    twins: check.changedInternalTwins ?? [], missing: check.planMissing ?? [],
  };
}

export function renderViewHtml(data) {
  const template = readFileSync(join(here, 'view-template.html'), 'utf8');
  return template.replace('/*DATA*/null', JSON.stringify(data).replaceAll('<', '\\u003c'));
}

function markdownItemName(item) {
  if (item.kind === 'Route') return item.id;
  if (item.rest && item.test) return `Test cases in ${item.name}`;
  return item.name ?? shortName(item.id);
}

function markdownItemFile(item) {
  return item.file ?? item.blocks?.find((block) => block.file)?.file ?? fileOf(item.id) ?? '?';
}

function markdownItemRange(item) {
  const block = item.blocks?.[0];
  return `${markdownItemFile(item)}:${item.start ?? block?.at ?? '?'}-${item.end ?? block?.at ?? '?'}`;
}

function markdownItemChange(item) {
  return item.change ?? 'modified';
}

function markdownItemPlan(item) {
  return item.plan ?? 'not planned';
}

function markdownWarningRank(warning) {
  return warning.kind === 'dup' ? 0 : warning.kind === 'caller' ? 1 : 2;
}

function markdownWarnings(item) {
  return [...(item.warn ?? [])].sort((a, b) => markdownWarningRank(a) - markdownWarningRank(b));
}

function warningItemOrder(a, b) {
  return Number(a.test === true) - Number(b.test === true) ||
    (Math.min(...(a.warn ?? []).map(markdownWarningRank)) - Math.min(...(b.warn ?? []).map(markdownWarningRank))) ||
    String(a.file ?? '').localeCompare(String(b.file ?? '')) || (a.start ?? 0) - (b.start ?? 0);
}

function markdownDiff(blocks) {
  const byFile = new Map();
  for (const block of blocks ?? []) {
    if (!byFile.has(block.file)) byFile.set(block.file, []);
    byFile.get(block.file).push(block);
  }
  const lines = [];
  for (const [file, fileBlocks] of byFile) {
    for (const block of fileBlocks.toSorted((a, b) => a.at - b.at)) {
      lines.push(`@@ ${file}:${block.at}`);
      for (const [type, , , body] of block.lines ?? []) lines.push(`${type}${body}`);
    }
  }
  return lines.length ? ['```diff', ...lines, '```'] : [];
}

function markdownCallerLine(item, data) {
  const changed = new Set((data.nodes ?? []).map((node) => node.id));
  const callers = (item.callers ?? []).filter((caller) => !changed.has(caller.id ?? caller.anchor));
  const shown = callers.map((caller, index) => ({ caller, index }))
    .sort((a, b) => Number(a.caller.test === true) - Number(b.caller.test === true) || a.index - b.index)
    .slice(0, 20)
    .map(({ caller }) => {
      const anchor = caller.id ?? caller.anchor;
    return `\`${anchor}\` (${fileOf(anchor) ?? anchor}:${caller.line ?? '?'})`;
    });
  if (callers.length > 20) shown.push(`and ${callers.length - 20} more`);
  return shown.length ? `- unchanged callers: ${shown.join(', ')}` : null;
}

function markdownAnchorLocation(anchor, data) {
  const node = (data.nodes ?? []).find((item) => item.id === anchor);
  if (node) return `${node.file}:${node.start ?? '?'}-${node.end ?? '?'}`;
  const location = data.duplicateLocations?.[anchor];
  if (location) return `${location.file}:${location.start ?? '?'}-${location.end ?? '?'}`;
  return `${fileOf(anchor) ?? '?'}:?-?`;
}

function markdownWarningLines(item, data) {
  const lines = [];
  for (const warning of markdownWarnings(item)) {
    lines.push(`- warning: ${warning.text}`);
    if (warning.kind === 'caller') {
      const callerLine = markdownCallerLine(item, data);
      if (callerLine) lines.push(callerLine);
    } else if (warning.kind === 'dup' && warning.other) {
      lines.push(`- looks like: \`${warning.other}\` at \`${markdownAnchorLocation(warning.other, data)}\``);
    }
  }
  return lines;
}

function markdownRouteLine(item) {
  const route = item.kind === 'Route' ? item.id : item.route;
  return route ? `- route: \`${route}\`` : null;
}

function markdownItemLines(item, data, { full = false, includeCode = null } = {}) {
  const lines = [
    `### ${markdownItemName(item)} · ${item.kind ?? '?'} · ${markdownItemChange(item)} · ${markdownItemPlan(item)}`,
    `\`${markdownItemRange(item)}\` · anchor \`${item.id}\``,
  ];
  lines.push(...markdownWarningLines(item, data));
  const route = markdownRouteLine(item);
  if (route) lines.push(route);
  const showCode = includeCode ?? (full || (!item.test && !item.other && item.plan !== 'planned') || (item.other && !item.test));
  if (showCode) lines.push(...markdownDiff(item.blocks));
  return lines;
}

function markdownSectionItems(items, predicate) {
  return items.filter(predicate);
}

export function renderViewMarkdown(data, options = {}) {
  const full = typeof options === 'boolean' ? options : !!options.full;
  const files = data.files ?? [];
  const nodes = data.nodes ?? [];
  const items = buildReviewItems(data);
  const add = files.reduce((total, file) => total + file.add, 0);
  const del = files.reduce((total, file) => total + file.del, 0);
  const planned = nodes.filter((node) => node.plan !== 'not planned').length;
  const notDone = nodes.filter((node) => node.plan === 'planned not done').length;
  const extra = nodes.filter((node) => node.plan === 'not planned' && !node.nestedIn);
  const extraTests = extra.filter((node) => node.test).length;
  const warnings = nodes.reduce((total, node) => total + (node.warn?.length ?? 0), 0);
  const step = data.step ?? { n: 1, title: 'Working tree', base: 'HEAD', baseSource: 'unknown', head: 'working tree' };
  const linePlaced = data.linePlaced ?? (data.lineTotal ?? 0) - (data.lineOrphan ?? 0);
  const lines = [
    `# Review: ${data.planId ?? 'working tree'} step ${step.n}: ${step.title}`,
    `base ${String(step.base).slice(0, 7)} (${step.baseSource}) -> ${step.head} · ${files.length} files, +${add} -${del} · lines placed ${linePlaced}/${data.lineTotal ?? 0}`,
    `planned ${planned - notDone}/${planned} done · not planned ${extra.length - extraTests} code, ${extraTests} tests · ${warnings} warnings · ${(data.twins ?? []).length} twins out of sync`,
  ];
  const warned = new Set();
  const warningItems = items.filter((item) => (item.warn ?? []).length)
    .sort(warningItemOrder);
  if (warningItems.length) {
    lines.push('', '## 1. Warnings');
    for (const item of warningItems) {
      warned.add(item.id);
      lines.push(...markdownItemLines(item, data, { full, includeCode: true }));
      lines.push('');
    }
    lines.pop();
  }
  const sections = [
    ['## 2. Not planned: code', (item) => item.plan === 'not planned' && !item.test && !item.other],
    ['## 3. Planned but not done', (item) => item.plan === 'planned not done'],
    ['## 4. Planned and done', (item) => item.plan === 'planned'],
  ];
  for (const [heading, predicate] of sections) {
    const sectionItems = markdownSectionItems(items, (item) => !warned.has(item.id) && predicate(item));
    if (!sectionItems.length) continue;
    lines.push('', heading);
    for (const item of sectionItems) {
      lines.push(...markdownItemLines(item, data, { full }));
      if (heading === '## 4. Planned and done') lines.push(`+${item.blocks.reduce((total, block) => total + block.add, 0)} -${item.blocks.reduce((total, block) => total + block.del, 0)}`);
      lines.push('');
    }
    lines.pop();
  }
  const tests = markdownSectionItems(items, (item) => !warned.has(item.id) && item.test);
  if (tests.length) {
    lines.push('', '## 5. Tests');
    for (const item of tests) {
      lines.push(`- ${markdownItemName(item)} · ${markdownItemFile(item)} · +${item.blocks.reduce((total, block) => total + block.add, 0)} -${item.blocks.reduce((total, block) => total + block.del, 0)}`);
      if (full) lines.push(...markdownDiff(item.blocks));
    }
  }
  const other = markdownSectionItems(items, (item) => !warned.has(item.id) && item.other);
  if (other.length) {
    lines.push('', '## 6. Other changed lines');
    for (const item of other) {
      lines.push(`### ${markdownItemName(item)}`);
      lines.push(...markdownDiff(item.blocks));
    }
  }
  return `${lines.join('\n')}\n`;
}

function parseArgs(argv) {
  const args = { format: 'html', full: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--plan') args.planId = argv[++index];
    else if (arg === '--step') args.step = Number(argv[++index]);
    else if (arg === '--base') args.base = argv[++index];
    else if (arg === '--root') args.root = resolve(argv[++index]);
    else if (arg === '--out') args.out = argv[++index];
    else if (arg === '--format') {
      args.format = argv[++index];
      if (!['html', 'md'].includes(args.format)) throw new Error(`unknown format ${args.format}`);
    } else if (arg === '--full') args.full = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return args;
}

export { parseArgs };

export async function runView(options = {}) {
  const root = options.root ?? process.cwd();
  const config = options.config ?? readGraphConfig(root);
  const baseChoice = baseFor(root, { base: options.base ?? null, planId: options.planId ?? null });
  const diff = options.diff ?? collectDiff(root, baseChoice.base, config);
  const patch = options.patch ?? patchText(root, baseChoice.base);
  const patchFiles = parseViewPatch(patch.raw, patch.untracked)
    .filter((file) => diff.files.has(file.file));
  const check = await runCheck({
    root, base: options.base ?? null, planId: options.planId ?? null, step: options.step,
    diff, config, writeOutput: false,
  });
  if (check.error) throw new Error(check.error);
  const planId = check.planId ?? options.planId;
  const plan = planId ? readPlan(root, planId) : null;
  const stepNumber = check.planStep ?? options.step ?? plan?.steps?.[0]?.n ?? 1;
  const status = git(root, ['status', '--porcelain', '--untracked-files=all']).trim();
  const head = status ? 'working tree' : gitRef(root, 'HEAD').slice(0, 7);
  const data = buildViewData({ check, plan, stepNumber, files: patchFiles, patchFiles, config, head });
  const items = buildReviewItems(data);
  const format = options.format ?? 'html';
  if (!['html', 'md'].includes(format)) throw new Error(`unknown format ${format}`);
  const out = options.out
    ? (resolve(options.out).startsWith(resolve(root)) ? resolve(options.out) : resolve(root, options.out))
    : join(root, '.graph', 'out', planId ? `view-${planId}-step-${stepNumber}.${format}` : `view.${format}`);
  mkdirSync(join(out, '..'), { recursive: true });
  writeFileSync(out, format === 'md' ? renderViewMarkdown(data, { full: options.full }) : renderViewHtml(data));
  return {
    out, relativeOut: relative(root, out).replaceAll('\\', '/'), data, items,
    warnings: data.nodes.reduce((sum, node) => sum + node.warn.length, 0),
  };
}

export async function main(argv = process.argv.slice(2)) {
  const result = await runView(parseArgs(argv));
  process.stdout.write(`view: ${result.relativeOut} · ${result.items.length} items · ${result.warnings} warnings · lines placed ${result.data.linePlaced ?? result.data.lineTotal - result.data.lineOrphan}/${result.data.lineTotal}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
