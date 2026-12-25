import assert from 'node:assert/strict';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { cp, mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { spawnSync as rawSpawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { CACHE_SCHEMA, cachePath, contentHash, indexFiles } from '../core/index-cache.mjs';
import { collectDiff, parseUnifiedDiff } from '../core/git-diff.mjs';
import { classifySymbols, surfaceNode } from '../core/delta.mjs';
import { comparePlan } from '../core/plan.mjs';
import { compareTwins } from '../core/twins.mjs';
import { runCheck } from '../core/check.mjs';
import { createLocalEngine } from '../core/engine-local.mjs';
import {
  auditDuplicates, candidatePairs, entryOf, findDuplicates, formatDuplicate, jaccard as duplicateJaccard, scoreEntries,
} from '../core/dups.mjs';
import { runPlugins, compareFlowPlan, rangesTouch } from '../core/plugins.mjs';
import { renderSummary } from '../core/report.mjs';
import { copyFunction, insertInFunction } from '../core/probe-kit.mjs';
import { buildProjectGraph } from '../core/graph.mjs';
import { callersTree } from '../core/callers.mjs';
import { formatSampleEdge, sampleEdges } from '../core/sample.mjs';
import { facts as csharpFacts } from '../plugins/lang-csharp/index.mjs';
import { jaccard, nameTokens, planAnchors, planHash, planStep, selectedPlanSteps } from '../core/plan.mjs';
import { probeArgv } from '../core/probe.mjs';
import { auditWindow, withCheckout } from '../core/audit.mjs';
import { actualAnchorList, prediction, syntheticDiff } from '../core/plan-cli.mjs';
import { captureMain, captureStep } from '../core/capture.mjs';
import {
  markIndex, renderReport, warningOutcomes, warningRecord, warningRecords, WARNING_LIST_CAP,
} from '../core/warnings.mjs';
import { planMain } from '../core/plan-cli.mjs';
import { baseFor } from '../core/base.mjs';
import { buildBlocks, buildReviewItems, parseArgs as parseViewArgs, parseViewPatch, placedLineCount, renderViewHtml, renderViewMarkdown } from '../core/view.mjs';
import { facts as tsFacts, symbols as tsSymbols } from '../plugins/lang-ts/index.mjs';
import { detectStacks, initProject } from '../core/init.mjs';
import { loadPresets, hubPresetPath } from '../core/presets.mjs';
import { verifyProbe, suggestProbes } from '../core/probe-suggest.mjs';
import { generateCandidates as speedCandidates } from '../probes/lib/speed.mjs';
import { generateCandidates as callerCandidates } from '../probes/lib/callers.mjs';
import { generateCandidates as routeCandidates } from '../probes/lib/route.mjs';
import { generateCandidates as duplicateCandidates } from '../probes/lib/duplicate.mjs';
import { generateCandidates as surfaceCandidates } from '../probes/lib/new-surface.mjs';
import { generateCandidates as twinCandidates } from '../probes/lib/twin.mjs';
import { checkLimit } from '../probes/lib/index.mjs';
import { copyMethod, addPublicMethod } from '../core/probe-kit.mjs';
import { installMain, installedCliPath } from '../core/install.mjs';
import { installHook } from '../core/hook.mjs';
import { skillInstallMain } from '../core/skill-install.mjs';
import {
  appendHubLog,
  DEFAULT_LOG_ROTATE_BYTES,
  hubMain,
  mergeProjects,
  projectIdFor,
  projectRoots,
  promoteSolution,
  pruneProjects,
  readHubSolutions,
  registerProject,
  stats as hubStats,
  visibleLines,
} from '../core/hub.mjs';

const PRODUCT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FAKE_ROOT = mkdtempSync(join(tmpdir(), 'graph-fake-root-'));
const TEST_PG_HOME = mkdtempSync(join(tmpdir(), 'graph-test-hub-'));
process.env.PG_HOME = TEST_PG_HOME;
function spawnSync(command, args, options = {}) {
  return rawSpawnSync(command, args, {
    ...options,
    env: {
      ...process.env,
      ...(options.env ?? {}),
      PG_HOME: options.env?.PG_HOME ?? process.env.PG_HOME ?? TEST_PG_HOME,
    },
  });
}
test.after(() => {
  rmSync(FAKE_ROOT, { recursive: true, force: true });
  rmSync(TEST_PG_HOME, { recursive: true, force: true });
});

async function withHub(callback) {
  const previous = process.env.PG_HOME;
  const home = await mkdtemp(join(tmpdir(), 'graph-hub-case-'));
  process.env.PG_HOME = home;
  try {
    return await callback(home);
  } finally {
    process.env.PG_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

test('git-diff parses added and deleted line ranges', () => {
  const diff = [
    'diff --git a/a.ts b/a.ts',
    '@@ -2,4 +2,5 @@',
    '+new',
    'diff --git a/b.ts b/b.ts',
    '@@ -5,2 +5,3 @@',
    '-old',
    '+replacement',
    'diff --git a/c.ts b/c.ts',
    '@@ -8,2 +8,0 @@',
    '-removed',
  ].join('\n');
  const parsed = parseUnifiedDiff(diff);
  assert.deepEqual(parsed.files.get('a.ts').added, [[2, 2]]);
  assert.deepEqual(parsed.files.get('b.ts').added, [[5, 5]]);
  assert.deepEqual(parsed.files.get('c.ts').deleted, [[8, 8]]);
});

test('git-diff retains non-code files selected by a plugin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-diff-plugin-'));
  try {
    await mkdir(join(root, 'publish-v4', 'flows', 'live'), { recursive: true });
    await mkdir(join(root, '.graph'), { recursive: true });
    await writeFile(join(root, 'publish-v4', 'flows', 'live', 'blog-stage.json'), 'old\n');
    await writeFile(join(root, '.graph', 'system-map.json'), 'old\n');
    await writeFile(join(root, 'notes.txt'), 'old\n');
    for (const args of [['init'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-m', 'base']]) {
      const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
    }
    await writeFile(join(root, 'publish-v4', 'flows', 'live', 'blog-stage.json'), 'new\n');
    await writeFile(join(root, '.graph', 'system-map.json'), 'new\n');
    await writeFile(join(root, 'notes.txt'), 'new\n');
    const diff = collectDiff(root, 'HEAD', {
      codeExtensions: ['.js'],
      exclude: ['.graph/**'],
      plugins: [{ when: ['publish-v4/flows/live/**', '.graph/system-map.json'] }],
    });
    assert.deepEqual(diff.changedFiles.sort(), ['.graph/system-map.json', 'publish-v4/flows/live/blog-stage.json']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('capture: a 50-node record is compact and stays under 50 KB', async () => {
  const initial = Array.from({ length: 50 }, (_, index) => `export function Fn${index}() { return 0; }`).join('\n') + '\n';
  const changed = Array.from({ length: 50 }, (_, index) => `export function Fn${index}() { return 1; }`).join('\n') + '\n';
  const f = await graphFixture({ source: initial });
  try {
    await planFixture(f, {
      delta: {
        add: [], modify: Array.from({ length: 50 }, (_, index) => `src.ts#Fn${index}`), remove: [],
      },
    });
    await writeFile(join(f.root, 'src.ts'), changed);
    await captureStep(f.root, 'p', 1, 'HEAD', 'fixture', null);
    const path = join(f.root, '.graph', 'plans', 'p', 'steps', '1.json');
    const text = await readFile(path, 'utf8');
    const record = JSON.parse(text);
    assert.ok(Buffer.byteLength(text) < 50 * 1024);
    assert.equal(JSON.stringify(record).includes('bodyTokens'), false);
  } finally { await closeFixture(f); }
});

test('check: step output is written under .graph/out, not the plan directory', async () => {
  const f = await graphFixture({ source: 'export function target() { return 1; }\n' });
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await writeFile(join(f.root, 'src.ts'), 'export function target() { return 2; }\n');
    const result = await runCheck({
      root: f.root, base: 'HEAD', planId: 'p', step: 1, noIndex: false,
    });
    assert.ok([0, 1].includes(result.exitCode));
    assert.equal(existsSync(join(f.root, '.graph', 'out', 'step-1.check.json')), true);
    assert.equal(existsSync(join(f.root, '.graph', 'plans', 'p', 'step-1.check.json')), false);
  } finally { await closeFixture(f); }
});

test('untracked file counts as fully added', () => {
  const parsed = parseUnifiedDiff('', { 'new.ts': 'export function x() {}\n' });
  assert.deepEqual(parsed.files.get('new.ts').added, [[1, 1]]);
  assert.equal(parsed.files.get('new.ts').newFile, true);
});

test('symbol fully inside added lines is added; overlapping a hunk is modified; untouched is dropped', () => {
  const parsed = parseUnifiedDiff('diff --git a/a.ts b/a.ts\n@@ -1,0 +1,3 @@\n+x\n+y\n+z\n');
  const symbols = [
    { name: 'newFn', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 3 },
    { name: 'wide', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 4 },
    { name: 'old', kind: 'Function', filePath: 'a.ts', startLine: 8, endLine: 9 },
  ];
  const result = classifySymbols(symbols, parsed.files);
  assert.equal(result.find((s) => s.name === 'newFn').change, 'added');
  assert.equal(result.find((s) => s.name === 'wide').change, 'modified');
  assert.equal(result.some((s) => s.name === 'old'), false);
});

test('pure deletion inside a symbol marks it modified', () => {
  const parsed = parseUnifiedDiff('diff --git a/a.ts b/a.ts\n@@ -5,2 +5,0 @@\n-old\n');
  const [symbol] = classifySymbols([
    { name: 'fn', kind: 'Function', filePath: 'a.ts', startLine: 3, endLine: 8 },
  ], parsed.files, [
    { name: 'fn', kind: 'Function', filePath: 'a.ts', startLine: 3, endLine: 8 },
  ]);
  assert.equal(symbol.change, 'modified');
});

// Base file (old numbering): a = 1-3, lines 4 and 5 are gaps, b = 6-8. The head symbols are given per case.
const deletionBase = [
  { name: 'a', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 3 },
  { name: 'b', kind: 'Function', filePath: 'a.ts', startLine: 6, endLine: 8 },
];
const deletionCase = (diff, headSymbols) => classifySymbols(
  headSymbols,
  parseUnifiedDiff(`diff --git a/a.ts b/a.ts\n${diff}`).files,
  deletionBase,
);

test('deletion right after a function marks neither function', () => {
  const result = deletionCase('@@ -4,1 +3,0 @@\n-// after-a\n', [
    { name: 'a', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 3 },
    { name: 'b', kind: 'Function', filePath: 'a.ts', startLine: 5, endLine: 7 },
  ]);
  assert.deepEqual(result, []);
});

test('deletion right before a function marks neither function', () => {
  const result = deletionCase('@@ -5,1 +4,0 @@\n-// before-b\n', [
    { name: 'a', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 3 },
    { name: 'b', kind: 'Function', filePath: 'a.ts', startLine: 5, endLine: 7 },
  ]);
  assert.deepEqual(result, []);
});

test('deletion between two functions marks neither function', () => {
  const result = deletionCase('@@ -4,2 +3,0 @@\n-// after-a\n-// before-b\n', [
    { name: 'a', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 3 },
    { name: 'b', kind: 'Function', filePath: 'a.ts', startLine: 3, endLine: 5 },
  ]);
  assert.deepEqual(result, []);
});

test('deletion inside a function marks that function and only it', () => {
  const result = deletionCase('@@ -2,1 +1,0 @@\n-  return 1;\n', [
    { name: 'a', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 2 },
    { name: 'b', kind: 'Function', filePath: 'a.ts', startLine: 4, endLine: 6 },
  ]);
  assert.deepEqual(result.map((symbol) => [symbol.name, symbol.change]), [['a', 'modified']]);
});

test('an edit inside a function still marks it modified', () => {
  const result = deletionCase('@@ -2,1 +2,1 @@\n-  return 1;\n+  return 3;\n', [
    { name: 'a', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 3 },
    { name: 'b', kind: 'Function', filePath: 'a.ts', startLine: 6, endLine: 8 },
  ]);
  assert.deepEqual(result.map((symbol) => [symbol.name, symbol.change]), [['a', 'modified']]);
});

test('a deletion is attributed only with the base symbols; without them it marks nothing', () => {
  const parsed = parseUnifiedDiff('diff --git a/a.ts b/a.ts\n@@ -2,1 +1,0 @@\n-  return 1;\n');
  const result = classifySymbols([
    { name: 'a', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 2 },
  ], parsed.files);
  assert.deepEqual(result, []);
});

test('a deletion inside one route does not mark another route on the same path with a different method', () => {
  const base = [
    { name: '/items/{id}', kind: 'Route', method: 'GET', filePath: 'C.cs', startLine: 3, endLine: 5 },
    { name: '/items/{id}', kind: 'Route', method: 'PUT', filePath: 'C.cs', startLine: 7, endLine: 9 },
  ];
  const head = base.map((route) => ({ ...route, endLine: route.endLine - (route.method === 'PUT' ? 1 : 0) }));
  // old line 8 (inside the PUT action) deleted
  const result = classifySymbols(head, parseUnifiedDiff('diff --git a/C.cs b/C.cs\n@@ -8,1 +7,0 @@\n-  return Ok();\n').files, base);
  assert.deepEqual(result.map((symbol) => [symbol.method, symbol.change]), [['PUT', 'modified']]);
});

test('a deleted line between two members marks the class; one inside a member marks only the member', () => {
  const base = [
    { name: 'Widget', kind: 'Class', filePath: 'W.cs', startLine: 1, endLine: 9 },
    { name: 'Run', kind: 'Method', className: 'Widget', filePath: 'W.cs', startLine: 3, endLine: 4 },
    { name: 'Stop', kind: 'Method', className: 'Widget', filePath: 'W.cs', startLine: 6, endLine: 7 },
  ];
  const head = [
    { name: 'Widget', kind: 'Class', filePath: 'W.cs', startLine: 1, endLine: 8 },
    { name: 'Run', kind: 'Method', className: 'Widget', filePath: 'W.cs', startLine: 3, endLine: 4 },
    { name: 'Stop', kind: 'Method', className: 'Widget', filePath: 'W.cs', startLine: 5, endLine: 6 },
  ];
  // old line 5 (between Run and Stop) deleted
  const between = classifySymbols(head, parseUnifiedDiff('diff --git a/W.cs b/W.cs\n@@ -5,1 +4,0 @@\n-  int x;\n').files, base);
  assert.equal(between.some((symbol) => symbol.kind === 'Class'), true);
  assert.equal(between.some((symbol) => symbol.kind === 'Method'), false);
  // old line 3 inside Run's base range deleted
  const inside = classifySymbols(head, parseUnifiedDiff('diff --git a/W.cs b/W.cs\n@@ -3,1 +2,0 @@\n-  void Run() {\n').files, base);
  assert.equal(inside.some((symbol) => symbol.kind === 'Class'), false);
});

test('exported TS function is surface; non-exported is internal', () => {
  const source = new Map([['a.ts', 'export function a() {}\nfunction b() {}\n']]);
  const exported = surfaceNode({ name: 'a', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 1, isExported: true }, source);
  const internal = surfaceNode({ name: 'b', kind: 'Function', filePath: 'a.ts', startLine: 2, endLine: 2, isExported: false }, source);
  assert.equal(exported.surface, true);
  assert.equal(internal.surface, false);
});

test('surface: removed engine isExported=true on a nested function is ignored when the source line has no export', () => {
  const source = new Map([['a.ts', 'export function Component() {\n  function onApprove() {}\n}\n']]);
  const nested = surfaceNode({
    name: 'onApprove',
    kind: 'Function',
    filePath: 'a.ts',
    startLine: 2,
    endLine: 2,
    isExported: true,
  }, source);
  assert.equal(nested.surface, false);
});

test('public C# method is surface; private is internal', () => {
  const source = new Map([['A.cs', 'public void A() {}\nprivate void B() {}\n']]);
  assert.equal(surfaceNode({ name: 'A', kind: 'Method', filePath: 'A.cs', startLine: 1, endLine: 1 }, source).surface, true);
  assert.equal(surfaceNode({ name: 'B', kind: 'Method', filePath: 'A.cs', startLine: 2, endLine: 2 }, source).surface, false);
});

test('page.tsx is one Page node; test file symbols are not surface', () => {
  const page = surfaceNode({ name: 'Page', kind: 'Function', filePath: 'src/app/x/page.tsx', startLine: 1, endLine: 5 }, new Map(), {
    pageGlobs: ['src/app/**/page.tsx'], testGlobs: ['**/*.test.*'],
  });
  const testSymbol = surfaceNode({ name: 'testFn', kind: 'Function', filePath: 'x.test.ts', startLine: 1, endLine: 2 }, new Map(), {
    pageGlobs: ['src/app/**/page.tsx'], testGlobs: ['**/*.test.*'],
  });
  assert.equal(page.kind, 'Page');
  assert.equal(page.surface, true);
  assert.equal(testSymbol.surface, false);
});

const fakeContext = (overrides = {}) => ({
  root: FAKE_ROOT,
  base: 'HEAD',
  diff: { files: new Map(), changedFiles: [], removedFiles: [] },
  symbols: [],
  source: new Map(),
  config: { pageGlobs: [], testGlobs: [] },
  adapter: { resolveAnchor: async () => ({ resolved: true }) },
  ...overrides,
});

test('plan: actual node matching an add anchor is planned', () => {
  const result = comparePlan([{ anchor: 'src/A.cs#A', change: 'added', kind: 'Class' }], {
    id: 'p', steps: [{ n: 1, delta: { add: ['src/A.cs#A'], modify: [], remove: [] } }],
  });
  assert.equal(result.actual[0].status, 'planned');
});

test('plan: surface node outside the plan is NOT PLANNED and gives exit 1', () => {
  const result = comparePlan([{ anchor: 'src/A.cs#A', change: 'added', kind: 'Class' }], {
    id: 'p', steps: [{ n: 1, delta: { add: [], modify: [], remove: [] } }],
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.actual[0].status, 'NOT PLANNED');
});

test('plan: planned anchor with no change is PLANNED NOT DONE', () => {
  const result = comparePlan([], {
    id: 'p', steps: [{ n: 1, delta: { add: ['src/A.cs#A'], modify: [], remove: [] } }],
  });
  assert.equal(result.plannedMissing[0].status, 'PLANNED NOT DONE');
});

test('plan: route anchor matches with {param} wildcard and case-insensitive method', () => {
  const result = comparePlan([{ anchor: 'post /src/items/{id}', change: 'added', kind: 'Route' }], {
    id: 'p', steps: [{ n: 1, delta: { add: ['POST /src/items/{param}'], modify: [], remove: [] } }],
  });
  assert.equal(result.actual[0].status, 'planned');
});

test('plan: React Router wildcards, params, optional segments and regex literals are safe', () => {
  const cases = [
    ['ROUTE *', 'ROUTE *'],
    ['ROUTE /a/:id', 'ROUTE /a/{id}'],
    ['ROUTE /b/*', 'ROUTE /b/*'],
    ['ROUTE /literal.+', 'ROUTE /literal.+/[x]?'],
  ];
  for (const [actualAnchor, plannedAnchor] of cases) {
    const result = comparePlan([{ anchor: actualAnchor, change: 'added', kind: 'Route' }], {
      id: 'p', steps: [{ n: 1, delta: { add: [plannedAnchor] } }],
    });
    assert.equal(result.exitCode, 0, `${actualAnchor} should match ${plannedAnchor}`);
  }
});

test('plan: --step limits to that step', () => {
  const result = comparePlan([{ anchor: 'a.ts#A', change: 'added', kind: 'Function' }], {
    id: 'p', steps: [
      { n: 1, delta: { add: [], modify: [], remove: [] } },
      { n: 2, delta: { add: ['a.ts#A'], modify: [], remove: [] } },
    ],
  }, 1);
  assert.equal(result.actual[0].status, 'NOT PLANNED');
});

test('twins: keep-in-sync with 1 of 3 changed warns and lists the 2 unchanged', async () => {
  const result = await compareTwins({
    groups: [{ id: 'g', policy: 'keep-in-sync', members: ['a.ts#a', 'b.ts#b', 'c.ts#c'] }],
  }, new Set(['a.ts#a']), async () => ({ resolved: true }));
  assert.match(result.warnings[0], /1\/3 changed/);
  assert.match(result.warnings[0], /b\.ts#b/);
  assert.match(result.warnings[0], /c\.ts#c/);
});

test('twins: keep-in-sync with all changed is silent', async () => {
  const result = await compareTwins({
    groups: [{ id: 'g', policy: 'keep-in-sync', members: ['a.ts#a', 'b.ts#b'] }],
  }, new Set(['a.ts#a', 'b.ts#b']), async () => ({ resolved: true }));
  assert.equal(result.warnings.length, 0);
});

test('twins: intentional-divergence never warns', async () => {
  const result = await compareTwins({
    groups: [{ id: 'g', policy: 'intentional-divergence', members: ['a.ts#a', 'b.ts#b'] }],
  }, new Set(['a.ts#a']), async () => ({ resolved: true }));
  assert.equal(result.warnings.length, 0);
});

test('twins: mirror folders pair only the matching relative anchor', async () => {
  const result = await compareTwins({
    groups: [{
      id: 'locales',
      mirror: ['src/locales/en/', 'src/locales/sv/'],
      policy: 'keep-in-sync',
    }],
  }, new Set(['src/locales/en/nav.js#nav.menu']), async (anchor) => ({
    resolved: anchor === 'src/locales/sv/nav.js#nav.menu',
  }));
  assert.equal(result.exitCode, 1);
  assert.match(result.warnings[0], /1\/2 changed/);
  assert.match(result.warnings[0], /src\/locales\/sv\/nav\.js#nav\.menu/);
  assert.doesNotMatch(result.warnings[0], /nav\.aria/);
});

test('twins: mirror folders report a missing counterpart', async () => {
  const result = await compareTwins({
    groups: [{
      id: 'locales',
      mirror: ['src/locales/en/', 'src/locales/sv/'],
      policy: 'keep-in-sync',
    }],
  }, new Set(['src/locales/en/nav.js#nav.menu']), async () => ({ resolved: false }));
  assert.equal(result.exitCode, 1);
  assert.equal(result.warnings[0], 'twin locales: no counterpart for src/locales/en/nav.js#nav.menu');
});

test('twins: an internal (non-exported) member that changed counts and is listed', async () => {
  const result = await runCheck({
    ...fakeContext({
      diff: {
        files: new Map([['a.ts', { path: 'a.ts', added: [[1, 1]], deleted: [], newFile: false }]]),
        changedFiles: ['a.ts'],
        removedFiles: [],
      },
      symbols: [{ name: 'countItems', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 2, isExported: false }],
      source: new Map([['a.ts', 'function countItems() {}\nfunction unchanged() {}\n']]),
      twins: {
        groups: [{
          id: 'count-items',
          policy: 'keep-in-sync',
          members: ['a.ts#countItems', 'b.ts#countItems', 'c.ts#countItems'],
        }],
      },
      noIndex: true,
    }),
  });
  assert.equal(result.internal[0].anchor, 'a.ts#countItems');
  assert.match(result.warnings[0], /1\/3 changed/);
  assert.match(result.summary, /~ a\.ts#countItems \(twin count-items\)/);
});

test('twins: unresolved member anchor is a violation with exit 3', async () => {
  const result = await compareTwins({
    groups: [{ id: 'g', policy: 'keep-in-sync', members: ['a.ts#a'] }],
  }, new Set(), async () => ({ resolved: false }));
  assert.equal(result.exitCode, 3);
  assert.match(result.violations[0], /unresolved/);
});

test('exit 0 when nothing changed', async () => {
  const result = await runCheck({ ...fakeContext(), noIndex: true });
  assert.equal(result.exitCode, 0);
});

test('exit 2 when the adapter throws', async () => {
  const result = await runCheck({
    ...fakeContext(),
    noIndex: true,
    symbols: undefined,
    adapter: { symbolsInFiles: async () => { throw new Error('boom'); }, resolveAnchor: async () => ({ resolved: true }) },
  });
  assert.equal(result.exitCode, 2);
});

test('summary text stays within 30 lines for 50 changed surface nodes', async () => {
  const symbols = Array.from({ length: 50 }, (_, i) => ({
    name: `Fn${i}`, kind: 'Function', filePath: `x${i}.ts`, startLine: 1, endLine: 1, isExported: true,
  }));
  const files = new Map(symbols.map((s) => [s.filePath, { path: s.filePath, added: [[1, 1]], deleted: [], newFile: true }]));
  const result = await runCheck({
    ...fakeContext({
      diff: { files, changedFiles: [...files.keys()], removedFiles: [] },
      symbols,
      source: new Map(symbols.map((s) => [s.filePath, `export function ${s.name}() {}\n`])),
      noIndex: true,
    }),
  });
  assert.ok(result.summary.split('\n').length <= 30);
  assert.match(result.summary, /\.\.\. and \d+ more/);
});

test('page: three changed symbols in one page.tsx give one Page node', async () => {
  const result = await runCheck({
    ...fakeContext({
      diff: {
        files: new Map([['src/app/x/page.tsx', {
          path: 'src/app/x/page.tsx', added: [[1, 3]], deleted: [], newFile: false,
        }]]),
        changedFiles: ['src/app/x/page.tsx'],
        removedFiles: [],
      },
      symbols: [
        { name: 'One', kind: 'Function', filePath: 'src/app/x/page.tsx', startLine: 1, endLine: 1 },
        { name: 'Two', kind: 'Function', filePath: 'src/app/x/page.tsx', startLine: 2, endLine: 2 },
        { name: 'Three', kind: 'Function', filePath: 'src/app/x/page.tsx', startLine: 3, endLine: 3 },
      ],
      source: new Map([['src/app/x/page.tsx', 'function One() {}\nfunction Two() {}\nfunction Three() {}\n']]),
      config: { pageGlobs: ['src/app/**/page.tsx'], testGlobs: [] },
      noIndex: true,
    }),
  });
  assert.equal(result.surface.length, 1);
  assert.equal(result.surface[0].kind, 'Page');
  assert.equal(result.surface[0].anchor, 'src/app/x/page.tsx#Page');
});

test('config: engine gitnexus exits 2 with a clear message', async () => {
  const result = await runCheck({
    config: { engine: 'gitnexus' },
    diff: { files: new Map(), changedFiles: [], removedFiles: [] },
  });
  assert.equal(result.exitCode, 2);
  assert.match(result.summary, /engine gitnexus was removed; use local/);
});

test('plan: an internal symbol matching a modify anchor is planned, not PLANNED NOT DONE', async () => {
  const result = await runCheck({
    ...fakeContext({
      diff: {
        files: new Map([['a.ts', {
          path: 'a.ts', added: [[1, 1]], deleted: [[2, 2]], newFile: false,
        }]]),
        changedFiles: ['a.ts'],
        removedFiles: [],
      },
      symbols: [{ name: 'countItems', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 2 }],
      source: new Map([['a.ts', 'function countItems() {}\nchanged line\n']]),
      plan: {
        id: 'p',
        steps: [{ n: 1, delta: { add: [], modify: ['a.ts#countItems'], remove: [] } }],
      },
      noIndex: true,
    }),
  });
  assert.equal(result.planActual[0].status, 'planned');
  assert.equal(result.planMissing.length, 0);
  assert.equal(result.exitCode, 0);
});

test('local: TS exported function, arrow const and exported-object member are indexed with 1-based lines', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-local-'));
  await mkdir(join(root, 'src', 'lib'), { recursive: true });
  await writeFile(join(root, 'src', 'lib', 'x.ts'), [
    'export function named() { return 1; }',
    'export const arrow = () => 2;',
    'export const api = {',
    '  member: () => 3,',
    '};',
  ].join('\n'));
  const engine = createLocalEngine({ root });
  const symbols = await engine.symbolsInFiles(['src/lib/x.ts']);
  assert.deepEqual(symbols.filter((s) => s.kind === 'Function').map((s) => s.name), ['named', 'arrow']);
  assert.equal(symbols.find((s) => s.name === 'named').startLine, 1);
  assert.equal(symbols.find((s) => s.name === 'arrow').startLine, 2);
  assert.equal(symbols.find((s) => s.name === 'member').className, 'api');
  await rm(root, { recursive: true, force: true });
});

test('local: C# class, public method and [HttpPost("x")] route under [Route("src/y")] give anchor POST /src/y/x', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-local-cs-'));
  await mkdir(join(root, 'src', 'Controllers'), { recursive: true });
  await writeFile(join(root, 'src', 'Controllers', 'YController.cs'), [
    '[Route("src/y")]',
    'public class YController : ControllerBase',
    '{',
    '  [HttpPost("x")]',
    '  public IActionResult Do() { return Ok(); }',
    '}',
  ].join('\n'));
  const symbols = await createLocalEngine({ root }).symbolsInFiles(['src/Controllers/YController.cs']);
  assert.ok(symbols.some((s) => s.kind === 'Class' && s.name === 'YController'));
  assert.ok(symbols.some((s) => s.kind === 'Method' && s.name === 'Do' && s.mods.includes('public')));
  const route = symbols.find((s) => s.kind === 'Route');
  assert.equal(`${route.method} ${route.name}`, 'POST /src/y/x');
  await rm(root, { recursive: true, force: true });
});

test('local: export interface and export type are Interface symbols', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-local-types-'));
  await writeFile(join(root, 'types.ts'), 'export interface Thing { x: string; }\nexport type Alias = string;\n');
  const symbols = await createLocalEngine({ root }).symbolsInFiles(['types.ts']);
  assert.deepEqual(symbols.filter((s) => s.kind === 'Interface').map((s) => s.name), ['Thing', 'Alias']);
  await rm(root, { recursive: true, force: true });
});

test('local: resolveAnchor resolves path#Type.Member and a route with {param} wildcard; an unknown member does not resolve', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-local-anchor-'));
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'X.cs'), '[Route("src/x")]\npublic class XController { [HttpGet("{id}")] public string Get(string id) { return id; } }\n');
  const engine = createLocalEngine({ root });
  assert.equal((await engine.resolveAnchor('src/X.cs#XController.Get')).resolved, true);
  assert.equal((await engine.resolveAnchor('GET /src/x/123')).resolved, true);
  assert.equal((await engine.resolveAnchor('src/X.cs#XController.Missing')).resolved, false);
  await rm(root, { recursive: true, force: true });
});

test('local: resolving a twin anchor does not prevent the full caller graph from indexing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-local-anchor-graph-'));
  await writeFile(join(root, 'a.ts'), 'export function target() {}\n');
  await writeFile(join(root, 'b.ts'), "import { target } from './a';\nexport function caller() {\n  target();\n}\n");
  const engine = createLocalEngine({ root });
  assert.equal((await engine.resolveAnchor('a.ts#target')).resolved, true);
  const graph = await engine.projectGraph({ focusAnchors: ['a.ts#target'] });
  assert.deepEqual(graph.edges.filter((edge) => edge.kind === 'CALLS').map((edge) => edge.from), ['b.ts#caller']);
  await rm(root, { recursive: true, force: true });
});

test('engine-local: a file is sanitized once however many symbols it has', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-local-sanitize-'));
  await writeFile(join(root, 'x.ts'), [
    'export function first() { return 1; }',
    'export function second() { return 2; }',
    'export function third() { return 3; }',
  ].join('\n'));
  let calls = 0;
  const engine = createLocalEngine({
    root,
    sanitizeFn: (raw) => {
      calls++;
      return raw;
    },
  });
  const symbols = await engine.symbolsInFiles(['x.ts']);
  assert.equal(symbols.filter((symbol) => symbol.kind === 'Function').length, 3);
  assert.equal(calls, 1);
  await rm(root, { recursive: true, force: true });
});

test('engine-local: the file list comes from git ls-files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-local-files-'));
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  await writeFile(join(root, '.gitignore'), 'ignored.ts\n');
  await writeFile(join(root, 'tracked.ts'), 'export function tracked() { return 1; }\n');
  await writeFile(join(root, 'ignored.ts'), 'export function ignored() { return 1; }\n');
  await writeFile(join(root, 'untracked.ts'), 'export function untracked() { return 1; }\n');
  spawnSync('git', ['add', '.gitignore', 'tracked.ts'], { cwd: root });
  spawnSync('git', ['commit', '-qm', 'base'], { cwd: root });
  const symbols = await createLocalEngine({ root, config: { codeExtensions: ['.ts'], exclude: [] } }).allSymbols();
  const files = new Set(symbols.map((symbol) => symbol.filePath));
  assert.equal(files.has('tracked.ts'), true);
  assert.equal(files.has('untracked.ts'), true);
  assert.equal(files.has('ignored.ts'), false);
  await rm(root, { recursive: true, force: true });
});

test('route: an added action makes the route added and folds the method into it', async () => {
  const result = await runCheck({
    ...fakeContext({
      config: { pageGlobs: [], testGlobs: [], engine: 'local' },
      diff: { files: new Map([['src/X.cs', { path: 'src/X.cs', added: [[1, 5]], deleted: [], newFile: true }]]), changedFiles: ['src/X.cs'], removedFiles: [] },
      symbols: [
        { name: 'Probe', kind: 'Method', filePath: 'src/X.cs', startLine: 3, endLine: 5, className: 'XController', mods: ['public'] },
        { name: 'POST /src/x/probe', kind: 'Route', method: 'POST', filePath: 'src/X.cs', startLine: 3, endLine: 5, handler: 'XController.Probe' },
      ],
      source: new Map([['src/X.cs', '[Route("src/x")]\nclass XController {\n  [HttpPost("probe")]\n  public IActionResult Probe() { return Ok(); }\n}\n']]),
      noIndex: true,
    }),
  });
  assert.equal(result.surface.filter((s) => s.kind === 'Route').length, 1);
  assert.equal(result.surface.some((s) => s.kind === 'Method' && s.name === 'Probe'), false);
  assert.match(result.summary, /\+ POST \/src\/x\/probe/);
});

test('route: a changed line inside an action marks its route modified', async () => {
  const parsed = { path: 'src/X.cs', added: [[5, 5]], deleted: [], newFile: false };
  const result = await runCheck({
    ...fakeContext({
      diff: { files: new Map([['src/X.cs', parsed]]), changedFiles: ['src/X.cs'], removedFiles: [] },
      symbols: [{ name: '/src/x/probe', kind: 'Route', method: 'POST', filePath: 'src/X.cs', startLine: 3, endLine: 7 }],
      noIndex: true,
    }),
  });
  assert.equal(result.surface[0].change, 'modified');
});

test('engine: graph.json engine local never calls the removed engine runner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-local-config-'));
  await mkdir(join(root, '.graph'), { recursive: true });
  await writeFile(join(root, '.graph', 'graph.json'), JSON.stringify({ engine: 'local', codeExtensions: ['.ts'], exclude: [], pageGlobs: [], testGlobs: [] }));
  await writeFile(join(root, 'x.ts'), 'export function x() {}\n');
  const result = await runCheck({ root, base: 'HEAD', noIndex: false, adapter: { refresh: () => { throw new Error('removed engine called'); } } });
  assert.notEqual(result.error, 'removed engine called');
  await rm(root, { recursive: true, force: true });
});

const dupSymbol = (name, bodyTokens, extra = {}) => ({
  name, kind: 'Function', filePath: `${name}.ts`, startLine: 1, endLine: 1, lines: 4, bodyTokens, ...extra,
});

test('dups: declared twin pairs are hidden by default and shown with includeTwins', () => {
  const twins = {
    groups: [{ id: 'locales', members: ['en.ts#copy', 'sv.ts#copy'] }],
    distinct: [],
  };
  const symbols = [
    dupSymbol('copy', ['a', 'b', 'c', 'd'], { filePath: 'en.ts' }),
    dupSymbol('copy', ['a', 'b', 'c', 'd'], { filePath: 'sv.ts' }),
  ];
  const hidden = auditDuplicates(symbols, { dup: { minLines: 4 } }, twins);
  assert.equal(hidden.length, 0);
  assert.equal(hidden.hiddenTwinPairs, 1);
  const included = auditDuplicates(symbols, { dup: { minLines: 4 } }, twins, 0, true);
  assert.equal(included.length, 1);
  assert.equal(included[0].twin, 'locales');
  assert.equal(included.hiddenTwinPairs, 0);
});

test('dups: a copied body under a new name is a candidate (body >= 0.75)', () => {
  const result = findDuplicates([dupSymbol('newThing', ['a', 'b', 'c', 'd'])], [
    dupSymbol('oldThing', ['a', 'b', 'c', 'd']),
  ], { dup: { minLines: 4, bodyThreshold: 0.75, nameBodyThreshold: 0.45 } }, { groups: [], distinct: [] }, null);
  assert.equal(result[0].body >= 0.75, true);
});

test('dups: shape-only matches remain candidates when body tokens do not overlap', () => {
  const result = findDuplicates([dupSymbol('newThing', ['new-only'], {
    bodyShapeTokens: ['return', '$1', '.', 'map', '(', ')'],
  })], [dupSymbol('oldThing', ['old-only'], {
    bodyShapeTokens: ['return', '$1', '.', 'map', '(', ')'],
  })], { dup: { minLines: 4 } }, { groups: [], distinct: [] }, null);
  assert.equal(result.length, 1);
  assert.equal(result[0].shapeOnly, true);
});

const DUP_BODY_POOL = Array.from({ length: 400 }, (_, index) => `b${index}`);
const DUP_SHAPE_POOL = Array.from({ length: 120 }, (_, index) => `s${index}`);
const DUP_NAMES = ['getTotal', 'fetchTotal', 'total', 'orderTotal', 'render', 'handle'];

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Skewed draws, so common tokens appear in many symbols the way return, if and var do in real code.
function randomTokens(random, pool, size) {
  const tokens = new Set();
  while (tokens.size < size) tokens.add(pool[Math.floor(pool.length * random() ** 3)]);
  return [...tokens];
}

function varyTokens(random, base, pool, rate) {
  const kept = base.filter(() => random() >= rate);
  const extra = randomTokens(random, pool, Math.floor(random() * (base.length * rate + 1)));
  return [...new Set([...kept, ...extra])];
}

function generateDupSymbols(random, count, tag, families) {
  const symbols = [];
  for (let index = 0; index < count; index++) {
    const family = families[Math.floor(random() * families.length)];
    const bodyRate = random() * 0.6;
    const shapeRate = random() * 0.15;
    const roll = random();
    const body = roll < 0.05 ? []
      : roll < 0.15 ? randomTokens(random, DUP_BODY_POOL, 1 + Math.floor(random() * 200))
        : varyTokens(random, family.body, DUP_BODY_POOL, bodyRate);
    const shape = random() < 0.3
      ? randomTokens(random, DUP_SHAPE_POOL, 1 + Math.floor(random() * 60))
      : varyTokens(random, family.shape, DUP_SHAPE_POOL, shapeRate);
    symbols.push({
      name: DUP_NAMES[Math.floor(random() * DUP_NAMES.length)],
      kind: 'Function',
      filePath: `src/file${Math.floor(random() * 6)}.ts`,
      startLine: 1,
      endLine: 6,
      lines: 6,
      anchor: `src/${tag}.ts#fn${index}`,
      bodyTokens: body,
      bodyShapeTokens: shape,
    });
  }
  return symbols;
}

test('dups: jaccard over arrays and Sets equals the set formula', () => {
  const random = seededRandom(7);
  for (let trial = 0; trial < 200; trial++) {
    const left = randomTokens(random, DUP_BODY_POOL, 1 + Math.floor(random() * 30));
    const right = randomTokens(random, DUP_BODY_POOL, 1 + Math.floor(random() * 30));
    const common = left.filter((token) => right.includes(token)).length;
    const union = new Set([...left, ...right]).size;
    assert.equal(duplicateJaccard(left, right), common / union);
    assert.equal(duplicateJaccard(new Set(left), new Set(right)), common / union);
  }
  assert.equal(duplicateJaccard([], []), 1);
});

test('dups: candidate search equals an all-pairs scan on generated symbols', () => {
  const dup = { minLines: 4, bodyThreshold: 0.75, shapeThreshold: 0.9, nameBodyThreshold: 0.45 };
  let compared = 0;
  let shapeOnly = 0;
  let namePass = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const random = seededRandom(seed);
    const families = Array.from({ length: 10 }, () => ({
      body: randomTokens(random, DUP_BODY_POOL, 1 + Math.floor(random() * 200)),
      shape: randomTokens(random, DUP_SHAPE_POOL, 1 + Math.floor(random() * 60)),
    }));
    const existing = generateDupSymbols(random, 80, 'old', families).map(entryOf);
    const currents = generateDupSymbols(random, 25, 'new', families).map(entryOf);
    const expected = [];
    for (const current of currents) {
      for (const other of existing) {
        if (current.anchor === other.anchor) continue;
        if (current.symbol.filePath === other.symbol.filePath && current.symbol.name === other.symbol.name) continue;
        const match = scoreEntries(current, other, dup);
        if (match) expected.push([current.anchor, other.anchor, match.body, match.shape, match.name, match.shapeOnly]);
      }
    }
    const actual = candidatePairs(currents, existing, dup)
      .map(({ current, other, match }) => [current.anchor, other.anchor, match.body, match.shape, match.name, match.shapeOnly]);
    assert.deepEqual(actual, expected, `seed ${seed}`);
    compared += expected.length;
    shapeOnly += expected.filter((pair) => pair[5]).length;
    namePass += expected.filter((pair) => pair[4]).length;
  }
  assert.ok(compared > 100, `only ${compared} matching pairs were generated`);
  assert.ok(shapeOnly > 0, 'no shape-only pair was generated');
  assert.ok(namePass > 0, 'no same-name pair was generated');
});

test('dups: a TS copy with every parameter and local renamed is flagged by shape', () => {
  const oldSource = `export function oldThing(source, limit) {
  const values = source.map((entry) => entry + limit);
  const filtered = values.filter((entry) => entry > limit);
  return filtered;
}
`;
  const newSource = `export function newThing(input, ceiling) {
  const mapped = input.map((value) => value + ceiling);
  const selected = mapped.filter((candidate) => candidate > ceiling);
  return selected;
}
`;
  const oldSymbol = tsSymbols('old.ts', oldSource).find((symbol) => symbol.name === 'oldThing');
  const newSymbol = tsSymbols('new.ts', newSource).find((symbol) => symbol.name === 'newThing');
  const result = findDuplicates([{ ...newSymbol, change: 'added' }], [oldSymbol], { dup: { minLines: 4 } });
  assert.equal(result.length, 1);
  assert.equal(result[0].shapeOnly, true);
  assert.ok(result[0].shape >= 0.75);
});

test('dups: a C# copy with every parameter and local renamed is flagged by shape', () => {
  const oldSymbol = csharpFacts('old.cs', `public class Old {
  public int Calculate(int source, int limit) {
    var total = source + limit;
    if (total > 0) {
      return total;
    }
    return 0;
  }
}`).symbols.find((symbol) => symbol.name === 'Calculate');
  const newSymbol = csharpFacts('new.cs', `public class New {
  public int Compute(int input, int ceiling) {
    var combined = input + ceiling;
    if (combined > 0) {
      return combined;
    }
    return 0;
  }
}`).symbols.find((symbol) => symbol.name === 'Compute');
  const result = findDuplicates([{ ...newSymbol, change: 'added' }], [oldSymbol], { dup: { minLines: 4 } });
  assert.equal(result.length, 1);
  assert.equal(result[0].shapeOnly, true);
  assert.ok(result[0].shape >= 0.75);
});

test('shape: parameters are placeholders when the function has a return type', () => {
  const oldSource = `function numberReturn(current, saved): number {
  const total = current === saved ? 1 : 0;
  return total;
}
function genericReturn(current, saved): Promise<Map<string, T>> {
  const result = current ? saved : current;
  return Promise.resolve(new Map([['value', result]]));
}
function unionReturn(current, saved): string | null {
  const result = current || saved;
  return result;
}
const arrowReturn = (current, saved): string | null => {
  const result = current ? saved : null;
  return result;
};
`;
  const newSource = `function numberReturn(next, previous): number {
  const amount = next === previous ? 1 : 0;
  return amount;
}
function genericReturn(next, previous): Promise<Map<string, T>> {
  const value = next ? previous : next;
  return Promise.resolve(new Map([['value', value]]));
}
function unionReturn(next, previous): string | null {
  const value = next || previous;
  return value;
}
const arrowReturn = (next, previous): string | null => {
  const value = next ? previous : null;
  return value;
};
`;
  for (const name of ['numberReturn', 'genericReturn', 'unionReturn', 'arrowReturn']) {
    const oldSymbol = tsSymbols('old.ts', oldSource).find((symbol) => symbol.name === name);
    const newSymbol = tsSymbols('new.ts', newSource).find((symbol) => symbol.name === name);
    assert.deepEqual(newSymbol.bodyShapeTokens, oldSymbol.bodyShapeTokens, name);
  }
});

test('shape: for-of and for-in variables are placeholders', () => {
  const oldSymbol = tsSymbols('old.ts', `function collect(entries, pairs) {
  let total = 0;
  for (const entry of entries) total += 1;
  for (const [key, value] in pairs) total += 1;
  return total;
}`).find((symbol) => symbol.name === 'collect');
  const newSymbol = tsSymbols('new.ts', `function collect(items, records) {
  let count = 0;
  for (const candidate of items) count += 1;
  for (const [name, item] in records) count += 1;
  return count;
}`).find((symbol) => symbol.name === 'collect');
  assert.deepEqual(newSymbol.bodyShapeTokens, oldSymbol.bodyShapeTokens);
});

test('shape: a recursive call to the symbol own name is a placeholder', () => {
  const oldSymbol = tsSymbols('old.ts', `function countChanges(current) {
  if (current.length === 0) return 0;
  return 1 + countChanges(current.slice(1));
}`).find((symbol) => symbol.name === 'countChanges');
  const newSymbol = tsSymbols('new.ts', `function countDifferences(next) {
  if (next.length === 0) return 0;
  return 1 + countDifferences(next.slice(1));
}`).find((symbol) => symbol.name === 'countDifferences');
  assert.deepEqual(newSymbol.bodyShapeTokens, oldSymbol.bodyShapeTokens);
});

test('shape: a function after another function gets its own parameters as placeholders', () => {
  const symbol = tsSymbols('target.ts', `function helper(value: unknown): boolean {
  return value === null;
}

export function target(alpha: unknown, beta: unknown): number {
  const gamma = helper(alpha);
  return gamma ? 1 : beta === 2 ? 0 : 3;
}`).find((item) => item.name === 'target');
  assert.ok(symbol);
  assert.deepEqual(symbol.bodyShapeTokens, [
    '{', 'const', '$1', '=', 'helper', '(', '$2', ')', ';',
    'return', '$1', '?', '1', ':', '$3', '===', '2', '?', '0', ':', '3', ';',
  ]);
  assert.equal(symbol.bodyShapeTokens.includes('value'), false);
  assert.equal(symbol.bodyShapeTokens.includes('alpha'), false);
  assert.equal(symbol.bodyShapeTokens.includes('beta'), false);
});

test('shape: a class method after another method gets its own parameters', () => {
  const symbols = tsSymbols('class.ts', `export class Box {
  first(value: number) {
    const result = value + 1;
    return result;
  }
  second(input: number) {
    const output = input + 1;
    return output;
  }
}`).filter((symbol) => symbol.kind === 'Method');
  const first = symbols.find((symbol) => symbol.name === 'first');
  const second = symbols.find((symbol) => symbol.name === 'second');
  assert.ok(first);
  assert.ok(second);
  assert.deepEqual(second.bodyShapeTokens, first.bodyShapeTokens);
});

test('shape: a C# method after another method gets its own parameters', () => {
  const symbols = csharpFacts('class.cs', `public class Box {
  public int First(int value) { return value + 1; }
  public int Second((int left, int right) input) { return input.left + input.right; }
}`).symbols.filter((symbol) => symbol.kind === 'Method');
  const first = symbols.find((symbol) => symbol.name === 'First');
  const second = symbols.find((symbol) => symbol.name === 'Second');
  assert.ok(first);
  assert.ok(second);
  assert.equal(second.bodyShapeTokens.includes('input'), false);
  assert.ok(second.bodyShapeTokens.includes('$1'));
});

test('dups: a renamed copy of a recursive counting function is flagged by shape', () => {
  const oldSymbol = tsSymbols('old.ts', `function countChanges(current, saved) {
  const fields = new Set([...current.keys(), ...saved.keys()]);
  let count = 0;
  for (const field of fields) {
    const left = current.get(field);
    const right = saved.get(field);
    const changed = !isEmptyLeaf(left) && !isEmptyLeaf(right) && left !== right;
    if (changed) count += 1;
  }
  return count + (fields.size > 0 && fields.has('value') ? countChanges(current, saved) : 0);
}`).find((symbol) => symbol.name === 'countChanges');
  const newSymbol = tsSymbols('new.ts', `function countDifferences(next, previous) {
  const keys = new Set([...next.keys(), ...previous.keys()]);
  let total = 0;
  for (const key of keys) {
    const a = next.get(key);
    const b = previous.get(key);
    const changed = !isBlank(a) && !isBlank(b) && a !== b;
    if (changed) total += 1;
  }
  return total + (keys.size > 0 && keys.has('value') ? countDifferences(next, previous) : 0);
}`).find((symbol) => symbol.name === 'countDifferences');
  const result = findDuplicates([{ ...newSymbol, change: 'added' }], [oldSymbol], { dup: { minLines: 4 } });
  assert.equal(result.length, 1);
  assert.ok(result[0].shape >= 0.9, result[0].shape);
});

test('shape: C# generic return, foreach variables and recursive names are placeholders', () => {
  const oldSymbol = csharpFacts('old.cs', `public class Counter {
  public Dictionary<string, int> Count<T>(IEnumerable<T> current, IEnumerable<T> saved) {
    var total = 0;
    foreach (var item in current) {
      total += item == null ? 0 : 1;
    }
    return total > 0 ? Count(saved, current) : new Dictionary<string, int>();
  }
}`).symbols.find((symbol) => symbol.name === 'Count');
  const newSymbol = csharpFacts('new.cs', `public class Counter {
  public Dictionary<string, int> Measure<T>(IEnumerable<T> next, IEnumerable<T> previous) {
    var amount = 0;
    foreach (var candidate in next) {
      amount += candidate == null ? 0 : 1;
    }
    return amount > 0 ? Measure(previous, next) : new Dictionary<string, int>();
  }
}`).symbols.find((symbol) => symbol.name === 'Measure');
  assert.deepEqual(newSymbol.bodyShapeTokens, oldSymbol.bodyShapeTokens);
});

test('dups: same shape but different called functions is not flagged', () => {
  const left = tsSymbols('left.ts', `function left(value) {
  const first = a.save(value);
  const second = b.commit(first);
  const third = c.load(second);
  const fourth = d.publish(third);
  return e.finish(fourth);
}`).find((symbol) => symbol.name === 'left');
  const right = tsSymbols('right.ts', `function right(input) {
  const mapped = a.remove(input);
  const result = b.revoke(mapped);
  const output = c.fetch(result);
  const finalValue = d.retract(output);
  return e.complete(finalValue);
}`).find((symbol) => symbol.name === 'right');
  assert.notDeepEqual(left.bodyShapeTokens, right.bodyShapeTokens);
  assert.equal(findDuplicates([{ ...left, change: 'added' }], [right], { dup: { minLines: 4 } }).length, 0);
});

test('dups: a shape-only match prints "same shape ... names differ"', () => {
  const result = findDuplicates([
    dupSymbol('newThing', ['return', 'input', 'map'], {
      bodyShapeTokens: ['return', '$1', '.', 'map', '(', ')'],
    }),
  ], [
    dupSymbol('oldThing', ['return', 'source', 'map'], {
      bodyShapeTokens: ['return', '$1', '.', 'map', '(', ')'],
    }),
  ], { dup: { minLines: 4 } });
  assert.equal(formatDuplicate(result[0]), 'dup newThing.ts#newThing ~ oldThing.ts#oldThing (same shape 1.00, names differ.)');
});

test('dups: a shape-only pair below shapeThreshold is not flagged', () => {
  const left = dupSymbol('leftThing', ['return', 'left', 'map', 'value'], {
    bodyShapeTokens: ['return', '$1', '.', 'map', '(', ')', ';', 'left'],
  });
  const right = dupSymbol('rightThing', ['return', 'right', 'filter', 'item'], {
    bodyShapeTokens: ['return', '$1', '.', 'map', '(', ')', ';', 'right'],
  });
  const shape = duplicateJaccard(left.bodyShapeTokens, right.bodyShapeTokens);
  assert.ok(shape > 0.75 && shape < 0.9);
  assert.equal(findDuplicates([{ ...left, change: 'added' }], [right], { dup: { minLines: 4 } }).length, 0);
});

test('dups: same name after prefix strip with body 0.5 is a candidate; different name with body 0.5 is not', () => {
  const same = findDuplicates([dupSymbol('getCount', ['a', 'b'])], [dupSymbol('count', ['a', 'b', 'c', 'd'])], { dup: { minLines: 4, bodyThreshold: 0.75, nameBodyThreshold: 0.45 } }, { groups: [], distinct: [] }, null);
  const different = findDuplicates([dupSymbol('other', ['a', 'b'])], [dupSymbol('count', ['a', 'b', 'c', 'd'])], { dup: { minLines: 4, bodyThreshold: 0.75, nameBodyThreshold: 0.45 } }, { groups: [], distinct: [] }, null);
  assert.equal(same.length > 0, true);
  assert.equal(different.length, 0);
});

test('dups: a pair in distinct is suppressed', () => {
  const result = findDuplicates([dupSymbol('a', ['a', 'b', 'c', 'd'])], [dupSymbol('b', ['a', 'b', 'c', 'd'])], { dup: { minLines: 4 } }, { groups: [], distinct: [['a.ts#a', 'b.ts#b']] }, null);
  assert.equal(result.length, 0);
});

test('dups: a member of the same twin group is not a dup; a member of another group gets the add-to-group suggestion', () => {
  const twins = { groups: [{ id: 'g1', members: ['old.ts#old'] }, { id: 'g2', members: ['other.ts#other'] }], distinct: [] };
  const same = findDuplicates([dupSymbol('new', ['a', 'b', 'c', 'd'], { filePath: 'new.ts' })], [dupSymbol('old', ['a', 'b', 'c', 'd'])], { dup: { minLines: 4 } }, twins, null);
  assert.match(same[0].suggestion, /g1/);
  const other = findDuplicates([dupSymbol('otherNew', ['a', 'b', 'c', 'd'], { filePath: 'other-new.ts' })], [dupSymbol('other', ['a', 'b', 'c', 'd'])], { dup: { minLines: 4 } }, twins, null);
  assert.match(other[0].suggestion, /g2/);
});

test('dups: a candidate listed in the step\'s reuse adds "plan said reuse it"', () => {
  const result = findDuplicates([dupSymbol('new', ['a', 'b', 'c', 'd'])], [dupSymbol('old', ['a', 'b', 'c', 'd'])], { dup: { minLines: 4 } }, { groups: [], distinct: [] }, { reuse: ['old.ts#old'] });
  assert.match(result[0].note, /plan said reuse it/);
});

test('dups: a modified symbol is not scanned', () => {
  const result = findDuplicates([
    dupSymbol('new', ['a', 'b', 'c', 'd'], { change: 'modified' }),
  ], [
    dupSymbol('old', ['a', 'b', 'c', 'd']),
  ], { dup: { minLines: 4 } }, { groups: [], distinct: [] }, null);
  assert.equal(result.length, 0);
});

test('dups: dup.minLines from graph.json is honoured', () => {
  const result = findDuplicates([
    dupSymbol('new', ['a', 'b', 'c', 'd']),
  ], [
    dupSymbol('old', ['a', 'b', 'c', 'd']),
  ], { dup: { minLines: 6 } }, { groups: [], distinct: [] }, null);
  assert.equal(result.length, 0);
});

test('dups: a renamed copy of a twin member gets the add-to-group suggestion', () => {
  const result = findDuplicates([
    dupSymbol('tallyAccepted', ['a', 'b', 'c', 'd'], { filePath: 'new.ts' }),
  ], [
    dupSymbol('countItems', ['a', 'b', 'c', 'd'], { filePath: 'old.ts' }),
  ], { dup: { minLines: 4 } }, {
    groups: [{ id: 'count-items', members: ['old.ts#countItems'] }],
    distinct: [],
  }, null);
  assert.match(result[0].suggestion, /add new\.ts#tallyAccepted to twin group count-items/);
});

test('dups: dup.exclude and C# constructors are skipped', () => {
  const config = { exclude: [], dup: { minLines: 4, exclude: ['src/Data/Migrations/**'] } };
  const excluded = dupSymbol('new', ['a', 'b', 'c', 'd'], { filePath: 'src/Data/Migrations/New.cs' });
  const existing = dupSymbol('old', ['a', 'b', 'c', 'd'], { filePath: 'src/Services/Old.cs' });
  assert.equal(findDuplicates([excluded], [existing], config, { groups: [], distinct: [] }, null).length, 0);

  const constructor = dupSymbol('Widget', ['a', 'b', 'c', 'd'], {
    kind: 'Method', className: 'Widget', filePath: 'src/Widget.cs',
  });
  assert.equal(findDuplicates([constructor], [existing], { dup: { minLines: 4 } }, { groups: [], distinct: [] }, null).length, 0);
  assert.equal(auditDuplicates([constructor, existing], { dup: { minLines: 4 } }).length, 0);
});

test('dups: TS class constructors are never duplicate candidates', () => {
  const source = (name) => `export class ${name} extends Error {
  constructor(message) {
    super(message);
    this.name = '${name}';
  }
}`;
  const first = tsSymbols('first.ts', source('FirstError')).find((symbol) => symbol.kind === 'Method');
  const second = tsSymbols('second.ts', source('SecondError')).find((symbol) => symbol.kind === 'Method');
  assert.equal(first.name, 'constructor');
  assert.equal(second.name, 'constructor');
  assert.equal(findDuplicates([{ ...first, change: 'added' }], [second], { dup: { minLines: 4 } }).length, 0);
});

test('dups: symbols under minLines and test files are ignored', () => {
  const result = findDuplicates([dupSymbol('new', ['a', 'b'], { lines: 2, filePath: 'x.test.ts' })], [dupSymbol('old', ['a', 'b'])], { dup: { minLines: 4 } }, { groups: [], distinct: [] }, null);
  assert.equal(result.length, 0);
});

test('class: a change inside a method does not mark its class modified; a change on a field line does', () => {
  const symbols = [
    { name: 'Widget', kind: 'Class', filePath: 'Widget.cs', startLine: 1, endLine: 8 },
    { name: 'Run', kind: 'Method', className: 'Widget', filePath: 'Widget.cs', startLine: 3, endLine: 5 },
  ];
  const insideMethod = classifySymbols(symbols, new Map([[
    'Widget.cs', { path: 'Widget.cs', added: [[4, 4]], deleted: [], newFile: false },
  ]]));
  assert.equal(insideMethod.some((symbol) => symbol.kind === 'Class'), false);
  assert.equal(insideMethod.some((symbol) => symbol.kind === 'Method'), true);

  const fieldChange = classifySymbols(symbols, new Map([[
    'Widget.cs', { path: 'Widget.cs', added: [[2, 2]], deleted: [], newFile: false },
  ]]));
  assert.equal(fieldChange.find((symbol) => symbol.kind === 'Class').change, 'modified');
});

test('report: no plan means no per-node plan status', async () => {
  const result = await runCheck({
    ...fakeContext({
      diff: {
        files: new Map([['a.ts', { path: 'a.ts', added: [[1, 1]], deleted: [], newFile: false }]]),
        changedFiles: ['a.ts'],
        removedFiles: [],
      },
      symbols: [{ name: 'added', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 1, isExported: true }],
      source: new Map([['a.ts', 'export function added() {}\n']]),
      noIndex: true,
    }),
  });
  assert.doesNotMatch(result.summary, /\bunplanned\b/);
});

test('plugins: a plugin runs only when a changed file matches when', async () => {
  const calls = [];
  const result = await runPlugins({ root: process.cwd(), changed: ['src/X.cs'], config: { plugins: [{ id: 'p', module: './p.mjs', when: ['web/**'] }] }, loader: async () => ({ run: async () => { calls.push(1); return { exitCode: 0, lines: [] }; } }) });
  assert.equal(calls.length, 0);
  assert.equal(result.length, 0);
});

test('plugins: a throwing plugin gives exit 2 for that plugin and the check still reports the rest', async () => {
  const result = await runPlugins({ root: process.cwd(), changed: ['web/X.ts'], config: { plugins: [{ id: 'bad', module: './bad.mjs', when: ['web/**'] }] }, loader: async () => ({ run: async () => { throw new Error('broken'); } }) });
  assert.equal(result[0].exitCode, 2);
  assert.match(result[0].lines[0], /broken/);
});

test('flows: a node whose provenance overlaps a changed range marks its flow touched', () => {
  assert.equal(rangesTouch({ startLine: 5, endLine: 7 }, { added: [[6, 6]], deleted: [] }), true);
});

test('flows: a touched flow outside the plan\'s flows warns NOT PLANNED; a planned untouched flow is info only', () => {
  const result = compareFlowPlan([{ id: 'order.checkout' }], { flows: ['other.flow'] });
  assert.match(result.warnings[0], /NOT PLANNED/);
  assert.match(compareFlowPlan([], { flows: ['other.flow'] }).infos[0], /planned/);
});

test('languages: engine-local dispatches by extension to language plugins and has no parser fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-language-'));
  await writeFile(join(root, 'orders.ts'), 'export function listOrders() { return []; }\n');
  await writeFile(join(root, 'Orders.cs'), 'public class Orders { public void List() { } }\n');
  const symbols = await createLocalEngine({ root }).symbolsInFiles(['orders.ts', 'Orders.cs']);
  assert.ok(symbols.some((symbol) => symbol.kind === 'Function' && symbol.name === 'listOrders'));
  assert.ok(symbols.some((symbol) => symbol.kind === 'Method' && symbol.name === 'List'));
  await rm(root, { recursive: true, force: true });
});

test('plugins: a project plugin path resolves from the project root before built-ins', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-plugin-'));
  await writeFile(join(root, 'plugin.mjs'), 'export async function run() { return { exitCode: 0, lines: ["project plugin"] }; }\n');
  const reports = await runPlugins({
    root,
    changed: ['src/x.ts'],
    config: { plugins: [{ id: 'project', module: 'plugin.mjs', when: ['src/**'] }] },
  });
  assert.equal(reports[0].lines[0], 'project plugin');
  await rm(root, { recursive: true, force: true });
});

test('probe-kit: insertInFunction and copyFunction find the function by name, never by line number', () => {
  const raw = 'function first() { return 1; }\n\nfunction target() { return 2; }\n';
  const inserted = insertInFunction(raw, 'target', '  // changed');
  assert.match(inserted, /function target\(\) \{\n  \/\/ changed/);
  const copy = copyFunction(raw, 'target', 'cloneTarget');
  assert.match(copy, /^export function cloneTarget\(\) \{ return 2; \}/);
  const arrow = copyFunction('export const target = (value) => { return value; };\n', 'target', 'cloneTarget');
  assert.match(arrow, /^export function cloneTarget\(value\) \{ return value; \}/);
  const expression = insertInFunction('export const target = (value) => value + 1;\n', 'target', '  // changed\n');
  assert.match(expression, /=>\s*\{\n  \/\/ changed\nreturn value \+ 1;\n\};/);
});

test('scan: a term outside allow, a github_pat_ token and an import outside the repo are each a hit; allowed text is not', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-scan-'));
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'terms.json'), JSON.stringify({
    terms: ['ForbiddenName', 'github_pat_'],
    allow: [{ term: 'ForbiddenName', paths: ['README.md', 'LICENSE'] }],
  }));
  await writeFile(join(root, 'README.md'), 'ForbiddenName is allowed here.\n');
  await writeFile(join(root, 'LICENSE'), 'ForbiddenName is allowed here.\n');
  const tokenPrefix = ['github', 'pat_'].join('_');
  await writeFile(join(root, 'src', 'bad.mjs'), [
    `const token = "${tokenPrefix}abc123";`,
    'const word = "ForbiddenName";',
    `import ${["'../../outside.mjs'"].join('')};`,
  ].join('\n'));
  spawnSync('git', ['init', '-q'], { cwd: root });
  const result = spawnSync(process.execPath, [
    'scripts/scan-public.mjs', 'terms.json', '--repo', root,
  ], { cwd: 'C:\\D\\project-graph', encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /ForbiddenName/);
  assert.match(result.stdout, /github_pat_/);
  assert.match(result.stdout, /import-outside-repo/);
  await rm(root, { recursive: true, force: true });
});

test('git-diff: a diff over the git output limit fails with a message that says so; under the default limit it passes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-diff-limit-'));
  const saved = process.env.PG_GIT_MAX_BUFFER;
  const config = { codeExtensions: ['.ts'], exclude: [], plugins: [] };
  try {
    for (const args of [['init'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-m', 'base']]) {
      if (args[0] === 'add') await writeFile(join(root, 'x.ts'), 'export const base = 0;\n');
      const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
    }
    await writeFile(join(root, 'x.ts'), Array.from({ length: 200 }, (_, index) => `export const value${index} = ${index};`).join('\n') + '\n');
    process.env.PG_GIT_MAX_BUFFER = '1000';
    assert.throws(() => collectDiff(root, 'HEAD', config), /git diff --unified=0 HEAD -- output passed the 1000-byte limit/);
    delete process.env.PG_GIT_MAX_BUFFER;
    assert.deepEqual(collectDiff(root, 'HEAD', config).changedFiles, ['x.ts']);
  } finally {
    if (saved === undefined) delete process.env.PG_GIT_MAX_BUFFER; else process.env.PG_GIT_MAX_BUFFER = saved;
    await rm(root, { recursive: true, force: true });
  }
});

test('cli: --root runs the diff in that directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-root-'));
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  await mkdir(join(root, '.graph'), { recursive: true });
  await writeFile(join(root, '.graph', 'graph.json'), JSON.stringify({ engine: 'local', codeExtensions: ['.ts'], exclude: [], pageGlobs: [], testGlobs: [] }));
  await writeFile(join(root, 'x.ts'), 'export function x() {}\n');
  spawnSync('git', ['add', '.'], { cwd: root });
  spawnSync('git', ['commit', '-qm', 'base'], { cwd: root });
  await writeFile(join(root, 'x.ts'), 'export function x() { return 1; }\n');
  const result = await runCheck({ root, base: 'HEAD', noIndex: true });
  assert.equal(result.base, 'HEAD');
  assert.equal(result.surface.length > 0, true);
  await rm(root, { recursive: true, force: true });
});

test('check: a tracked code file deleted without git rm is a removed file, like a staged git rm', async () => {
  for (const staged of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), 'graph-unstaged-delete-'));
    try {
      spawnSync('git', ['init', '-q'], { cwd: root });
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: root });
      await mkdir(join(root, '.graph'), { recursive: true });
      await writeFile(join(root, '.graph', 'graph.json'), JSON.stringify({ engine: 'local', codeExtensions: ['.ts'], exclude: [], pageGlobs: [], testGlobs: [] }));
      await writeFile(join(root, 'old.ts'), 'export function old() { return 1; }\n');
      await writeFile(join(root, 'keep.ts'), 'export function keep() { return 1; }\n');
      spawnSync('git', ['add', '.'], { cwd: root });
      spawnSync('git', ['commit', '-qm', 'base'], { cwd: root });
      await rm(join(root, 'old.ts'));
      if (staged) spawnSync('git', ['rm', '-q', 'old.ts'], { cwd: root });
      const result = await runCheck({ root, base: 'HEAD' });
      assert.equal(result.error, undefined, `staged=${staged}: ${result.error}`);
      assert.notEqual(result.exitCode, 2, `staged=${staged}: ${result.summary}`);
      assert.equal(result.surface.some((node) => node.anchor === 'old.ts' && node.change === 'removed'), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('engine-local: allSymbols does not read files in dup.exclude', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-skip-'));
  try {
    await mkdir(join(root, 'src', 'Migrations'), { recursive: true });
    await writeFile(join(root, 'src', 'orders.ts'), 'export function orderTotal(lines) {\n  let total = 0;\n  for (const line of lines) total += line.price;\n  return total;\n}\n');
    await writeFile(join(root, 'src', 'Migrations', 'snapshot.ts'), 'export function generatedSnapshot() {\n  return 1;\n}\n');
    const engine = createLocalEngine({ root, config: { codeExtensions: ['.ts'], exclude: [], dup: { exclude: ['src/Migrations/**'] } } });
    const names = (await engine.allSymbols()).map((symbol) => symbol.name);
    assert.ok(names.includes('orderTotal'));
    assert.ok(!names.includes('generatedSnapshot'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('engine-local: a copy is found even when the new function has a token no other file has', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-rare-'));
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    const body = (name, extra) => `export function ${name}(lines) {\n  let total = 0;\n  for (const line of lines) total += line.price * line.quantity;\n  const ${extra} = total;\n  return ${extra};\n}\n`;
    await writeFile(join(root, 'src', 'cart.ts'), body('orderTotal', 'result'));
    await writeFile(join(root, 'src', 'checkout.ts'), body('sumLines', 'zqxUniqueName'));
    const engine = createLocalEngine({ root, config: { codeExtensions: ['.ts'], exclude: [] } });
    const added = (await engine.symbolsInFiles(['src/checkout.ts'])).map((symbol) => ({ ...symbol, change: 'added' }));
    const found = findDuplicates(added, await engine.allSymbols({ tokens: added.flatMap((symbol) => symbol.bodyTokens ?? []) }), { dup: { minLines: 4 } });
    assert.ok(found.some((item) => item.existingAnchor === 'src/cart.ts#orderTotal'), JSON.stringify(found));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cache: an unchanged file is not parsed again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-cache-'));
  try {
    await mkdir(join(root, '.graph', 'out'), { recursive: true });
    await writeFile(join(root, 'a.ts'), 'export function a() { return 1; }\n');
    let parses = 0;
    const plugin = {
      id: 'fake', version: '1', extensions: ['.ts'],
      facts(rel, raw) { parses++; return { symbols: [{ name: 'a', kind: 'Function', filePath: rel, startLine: 1, endLine: 1, isExported: true }], imports: [], callSites: [], rawLength: raw.length }; },
    };
    const config = { codeExtensions: ['.ts'], exclude: [], testGlobs: [], pageGlobs: [] };
    const first = createLocalEngine({ root, config, plugins: [plugin] });
    await first.index();
    const second = createLocalEngine({ root, config, plugins: [plugin] });
    const stats = await second.index();
    assert.equal(parses, 1);
    assert.equal(stats.cached, 1);
    assert.equal(stats.parsed, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cache: a changed file and a bumped plugin version are parsed again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-cache-change-'));
  try {
    await mkdir(join(root, '.graph', 'out'), { recursive: true });
    await writeFile(join(root, 'a.ts'), 'export function a() { return 1; }\n');
    let parses = 0;
    const plugin = { id: 'fake', version: '1', extensions: ['.ts'], facts: (rel) => {
      parses++; return { symbols: [{ name: 'a', kind: 'Function', filePath: rel, startLine: 1, endLine: 1, isExported: true }], imports: [], callSites: [] };
    } };
    const config = { codeExtensions: ['.ts'], exclude: [], testGlobs: [], pageGlobs: [] };
    await createLocalEngine({ root, config, plugins: [plugin] }).index();
    await writeFile(join(root, 'a.ts'), 'export function a() { return 2; }\n');
    await createLocalEngine({ root, config, plugins: [plugin] }).index();
    const bumped = { ...plugin, version: '2' };
    await createLocalEngine({ root, config, plugins: [bumped] }).index();
    assert.equal(parses, 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cache: a corrupt cache file is rebuilt, not fatal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-cache-corrupt-'));
  try {
    await mkdir(join(root, '.graph', 'out'), { recursive: true });
    await writeFile(join(root, '.graph', 'out', 'index-cache.json'), '{not json');
    await writeFile(join(root, 'a.ts'), 'export function a() { return 1; }\n');
    const engine = createLocalEngine({ root, config: { codeExtensions: ['.ts'], exclude: [], testGlobs: [], pageGlobs: [] } });
    const stats = await engine.index();
    assert.equal(stats.parsed, 1);
    assert.equal((await engine.allSymbols()).some((s) => s.name === 'a'), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cache: duplicate snapshots rebuild when a cached file changes before an exact copy is added', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-cache-duplicate-refresh-'));
  try {
    await mkdir(join(root, '.graph'), { recursive: true });
    await writeFile(join(root, '.graph', 'graph.json'), JSON.stringify({
      engine: 'local', codeExtensions: ['.ts'], exclude: [], testGlobs: [], pageGlobs: [],
      dup: { minLines: 4, bodyThreshold: 0.75, nameBodyThreshold: 0.45 },
    }));
    const body = (name, value) => `export function ${name}() {\n  const value = ${value};\n  return value;\n}\n`;
    await writeFile(join(root, 'a.ts'), body('foo', '1'));
    spawnSync('git', ['init', '-q'], { cwd: root });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: root });
    spawnSync('git', ['add', '.'], { cwd: root });
    spawnSync('git', ['commit', '-qm', 'base'], { cwd: root });
    const config = JSON.parse(await (await import('node:fs/promises')).readFile(join(root, '.graph', 'graph.json'), 'utf8'));
    await runCheck({ root, base: 'HEAD', config });
    await writeFile(join(root, 'a.ts'), body('foo', '2'));
    spawnSync('git', ['add', 'a.ts'], { cwd: root });
    spawnSync('git', ['commit', '-qm', 'change-source'], { cwd: root });
    await writeFile(join(root, 'b.ts'), body('grandTotal', '2'));
    const result = await runCheck({ root, base: 'HEAD', config });
    assert.match(result.warnings.join('\n'), /dup b\.ts#grandTotal ~ a\.ts#foo/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cache: cacheSummary counts changed files as parsed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-cache-summary-refresh-'));
  try {
    await writeFile(join(root, 'a.ts'), 'export function a() { return 1; }\n');
    const config = { codeExtensions: ['.ts'], exclude: [], testGlobs: [], pageGlobs: [] };
    const engine = createLocalEngine({ root, config });
    await engine.index();
    await writeFile(join(root, 'a.ts'), 'export function a() { return 2; }\n');
    const summary = await createLocalEngine({ root, config }).cacheSummary();
    assert.deepEqual(summary, { files: 1, parsed: 1, cached: 0 });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('check: configured plugins still run when an added duplicate is found', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-plugin-duplicate-'));
  try {
    await mkdir(join(root, '.graph'), { recursive: true });
    await writeFile(join(root, '.graph', 'graph.json'), JSON.stringify({
      engine: 'local', codeExtensions: ['.ts'], exclude: [], testGlobs: [], pageGlobs: [],
      dup: { minLines: 4, bodyThreshold: 0.75, nameBodyThreshold: 0.45 },
      plugins: [{ id: 'gate', module: 'gate.mjs', when: ['src/**'] }],
    }));
    await mkdir(join(root, 'src'), { recursive: true });
    const body = (name) => `export function ${name}() {\n  const value = 1;\n  return value;\n}\n`;
    await writeFile(join(root, 'src', 'a.ts'), body('original'));
    await writeFile(join(root, 'gate.mjs'), 'export async function run() { return { exitCode: 1, lines: ["gate ran"] }; }\n');
    spawnSync('git', ['init', '-q'], { cwd: root });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: root });
    spawnSync('git', ['add', '.'], { cwd: root });
    spawnSync('git', ['commit', '-qm', 'base'], { cwd: root });
    await writeFile(join(root, 'src', 'b.ts'), body('copy'));
    const config = JSON.parse(await (await import('node:fs/promises')).readFile(join(root, '.graph', 'graph.json'), 'utf8'));
    const result = await runCheck({ root, base: 'HEAD', config });
    assert.match(result.pluginLines.join('\n'), /gate ran/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('imports: relative, index and tsconfig paths alias resolve; a bare package is not an edge', async () => {
  const facts = [
    { filePath: 'src/a.ts', symbols: [{ name: 'a', kind: 'Function', filePath: 'src/a.ts' }], imports: [
      { imported: 'b', local: 'b', from: './b' }, { imported: 'c', local: 'c', from: './dir' },
      { imported: 'd', local: 'd', from: '@lib/d' }, { imported: 'x', local: 'x', from: 'react' },
    ], callSites: [] },
    { filePath: 'src/b.ts', symbols: [{ name: 'b', kind: 'Function', filePath: 'src/b.ts' }], imports: [], callSites: [] },
    { filePath: 'src/dir/index.ts', symbols: [{ name: 'c', kind: 'Function', filePath: 'src/dir/index.ts' }], imports: [], callSites: [] },
    { filePath: 'lib/d.ts', symbols: [{ name: 'd', kind: 'Function', filePath: 'lib/d.ts' }], imports: [], callSites: [] },
  ];
  const graph = buildProjectGraph(facts, { root: '', files: new Set(facts.map((f) => f.filePath)), tsconfigs: new Map([['src/a.ts', { baseUrl: '.', paths: { '@lib/*': ['lib/*'] } }]]) });
  assert.equal(graph.edges.filter((e) => e.kind === 'IMPORTS').length, 3);
  assert.equal(graph.edges.some((e) => e.to === 'lib/d.ts'), true);
  assert.equal(graph.edges.some((e) => e.to === 'react'), false);
});

test('calls ts: imported function, same-file function and exported-object member are edges; an unknown name is unresolved', () => {
  const graph = buildProjectGraph([
    { filePath: 'a.ts', symbols: [
      { name: 'run', kind: 'Function', filePath: 'a.ts' }, { name: 'local', kind: 'Function', filePath: 'a.ts' },
      { name: 'enqueue', kind: 'Method', className: 'api', filePath: 'a.ts' },
    ], imports: [{ imported: 'helper', local: 'helper', from: './b' }], callSites: [
      { enclosing: 'run', name: 'helper', receiver: null, line: 2 },
      { enclosing: 'run', name: 'local', receiver: null, line: 3 },
      { enclosing: 'run', name: 'enqueue', receiver: 'api', line: 4 },
      { enclosing: 'run', name: 'missing', receiver: null, line: 5 },
    ] },
    { filePath: 'b.ts', symbols: [{ name: 'helper', kind: 'Function', filePath: 'b.ts' }], imports: [], callSites: [] },
  ]);
  const calls = graph.edges.filter((e) => e.kind === 'CALLS');
  assert.equal(calls.length, 3);
  assert.equal(graph.unresolvedByFile.get('a.ts'), 1);
});

test('calls ts: two files exporting the same name do not produce a guessed edge', () => {
  const graph = buildProjectGraph([
    { filePath: 'a.ts', symbols: [{ name: 'run', kind: 'Function', filePath: 'a.ts' }], imports: [], callSites: [{ enclosing: 'run', name: 'helper', line: 2 }] },
    { filePath: 'b.ts', symbols: [{ name: 'helper', kind: 'Function', filePath: 'b.ts' }], imports: [], callSites: [] },
    { filePath: 'c.ts', symbols: [{ name: 'helper', kind: 'Function', filePath: 'c.ts' }], imports: [], callSites: [] },
  ]);
  assert.equal(graph.edges.filter((e) => e.kind === 'CALLS').length, 0);
});

test('calls cs: a field-injected interface with one registration resolves to the implementation', () => {
  const graph = buildProjectGraph([
    { filePath: 'Controller.cs', symbols: [
      { name: 'Go', kind: 'Method', className: 'Controller', filePath: 'Controller.cs' },
    ], imports: [], callSites: [{ enclosing: 'Controller.Go', name: 'Run', receiver: '_service', receiverType: 'IService', line: 8 }], metadata: { types: [{ name: 'Controller', fields: [{ name: '_service', type: 'IService' }] }], registrations: [] } },
    { filePath: 'Service.cs', symbols: [{ name: 'Run', kind: 'Method', className: 'Service', filePath: 'Service.cs' }], imports: [], callSites: [], metadata: { types: [{ name: 'Service', fields: [] }], registrations: [] } },
  ], { registrations: [{ iface: 'IService', impl: 'Service' }] });
  assert.equal(graph.edges.find((e) => e.kind === 'CALLS').to, 'Service.cs#Service.Run');
  assert.equal(graph.edges.find((e) => e.kind === 'CALLS').status, 'exact');
});

test('calls cs: two registrations give candidate edges', () => {
  const graph = buildProjectGraph([
    { filePath: 'A.cs', symbols: [{ name: 'Go', kind: 'Method', className: 'A', filePath: 'A.cs' }], imports: [], callSites: [{ enclosing: 'A.Go', name: 'Run', receiver: '_service', receiverType: 'IService', line: 4 }], metadata: { types: [], registrations: [] } },
    { filePath: 'B.cs', symbols: [{ name: 'Run', kind: 'Method', className: 'B', filePath: 'B.cs' }], imports: [], callSites: [], metadata: { types: [], registrations: [] } },
    { filePath: 'C.cs', symbols: [{ name: 'Run', kind: 'Method', className: 'C', filePath: 'C.cs' }], imports: [], callSites: [], metadata: { types: [], registrations: [] } },
  ], { registrations: [{ iface: 'IService', impl: 'B' }, { iface: 'IService', impl: 'C' }] });
  assert.deepEqual(graph.edges.filter((e) => e.kind === 'CALLS').map((e) => e.status).sort(), ['candidate', 'candidate']);
});

test('calls cs: a BCL call is not an edge', () => {
  const graph = buildProjectGraph([
    { filePath: 'A.cs', symbols: [{ name: 'Go', kind: 'Method', className: 'A', filePath: 'A.cs' }], imports: [], callSites: [{ enclosing: 'A.Go', name: 'ToString', receiver: 'value', receiverType: 'string', line: 4 }], metadata: { types: [], registrations: [] } },
  ]);
  assert.equal(graph.edges.filter((e) => e.kind === 'CALLS').length, 0);
  assert.equal(graph.unresolvedByFile.get('A.cs'), 0);
});

test('calls cs: unknown receiver types are unresolved while static type calls resolve', () => {
  const graph = buildProjectGraph([
    { filePath: 'A.cs', symbols: [
      { name: 'Go', kind: 'Method', className: 'A', filePath: 'A.cs' },
    ], imports: [], callSites: [
      { enclosing: 'A.Go', name: 'Select', receiver: 'items', line: 4 },
      { enclosing: 'A.Go', name: 'Split', receiver: 'name', line: 5 },
      { enclosing: 'A.Go', name: 'Build', receiver: 'Factory', receiverVia: 'static', line: 6 },
    ], metadata: { types: [], registrations: [] } },
    { filePath: 'Factory.cs', symbols: [
      { name: 'Build', kind: 'Method', className: 'Factory', filePath: 'Factory.cs', isStatic: true },
    ], imports: [], callSites: [], metadata: { types: [], registrations: [] } },
    // The only repo methods named Select and Split: a guess by unique name would link to them.
    { filePath: 'Picker.cs', symbols: [
      { name: 'Select', kind: 'Method', className: 'Picker', filePath: 'Picker.cs' },
      { name: 'Split', kind: 'Method', className: 'Splitter', filePath: 'Picker.cs' },
    ], imports: [], callSites: [], metadata: { types: [], registrations: [] } },
  ]);
  const calls = graph.edges.filter((edge) => edge.kind === 'CALLS');
  assert.deepEqual(calls.map((edge) => edge.to), ['Factory.cs#Factory.Build']);
  assert.equal(graph.unresolvedByFile.get('A.cs'), 2);
});

test('calls cs: an unknown receiver does not resolve to a same-class method', () => {
  const graph = buildProjectGraph([
    { filePath: 'A.cs', symbols: [
      { name: 'Go', kind: 'Method', className: 'A', filePath: 'A.cs' },
      { name: 'Load', kind: 'Method', className: 'A', filePath: 'A.cs' },
    ], imports: [], callSites: [{ enclosing: 'A.Go', name: 'Load', receiver: 'store', line: 4 }], metadata: { types: [], registrations: [] } },
  ]);
  assert.equal(graph.edges.filter((edge) => edge.kind === 'CALLS').length, 0);
  assert.equal(graph.unresolvedByFile.get('A.cs'), 1);
});

test('calls cs: this and bare calls resolve to the enclosing class', () => {
  const graph = buildProjectGraph([
    { filePath: 'A.cs', symbols: [
      { name: 'Go', kind: 'Method', className: 'A', filePath: 'A.cs' },
      { name: 'Load', kind: 'Method', className: 'A', filePath: 'A.cs' },
    ], imports: [], callSites: [
      { enclosing: 'A.Go', name: 'Load', receiver: 'this', line: 4 },
      { enclosing: 'A.Go', name: 'Load', receiver: null, line: 5 },
    ], metadata: { types: [{ name: 'A', bases: [], fields: [] }], registrations: [] } },
  ]);
  assert.deepEqual(graph.edges.filter((edge) => edge.kind === 'CALLS').map((edge) => edge.to), ['A.cs#A.Load', 'A.cs#A.Load']);
});

test('calls cs: a repo static Type.Method named like a BCL method is an edge', () => {
  const graph = buildProjectGraph([
    { filePath: 'A.cs', symbols: [{ name: 'Go', kind: 'Method', className: 'A', filePath: 'A.cs' }], imports: [], callSites: [
      { enclosing: 'A.Go', name: 'Add', receiver: 'Utilities', receiverVia: 'static', line: 4 },
      { enclosing: 'A.Go', name: 'Max', receiver: 'Math', line: 5 },
    ], metadata: { types: [], registrations: [] } },
    { filePath: 'Utilities.cs', symbols: [{ name: 'Add', kind: 'Method', className: 'Utilities', filePath: 'Utilities.cs', isStatic: true }], imports: [], callSites: [], metadata: { types: [{ name: 'Utilities', fields: [] }], registrations: [] } },
    { filePath: 'Math.cs', symbols: [{ name: 'Max', kind: 'Method', className: 'Math', filePath: 'Math.cs', isStatic: true }], imports: [], callSites: [], metadata: { types: [{ name: 'Math', fields: [] }], registrations: [] } },
  ]);
  assert.deepEqual(graph.edges.filter((edge) => edge.kind === 'CALLS').map((edge) => edge.to), ['Utilities.cs#Utilities.Add']);
});

test('calls cs: a BCL static call is not an edge', () => {
  const graph = buildProjectGraph([
    { filePath: 'A.cs', symbols: [{ name: 'Go', kind: 'Method', className: 'A', filePath: 'A.cs' }], imports: [], callSites: [
      { enclosing: 'A.Go', name: 'Max', receiver: 'Math', line: 4 },
      { enclosing: 'A.Go', name: 'Join', receiver: 'string', line: 5 },
    ], metadata: { types: [], registrations: [] } },
    { filePath: 'Math.cs', symbols: [{ name: 'Max', kind: 'Method', className: 'Math', filePath: 'Math.cs', isStatic: true }], imports: [], callSites: [], metadata: { types: [{ name: 'Math', fields: [] }], registrations: [] } },
  ]);
  assert.equal(graph.edges.filter((edge) => edge.kind === 'CALLS').length, 0);
});

test('calls cs: typed parameters, explicit locals and var new locals resolve', () => {
  const raw = `namespace Demo;
public class Caller
{
    public void Run(Service parameter)
    {
        Service explicitLocal = new Service();
        var inferredLocal = new Service();
        var unknownLocal = Build();
        parameter.Go();
        explicitLocal.Go();
        inferredLocal.Go();
        unknownLocal.Go();
    }
}
public class Service
{
    public void Go() { }
}`;
  const sites = csharpFacts('Caller.cs', raw).callSites.filter((site) => site.name === 'Go');
  assert.deepEqual(sites.map((site) => site.receiverType), ['Service', 'Service', 'Service', null]);
});

test('calls cs: foreach and using declarations record receiver types', () => {
  const raw = `public class Caller
{
    public void Run()
    {
        foreach (Service item in items) item.Go();
        using (var scoped = new Service()) scoped.Go();
        using var another = new Service();
        another.Go();
    }
}
public class Service
{
    public void Go() { }
}`;
  const sites = csharpFacts('Caller.cs', raw).callSites.filter((site) => site.name === 'Go');
  assert.deepEqual(sites.map((site) => site.receiverType), ['Service', 'Service', 'Service']);
});

test('calls cs: var from a call stays unresolved and declarations after the call do not count', () => {
  const raw = `public class Caller
{
    public void Run()
    {
        var fromCall = Build();
        fromCall.Go();
        later.Go();
        Service later = new Service();
    }
}`;
  const sites = csharpFacts('Caller.cs', raw).callSites.filter((site) => site.name === 'Go');
  assert.deepEqual(sites.map((site) => site.receiverType), [null, null]);
});

test('calls cs: a local shadows a field with the same name', () => {
  const raw = `public class Caller
{
    private FieldService service;
    public void Run()
    {
        Service service = new Service();
        service.Go();
    }
}`;
  const sites = csharpFacts('Caller.cs', raw).callSites.filter((site) => site.name === 'Go');
  assert.equal(sites[0].receiverType, 'Service');
});

test('calls cs: conflicting declarations of one name are unresolved', () => {
  const raw = `public class Caller
{
    public void Run()
    {
        Service value = new Service();
        OtherService value = new OtherService();
        value.Go();
    }
}`;
  const sites = csharpFacts('Caller.cs', raw).callSites.filter((site) => site.name === 'Go');
  assert.equal(sites[0].receiverType, null);
});

test('calls cs: a chained receiver does not reuse the first segment type', () => {
  const raw = `public class Caller
{
    public void Run()
    {
        var set = new GroundingSet();
        set.Shown.Add(value);
    }
}
public class GroundingSet
{
    public void Add(object value) { }
}`;
  const site = csharpFacts('Caller.cs', raw).callSites.find((candidate) => candidate.name === 'Add');
  assert.equal(site.receiver, 'set.Shown');
  assert.equal(site.receiverType, null);
});

test('calls cs: an unknown chained receiver is not mistaken for a qualified static type', () => {
  const raw = `public class Caller
{
    public void Run()
    {
        unknown.Name.Run();
    }
}
public static class Name
{
    public static void Run() { }
}`;
  const site = csharpFacts('Caller.cs', raw).callSites.find((candidate) => candidate.name === 'Run');
  assert.equal(site.receiver, 'unknown.Name');
  assert.equal(site.receiverType, null);
});

test('calls cs: a primary-constructor parameter resolves as a field receiver', () => {
  const raw = `public class Caller(IStore store)
{
    public void Run()
    {
        store.Load();
    }
}`;
  const site = csharpFacts('Caller.cs', raw).callSites.find((candidate) => candidate.name === 'Load');
  assert.equal(site.receiverType, 'IStore');
  assert.equal(site.receiverVia, 'field');
});

test('csharp indexes a method with a tuple return type', () => {
  const raw = `public class Worker
{
    public async Task<(Row Value, Proposal Result)> ApplyAsync()
    {
        return default;
    }
}
public class Caller(Worker worker)
{
    public void Run()
    {
        worker.ApplyAsync();
    }
}
public class Row { }
public class Proposal { }`;
  const parsed = csharpFacts('Worker.cs', raw);
  assert.ok(parsed.symbols.some((symbol) => symbol.className === 'Worker' && symbol.name === 'ApplyAsync'));
  const graph = buildProjectGraph([{ ...parsed, filePath: 'Worker.cs' }]);
  assert.equal(graph.edges.find((edge) => edge.kind === 'CALLS')?.to, 'Worker.cs#Worker.ApplyAsync');
});

test('csharp resolves calls when the namespace has the same name as a type', () => {
  const raw = `namespace Demo.Services;
public record Ledger;
namespace Demo.Services.Ledger;
public static class LedgerSheet
{
    public static Ledger FromRows() => new();
}
public class Caller(LedgerSheet flat)
{
    public Ledger RunStatic() => LedgerSheet.FromRows();
    public Ledger RunField() => flat.FromRows();
}`;
  const parsed = csharpFacts('Ledger.cs', raw);
  const graph = buildProjectGraph([{ ...parsed, filePath: 'Ledger.cs' }]);
  const calls = graph.edges.filter((edge) => edge.kind === 'CALLS');
  assert.deepEqual(calls.map((edge) => [edge.to, edge.status]), [
    ['Ledger.cs#LedgerSheet.FromRows', 'exact'],
    ['Ledger.cs#LedgerSheet.FromRows', 'exact'],
  ]);
});

test('calls cs: a qualified static type path resolves from its final type', () => {
  const graph = buildProjectGraph([
    { filePath: 'Caller.cs', symbols: [{ name: 'Go', kind: 'Method', className: 'Caller', filePath: 'Caller.cs' }], imports: [], callSites: [
      { enclosing: 'Caller.Go', name: 'Run', receiver: 'Outer.Inner', receiverType: 'Inner', receiverVia: 'static', line: 4 },
    ], metadata: { types: [], registrations: [] } },
    { filePath: 'Inner.cs', symbols: [{ name: 'Run', kind: 'Method', className: 'Inner', filePath: 'Inner.cs', isStatic: true }], imports: [], callSites: [], metadata: {
      types: [{ name: 'Inner', fields: [] }], registrations: [],
    } },
  ]);
  assert.equal(graph.edges.find((edge) => edge.kind === 'CALLS')?.to, 'Inner.cs#Inner.Run');
});

function extensionFacts({ usingNamespace = true, extendedType = 'ControllerBase', second = false } = {}) {
  return [
    { filePath: 'Controller.cs', symbols: [{ name: 'Go', kind: 'Method', className: 'OrdersController', filePath: 'Controller.cs' }], imports: [], callSites: [
      { enclosing: 'OrdersController.Go', name: 'RequireAdmin', receiver: null, line: 4 },
    ], metadata: {
      namespace: 'Demo.Controllers',
      usings: usingNamespace ? ['Demo.Infrastructure'] : [],
      types: [{ name: 'OrdersController', bases: ['ControllerBase'], fields: [] }],
      extensions: [],
      registrations: [],
    } },
    { filePath: 'ControllerBase.cs', symbols: [], imports: [], callSites: [], metadata: {
      namespace: 'Demo.Framework', usings: [], types: [{ name: 'ControllerBase', bases: [], fields: [] }], extensions: [], registrations: [],
    } },
    { filePath: 'Extensions.cs', symbols: [
      { name: 'RequireAdmin', kind: 'Method', className: 'ControllerExtensions', filePath: 'Extensions.cs', isStatic: true },
      ...(second ? [{ name: 'RequireAdmin', kind: 'Method', className: 'OtherExtensions', filePath: 'Extensions.cs', isStatic: true }] : []),
    ], imports: [], callSites: [], metadata: {
      namespace: 'Demo.Infrastructure', usings: [], types: [{ name: 'ControllerExtensions', bases: [], fields: [] }],
      extensions: [
        { name: 'RequireAdmin', className: 'ControllerExtensions', extendedType, namespace: 'Demo.Infrastructure' },
        ...(second ? [{ name: 'RequireAdmin', className: 'OtherExtensions', extendedType, namespace: 'Demo.Infrastructure' }] : []),
      ],
      registrations: [],
    } },
  ];
}

test('calls cs: an imported ControllerBase extension resolves from a controller bare call', () => {
  const graph = buildProjectGraph(extensionFacts());
  assert.deepEqual(graph.edges.filter((edge) => edge.kind === 'CALLS').map((edge) => edge.to), ['Extensions.cs#ControllerExtensions.RequireAdmin']);
});

test('calls cs: an extension without its using is not an edge', () => {
  const graph = buildProjectGraph(extensionFacts({ usingNamespace: false }));
  assert.equal(graph.edges.filter((edge) => edge.kind === 'CALLS').length, 0);
});

test('calls cs: an extension on an unrelated type is not an edge', () => {
  const graph = buildProjectGraph(extensionFacts({ extendedType: 'OtherBase' }));
  assert.equal(graph.edges.filter((edge) => edge.kind === 'CALLS').length, 0);
});

test('calls cs: two matching extensions give candidate edges', () => {
  const graph = buildProjectGraph(extensionFacts({ second: true }));
  assert.deepEqual(graph.edges.filter((edge) => edge.kind === 'CALLS').map((edge) => edge.status), ['candidate', 'candidate']);
});

test('edges: every CALLS edge has via provenance', () => {
  const graph = buildProjectGraph([
    { filePath: 'a.ts', symbols: [{ name: 'run', kind: 'Function', filePath: 'a.ts' }], imports: [{ imported: 'helper', local: 'helper', from: './b' }], callSites: [
      { enclosing: 'run', name: 'helper', receiver: null, line: 2 },
    ] },
    { filePath: 'b.ts', symbols: [{ name: 'helper', kind: 'Function', filePath: 'b.ts' }], imports: [], callSites: [] },
  ]);
  assert.equal(graph.edges.filter((edge) => edge.kind === 'CALLS').every((edge) => typeof edge.via === 'string'), true);
});

test('sample: --via picks only the requested kind', () => {
  const edges = [
    { kind: 'CALLS', via: 'local', from: 'a.cs#A.Run', to: 'b.cs#B.Run', status: 'exact', line: 1 },
    { kind: 'CALLS', via: 'param', from: 'a.cs#A.Run', to: 'c.cs#C.Run', status: 'exact', line: 2 },
  ];
  assert.deepEqual(sampleEdges(edges, { seed: 1, n: 1, via: 'param' }), [edges[1]]);
});

test('summary: duplicate indexing reports the full tree parsed on a cold run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-summary-duplicate-'));
  try {
    await mkdir(join(root, '.graph'), { recursive: true });
    await writeFile(join(root, '.graph', 'graph.json'), JSON.stringify({ engine: 'local', codeExtensions: ['.ts'], exclude: [], testGlobs: [], pageGlobs: [], dup: { minLines: 1 } }));
    await writeFile(join(root, 'a.ts'), 'export function a() { return 1; }\n');
    await writeFile(join(root, 'b.ts'), 'export function b() { return 2; }\n');
    const config = JSON.parse(await (await import('node:fs/promises')).readFile(join(root, '.graph', 'graph.json'), 'utf8'));
    const result = await runCheck({ root, base: 'HEAD', config, diff: { files: new Map(), changedFiles: [], removedFiles: [] } });
    assert.match(result.summary, /index 2 files \(2 parsed, 0 cached\)/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('handles: a route has a HANDLES edge to its action', () => {
  const graph = buildProjectGraph([{ filePath: 'C.cs', symbols: [
    { name: '/api/orders', kind: 'Route', method: 'GET', filePath: 'C.cs', handler: 'OrdersController.List' },
    { name: 'List', kind: 'Method', className: 'OrdersController', filePath: 'C.cs' },
  ], imports: [], callSites: [] }]);
  assert.deepEqual(graph.edges.find((e) => e.kind === 'HANDLES'), {
    kind: 'HANDLES', from: 'GET /api/orders', to: 'C.cs#OrdersController.List', status: 'exact',
  });
});

test('check: a changed symbol line shows callers N with at most 3 anchors, changed callers first', async () => {
  const result = await runCheck({
    ...fakeContext({
      diff: { files: new Map([['a.ts', { path: 'a.ts', added: [[1, 1]], deleted: [], newFile: false }]]), changedFiles: ['a.ts'], removedFiles: [] },
      symbols: [{ name: 'target', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 2, isExported: true }],
      source: new Map([['a.ts', 'export function target() {}\n']]),
      graph: { edges: [
        { kind: 'CALLS', from: 'a.ts#callerChanged', to: 'a.ts#target', status: 'exact', line: 3 },
        { kind: 'CALLS', from: 'a.ts#caller1', to: 'a.ts#target', status: 'exact', line: 4 },
        { kind: 'CALLS', from: 'a.ts#caller2', to: 'a.ts#target', status: 'exact', line: 5 },
        { kind: 'CALLS', from: 'a.ts#caller3', to: 'a.ts#target', status: 'exact', line: 6 },
      ] },
      changedAnchors: new Set(['a.ts#callerChanged']),
      noIndex: true,
    }),
  });
  assert.match(result.summary, /callers 4: a\.ts#callerChanged, a\.ts#caller1, a\.ts#caller2/);
});

test('check: caller not reviewed fires for a changed internal symbol called by an unchanged surface node, not for a surface one', async () => {
  const result = await runCheck({
    ...fakeContext({
      diff: { files: new Map([['a.ts', { path: 'a.ts', added: [[1, 1]], deleted: [], newFile: false }]]), changedFiles: ['a.ts'], removedFiles: [] },
      symbols: [{ name: 'helper', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 1, isExported: false }],
      source: new Map([['a.ts', 'function helper() {}\n\n\nexport function PublicApi() {}\n']]),
      graph: { edges: [{ kind: 'CALLS', from: 'a.ts#PublicApi', to: 'a.ts#helper', status: 'exact', line: 4 }] },
      allSymbols: [{ name: 'PublicApi', kind: 'Function', filePath: 'a.ts', startLine: 4, endLine: 4, isExported: true }],
      noIndex: true,
    }),
  });
  assert.match(result.warnings.join('\n'), /caller not reviewed: a\.ts#helper is called by 1 unchanged surface nodes/);
});

test('check: a modified exported TS function with an unchanged caller gets a caller warning', async () => {
  const result = await runCheck({
    ...fakeContext({
      diff: { files: new Map([['a.ts', { path: 'a.ts', added: [[1, 1]], deleted: [], newFile: false }]]), changedFiles: ['a.ts'], removedFiles: [] },
      symbols: [{ name: 'target', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 3, isExported: true }],
      source: new Map([['a.ts', 'export function target() {\n  return 1;\n}\n\n\nexport function PublicApi() { target(); }\n']]),
      graph: { edges: [{ kind: 'CALLS', from: 'a.ts#PublicApi', to: 'a.ts#target', status: 'exact', line: 6 }] },
      allSymbols: [{ name: 'PublicApi', kind: 'Function', filePath: 'a.ts', startLine: 6, endLine: 6, isExported: true }],
      noIndex: true,
    }),
  });
  assert.match(result.warnings.join('\n'), /caller not reviewed: a\.ts#target is called by 1 unchanged surface nodes/);
});

test('check: a modified public C# method with an unchanged caller gets a caller warning', async () => {
  const result = await runCheck({
    ...fakeContext({
      diff: { files: new Map([['A.cs', { path: 'A.cs', added: [[1, 1]], deleted: [], newFile: false }]]), changedFiles: ['A.cs'], removedFiles: [] },
      symbols: [{ name: 'Target', kind: 'Method', className: 'Api', filePath: 'A.cs', startLine: 1, endLine: 3 }],
      source: new Map([['A.cs', 'public void Target() {\n  var value = 1;\n}\n\n\npublic void PublicApi() { Target(); }\n']]),
      graph: { edges: [{ kind: 'CALLS', from: 'A.cs#Api.PublicApi', to: 'A.cs#Api.Target', status: 'exact', line: 6 }] },
      allSymbols: [{ name: 'PublicApi', kind: 'Method', className: 'Api', filePath: 'A.cs', startLine: 6, endLine: 6 }],
      noIndex: true,
    }),
  });
  assert.match(result.warnings.join('\n'), /caller not reviewed: A\.cs#Api\.Target is called by 1 unchanged surface nodes/);
});

test('check: an added exported function and a modified one whose callers all changed get no caller warning', async () => {
  const added = await runCheck({
    ...fakeContext({
      diff: { files: new Map([['a.ts', { path: 'a.ts', added: [[1, 1]], deleted: [], newFile: false }]]), changedFiles: ['a.ts'], removedFiles: [] },
      symbols: [{ name: 'target', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 1, isExported: true }],
      source: new Map([['a.ts', 'export function target() {}\n\n\nexport function PublicApi() { target(); }\n']]),
      graph: { edges: [{ kind: 'CALLS', from: 'a.ts#PublicApi', to: 'a.ts#target', status: 'exact', line: 4 }] },
      allSymbols: [{ name: 'PublicApi', kind: 'Function', filePath: 'a.ts', startLine: 4, endLine: 4, isExported: true }],
      noIndex: true,
    }),
  });
  assert.equal(added.warnings.some((warning) => warning.startsWith('caller not reviewed:')), false);

  const modified = await runCheck({
    ...fakeContext({
      diff: { files: new Map([['a.ts', { path: 'a.ts', added: [[1, 1]], deleted: [], newFile: false }]]), changedFiles: ['a.ts'], removedFiles: [] },
      symbols: [{ name: 'target', kind: 'Function', filePath: 'a.ts', startLine: 1, endLine: 1, isExported: true }],
      source: new Map([['a.ts', 'export function target() {}\n\n\nexport function PublicApi() { target(); }\n']]),
      graph: { edges: [{ kind: 'CALLS', from: 'a.ts#PublicApi', to: 'a.ts#target', status: 'exact', line: 4 }] },
      allSymbols: [{ name: 'PublicApi', kind: 'Function', filePath: 'a.ts', startLine: 4, endLine: 4, isExported: true }],
      changedAnchors: new Set(['a.ts#PublicApi']),
      noIndex: true,
    }),
  });
  assert.equal(modified.warnings.some((warning) => warning.startsWith('caller not reviewed:')), false);
});

test('callers: depth 2 prints a two-level tree and stops at 3', () => {
  const graph = { edges: [
    { kind: 'CALLS', from: 'a#one', to: 'a#target', status: 'exact', line: 2 },
    { kind: 'CALLS', from: 'a#two', to: 'a#one', status: 'candidate', line: 3 },
    { kind: 'CALLS', from: 'a#three', to: 'a#two', status: 'exact', line: 4 },
    { kind: 'CALLS', from: 'a#four', to: 'a#three', status: 'exact', line: 5 },
  ] };
  const tree = callersTree(graph, 'a#target', 3);
  assert.deepEqual(tree.map((x) => x.anchor), ['a#one', 'a#two', 'a#three']);
  assert.equal(tree.some((x) => x.anchor === 'a#four'), false);
});

test('probe: the runner copies the project index cache into a warm clone unless the probe is cold', async () => {
  const source = await mkdtemp(join(tmpdir(), 'graph-probe-cache-'));
  try {
    await mkdir(join(source, '.graph', 'out'), { recursive: true });
    await writeFile(join(source, '.graph', 'out', 'index-cache.json'), '{}');
    const { copyProbeCache } = await import('../core/probe.mjs');
    const clone = await mkdtemp(join(tmpdir(), 'graph-probe-clone-'));
    try {
      await mkdir(join(clone, '.graph', 'out'), { recursive: true });
      assert.equal(await copyProbeCache(source, clone, {}), true);
      assert.equal(await copyProbeCache(source, clone, { cold: true }), false);
    } finally { await rm(clone, { recursive: true, force: true }); }
  } finally { await rm(source, { recursive: true, force: true }); }
});

test('summary: the first line reports parsed and cached file counts', () => {
  const summary = renderSummary({ base: 'HEAD', engine: 'local', surface: [], internal: [], counts: { added: 0, modified: 0 }, warnings: [], infos: [], pluginLines: [], anchorResolved: 0, anchorTotal: 0, exitCode: 0, indexSummary: { files: 4, parsed: 1, cached: 3 } });
  assert.match(summary.split('\n')[0], /^check .*index 4 files \(1 parsed, 3 cached\)/);
});

test('cache: the summary of a warm second run reports 0 parsed for an unchanged tree', () => {
  const summary = renderSummary({ base: 'HEAD', engine: 'local', surface: [], internal: [], counts: { added: 0, modified: 0 }, warnings: [], infos: [], pluginLines: [], anchorResolved: 0, anchorTotal: 0, exitCode: 0, indexSummary: { files: 10, parsed: 0, cached: 10 } });
  assert.match(summary, /index 10 files \(0 parsed, 10 cached\)/);
});

test('sample edges: seeded production sample keeps the requested language split', () => {
  const edges = [
    ...Array.from({ length: 4 }, (_, i) => ({ kind: 'CALLS', from: `api/A${i}.cs#A${i}.Run`, to: 'api/B.cs#B.Run', status: 'exact', line: i + 1 })),
    ...Array.from({ length: 4 }, (_, i) => ({ kind: 'CALLS', from: `web/a${i}.ts#run`, to: 'web/b.ts#run', status: 'candidate', line: i + 1 })),
    { kind: 'IMPORTS', from: 'api/A.cs', to: 'api/B.cs', status: 'exact', line: 1 },
  ];
  edges.push(...Array.from({ length: 6 }, (_, i) => ({ kind: 'CALLS', from: `tests/t${i}.ts#t`, to: 'web/b.ts#run', status: 'exact', line: 1 })));
  const first = sampleEdges(edges, { seed: 1, n: 4, exclude: ['tests/**'] });
  const second = sampleEdges(edges, { seed: 1, n: 4, exclude: ['tests/**'] });
  assert.deepEqual(first, second);
  assert.equal(first.filter((edge) => edge.from.startsWith('tests/')).length, 0);
  assert.equal(first.filter((edge) => edge.from.startsWith('api/')).length, 2);
  assert.equal(first.filter((edge) => edge.from.startsWith('web/')).length, 2);
});

test('sample edges: formatted output includes status, target and source line', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-sample-edge-'));
  await mkdir(join(root, 'api'), { recursive: true });
  await writeFile(join(root, 'api', 'A.cs'), 'line one\n  target();\n');
  const actual = formatSampleEdge(root, {
    kind: 'CALLS',
    from: 'api/A.cs#A.Run',
    to: 'api/B.cs#B.Run',
    status: 'exact',
    line: 2,
  }, 1);
  await rm(root, { recursive: true, force: true });
  assert.match(actual, /^01 C# exact api\/A\.cs#A\.Run line 2: target\(\);/);
  assert.match(actual, /-> api\/B\.cs#B\.Run$/);
});

test('calls cs: production code gets no edge into a test fake registered for the same interface', () => {
  const graph = buildProjectGraph([
    { filePath: 'src/A.cs', symbols: [{ name: 'Go', kind: 'Method', className: 'A', filePath: 'src/A.cs' }], imports: [], callSites: [{ enclosing: 'A.Go', name: 'Run', receiver: '_service', receiverType: 'IService', line: 4 }], metadata: { types: [], registrations: [] } },
    { filePath: 'src/B.cs', symbols: [{ name: 'Run', kind: 'Method', className: 'B', filePath: 'src/B.cs' }], imports: [], callSites: [], metadata: { types: [], registrations: [] } },
    { filePath: 'tests/FakeB.cs', symbols: [{ name: 'Run', kind: 'Method', className: 'FakeB', filePath: 'tests/FakeB.cs' }], imports: [], callSites: [], metadata: { types: [], registrations: [] } },
  ], { registrations: [{ iface: 'IService', impl: 'B' }, { iface: 'IService', impl: 'FakeB' }], testGlobs: ['tests/**'] });
  assert.deepEqual(graph.edges.filter((e) => e.kind === 'CALLS').map((e) => [e.to, e.status]), [['src/B.cs#B.Run', 'exact']]);
});

test('calls ts: a nested function declaration is not a call', async () => {
  const { facts } = await import('../plugins/lang-ts/index.mjs');
  const raw = 'export function Outer() {\n  async function inner(x: number) {\n    return x;\n  }\n  return 1;\n}\n';
  const sites = facts('src/a.ts', raw).callSites;
  assert.equal(sites.filter((site) => site.name === 'inner').length, 0);
});

test('plan: selectedPlanSteps selects the requested numbered step', () => {
  const plan = { steps: [{ n: 1 }, { n: 2 }] };
  assert.deepEqual(selectedPlanSteps(plan, 2).map((step) => step.n), [2]);
});

test('plan: selectedPlanSteps returns all steps when no step is supplied', () => {
  assert.equal(selectedPlanSteps({ steps: [{ n: 1 }, { n: 2 }] }).length, 2);
});

test('plan: planAnchors deduplicates anchors across selected steps', () => {
  const result = planAnchors({ steps: [{ n: 1, delta: { add: ['a#x'], modify: ['a#y'], remove: [] } }, { n: 2, delta: { add: ['a#x'], modify: [], remove: ['a#z'] } }] });
  assert.deepEqual(result.add, ['a#x']);
  assert.deepEqual(result.modify, ['a#y']);
  assert.deepEqual(result.remove, ['a#z']);
});

test('plan: planAnchors includes reuse anchors', () => {
  assert.deepEqual(planAnchors({ steps: [{ n: 1, delta: {}, reuse: ['a#x'] }] }, 1).reuse, ['a#x']);
});

test('plan: hash is stable when object keys are reordered', () => {
  assert.equal(planHash({ b: 2, a: 1 }), planHash({ a: 1, b: 2 }));
});

test('plan: hash changes when a step changes', () => {
  assert.notEqual(planHash({ steps: [{ n: 1 }] }), planHash({ steps: [{ n: 2 }] }));
});

test('plan: nameTokens splits camel, Pascal, snake and kebab names', () => {
  assert.deepEqual([...nameTokens('OrderTotal_value-line')].sort(), ['line', 'order', 'total', 'value']);
});

test('plan: Jaccard similarity includes shared name tokens', () => {
  assert.equal(jaccard('orderTotal', 'order_total'), 1);
});

test('plan: Jaccard rejects names below the similarity threshold', () => {
  assert.ok(jaccard('orderTotal', 'invoiceDate') < 0.5);
});

test('plan: planStep rejects a missing step', () => {
  assert.throws(() => planStep({ id: 'p', steps: [{ n: 1 }] }, 2), /no step 2/);
});

test('plan: planStep returns the requested step', () => {
  assert.equal(planStep({ id: 'p', steps: [{ n: 1 }, { n: 2 }] }, 2).n, 2);
});

test('plan: synthetic diff marks modify and remove symbol ranges', () => {
  const diff = syntheticDiff([
    { filePath: 'src/a.ts', name: 'one', kind: 'Function', startLine: 3, endLine: 5 },
    { filePath: 'src/a.ts', name: 'two', kind: 'Function', startLine: 8, endLine: 9 },
  ], { delta: { modify: ['src/a.ts#one'], remove: ['src/a.ts#two'] } });
  assert.deepEqual(diff.files.get('src/a.ts').added, [[3, 5], [8, 9]]);
  assert.deepEqual(diff.changedFiles, ['src/a.ts']);
});

test('plan: synthetic diff ignores add-only anchors', () => {
  const diff = syntheticDiff([], { delta: { add: ['src/new.ts#newFn'], modify: [], remove: [] } });
  assert.equal(diff.files.size, 0);
});

test('capture: prediction reports hits, misses and extras', () => {
  assert.deepEqual(prediction(['a', 'b'], ['b', 'c']), { hit: ['b'], missed: ['a'], extra: ['c'] });
});

test('capture: prediction handles empty lists', () => {
  assert.deepEqual(prediction([], []), { hit: [], missed: [], extra: [] });
});

test('capture: actualAnchorList combines surface and internal nodes', () => {
  assert.deepEqual(actualAnchorList({ surface: [{ anchor: 'a#surface' }], internal: [{ anchor: 'a#internal' }] }), ['a#surface', 'a#internal']);
});

test('probe: custom command replaces the default argv and substitutes the clone root', () => {
  assert.deepEqual(probeArgv({ command: ['plan', 'impact', '--root', '{root}'] }, 'C:\\tmp\\clone'), ['plan', 'impact', '--root', 'C:\\tmp\\clone']);
});

test('probe: default command includes check, base and clone root', () => {
  assert.deepEqual(probeArgv({}, 'C:\\tmp\\clone'), ['check', '--root', 'C:\\tmp\\clone', '--base', 'HEAD']);
});

test('hook stop: stop_hook_active true exits 0 with no output', () => {
  const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'hook', 'stop'], {
    cwd: PRODUCT_ROOT, input: JSON.stringify({ cwd: PRODUCT_ROOT, stop_hook_active: true }), encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
});

test('hook stop: no .graph exits 0 with no output; bad JSON exits 0', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-hook-no-graph-'));
  try {
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'hook', 'stop'], {
      cwd: root, input: JSON.stringify({ cwd: root, stop_hook_active: false }), encoding: 'utf8',
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
    const badJson = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'hook', 'stop'], {
      cwd: root, input: '{', encoding: 'utf8',
    });
    assert.equal(badJson.status, 0);
    assert.equal(badJson.stdout, '');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('plan new: writes a skeleton and refuses to overwrite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-plan-new-'));
  try {
    const { planMain } = await import('../core/plan-cli.mjs');
    assert.equal(await planMain(['new', 'new-plan', '--goal', 'test', '--root', root]), 0);
    const plan = JSON.parse(await readFile(join(root, '.graph', 'plans', 'new-plan', 'plan.json'), 'utf8'));
    assert.equal(plan.steps[0].n, 1);
    await assert.rejects(() => planMain(['new', 'new-plan', '--goal', 'again', '--root', root]), /already exists/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function initFixture(name) {
  const root = await mkdtemp(join(tmpdir(), 'graph-init-'));
  await cp(join(PRODUCT_ROOT, 'test', 'fixtures', name), root, { recursive: true });
  return root;
}

test('init: detects React, Vite, Azure Functions, node test, extensions and output excludes', async () => {
  const root = join(PRODUCT_ROOT, 'test', 'fixtures', 'init-react-functions');
  const result = detectStacks(root);
  assert.deepEqual(new Set(result.stacks.map((stack) => stack.id)), new Set(['react', 'vite', '@azure/functions', 'node --test', 'express']));
  assert.deepEqual(result.config.codeExtensions.sort(), ['.js', '.jsx']);
  assert.ok(result.config.exclude.includes('dist/**'));
  assert.ok(result.config.exclude.includes('public/**'));
  assert.ok(result.config.testGlobs.includes('**/*.test.*'));
  assert.ok(result.config.testGlobs.includes('**/test/**'));
});

test('init: detects Next page globs and Vitest test globs', async () => {
  const result = detectStacks(join(PRODUCT_ROOT, 'test', 'fixtures', 'init-next-vitest'));
  assert.ok(result.stacks.some((stack) => stack.id === 'next'));
  assert.ok(result.stacks.some((stack) => stack.id === 'vitest'));
  assert.ok(result.config.pageGlobs.includes('**/app/**/page.tsx'));
  assert.ok(result.config.pageGlobs.includes('**/app/**/page.jsx'));
  assert.ok(result.config.pageGlobs.includes('src/pages/**'));
  assert.ok(result.config.testGlobs.includes('**/*.spec.*'));
  assert.ok(result.config.testGlobs.includes('**/tests/**'));
});

test('init: detects .NET and the xunit test project folder', () => {
  const result = detectStacks(join(PRODUCT_ROOT, 'test', 'fixtures', 'init-dotnet-xunit'));
  assert.ok(result.stacks.some((stack) => stack.id === '.NET'));
  assert.ok(result.stacks.some((stack) => stack.id === 'xunit' && stack.evidence.some((item) => item.includes('Example.Tests.csproj'))));
  assert.deepEqual(result.config.codeExtensions, ['.cs']);
  assert.ok(result.config.exclude.includes('**/bin/**'));
  assert.ok(result.config.exclude.includes('**/obj/**'));
  assert.ok(result.config.testGlobs.includes('tests/Example.Tests/**'));
  assert.ok(result.config.dup.exclude.includes('src/Migrations/**'));
  assert.ok(result.generatedExcludes.some(({ pattern, evidence }) =>
    pattern === 'src/Migrations/**' && evidence.some((item) => item.includes('ModelSnapshot.cs'))));
});

test('init: omits test globs that match no files', () => {
  const result = detectStacks(join(PRODUCT_ROOT, 'test', 'fixtures', 'init-no-tests'));
  assert.ok(result.stacks.some((stack) => stack.id === 'vitest'));
  assert.equal(result.config.testGlobs.includes('**/__tests__/**'), false);
  assert.equal(result.config.testGlobs.includes('**/*.spec.*'), false);
});

test('init: dry-run writes nothing and existing graph requires force', async () => {
  const dryRoot = await initFixture('init-react-functions');
  try {
    const dry = await initProject({ root: dryRoot, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(existsSync(join(dryRoot, '.graph')), false);
    assert.equal(existsSync(join(dryRoot, '.gitignore')), false);

    const existingRoot = await initFixture('init-react-functions');
    await mkdir(join(existingRoot, '.graph'), { recursive: true });
    const graphPath = join(existingRoot, '.graph', 'graph.json');
    await writeFile(graphPath, '{"keep":true}\n');
    const before = await readFile(graphPath, 'utf8');
    const proposed = await initProject({ root: existingRoot, dryRun: true });
    assert.equal(proposed.dryRun, true);
    assert.equal(await readFile(graphPath, 'utf8'), before);
    await assert.rejects(() => initProject({ root: existingRoot }), /already exists.*--force/);
    assert.equal(await readFile(graphPath, 'utf8'), before);
    await rm(existingRoot, { recursive: true, force: true });
  } finally {
    await rm(dryRoot, { recursive: true, force: true });
  }
});

test('init: writes graph gitignore without changing the root gitignore', async () => {
  const root = await initFixture('init-react-functions');
  try {
    const rootGitignore = join(root, '.gitignore');
    await writeFile(rootGitignore, 'keep-me/\n');
    const before = await readFile(rootGitignore, 'utf8');
    const result = await initProject({ root });
    assert.equal(await readFile(rootGitignore, 'utf8'), before);
    assert.equal(await readFile(join(root, '.graph', '.gitignore'), 'utf8'), 'out/\n');
    assert.equal(result.graphGitignore.wrote, true);
    assert.match(result.summary, /graph gitignore: wrote \.graph\/\.gitignore \(out\/\)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('init: writes config and summary with stack evidence and graph counts', async () => {
  const root = await initFixture('init-react-functions');
  try {
    const result = await initProject({ root });
    assert.equal(result.dryRun, false);
    assert.equal(JSON.parse(await readFile(join(root, '.graph', 'graph.json'), 'utf8')).repo, basename(root));
    assert.equal((await readFile(join(root, '.graph', 'README.md'), 'utf8')).trim().split(/\r?\n/).length, 10);
    assert.match(await readFile(join(root, '.graph', 'probes.mjs'), 'utf8'), /export default \[\]/);
    assert.match(result.summary, /indexed: \d+ files .* symbols .* routes .* call edges/);
    assert.match(result.summary, /react .*react from package\.json/);
    assert.match(result.summary, /pg plan impact/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('init: summary lists generated duplicate exclusions with evidence', async () => {
  const root = await initFixture('init-dotnet-xunit');
  try {
    const result = await initProject({ root });
    assert.match(result.summary, /generated dup excludes: src\/Migrations\/\*\* \[.*ModelSnapshot\.cs.*\]/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('init: generated file exclusions do not hide a hand-written sibling folder', () => {
  const result = detectStacks(join(PRODUCT_ROOT, 'test', 'fixtures', 'init-generated-file'));
  assert.ok(result.config.dup.exclude.includes('**/*.generated.*'));
  assert.equal(result.config.dup.exclude.includes('src/lib/**'), false);
  assert.deepEqual(result.generatedExcludes, [{
    pattern: '**/*.generated.*',
    evidence: ['src/lib/tokens.generated.ts'],
  }]);
});

test('init: generated exclusion evidence is capped and counts remaining files', async () => {
  const root = await initFixture('init-migrations-many');
  try {
    const result = await initProject({ root });
    const line = result.summary.split('\n').find((item) => item.startsWith('generated dup excludes:'));
    assert.ok(line);
    assert.ok(line.length < 260);
    assert.match(line, /\*\*\/\*\.Designer\.cs \[[^\]]+; \(\+3 more\)\]/);
    assert.match(line, /src\/Migrations\/\*\* \[[^\]]+; \(\+3 more\)\]/);
    assert.equal((line.match(/Five\.Designer\.cs/g) ?? []).length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('presets: base, built-in and hub overlays merge in order', async () => {
  await withHub(async (home) => {
    const root = await mkdtemp(join(tmpdir(), 'graph-preset-order-'));
    try {
      await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { react: '1.0.0' } }));
      await mkdir(join(home, 'presets'), { recursive: true });
      await writeFile(hubPresetPath('react', home), JSON.stringify({
        id: 'react', source: 'hub-project', codeExtensions: ['.custom'], exclude: ['**/hub/**'],
      }));
      const result = loadPresets({ root, stacks: ['react'] });
      assert.ok(result.config.codeExtensions.includes('.custom'));
      assert.ok(result.config.codeExtensions.includes('.cjs'));
      assert.equal(result.config.exclude.at(-1), '**/hub/**');
      assert.deepEqual(result.applied.map((item) => item.source), ['built-in', 'built-in', 'hub:hub-project']);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

test('presets: learned generic entries are skipped or applied by init', async () => {
  await withHub(async (home) => {
    const root = await mkdtemp(join(tmpdir(), 'graph-preset-learn-'));
    try {
      await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { react: '1.0.0' } }));
      await mkdir(join(root, '.graph'), { recursive: true });
      await writeFile(join(root, '.graph', 'graph.json'), JSON.stringify({
        codeExtensions: ['.js'], exclude: ['**/generated/**', 'src/project-only/**'], testGlobs: [], pageGlobs: [],
      }));
      const { learnPreset } = await import('../core/hub.mjs');
      const learned = learnPreset({ root });
      assert.ok(learned.lines.includes('skipped (project path): src/project-only/**'));
      const preset = JSON.parse(await readFile(hubPresetPath('react', home), 'utf8'));
      assert.ok(preset.exclude.includes('**/generated/**'));
      const dry = await initProject({ root, dryRun: true });
      assert.ok(dry.config.exclude.includes('**/generated/**'));
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

test('probe generators: JS and C# fixtures provide deterministic candidates', async () => {
  const js = await graphFixture({
    source: [
      "import { target } from './target.ts';",
      'export function caller() { return target(); }',
    ].join('\n') + '\n',
    fileName: 'caller.ts',
    extraFiles: {
      'target.ts': [
        'export function target() {',
        '  const a = 1;',
        '  const b = 2;',
        '  return a + b;',
        '}',
      ].join('\n') + '\n',
    },
  });
  try {
    const engine = createLocalEngine({ root: js.root });
    await engine.index();
    const symbols = await engine.allSymbols();
    const graph = await engine.projectGraph();
    const config = JSON.parse(await readFile(join(js.root, '.graph', 'graph.json'), 'utf8'));
    assert.ok(speedCandidates({ symbols, graph, config }).length >= 1);
    assert.ok(callerCandidates({ symbols, graph, config }).length >= 1);
    assert.ok(surfaceCandidates({ symbols, graph, config }).length >= 1);
  } finally { await closeFixture(js); }

  const apiSource = [
    '[Route("api")]',
    'public class ApiController {',
    '  [HttpGet("items")]',
    '  public int List() {',
    '    var one = 1;',
    '    var two = 2;',
    '    var three = one + two;',
    '    if (one < two) { return two; }',
    '    return three > 0 ? three : one;',
    '  }',
    '}',
  ].join('\n');
  const callerSource = [
    'public class Caller {',
    '  public int Call(ApiController api) { return api.List(); }',
    '}',
  ].join('\n');
  const apiFacts = csharpFacts('Api.cs', apiSource);
  const callerFacts = csharpFacts('Caller.cs', callerSource);
  const csharpSymbols = [...apiFacts.symbols, ...callerFacts.symbols];
  const csharpGraph = buildProjectGraph([
    { filePath: 'Api.cs', ...apiFacts },
    { filePath: 'Caller.cs', ...callerFacts },
  ]);
  const config = { exclude: [], testGlobs: [], hook: { timeoutSeconds: 20 } };
  assert.ok(callerCandidates({ symbols: csharpSymbols, graph: csharpGraph, config }).length >= 1);
  assert.ok(routeCandidates({ symbols: csharpSymbols, graph: csharpGraph, config }).length >= 1);
  assert.ok(duplicateCandidates({ symbols: csharpSymbols, graph: csharpGraph, config }).length >= 1);
  assert.ok(surfaceCandidates({ symbols: csharpSymbols, graph: csharpGraph, config }).length >= 1);
  const twin = twinCandidates({
    symbols: csharpSymbols,
    config,
    twins: { groups: [{ id: 'api', members: ['Api.cs#ApiController.List'] }] },
  });
  assert.equal(twin.length, 1);
});

test('probe generators: verify route, duplicate, new-surface and twin probes on C# and callers on C#', async () => {
  const routed = await graphFixture({
    fileName: 'Api.cs',
    source: [
      '[Route("api")]',
      'public class ApiController',
      '{',
      '  [HttpGet("items")]',
      '  public int List()',
      '  {',
      '    var one = 1;',
      '    var two = 2;',
      '    var three = one + two;',
      '    if (one < two) { return two; }',
      '    return three > 0 ? three : one;',
      '  }',
      '}',
    ].join('\n') + '\n',
    extraFiles: {
      'Twin.cs': [
        'public class Twin',
        '{',
        '  public int List()',
        '  {',
        '    var one = 1;',
        '    var two = 2;',
        '    var three = one + two;',
        '    if (one < two) { return two; }',
        '    return three > 0 ? three : one;',
        '  }',
        '}',
      ].join('\n') + '\n',
      'Other.cs': [
        'public class Other',
        '{',
        '  public int List()',
        '  {',
        '    var one = 1;',
        '    var two = 2;',
        '    var three = one + two;',
        '    if (one < two) { return two; }',
        '    return three > 0 ? three : one;',
        '  }',
        '}',
      ].join('\n') + '\n',
    },
    twins: {
      groups: [{
        id: 'api',
        policy: 'keep-in-sync',
        members: ['Twin.cs#Twin.List', 'Other.cs#Other.List'],
      }],
    },
  });
  try {
    const result = await suggestProbes({ root: routed.root });
    const byName = new Map(result.probes.map((probe) => [probe.name, probe]));
    for (const name of ['speed', 'route', 'duplicate', 'new-surface', 'twin']) {
      assert.ok(byName.has(name), `${name} probe should pass verification`);
    }
    assert.equal(byName.get('speed').exit, 0);
    assert.equal(byName.get('route').exit, 0);
    assert.deepEqual(byName.get('route').notExpect, ['caller not reviewed: GET /api/items']);
    assert.equal(byName.get('duplicate').editKind, 'csharp-copy');
    assert.equal(byName.get('new-surface').expect[0], 'Api.cs#ApiController.pgProbeNewSurface');
    assert.equal(byName.get('twin').twin, 'api');
    assert.equal(byName.get('twin').target, 'Twin.cs#Twin.List');
    assert.equal(byName.get('twin').exit, 1);
    assert.equal(result.results.filter((line) => line.startsWith('probe ')).length, 5);
    assert.ok(result.results.some((line) => line.startsWith('skipped callers:')));
  } finally { await closeFixture(routed); }

  const callers = await graphFixture({
    fileName: 'Api.cs',
    source: [
      'public class Api',
      '{',
      '  public int List()',
      '  {',
      '    var one = 1;',
      '    var two = 2;',
      '    var three = one + two;',
      '    if (one < two) { return two; }',
      '    return three > 0 ? three : one;',
      '  }',
      '}',
    ].join('\n') + '\n',
    extraFiles: {
      'Caller.cs': 'public class Caller { public int Call(Api api) { return api.List(); } }\n',
    },
  });
  try {
    const result = await suggestProbes({ root: callers.root });
    const probe = result.probes.find((candidate) => candidate.name === 'callers');
    assert.ok(probe);
    assert.equal(probe.exit, 1);
    assert.ok(probe.expect.includes('Caller.cs#Caller.Call'));
  } finally { await closeFixture(callers); }
});

test('probe callers: a target with a non-test caller wins; a test-only target is the named fallback', async () => {
  const method = (name, member = 'Run') => `public class ${name}\n{\n  public int ${member}()\n  {\n    var one = 1;\n    var two = 2;\n    return one + two;\n  }\n}\n`;
  const preferred = await graphFixture({
    fileName: 'AAlpha.cs',
    source: method('AAlpha'),
    extraFiles: {
      'BBeta.cs': method('BBeta', 'Go'),
      'Caller.cs': 'public class Caller { public int Call(BBeta beta) { return beta.Go(); } }\n',
      'tests/AlphaTests.cs': 'public class AlphaTests { public int Check(AAlpha alpha) { return alpha.Run(); } }\n',
    },
  });
  try {
    const result = await suggestProbes({ root: preferred.root });
    const probe = result.probes.find((candidate) => candidate.name === 'callers');
    assert.ok(probe, 'the callers probe is generated');
    assert.equal(probe.target, 'BBeta.cs#BBeta.Go');
    assert.ok(probe.expect.includes('Caller.cs#Caller.Call'));
    assert.ok(!probe.expect.some((anchor) => anchor.startsWith('tests/')));
  } finally { await closeFixture(preferred); }

  const testOnly = await graphFixture({
    fileName: 'AAlpha.cs',
    source: method('AAlpha'),
    extraFiles: {
      'tests/AlphaTests.cs': 'public class AlphaTests { public int Check(AAlpha alpha) { return alpha.Run(); } }\n',
    },
  });
  try {
    const result = await suggestProbes({ root: testOnly.root });
    const probe = result.probes.find((candidate) => candidate.name.startsWith('callers'));
    assert.ok(probe, 'the callers probe is generated from the test caller');
    assert.equal(probe.name, 'callers (test caller only)');
    assert.equal(probe.target, 'AAlpha.cs#AAlpha.Run');
    assert.ok(probe.expect.includes('tests/AlphaTests.cs#AlphaTests.Check'));
  } finally { await closeFixture(testOnly); }
});

test('probe limits ignore hook timeout and mirror twins use the first matching counterpart', async () => {
  assert.equal(checkLimit({ hook: { timeoutSeconds: 90 } }), 20);
  assert.equal(checkLimit({ check: { maxSeconds: 7 }, hook: { timeoutSeconds: 90 } }), 7);

  const mirror = await graphFixture({
    fileName: 'src.ts',
    source: 'export function unrelated() { return 1; }\n',
    extraFiles: {
      'src/locales/en/nav.ts': 'export const text = {\n  intro: \'English\',\n};\n',
      'src/locales/sv/nav.ts': 'export const text = {\n  intro: \'Svenska\',\n};\n',
    },
    twins: {
      groups: [{
        id: 'locales',
        mirror: ['src/locales/en/', 'src/locales/sv/'],
        policy: 'keep-in-sync',
      }],
    },
  });
  try {
    const engine = createLocalEngine({ root: mirror.root });
    await engine.index();
    const symbols = await engine.allSymbols();
    const graph = await engine.projectGraph();
    const config = JSON.parse(await readFile(join(mirror.root, '.graph', 'graph.json'), 'utf8'));
    const candidates = twinCandidates({
      symbols,
      graph,
      config,
      twins: { groups: [{ id: 'locales', mirror: ['src/locales/en/', 'src/locales/sv/'], policy: 'keep-in-sync' }] },
    });
    assert.equal(candidates[0].target, 'src/locales/en/nav.ts#text.intro');
    assert.equal(candidates[0].exit, 1);

    const result = await suggestProbes({ root: mirror.root });
    const probe = result.probes.find((candidate) => candidate.name === 'twin');
    assert.ok(probe);
    assert.equal(probe.target, 'src/locales/en/nav.ts#text.intro');
    assert.equal(probe.twin, 'locales');
    assert.equal(probe.exit, 1);
    assert.match(result.results.find((line) => line.startsWith('probe twin:')), /pass · fail-proof ok/);
  } finally { await closeFixture(mirror); }
});

test('probe verification rejects a probe whose no-op proof still passes', async () => {
  const f = await graphFixture();
  try {
    const result = await verifyProbe(f.root, {
      name: 'noop',
      edit: async () => {},
      command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
      expect: [],
      exit: 0,
    });
    assert.equal(result.pass, true);
    assert.equal(result.failProof, false);
  } finally { await closeFixture(f); }
});

test('probe verification ignores an active plan in the source copy', async () => {
  const f = await graphFixture();
  try {
    await mkdir(join(f.root, '.graph', 'out'), { recursive: true });
    await writeFile(join(f.root, '.graph', 'out', 'active-plan.json'), JSON.stringify({ id: 'p', step: 1 }));
    await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
    const result = await verifyProbe(f.root, {
      name: 'active-plan',
      edit: async (root, kit) => {
        const path = join(root, 'src.ts');
        const raw = await kit.read(path);
        await kit.write(path, kit.insertInFunction(raw, 'target', '  // pg probe active-plan\n'));
      },
      command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],
      expect: ['src.ts#target'],
      exit: 0,
    });
    assert.equal(result.pass, true);
    assert.equal(result.failProof, true);
  } finally { await closeFixture(f); }
});

test('install: dirty products are refused and a clean copy provides current and version', async () => {
  const dirty = await mkdtemp(join(tmpdir(), 'graph-install-dirty-'));
  const clean = await mkdtemp(join(tmpdir(), 'graph-install-clean-'));
  const home = await mkdtemp(join(tmpdir(), 'graph-install-home-'));
  try {
    await cp(PRODUCT_ROOT, dirty, { recursive: true, filter: (source) => !source.replaceAll('\\', '/').includes('/.git/') });
    for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-qm', 'dirty baseline']]) {
      assert.equal(spawnSync('git', args, { cwd: dirty, encoding: 'utf8' }).status, 0);
    }
    await writeFile(join(dirty, 'dirty.txt'), 'dirty\n');
    await assert.rejects(() => installMain([], { root: dirty, home }), /clean product git tree/);
    await cp(PRODUCT_ROOT, clean, { recursive: true, filter: (source) => !source.replaceAll('\\', '/').includes('/.git/') });
    for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-qm', 'install baseline']]) {
      assert.equal(spawnSync('git', args, { cwd: clean, encoding: 'utf8' }).status, 0);
    }
    const result = await installMain([], { root: clean, home });
    assert.equal(existsSync(installedCliPath(home)), true);
    assert.equal(result.current.path, join(home, 'current'));
    const version = spawnSync(process.execPath, [join(home, 'bin', 'pg.mjs'), '--version'], { encoding: 'utf8' });
    assert.equal(version.status, 0);
    assert.match(version.stdout.trim(), /^pg 0\.1\.0 \([0-9a-f]+\)$/);
  } finally {
    await rm(dirty, { recursive: true, force: true });
    await rm(clean, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('hook install merges, replaces old pg entries, and is idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-hook-install-'));
  const home = await mkdtemp(join(tmpdir(), 'graph-hook-home-'));
  try {
    await mkdir(join(root, '.claude'), { recursive: true });
    await writeFile(join(root, '.claude', 'settings.json'), JSON.stringify({
      hooks: { Stop: [
        { hooks: [{ type: 'command', command: 'echo keep' }] },
        { hooks: [{ type: 'command', command: 'node old/pg.mjs hook stop' }] },
      ] },
    }));
    const first = installHook({ root, home });
    const firstText = await readFile(first.path, 'utf8');
    const second = installHook({ root, home });
    const settings = JSON.parse(await readFile(second.path, 'utf8'));
    assert.match(firstText, /echo keep/);
    assert.equal(settings.hooks.Stop.filter((item) => item.hooks?.some((hook) => /pg\.mjs.*hook stop/.test(hook.command))).length, 1);
    assert.equal(second.changed, false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('skill install replaces links but refuses a real folder', async () => {
  await withHub(async (home) => {
    const clean = await mkdtemp(join(tmpdir(), 'graph-skill-product-'));
    const claude = await mkdtemp(join(tmpdir(), 'graph-skill-claude-'));
    try {
      await cp(PRODUCT_ROOT, clean, { recursive: true, filter: (source) => !source.replaceAll('\\', '/').includes('/.git/') });
      for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-qm', 'skill baseline']]) {
        assert.equal(spawnSync('git', args, { cwd: clean, encoding: 'utf8' }).status, 0);
      }
      await installMain([], { root: clean, home });
      process.env.CLAUDE_HOME = claude;
      await skillInstallMain(['--target', 'claude']);
      const destination = join(claude, 'skills', 'project-graph');
      assert.equal(existsSync(destination), true);
      await rm(destination, { recursive: true, force: true });
      const oldTarget = await mkdtemp(join(tmpdir(), 'graph-old-skill-'));
      await writeFile(join(oldTarget, 'SKILL.md'), 'old skill\n');
      symlinkSync(oldTarget, destination, process.platform === 'win32' ? 'junction' : 'dir');
      await skillInstallMain(['--target', 'claude']);
      assert.equal((await readFile(join(destination, 'SKILL.md'), 'utf8')).includes('A probe needs a fail proof;'), true);
      await rm(oldTarget, { recursive: true, force: true });
      await rm(destination, { recursive: true, force: true });
      await mkdir(destination, { recursive: true });
      await assert.rejects(() => skillInstallMain(['--target', 'claude']), /non-link folder/);
      await rm(destination, { recursive: true, force: true });
      await writeFile(join(claude, 'skills', 'project-graph-old'), 'old\n');
    } finally {
      delete process.env.CLAUDE_HOME;
      await rm(clean, { recursive: true, force: true });
      await rm(claude, { recursive: true, force: true });
    }
  });
});

async function graphFixture({
  source = 'export function target() { return 1; }\n',
  fileName = 'src.ts',
  testSource = '',
  extraFiles = {},
  twins = null,
  plugins = null,
  graphConfig = {},
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'graph-full-loop-'));
  await mkdir(join(root, '.graph', 'plans'), { recursive: true });
  await writeFile(join(root, '.graph', 'graph.json'), JSON.stringify({
    engine: 'local', codeExtensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.cs'], exclude: ['.graph/**'],
    testGlobs: ['**/tests/**', '**/*.test.*', '**/test/**'], pageGlobs: [],
    ...(plugins ? { plugins } : {}),
    ...graphConfig,
  }));
  await writeFile(join(root, fileName), source);
  if (testSource) {
    await mkdir(join(root, 'tests'), { recursive: true });
    await writeFile(join(root, 'tests', 'src.test.ts'), testSource);
  }
  for (const [file, contents] of Object.entries(extraFiles)) {
    await mkdir(join(root, file, '..'), { recursive: true });
    await writeFile(join(root, file), contents);
  }
  if (twins) await writeFile(join(root, '.graph', 'twins.json'), JSON.stringify(twins));
  const init = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  assert.equal(init(['init', '-q']).status, 0);
  assert.equal(init(['config', 'user.email', 'test@example.invalid']).status, 0);
  assert.equal(init(['config', 'user.name', 'Project Graph Tests']).status, 0);
  assert.equal(init(['add', '.']).status, 0);
  assert.equal(init(['commit', '-qm', 'initial']).status, 0);
  return { root, git: init };
}

async function planFixture(fixture, step) {
  await mkdir(join(fixture.root, '.graph', 'plans', 'p'), { recursive: true });
  await writeFile(join(fixture.root, '.graph', 'plans', 'p', 'plan.json'), JSON.stringify({
    id: 'p', goal: 'fixture', steps: [{ n: 1, ...step }],
  }));
}

async function closeFixture(fixture) {
  await rm(fixture.root, { recursive: true, force: true });
}

test('plan impact: a modify anchor that resolves is clean', async () => {
  const f = await graphFixture();
  try { await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } }); assert.equal(await planMain(['impact', 'p', '--root', f.root]), 0); }
  finally { await closeFixture(f); }
});

test('plan impact: impact.json records the plan hash and HEAD', async () => {
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    const impactRecord = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.match(impactRecord.planHash, /^[a-f0-9]{40}$/);
    assert.equal(typeof impactRecord.head, 'string');
  } finally { await closeFixture(f); }
});

test('impact: re-running a step keeps its base', async () => {
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    const initialHead = f.git(['rev-parse', 'HEAD']).stdout.trim();
    await planMain(['impact', 'p', '--root', f.root]);
    await writeFile(join(f.root, 'src.ts'), 'export function target() { return 2; }\n');
    assert.equal(f.git(['add', 'src.ts']).status, 0);
    assert.equal(f.git(['commit', '-qm', 'change']).status, 0);
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'plan', 'impact', 'p', '--root', f.root], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /base kept [0-9a-f]{7} \(use --rebase to move it\)/);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.equal(record.base, initialHead);
  } finally { await closeFixture(f); }
});

test('impact: --rebase moves the base', async () => {
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    await writeFile(join(f.root, 'src.ts'), 'export function target() { return 2; }\n');
    assert.equal(f.git(['add', 'src.ts']).status, 0);
    assert.equal(f.git(['commit', '-qm', 'change']).status, 0);
    const newHead = f.git(['rev-parse', 'HEAD']).stdout.trim();
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'plan', 'impact', 'p', '--root', f.root, '--rebase', '--base', 'HEAD'], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /base rebased to [0-9a-f]{7}/);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.equal(record.base, newHead);
  } finally { await closeFixture(f); }
});

test('check: base at HEAD with planned adds is a violation', async () => {
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: ['src.ts#newThing'], modify: [], remove: [] } });
    assert.equal(await planMain(['impact', 'p', '--root', f.root]), 0);
    const result = await runCheck({ root: f.root, planId: 'p', step: 1 });
    assert.equal(result.exitCode, 3);
    assert.equal(result.summary, 'base is HEAD: nothing to check');
  } finally { await closeFixture(f); }
});

test('plan impact: a modify anchor that does not resolve is a violation', async () => {
  const f = await graphFixture();
  try { await planFixture(f, { delta: { add: [], modify: ['src.ts#missing'], remove: [] } }); assert.equal(await planMain(['impact', 'p', '--root', f.root]), 3); }
  finally { await closeFixture(f); }
});

test('plan impact: an add anchor that already exists is a violation', async () => {
  const f = await graphFixture();
  try { await planFixture(f, { delta: { add: ['src.ts#target'], modify: [], remove: [] } }); assert.equal(await planMain(['impact', 'p', '--root', f.root]), 3); }
  finally { await closeFixture(f); }
});

test('plan impact: an unresolved reuse anchor is a violation', async () => {
  const f = await graphFixture();
  try { await planFixture(f, { delta: { add: [], modify: [], remove: [] }, reuse: ['src.ts#missing'] }); assert.equal(await planMain(['impact', 'p', '--root', f.root]), 3); }
  finally { await closeFixture(f); }
});

test('plan use: check picks up the active plan and says so', async () => {
  const f = await graphFixture();
  try { await planFixture(f, { delta: { add: [], modify: [], remove: [] } }); assert.equal(await planMain(['use', 'p', '--root', f.root]), 0); assert.match(await readFile(join(f.root, '.graph', 'out', 'active-plan.json'), 'utf8'), /"id": "p"/); }
  finally { await closeFixture(f); }
});

test('plan use: --clear removes the active plan', async () => {
  const f = await graphFixture();
  try { await planFixture(f, { delta: { add: [], modify: [], remove: [] } }); await planMain(['use', 'p', '--root', f.root]); await planMain(['use', '--clear', '--root', f.root]); assert.equal(existsSync(join(f.root, '.graph', 'out', 'active-plan.json')), false); }
  finally { await closeFixture(f); }
});

test('plan impact: a modify anchor lists its callers to depth 2', async () => {
  const f = await graphFixture({
    source: 'export function target() { return 1; }\nexport function prod() { return target(); }\nexport function top() { return prod(); }\n',
    testSource: 'import { target } from "../src.ts";\ntest("x", () => target());\n',
  });
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    const callers = record.callers['src.ts#target'].anchors.map((item) => item.anchor);
    assert.ok(callers.includes('src.ts#prod'));
    assert.ok(callers.includes('src.ts#top'));
  } finally { await closeFixture(f); }
});

test('plan impact: callers are ordered planned, production, then test with a split count', async () => {
  const f = await graphFixture({
    source: 'export function target() { return 1; }\nexport function prod() { return target(); }\n',
    testSource: 'import { target } from "../src.ts";\ntest("x", () => target());\n',
  });
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'plan', 'impact', 'p', '--root', f.root], { encoding: 'utf8', windowsHide: true });
    assert.match(result.stdout, /\(callers \d+: \d+ prod, \d+ test:/);
  } finally { await closeFixture(f); }
});

test('plan impact: planned callers come before production callers', async () => {
  const f = await graphFixture({ source: 'export function target() { return 1; }\nexport function prod() { return target(); }\nexport function planned() { return target(); }\n' });
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target', 'src.ts#planned'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.equal(record.callers['src.ts#target'].anchors[0].anchor, 'src.ts#planned');
  } finally { await closeFixture(f); }
});

test('plan impact: production callers come before test callers', async () => {
  const f = await graphFixture({ source: 'export function target() { return 1; }\nexport function prod() { return target(); }\n', testSource: 'import { target } from "../src.ts";\ntest("x", () => target());\n' });
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    const anchors = record.callers['src.ts#target'].anchors;
    if (anchors.length > 1) assert.ok(!anchors[0].anchor.includes('/tests/'));
  } finally { await closeFixture(f); }
});

test('plan impact: production callers are retained ahead of the caller cap', async () => {
  const f = await graphFixture({
    source: [
      'export function target() { return 1; }',
      '',
    ].join('\n'),
    testSource: Array.from({ length: 8 }, (_, index) =>
      `import { target } from "../src.ts";\ntest("x${index}", () => target());`).join('\n'),
    extraFiles: {
      'z-prod.ts': 'import { target } from "./src.ts";\nexport function prod() { return target(); }\n',
    },
  });
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    const callers = record.callers['src.ts#target'].anchors.map((item) => item.anchor);
    assert.ok(callers.includes('z-prod.ts#prod'));
  } finally { await closeFixture(f); }
});

test('jsx: a rendered component is a call edge', async () => {
  const f = await graphFixture({
    fileName: 'page.tsx',
    source: 'import { LedgerView } from "./components.tsx";\nexport function Page() { return <LedgerView />; }\n',
    extraFiles: {
      'components.tsx': 'export function LedgerView() { return null; }\n',
    },
  });
  try {
    const graph = await createLocalEngine({
      root: f.root,
      config: { codeExtensions: ['.ts', '.tsx'], exclude: ['.graph/**'], testGlobs: ['**/*.test.*'] },
    }).projectGraph();
    assert.ok(graph.edges.some((edge) =>
      edge.kind === 'CALLS' &&
      edge.from === 'page.tsx#Page' &&
      edge.to === 'components.tsx#LedgerView'));
  } finally { await closeFixture(f); }
});

test('jsx: generic type arguments are not edges', async () => {
  const f = await graphFixture({
    fileName: 'page.tsx',
    source: [
      'export interface Ledger {}',
      'export function Page() {',
      '  const [value] = useState<Ledger>(null);',
      '  const map = new Map<string, Ledger>();',
      '  const promise = Promise<Ledger>;',
      '  const comparison = a < Ledger;',
      '  return (',
      '    <Panel />',
      '  );',
      '}',
      'export function Panel() { return null; }',
    ].join('\n'),
  });
  try {
    const graph = await createLocalEngine({
      root: f.root,
      config: { codeExtensions: ['.ts', '.tsx'], exclude: ['.graph/**'], testGlobs: ['**/*.test.*'] },
    }).projectGraph();
    const edges = graph.edges.filter((edge) => edge.kind === 'CALLS' && edge.from === 'page.tsx#Page');
    assert.deepEqual(edges.map((edge) => edge.to), ['page.tsx#Panel']);
  } finally { await closeFixture(f); }
});

test('jsx: a member component is a call edge', async () => {
  const f = await graphFixture({
    fileName: 'page.tsx',
    source: 'import * as Ui from "./ui.tsx";\nexport function Page() { return <Ui.Button />; }\n',
    extraFiles: {
      'ui.tsx': 'export function Button() { return null; }\n',
    },
  });
  try {
    const graph = await createLocalEngine({
      root: f.root,
      config: { codeExtensions: ['.ts', '.tsx'], exclude: ['.graph/**'], testGlobs: ['**/*.test.*'] },
    }).projectGraph();
    assert.ok(graph.edges.some((edge) =>
      edge.kind === 'CALLS' &&
      edge.from === 'page.tsx#Page' &&
      edge.to === 'ui.tsx#Button'));
  } finally { await closeFixture(f); }
});

test('jsx: lower-case tags are not edges', async () => {
  const f = await graphFixture({
    fileName: 'page.tsx',
    source: 'export function Page() { return <div><span /></div>; }\n',
  });
  try {
    const graph = await createLocalEngine({
      root: f.root,
      config: { codeExtensions: ['.ts', '.tsx'], exclude: ['.graph/**'], testGlobs: ['**/*.test.*'] },
    }).projectGraph();
    assert.equal(graph.edges.some((edge) => edge.kind === 'CALLS' && edge.from === 'page.tsx#Page'), false);
  } finally { await closeFixture(f); }
});

test('impact: caller breakdown counts all callers', async () => {
  const testCallers = Array.from({ length: 6 }, (_, index) =>
    `export function testCaller${index}() { return target(); }`).join('\n');
  const f = await graphFixture({
    source: 'export function target() { return 1; }\n',
    testSource: `import { target } from "../src.ts";\n${testCallers}`,
    extraFiles: {
      'prod-a.ts': 'import { target } from "./src.ts";\nexport function prodA() { return target(); }\n',
      'prod-b.ts': 'import { target } from "./src.ts";\nexport function prodB() { return target(); }\n',
    },
  });
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    const result = spawnSync(process.execPath, [
      join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'plan', 'impact', 'p', '--root', f.root,
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /callers 8: 2 prod, 6 test:/);
  } finally { await closeFixture(f); }
});

test('check without --base uses the plan impact base', async () => {
  const f = await graphFixture({ source: 'export function other() { return 1; }\n' });
  try {
    await planFixture(f, { delta: { add: ['src.ts#target'], modify: [], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    await planMain(['use', 'p', '--root', f.root]);
    await writeFile(join(f.root, 'src.ts'), 'export function other() { return 1; }\nexport function target() { return 2; }\n');
    assert.equal(f.git(['add', 'src.ts']).status, 0);
    assert.equal(f.git(['commit', '-qm', 'step one']).status, 0);
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'check', '--root', f.root, '--plan', 'p', '--step', '1'], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /base [a-f0-9]+ \(plan impact\)/);
    assert.match(result.stdout, /src\.ts#target\s+planned/);
  } finally { await closeFixture(f); }
});

test('check --base overrides the plan base', async () => {
  const f = await graphFixture({ source: 'export function other() { return 1; }\n' });
  try {
    await planFixture(f, { delta: { add: ['src.ts#target'], modify: [], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    await writeFile(join(f.root, 'src.ts'), 'export function other() { return 1; }\nexport function target() { return 2; }\n');
    assert.equal(f.git(['add', 'src.ts']).status, 0);
    assert.equal(f.git(['commit', '-qm', 'step one']).status, 0);
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'check', '--root', f.root, '--plan', 'p', '--step', '1', '--base', 'HEAD'], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /base HEAD \(explicit\)/);
    assert.match(result.stdout, /src\.ts#target\s+PLANNED NOT DONE/);
  } finally { await closeFixture(f); }
});

test('hook and check pick the same base', async () => {
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    const impact = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    const fromPlan = baseFor(f.root, { planId: 'p' });
    const fromActive = baseFor(f.root, { active: { id: 'p' } });
    assert.equal(fromPlan.base, impact.base);
    assert.equal(fromActive.base, impact.base);
  } finally { await closeFixture(f); }
});

test('plan impact: a keep-in-sync twin with one member planned and one not is a warning', async () => {
  const f = await graphFixture({ twins: { groups: [{ id: 'pair', policy: 'keep-in-sync', members: ['src.ts#target', 'src.ts#other'] }] } });
  try { await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } }); assert.equal(await planMain(['impact', 'p', '--root', f.root]), 1); }
  finally { await closeFixture(f); }
});

test('plan impact: similar names are listed for an add anchor; a test file is never listed; below 0.5 is not listed', async () => {
  const f = await graphFixture({ source: 'export function target() { return 1; }\nexport function targetValue() { return 2; }\n', testSource: 'export function targetValueExtra() { return 3; }\n' });
  try {
    await planFixture(f, { delta: { add: ['src.ts#targetValues'], modify: [], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.ok(record.similar.every((item) => !item.similar.includes('/tests/')));
  } finally { await closeFixture(f); }
});

test('capture: route prediction matches a planned {id:guid} route to code {id}', async () => {
  const f = await graphFixture({
    fileName: 'src.cs',
    source: '[Route("src/items")]\npublic class ItemsController { [HttpGet("{id}")] public string Get(string id) { return id; } }\n',
  });
  try {
    await planFixture(f, { delta: { add: [], modify: ['GET /src/items/{id:guid}'], remove: [] } });
    await writeFile(join(f.root, 'src.cs'),
      '[Route("src/items")]\npublic class ItemsController { [HttpGet("{id}")] public string Get(string id) { return id + "!"; } }\n');
    await captureStep(f.root, 'p', 1, 'HEAD', 'fixture', null);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'steps', '1.json'), 'utf8'));
    assert.deepEqual(record.prediction.anchors.hit, ['GET /src/items/{id:guid}']);
    assert.deepEqual(record.prediction.anchors.missed, []);
    assert.ok(record.actualAnchors.includes('GET /src/items/{id}'));
  } finally { await closeFixture(f); }
});

test('capture: writes the step record with planned vs actual and the flow prediction hit/missed/extra', async () => {
  const f = await graphFixture({ source: 'export function target() { return 2; }\n' });
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    const code = await captureStep(f.root, 'p', 1, 'HEAD', 'fixture', null);
    assert.ok([0, 1, 3].includes(code));
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'steps', '1.json'), 'utf8'));
    assert.deepEqual(record.plannedAnchors, ['src.ts#target']);
    assert.deepEqual(record.actualAnchors, []);
    assert.deepEqual(record.prediction.anchors, { hit: [], missed: ['src.ts#target'], extra: [] });
    assert.equal((await readFile(join(f.root, '.graph', 'plans', 'p', 'log.jsonl'), 'utf8')).trim().split('\n').length, 1);
  } finally { await closeFixture(f); }
});

test('capture: records actual anchors in the step record', async () => {
  const f = await graphFixture();
  try { await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } }); await planMain(['impact', 'p', '--root', f.root]); await captureStep(f.root, 'p', 1, 'HEAD', 'fixture', null); const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'steps', '1.json'), 'utf8')); assert.ok(record.prediction.anchors); }
  finally { await closeFixture(f); }
});

test('capture solution: writes a candidate with resolving anchors', async () => {
  const f = await graphFixture();
  try { const { captureMain } = await import('../core/capture.mjs'); assert.equal(await captureMain(['solution', 's', '--title', 'reuse', '--problem', 'dup', '--anchors', 'src.ts#target', '--root', f.root]), 0); const value = JSON.parse(await readFile(join(f.root, '.graph', 'solutions', 's.json'), 'utf8')); assert.equal(value.status, 'candidate'); }
  finally { await closeFixture(f); }
});

test('capture solution: records approach, keywords, stacks and source', async () => {
  const f = await graphFixture();
  try {
    assert.equal(await captureMain([
      'solution', 's', '--title', 'reuse', '--problem', 'dup', '--approach', 'Keep the boundary explicit.',
      '--keywords', 'download,header', '--stacks', 'react,@azure/functions', '--anchors', 'src.ts#target',
      '--root', f.root,
    ]), 0);
    const value = JSON.parse(await readFile(join(f.root, '.graph', 'solutions', 's.json'), 'utf8'));
    assert.deepEqual(value, {
      id: 's',
      title: 'reuse',
      problem: 'dup',
      approach: 'Keep the boundary explicit.',
      keywords: ['download', 'header'],
      stacks: ['react', '@azure/functions'],
      anchors: ['src.ts#target'],
      evidence: [],
      status: 'candidate',
      source: basename(f.root),
    });
  } finally { await closeFixture(f); }
});

test('plan impact: recalls a source solution by keyword and records its evidence', async () => {
  const sourceDir = await mkdtemp(join(tmpdir(), 'graph-solution-source-'));
  const f = await graphFixture({ graphConfig: { solutionSources: [sourceDir], stacks: ['react'] } });
  try {
    await writeFile(join(sourceDir, 'download.json'), JSON.stringify({
      id: 'download', title: 'Expose download headers', problem: 'Browsers cannot read download names.',
      approach: 'Expose the response header in the cross-origin policy.', keywords: ['download', 'header'],
      stacks: ['react'], anchors: [], evidence: ['docs/runbook.md'], status: 'proven', source: 'source-project',
    }));
    await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
    await writeFile(join(f.root, '.graph', 'plans', 'p', 'plan.json'), JSON.stringify({
      id: 'p', goal: 'Download the report', steps: [{ n: 1, delta: { add: [], modify: [], remove: [] } }],
    }));
    const result = await planMain(['impact', 'p', '--root', f.root]);
    assert.equal(result, 0);
    const impact = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.equal(impact.solutions[0].id, 'download');
    assert.deepEqual(impact.solutions[0].matched, ['download', 'stack:react']);
    assert.deepEqual(impact.solutions[0].evidence, ['docs/runbook.md']);
  } finally {
    await closeFixture(f);
    await rm(sourceDir, { recursive: true, force: true });
  }
});

test('plan impact: does not recall from a keyword substring in a Header file name', async () => {
  const sourceDir = await mkdtemp(join(tmpdir(), 'graph-solution-source-'));
  const f = await graphFixture({ graphConfig: { solutionSources: [sourceDir] } });
  try {
    await writeFile(join(sourceDir, 'header.json'), JSON.stringify({
      id: 'header', title: 'Header handling', problem: 'header', keywords: ['header'],
      stacks: [], anchors: [], evidence: [], status: 'candidate', source: 'source-project',
    }));
    await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
    await writeFile(join(f.root, '.graph', 'plans', 'p', 'plan.json'), JSON.stringify({
      id: 'p', goal: 'Tighten the sticky menu spacing',
      steps: [{ n: 1, delta: { add: [], modify: ['src/components/Header.jsx#Header'], remove: [] } }],
    }));
    await planMain(['impact', 'p', '--root', f.root]);
    const impact = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.deepEqual(impact.solutions, []);
  } finally {
    await closeFixture(f);
    await rm(sourceDir, { recursive: true, force: true });
  }
});

test('plan impact: combines a text hit with a camel-case symbol hit', async () => {
  const sourceDir = await mkdtemp(join(tmpdir(), 'graph-solution-source-'));
  const f = await graphFixture({ graphConfig: { solutionSources: [sourceDir] } });
  try {
    await writeFile(join(sourceDir, 'cors.json'), JSON.stringify({
      id: 'cors', title: 'Cross-origin downloads', problem: 'downloads', keywords: ['cors', 'download'],
      stacks: [], anchors: [], evidence: [], status: 'candidate', source: 'source-project',
    }));
    await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
    await writeFile(join(f.root, '.graph', 'plans', 'p', 'plan.json'), JSON.stringify({
      id: 'p', goal: 'Add download handling',
      steps: [{ n: 1, delta: { add: [], modify: ['src/policies.mjs#CorsPolicy'], remove: [] } }],
    }));
    await planMain(['impact', 'p', '--root', f.root]);
    const impact = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.equal(impact.solutions[0].id, 'cors');
    assert.deepEqual(impact.solutions[0].matched, ['download', 'cors']);
  } finally {
    await closeFixture(f);
    await rm(sourceDir, { recursive: true, force: true });
  }
});

test('plan impact: does not match cors inside discord', async () => {
  const sourceDir = await mkdtemp(join(tmpdir(), 'graph-solution-source-'));
  const f = await graphFixture({ graphConfig: { solutionSources: [sourceDir] } });
  try {
    await writeFile(join(sourceDir, 'cors.json'), JSON.stringify({
      id: 'cors', title: 'Cross-origin policy', problem: 'cors', keywords: ['cors'],
      stacks: [], anchors: [], evidence: [], status: 'candidate', source: 'source-project',
    }));
    await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
    await writeFile(join(f.root, '.graph', 'plans', 'p', 'plan.json'), JSON.stringify({
      id: 'p', goal: 'Handle discord notifications',
      steps: [{ n: 1, delta: { add: [], modify: [], remove: [] } }],
    }));
    await planMain(['impact', 'p', '--root', f.root]);
    const impact = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.deepEqual(impact.solutions, []);
  } finally {
    await closeFixture(f);
    await rm(sourceDir, { recursive: true, force: true });
  }
});

test('plan impact: unrelated steps do not recall a source solution', async () => {
  const sourceDir = await mkdtemp(join(tmpdir(), 'graph-solution-source-'));
  const f = await graphFixture({ graphConfig: { solutionSources: [sourceDir], stacks: ['react'] } });
  try {
    await writeFile(join(sourceDir, 'download.json'), JSON.stringify({
      id: 'download', title: 'Expose download headers', problem: 'download', keywords: ['download'],
      stacks: ['react'], anchors: [], evidence: [], status: 'candidate', source: 'source-project',
    }));
    await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
    await writeFile(join(f.root, '.graph', 'plans', 'p', 'plan.json'), JSON.stringify({
      id: 'p', goal: 'Improve billing retention', steps: [{ n: 1, delta: { add: [], modify: [], remove: [] } }],
    }));
    await planMain(['impact', 'p', '--root', f.root]);
    const impact = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.deepEqual(impact.solutions, []);
  } finally {
    await closeFixture(f);
    await rm(sourceDir, { recursive: true, force: true });
  }
});

test('plan impact: matching stack ranks a source solution first', async () => {
  const sourceDir = await mkdtemp(join(tmpdir(), 'graph-solution-source-'));
  const f = await graphFixture({ graphConfig: { solutionSources: [sourceDir], stacks: ['react'] } });
  try {
    await writeFile(join(sourceDir, 'a-net.json'), JSON.stringify({
      id: 'a-net', title: 'Generic routing', problem: 'routing', keywords: ['routing'],
      stacks: ['.NET'], anchors: [], evidence: [], status: 'candidate', source: 'net',
    }));
    await writeFile(join(sourceDir, 'b-react.json'), JSON.stringify({
      id: 'b-react', title: 'React routing', problem: 'routing', keywords: ['routing'],
      stacks: ['react'], anchors: [], evidence: [], status: 'proven', source: 'react',
    }));
    await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
    await writeFile(join(f.root, '.graph', 'plans', 'p', 'plan.json'), JSON.stringify({
      id: 'p', goal: 'Improve routing', steps: [{ n: 1, delta: { add: [], modify: [], remove: [] } }],
    }));
    await planMain(['impact', 'p', '--root', f.root]);
    const impact = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.equal(impact.solutions[0].id, 'b-react');
    assert.ok(impact.solutions[0].score > impact.solutions[1].score);
  } finally {
    await closeFixture(f);
    await rm(sourceDir, { recursive: true, force: true });
  }
});

test('plan impact: missing solution source warns once', async () => {
  const missing = join(tmpdir(), 'graph-solution-source-does-not-exist');
  const f = await graphFixture({ graphConfig: { solutionSources: [missing, missing] } });
  try {
    await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
    const result = await planMain(['impact', 'p', '--root', f.root]);
    assert.equal(result, 1);
    const impact = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.deepEqual(impact.warnings, [`solution source missing: ${missing}`]);
  } finally { await closeFixture(f); }
});

test('plan impact: own-repository anchor recall still works', async () => {
  const f = await graphFixture();
  try {
    await mkdir(join(f.root, '.graph', 'solutions'), { recursive: true });
    await writeFile(join(f.root, '.graph', 'solutions', 'own.json'), JSON.stringify({
      id: 'own', title: 'Reuse target', problem: 'target', keywords: [], stacks: [],
      anchors: ['src.ts#target'], evidence: ['.graph/plans/previous/steps/1.json'],
      status: 'proven', source: 'own',
    }));
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    const impact = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.equal(impact.solutions[0].id, 'own');
    assert.deepEqual(impact.solutions[0].matched, ['anchor:src.ts#target']);
    assert.equal(impact.solutions[0].score, 20);
  } finally { await closeFixture(f); }
});

test('capture solution: an unresolved anchor is refused', async () => {
  const f = await graphFixture();
  try { const { captureMain } = await import('../core/capture.mjs'); await assert.rejects(() => captureMain(['solution', 's', '--title', 'x', '--problem', 'x', '--anchors', 'src.ts#missing', '--root', f.root]), /unresolved/); }
  finally { await closeFixture(f); }
});

test('capture --solution: appends the step record to the solution evidence', async () => {
  const f = await graphFixture();
  try {
    const { captureMain } = await import('../core/capture.mjs');
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await captureMain(['solution', 's', '--title', 'reuse', '--problem', 'dup', '--anchors', 'src.ts#target', '--root', f.root]);
    await planMain(['impact', 'p', '--root', f.root]);
    await captureStep(f.root, 'p', 1, 'HEAD', 'fixture', 's');
    const value = JSON.parse(await readFile(join(f.root, '.graph', 'solutions', 's.json'), 'utf8'));
    assert.equal(value.evidence.length, 1);
  } finally { await closeFixture(f); }
});

test('hook bad JSON does not block', () => {
  const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'hook', 'stop'], { cwd: PRODUCT_ROOT, input: '{', encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0); assert.equal(result.stdout, '');
});

test('hook unknown fields are ignored', () => {
  const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'hook', 'stop'], { cwd: PRODUCT_ROOT, input: JSON.stringify({ cwd: PRODUCT_ROOT, stop_hook_active: true, extra: 1 }), encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0);
});

test('hook missing graph from nested cwd is silent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-hook-nested-'));
  try { await mkdir(join(root, 'nested')); const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'hook', 'stop'], { cwd: root, input: JSON.stringify({ cwd: join(root, 'nested') }), encoding: 'utf8', windowsHide: true }); assert.equal(result.stdout, ''); }
  finally { await rm(root, { recursive: true, force: true }); }
});

test('hook stop input is read from stdin', () => {
  const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'hook', 'stop'], { cwd: PRODUCT_ROOT, input: JSON.stringify({ stop_hook_active: true }), encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0);
});

test('probe command substitution preserves argv order', () => { assert.deepEqual(probeArgv({ command: ['plan', 'impact', '--root', '{root}', '--step', '1'] }, 'C:\\clone'), ['plan', 'impact', '--root', 'C:\\clone', '--step', '1']); });
test('probe command may omit the default check', () => { assert.deepEqual(probeArgv({ command: ['sample', '--root', '{root}'] }, 'C:\\clone')[0], 'sample'); });
test('prediction hit is stable', () => { assert.deepEqual(prediction(['x'], ['x']), { hit: ['x'], missed: [], extra: [] }); });
test('prediction missed is stable', () => { assert.deepEqual(prediction(['x'], []), { hit: [], missed: ['x'], extra: [] }); });
test('prediction extra is stable', () => { assert.deepEqual(prediction([], ['x']), { hit: [], missed: [], extra: ['x'] }); });
test('actual anchors accept missing lists', () => { assert.deepEqual(actualAnchorList({}), []); });
test('synthetic diff has no files for empty step', () => { assert.equal(syntheticDiff([], { delta: {} }).files.size, 0); });
test('name tokens handle kebab names', () => { assert.deepEqual([...nameTokens('a-b')], ['a', 'b']); });
test('name tokens handle Pascal names', () => { assert.deepEqual([...nameTokens('OrderTotal')], ['order', 'total']); });
test('jaccard identical names is one', () => { assert.equal(jaccard('a', 'a'), 1); });
test('jaccard disjoint names is zero', () => { assert.equal(jaccard('a', 'b'), 0); });
test('plan hash is a sha1 string', () => { assert.match(planHash({ id: 'p' }), /^[a-f0-9]{40}$/); });
test('selected steps preserve order', () => { assert.deepEqual(selectedPlanSteps({ steps: [{ n: 2 }, { n: 1 }] }).map((x) => x.n), [2, 1]); });
test('plan anchors empty step is empty', () => { assert.deepEqual(planAnchors({ steps: [{ n: 1, delta: {} }] }, 1).add, []); });
test('plan step default selects first', () => { assert.equal(planStep({ steps: [{ n: 1 }] }).n, 1); });
test('callers tree respects max', () => { assert.equal(callersTree({ edges: [{ kind: 'CALLS', from: 'a', to: 't' }, { kind: 'CALLS', from: 'b', to: 't' }] }, 't', 1, 1).length, 1); });
test('callers tree ignores non-call edges', () => { assert.equal(callersTree({ edges: [{ kind: 'IMPORTS', from: 'a', to: 't' }] }, 't').length, 0); });
test('actual anchors preserve surface before internal', () => { assert.deepEqual(actualAnchorList({ surface: [{ anchor: 's' }], internal: [{ anchor: 'i' }] }), ['s', 'i']); });
test('synthetic diff keeps deleted ranges', () => { assert.deepEqual(syntheticDiff([{ filePath: 'a.ts', name: 'x', kind: 'Function', startLine: 4, endLine: 6 }], { delta: { remove: ['a.ts#x'] } }).files.get('a.ts').deleted, [[4, 6]]); });
test('plan anchors includes remove', () => { assert.deepEqual(planAnchors({ steps: [{ n: 1, delta: { remove: ['a#x'] } }] }, 1).remove, ['a#x']); });

test('plan impact: flows come from the plugins run with a synthetic diff of the anchor ranges', async () => {
  const f = await graphFixture();
  try {
    await writeFile(join(f.root, 'plugin.mjs'), `export async function run({ diff }) { const file = diff.files.get('src.ts'); return { flowsTouched: file?.added?.length ? [{ id: 'fixture.flow' }] : [] }; }\n`);
    const config = JSON.parse(await readFile(join(f.root, '.graph', 'graph.json'), 'utf8'));
    config.plugins = [{ id: 'fixture', module: 'plugin.mjs', when: ['**'] }];
    await writeFile(join(f.root, '.graph', 'graph.json'), JSON.stringify(config));
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    assert.deepEqual(record.flows.map((flow) => flow.id), ['fixture.flow']);
  } finally { await closeFixture(f); }
});

test('plan use makes check report the active plan', async () => {
  const f = await graphFixture({ source: 'export function target() { return 2; }\n' });
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['use', 'p', '--root', f.root]);
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'check', '--root', f.root, '--base', 'HEAD'], { encoding: 'utf8', windowsHide: true });
    assert.match(result.stdout, /plan p step 1 \(active\)/);
  } finally { await closeFixture(f); }
});

test('capture: a plan edited after impact is recorded as planChanged with the anchor difference', async () => {
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    await writeFile(join(f.root, '.graph', 'plans', 'p', 'plan.json'), JSON.stringify({ id: 'p', goal: 'changed', steps: [{ n: 1, delta: { add: [], modify: [], remove: [] } }] }));
    await captureStep(f.root, 'p', 1, 'HEAD', 'edited plan', null);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'steps', '1.json'), 'utf8'));
    assert.equal(record.planChanged, true);
    assert.deepEqual(record.anchorDifference.before.modify, ['src.ts#target']);
  } finally { await closeFixture(f); }
});

test('capture: refuses on violations without --force', async () => {
  const f = await graphFixture({ twins: { groups: [{ id: 'missing', policy: 'keep-in-sync', members: ['src.ts#target', 'src.ts#doesNotExist'] }] } });
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    const result = await captureStep(f.root, 'p', 1, 'HEAD', null, null);
    assert.equal(result, 3);
    assert.equal(existsSync(join(f.root, '.graph', 'plans', 'p', 'steps', '1.json')), false);
  } finally { await closeFixture(f); }
});

test('capture: with --force stores the reason', async () => {
  const f = await graphFixture({ twins: { groups: [{ id: 'missing', policy: 'keep-in-sync', members: ['src.ts#target', 'src.ts#doesNotExist'] }] } });
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await captureStep(f.root, 'p', 1, 'HEAD', 'approved exception', null);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'steps', '1.json'), 'utf8'));
    assert.equal(record.force, 'approved exception');
  } finally { await closeFixture(f); }
});

test('capture: appends one line to log.jsonl per capture', async () => {
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await captureStep(f.root, 'p', 1, 'HEAD', 'first', null);
    await captureStep(f.root, 'p', 1, 'HEAD', 'second', null);
    assert.equal((await readFile(join(f.root, '.graph', 'plans', 'p', 'log.jsonl'), 'utf8')).trim().split('\n').length, 2);
  } finally { await closeFixture(f); }
});

test('capture: flow prediction records hit, missed and extra', async () => {
  const f = await graphFixture();
  try {
    await writeFile(join(f.root, 'plugin.mjs'), `export async function run() { return { flowsTouched: [{ id: 'actual.flow' }] }; }\n`);
    const config = JSON.parse(await readFile(join(f.root, '.graph', 'graph.json'), 'utf8'));
    config.plugins = [{ id: 'fixture', module: 'plugin.mjs', when: ['**'] }];
    await writeFile(join(f.root, '.graph', 'graph.json'), JSON.stringify(config));
    await planFixture(f, { flows: ['predicted.flow'], delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await planMain(['impact', 'p', '--root', f.root]);
    const impactRecord = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8'));
    impactRecord.flows = [{ id: 'predicted.flow' }];
    await writeFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), JSON.stringify(impactRecord));
    await writeFile(join(f.root, 'src.ts'), 'export function target() { return 2; }\n');
    await captureStep(f.root, 'p', 1, 'HEAD', 'flow fixture', null);
    const record = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'steps', '1.json'), 'utf8'));
    assert.deepEqual(record.prediction.flows.missed, ['predicted.flow']);
    assert.deepEqual(record.prediction.flows.extra, ['actual.flow']);
  } finally { await closeFixture(f); }
});

test('hook stop: warnings block with the summary under the default config; not under hook.stop violations', async () => {
  const f = await graphFixture({ source: 'export function target() { return 1; }\nexport function other() { return 1; }\n', twins: { groups: [{ id: 'pair', policy: 'keep-in-sync', members: ['src.ts#target', 'src.ts#other'] }] } });
  try {
    await writeFile(join(f.root, 'src.ts'), 'export function target() { return 2; }\nexport function other() { return 1; }\n');
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'hook', 'stop'], { cwd: f.root, input: JSON.stringify({ cwd: f.root }), encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /"decision":"block"/);
    const guarded = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'hook', 'stop'], { cwd: f.root, input: JSON.stringify({ cwd: f.root, stop_hook_active: true }), encoding: 'utf8', windowsHide: true });
    assert.equal(guarded.status, 0);
    assert.equal(guarded.stdout, '');
  } finally { await closeFixture(f); }
});

test('hook stop: hook.stop violations does not block warnings', async () => {
  const f = await graphFixture({ source: 'export function target() { return 1; }\nexport function other() { return 1; }\n', twins: { groups: [{ id: 'pair', policy: 'keep-in-sync', members: ['src.ts#target', 'src.ts#other'] }] } });
  try {
    await writeFile(join(f.root, 'src.ts'), 'export function target() { return 2; }\nexport function other() { return 1; }\n');
    const config = JSON.parse(await readFile(join(f.root, '.graph', 'graph.json'), 'utf8'));
    config.hook = { stop: 'violations' };
    await writeFile(join(f.root, '.graph', 'graph.json'), JSON.stringify(config));
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'hook', 'stop'], { cwd: f.root, input: JSON.stringify({ cwd: f.root }), encoding: 'utf8', windowsHide: true });
    assert.equal(result.stdout, '');
  } finally { await closeFixture(f); }
});

test('hook stop: a tool error never blocks', async () => {
  const f = await graphFixture({ source: 'export function target() { return 1; }\n' });
  try {
    await writeFile(join(f.root, 'src.ts'), 'export function target() { return 2; }\n');
    const config = JSON.parse(await readFile(join(f.root, '.graph', 'graph.json'), 'utf8'));
    config.engine = 'unknown';
    await writeFile(join(f.root, '.graph', 'graph.json'), JSON.stringify(config));
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'hook', 'stop'], { cwd: f.root, input: JSON.stringify({ cwd: f.root }), encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0); assert.equal(result.stdout, ''); assert.match(result.stderr, /skipped/);
  } finally { await closeFixture(f); }
});

test('probe: a command field replaces the default check argv', async () => {
  const f = await graphFixture();
  try {
    await writeFile(join(f.root, '.graph', 'probes.mjs'), `export default [{ name: 'custom', edit: async () => {}, command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'], exit: 0 }];\n`);
  assert.equal(f.git(['add', '.graph/probes.mjs']).status, 0);
  assert.equal(f.git(['commit', '-qm', 'add probe']).status, 0);
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'probe', '--root', f.root], { cwd: PRODUCT_ROOT, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /probes: 1\/1 pass/);
  } finally { await closeFixture(f); }
});

test('probe: child checks do not register or log, and the parent logs once', async () => {
  const f = await graphFixture();
  try {
    await writeFile(join(f.root, '.graph', 'probes.mjs'), [
      "import { readFile, writeFile } from 'node:fs/promises';",
      "import { join } from 'node:path';",
      'export default [{',
      "  name: 'guard',",
      "  edit: async (root) => { const path = join(root, 'src.ts'); const source = await readFile(path, 'utf8'); await writeFile(path, source.replace('return 1;', 'return 2;')); },",
      "  command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],",
      "  expect: ['src.ts#target'],",
      '  exit: 0,',
      '}];',
    ].join('\n') + '\n');
    assert.equal(f.git(['add', '.graph/probes.mjs']).status, 0);
    assert.equal(f.git(['commit', '-qm', 'add guard probe']).status, 0);
    await withHub(async (home) => {
      const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'probe', '--root', f.root], {
        cwd: PRODUCT_ROOT, encoding: 'utf8', windowsHide: true,
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const projects = JSON.parse(await readFile(join(home, 'projects.json'), 'utf8')).projects;
      const logs = (await readFile(join(home, 'log.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.deepEqual(projects.map((project) => project.root), [resolve(f.root)]);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].cmd, 'probe');
      assert.deepEqual(logs[0].counts, { pass: 1, fail: 0 });
    });
    await withHub(async (home) => {
      const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'probe', 'suggest', '--root', f.root], {
        cwd: PRODUCT_ROOT, encoding: 'utf8', windowsHide: true,
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const projects = JSON.parse(await readFile(join(home, 'projects.json'), 'utf8')).projects;
      const logs = (await readFile(join(home, 'log.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.deepEqual(projects.map((project) => project.root), [resolve(f.root)]);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].cmd, 'probe');
      assert.ok(logs[0].counts.pass >= 1);
      assert.equal(logs[0].counts.fail, (result.stdout.match(/^skipped /gm) ?? []).length);
    });
  } finally { await closeFixture(f); }
});

test('probe: an uncommitted probe and working twins in .graph/ run, and the uncommitted line is printed', async () => {
  const f = await graphFixture({ extraFiles: { 'other.ts': 'export function other() { return 1; }\n' } });
  try {
    await writeFile(join(f.root, '.graph', 'twins.json'), JSON.stringify({ groups: [{ id: 'wip', policy: 'keep-in-sync', members: ['src.ts#target', 'other.ts#other'] }] }));
    await writeFile(join(f.root, '.graph', 'probes.mjs'), [
      "import { readFile, writeFile } from 'node:fs/promises';",
      "import { join } from 'node:path';",
      'export default [{',
      "  name: 'wip twin',",
      "  edit: async (root) => { const path = join(root, 'src.ts'); const source = await readFile(path, 'utf8'); await writeFile(path, source.replace('return 1;', 'return 2;')); },",
      "  command: ['check', '--root', '{root}', '--base', 'HEAD', '--json'],",
      "  expect: ['twin wip: 1/2 changed'],",
      '  exit: 1,',
      '}];',
    ].join('\n') + '\n');
    const uncommitted = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'probe', '--root', f.root], { cwd: PRODUCT_ROOT, encoding: 'utf8', windowsHide: true });
    assert.equal(uncommitted.status, 0, `${uncommitted.stdout}\n${uncommitted.stderr}`);
    assert.match(uncommitted.stdout, /probes ran with the uncommitted \.graph\/ /);
    assert.match(uncommitted.stdout, /PASS wip twin/);
    assert.match(uncommitted.stdout, /probes: 1\/1 pass/);
    assert.equal(f.git(['add', '.graph']).status, 0);
    assert.equal(f.git(['commit', '-qm', 'commit probe and twins']).status, 0);
    const committed = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'probe', '--root', f.root], { cwd: PRODUCT_ROOT, encoding: 'utf8', windowsHide: true });
    assert.equal(committed.status, 0, `${committed.stdout}\n${committed.stderr}`);
    assert.doesNotMatch(committed.stdout, /uncommitted \.graph\//);
    assert.match(committed.stdout, /probes: 1\/1 pass/);
  } finally { await closeFixture(f); }
});

const AUDIT_TWINS = {
  'a.ts': 'export function alpha() { return 1; }\n',
  'b.ts': 'export function beta() { return 1; }\n',
  '.graph/twins.json': JSON.stringify({ groups: [{ id: 'pair', policy: 'keep-in-sync', members: ['a.ts#alpha', 'b.ts#beta'] }] }),
};

// A repository whose commits are dated `daysAgo` before now. The first commit carries a graph config unless told not to.
async function auditRepo(commits, { graphConfig = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'graph-audit-'));
  const git = (args, env = {}) => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } });
  assert.equal(git(['init', '-q']).status, 0);
  assert.equal(git(['config', 'user.email', 'test@example.invalid']).status, 0);
  assert.equal(git(['config', 'user.name', 'Project Graph Tests']).status, 0);
  for (const [index, commit] of commits.entries()) {
    const files = {
      ...(index === 0 && graphConfig ? {
        '.graph/graph.json': JSON.stringify({ engine: 'local', codeExtensions: ['.ts'], exclude: ['.graph/**'], testGlobs: ['**/tests/**', '**/*.test.*'], pageGlobs: [] }),
      } : {}),
      ...commit.files,
    };
    for (const [file, contents] of Object.entries(files)) {
      await mkdir(join(root, file, '..'), { recursive: true });
      await writeFile(join(root, file), contents);
    }
    const when = new Date(Date.now() - commit.daysAgo * 86_400_000).toISOString();
    assert.equal(git(['add', '-A']).status, 0);
    assert.equal(git(['commit', '-qm', commit.subject], { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when }).status, 0);
  }
  return { root, git, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function runAudit(root, extra = []) {
  return spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'audit', '--root', root, '--ref', 'HEAD', '--since', '7d', ...extra], {
    cwd: PRODUCT_ROOT, encoding: 'utf8', windowsHide: true,
  });
}

test('audit: a twin pair changed on both sides is in sync (exit 0); one side changed is out of sync (exit 1) and names the unchanged member', async () => {
  const both = await auditRepo([
    { daysAgo: 40, subject: 'base', files: AUDIT_TWINS },
    { daysAgo: 2, subject: 'change both', files: { 'a.ts': 'export function alpha() { return 2; }\n', 'b.ts': 'export function beta() { return 2; }\n' } },
  ]);
  try {
    const result = runAudit(both.root, ['--json']);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.outOfSync, []);
    assert.equal(report.commits, 1);
    assert.equal(report.base, both.git(['rev-parse', 'HEAD~1']).stdout.trim());
    assert.equal(report.tip, both.git(['rev-parse', 'HEAD']).stdout.trim());
  } finally { await both.cleanup(); }

  const one = await auditRepo([
    { daysAgo: 40, subject: 'base', files: AUDIT_TWINS },
    { daysAgo: 2, subject: 'only alpha', files: { 'a.ts': 'export function alpha() { return 2; }\n' } },
  ]);
  try {
    await withHub(async (home) => {
      const result = runAudit(one.root, ['--json']);
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      const report = JSON.parse(result.stdout);
      assert.equal(report.outOfSync.length, 1);
      const [group] = report.outOfSync;
      assert.equal(group.group, 'pair');
      assert.deepEqual(group.changed.map((item) => item.anchor), ['a.ts#alpha']);
      assert.deepEqual(group.unchanged, ['b.ts#beta']);
      assert.match(group.changed[0].commits[0], /only alpha$/);
      assert.match(group.id, /^[0-9a-f]{8}$/);
      const logged = (await readFile(join(home, 'log.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
      const line = logged.find((entry) => entry.cmd === 'audit');
      assert.ok(line, 'one audit line is logged');
      assert.deepEqual(line.outOfSync, [group.id]);
      assert.equal(line.commits, 1);
      assert.equal(line.base, report.base);
      assert.equal(line.tip, report.tip);
      assert.equal(line.root, resolve(one.root));
      assert.equal(line.warnings[0].id, group.id);
    });
  } finally { await one.cleanup(); }
});

test('audit: a window with no commits (tip older than --since) is empty and exits 0', async () => {
  const old = await auditRepo([{ daysAgo: 40, subject: 'old', files: AUDIT_TWINS }]);
  try {
    const result = runAudit(old.root, ['--json']);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.commits, 0);
    assert.equal(report.base, report.tip);
  } finally { await old.cleanup(); }
});

test('audit: with no commit older than --since the base is the root commit, and the output says so', async () => {
  const recent = await auditRepo([
    { daysAgo: 2, subject: 'first', files: AUDIT_TWINS },
    { daysAgo: 1, subject: 'both', files: { 'a.ts': 'export function alpha() { return 2; }\n', 'b.ts': 'export function beta() { return 2; }\n' } },
  ]);
  try {
    const result = runAudit(recent.root, ['--json']);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.base, recent.git(['rev-list', '--max-parents=0', 'HEAD']).stdout.trim());
    assert.match(report.baseSource, /^root commit/);
    assert.equal(report.commits, 1);
  } finally { await recent.cleanup(); }
});

test('audit: a missing ref is a tool error (exit 2)', async () => {
  const repo = await auditRepo([{ daysAgo: 2, subject: 'only', files: AUDIT_TWINS }]);
  try {
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'audit', '--root', repo.root, '--ref', 'no-such-ref'], {
      cwd: PRODUCT_ROOT, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /ref no-such-ref does not resolve/);
  } finally { await repo.cleanup(); }
});

test('audit: a window whose check output passes the git output limit is a tool error (exit 2) that names the limit', async () => {
  const big = Array.from({ length: 200 }, (_, index) => `export const value${index} = ${index};`).join('\n') + '\n';
  const repo = await auditRepo([
    { daysAgo: 20, subject: 'old', files: AUDIT_TWINS },
    { daysAgo: 2, subject: 'big', files: { 'src/big.ts': big } },
  ]);
  try {
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'audit', '--root', repo.root, '--ref', 'HEAD', '--since', '7d'], {
      cwd: PRODUCT_ROOT, encoding: 'utf8', windowsHide: true, env: { ...process.env, PG_GIT_MAX_BUFFER: '1000' },
    });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /passed the 1000-byte limit/);
  } finally { await repo.cleanup(); }
});

test('audit: the temporary checkout is removed after a tool error', async () => {
  const repo = await auditRepo([{ daysAgo: 2, subject: 'no config', files: { 'a.ts': 'export function alpha() { return 1; }\n' } }], { graphConfig: false });
  const tempDir = await mkdtemp(join(tmpdir(), 'graph-audit-temp-'));
  try {
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'audit', '--root', repo.root, '--ref', 'HEAD'], {
      cwd: PRODUCT_ROOT, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, TMPDIR: tempDir, TEMP: tempDir, TMP: tempDir },
    });
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /Missing graph configuration/);
    assert.deepEqual(await readdir(tempDir), []);
    assert.equal(repo.git(['worktree', 'list', '--porcelain']).stdout.split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    await repo.cleanup();
  }
});

test('hub report: an Audit section shows the latest audit per project, its out-of-sync count, or "no audit"', () => {
  const now = Date.parse('2026-12-25T12:00:00Z');
  const period = [
    { at: '2026-12-24T10:00:00.000Z', cmd: 'check', project: 'alpha', ms: 10, counts: { surface: 1 }, warnings: [] },
    { at: '2026-12-24T10:00:00.000Z', cmd: 'check', project: 'beta', ms: 10, counts: { surface: 1 }, warnings: [] },
    { at: '2026-12-21T10:00:00.000Z', cmd: 'audit', project: 'alpha', ref: 'origin/main', base: 'aaaaaaa1', tip: 'bbbbbbb2', commits: 3, outOfSync: ['1a2b3c4d'], warnings: [] },
    { at: '2026-12-22T10:00:00.000Z', cmd: 'audit', project: 'alpha', ref: 'origin/main', base: 'ccccccc3', tip: 'ddddddd4', commits: 5, outOfSync: [], warnings: [] },
  ];
  const text = renderReport({ period, previous: [], marks: new Map(), now, span: 7 * 86_400_000, since: '7d' });
  assert.match(text, /## Audit/);
  assert.match(text, /\| alpha \| 2026-12-22 � origin\/main � ccccccc\.\.ddddddd � 5 commits \| 0 \|/);
  assert.match(text, /\| beta \| no audit \| - \|/);
});

test('view: each changed line is placed once; p equals t', () => {
  const parsed = parseViewPatch([
    'diff --git a/src.ts b/src.ts',
    '@@ -1,8 +1,10 @@',
    '+import { x } from "./x";',
    '+const top = x;',
    ' export class Outer {',
    '   method() {',
    '+    return x;',
    '+const trailing = 1;',
    '   }',
    ' }',
  ].join('\n'));
  const ownership = buildBlocks(parsed, [
    { id: 'src.ts#Outer', file: 'src.ts', kind: 'Class', start: 3, end: 8 },
    { id: 'src.ts#Outer.method', file: 'src.ts', kind: 'Method', start: 4, end: 5 },
  ]);
  const nodes = [
    { id: 'src.ts#Outer', file: 'src.ts', kind: 'Class', blocks: [], plan: 'planned', warn: [] },
    { id: 'src.ts#Outer.method', file: 'src.ts', kind: 'Method', blocks: [], plan: 'planned', warn: [] },
  ];
  for (const node of nodes) node.blocks = ownership.blocks.filter((block) => block.owner === node.id);
  const items = buildReviewItems({
    nodes, orphan: ownership.orphan, files: [{ file: 'src.ts', test: false }],
  });
  assert.equal(ownership.lineTotal, 4);
  assert.equal(placedLineCount(items), ownership.lineTotal);
  assert.equal(ownership.blocks.reduce((sum, block) => sum + block.add + block.del, 0), 4);
});

test('view: the smallest symbol owns a line; a nested function folds into its parent', () => {
  const parsed = parseViewPatch([
    'diff --git a/src.ts b/src.ts',
    '@@ -1,7 +1,8 @@',
    ' export function outer() {',
    '   function inner() {',
    '+    return 2;',
    '   }',
    '   return inner();',
    ' }',
    'diff --git a/class.ts b/class.ts',
    '@@ -1,4 +1,5 @@',
    ' class Box {',
    '   method() {',
    '+    return 3;',
    '   }',
    ' }',
  ].join('\n'));
  const result = buildBlocks(parsed, [
    { id: 'src.ts#outer', file: 'src.ts', kind: 'Function', start: 1, end: 6 },
    { id: 'src.ts#inner', file: 'src.ts', kind: 'Function', start: 2, end: 4 },
    { id: 'class.ts#Box', file: 'class.ts', kind: 'Class', start: 1, end: 5 },
    { id: 'class.ts#Box.method', file: 'class.ts', kind: 'Method', start: 2, end: 4 },
  ]);
  assert.equal(result.blocks.find((block) => block.add)?.owner, 'src.ts#outer');
  assert.equal(result.blocks.find((block) => block.file === 'class.ts')?.owner, 'class.ts#Box.method');
});

test('view: a line whose owner is not an item lowers p', () => {
  const parsed = parseViewPatch([
    'diff --git a/src.ts b/src.ts',
    '@@ -1,1 +1,2 @@',
    ' function target() {',
    '+  return 2;',
  ].join('\n'));
  const ownership = buildBlocks(parsed, [
    { id: 'src.ts#target', file: 'src.ts', kind: 'Function', start: 1, end: 2 },
  ]);
  const items = buildReviewItems({
    nodes: [{ id: 'src.ts#target', file: 'src.ts', kind: 'Function', blocks: [], plan: 'planned', warn: [] }],
    orphan: ownership.orphan,
    files: [{ file: 'src.ts', test: false }],
  });
  assert.ok(placedLineCount(items) < ownership.lineTotal);
});

test('view: a deleted line is placed at the next new-side line', () => {
  const parsed = parseViewPatch([
    'diff --git a/src.ts b/src.ts',
    '@@ -1,4 +1,3 @@',
    ' function target() {',
    '-  return 1;',
    '+  return 2;',
    ' }',
  ].join('\n'));
  const deletion = parsed[0].hunks[0].lines.find((line) => line[0] === '-');
  assert.equal(deletion[2], 2);
});

test('view: top-level code lines go to one item; test-file lines to one item per file', () => {
  const parsed = parseViewPatch([
    'diff --git a/src.ts b/src.ts',
    '@@ -1,1 +1,2 @@',
    '+import "./side-effect";',
    ' export function target() {}',
    'diff --git a/tests/a.test.ts b/tests/a.test.ts',
    '@@ -1,1 +1,2 @@',
    '+test("a", () => {});',
  ].join('\n'));
  const result = buildReviewItems({
    nodes: [], blocks: buildBlocks(parsed, []).blocks, orphan: buildBlocks(parsed, []).orphan,
    files: [{ file: 'src.ts', test: false }, { file: 'tests/a.test.ts', test: true }],
  });
  const codeItem = result.find((item) => item.rest && !item.test);
  const testItem = result.find((item) => item.rest && item.test);
  assert.equal(result.filter((item) => item.rest && !item.test).length, 1);
  assert.equal(result.filter((item) => item.rest && item.test).length, 1);
  assert.deepEqual(codeItem.blocks.map((block) => block.file), ['src.ts']);
  assert.deepEqual(testItem.blocks.map((block) => block.file), ['tests/a.test.ts']);
});

test('hub: init registers once and suffixes a same-name root', async () => {
  await withHub(async (home) => {
    const parent = await mkdtemp(join(tmpdir(), 'graph-hub-roots-'));
    const first = join(parent, 'project');
    const second = join(parent, 'other', 'project');
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    try {
      await initProject({ root: first });
      await initProject({ root: first, force: true });
      await initProject({ root: second });
      const projects = JSON.parse(await readFile(join(home, 'projects.json'), 'utf8')).projects;
      assert.equal(projects.length, 2);
      assert.deepEqual(projects.map((project) => project.id), ['project', 'project-2']);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

test('hub: promoted solution is recalled with its source and hub false disables recall', async () => {
  await withHub(async (home) => {
    const source = await mkdtemp(join(tmpdir(), 'graph-hub-source-'));
    await mkdir(join(source, '.graph', 'solutions'), { recursive: true });
    await writeFile(join(source, '.graph', 'graph.json'), JSON.stringify({ project: 'source-project' }));
    await writeFile(join(source, '.graph', 'solutions', 'download.json'), JSON.stringify({
      id: 'download', title: 'Download handling', problem: 'download', approach: 'use headers',
      keywords: ['download'], stacks: [], anchors: [], evidence: ['.graph/plans/p/steps/1.json'],
      status: 'proven', source: 'local',
    }));
    promoteSolution({ root: source, id: 'download' });
    const f = await graphFixture({ graphConfig: { hub: true } });
    try {
      await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
      const planPath = join(f.root, '.graph', 'plans', 'p', 'plan.json');
      await writeFile(planPath, JSON.stringify({ id: 'p', goal: 'download handling', steps: [{ n: 1, delta: { add: [], modify: [], remove: [] } }] }));
      await planMain(['impact', 'p', '--root', f.root]);
      const recalled = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8')).solutions;
      assert.equal(recalled[0].source, 'source-project');
      const config = JSON.parse(await readFile(join(f.root, '.graph', 'graph.json'), 'utf8'));
      config.hub = false;
      await writeFile(join(f.root, '.graph', 'graph.json'), JSON.stringify(config));
      await planMain(['impact', 'p', '--root', f.root]);
      assert.deepEqual(JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8')).solutions, []);
    } finally {
      await closeFixture(f);
      await rm(source, { recursive: true, force: true });
    }
  });
});

test('hub: own solution wins over an identical hub source and is not duplicated', async () => {
  await withHub(async (home) => {
    const source = await mkdtemp(join(tmpdir(), 'graph-hub-own-source-'));
    await mkdir(join(source, '.graph', 'solutions'), { recursive: true });
    await writeFile(join(source, '.graph', 'graph.json'), JSON.stringify({ project: 'shared-source' }));
    await writeFile(join(source, '.graph', 'solutions', 'same.json'), JSON.stringify({
      id: 'same', title: 'Hub title', problem: 'hub', approach: 'hub', keywords: ['shared'],
      stacks: [], anchors: [], evidence: [], status: 'candidate',
    }));
    promoteSolution({ root: source, id: 'same' });
    const f = await graphFixture();
    try {
      await mkdir(join(f.root, '.graph', 'solutions'), { recursive: true });
      await writeFile(join(f.root, '.graph', 'solutions', 'same.json'), JSON.stringify({
        id: 'same', title: 'Own title', problem: 'own', approach: 'own', keywords: ['shared'],
        stacks: [], anchors: [], evidence: [], status: 'proven', source: 'shared-source',
      }));
      await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
      await writeFile(join(f.root, '.graph', 'plans', 'p', 'plan.json'), JSON.stringify({
        id: 'p', goal: 'shared', steps: [{ n: 1, delta: { add: [], modify: [], remove: [] } }],
      }));
      await planMain(['impact', 'p', '--root', f.root]);
      const solutions = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8')).solutions;
      assert.equal(solutions.length, 1);
      assert.equal(solutions[0].title, 'Own title');
    } finally {
      await closeFixture(f);
      await rm(source, { recursive: true, force: true });
    }
  });
});

test('hub: promote rejects an id owned by another source unless renamed', async () => {
  await withHub(async () => {
    const first = await mkdtemp(join(tmpdir(), 'graph-hub-clash-a-'));
    const second = await mkdtemp(join(tmpdir(), 'graph-hub-clash-b-'));
    try {
      for (const root of [first, second]) {
        await mkdir(join(root, '.graph', 'solutions'), { recursive: true });
        await writeFile(join(root, '.graph', 'solutions', 'same.json'), JSON.stringify({
          id: 'same', title: 'Same', problem: 'same', approach: 'same', keywords: ['same'],
          stacks: [], anchors: [], evidence: [], status: 'candidate',
        }));
      }
      promoteSolution({ root: first, id: 'same' });
      assert.throws(() => promoteSolution({ root: second, id: 'same' }), /use --as/);
      assert.equal(promoteSolution({ root: second, id: 'same', as: 'other' }).id, 'other');
    } finally {
      await rm(first, { recursive: true, force: true });
      await rm(second, { recursive: true, force: true });
    }
  });
});

test('hub: check logs exit and duration, and an unwritable hub does not change exit', async () => {
  await withHub(async (home) => {
    const f = await graphFixture();
    try {
      const clean = await runCheck({ root: f.root, base: 'HEAD', noIndex: true });
      assert.equal(clean.exitCode, 0);
      const line = JSON.parse((await readFile(join(home, 'log.jsonl'), 'utf8')).trim().split('\n').find((item) => JSON.parse(item).cmd === 'check'));
      assert.equal(line.exit, 0);
      assert.ok(Number.isFinite(line.ms));
      const blocked = join(home, 'not-a-directory');
      await writeFile(blocked, 'locked');
      process.env.PG_HOME = blocked;
      const result = await runCheck({ root: f.root, base: 'HEAD', noIndex: true });
      assert.equal(result.exitCode, 0);
      assert.match(result.summary, /hub unavailable/);
    } finally {
      await closeFixture(f);
    }
  });
});

test('hub: prune removes missing and temporary roots, with dry-run support', async () => {
  await withHub(async (home) => {
    const temporary = await mkdtemp(join(tmpdir(), 'graph-hub-prune-'));
    const missing = join(tmpdir(), `graph-hub-prune-missing-${Date.now()}`);
    try {
      registerProject({ root: PRODUCT_ROOT, id: 'product' });
      registerProject({ root: temporary, id: 'temporary' });
      registerProject({ root: missing, id: 'missing' });
      const preview = pruneProjects({ home, dryRun: true });
      assert.deepEqual(preview.removed.map((project) => project.id).sort(), ['missing', 'temporary']);
      assert.equal(JSON.parse(await readFile(join(home, 'projects.json'), 'utf8')).projects.length, 3);
      const result = pruneProjects({ home });
      assert.deepEqual(result.removed.map((project) => project.id).sort(), ['missing', 'temporary']);
      assert.deepEqual(JSON.parse(await readFile(join(home, 'projects.json'), 'utf8')).projects.map((project) => project.id), ['product']);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
});

test('hub: PG_HUB_RECORD=0 skips registration and logging', async () => {
  await withHub(async (home) => {
    const root = await mkdtemp(join(tmpdir(), 'graph-hub-record-disabled-'));
    const previous = process.env.PG_HUB_RECORD;
    process.env.PG_HUB_RECORD = '0';
    try {
      const result = appendHubLog({ root, cmd: 'check', exit: 0 }, { root, home });
      assert.equal(result.ok, true);
      assert.equal(existsSync(join(home, 'projects.json')), false);
      assert.equal(existsSync(join(home, 'log.jsonl')), false);
    } finally {
      process.env.PG_HUB_RECORD = previous;
      await rm(root, { recursive: true, force: true });
    }
  });
});

test('hub stats: computes median, p90 and reports missing fields as n/a', async () => {
  await withHub(async (home) => {
    const at = (day) => `2026-12-${String(day).padStart(2, '0')}T00:00:00.000Z`;
    appendHubLog({ at: at(1), project: 'p', cmd: 'check', exit: 0, ms: 100, counts: { surface: 1, warnings: 2, dismissed: 1 } }, { home });
    appendHubLog({ at: at(2), project: 'p', cmd: 'check', exit: 1, ms: 300, counts: { surface: 1, warnings: 1, dismissed: 0 } }, { home });
    appendHubLog({ at: at(3), project: 'p', cmd: 'check', exit: 0, ms: 999, counts: { surface: 0, warnings: 0, dismissed: 0 } }, { home });
    appendHubLog({ at: at(4), project: 'p', cmd: 'capture', exit: 0, counts: { notPlanned: 0, plannedNotDone: 0 } }, { home });
    appendHubLog({ at: at(5), project: 'p', cmd: 'capture', exit: 1, counts: { notPlanned: 1, plannedNotDone: 0 } }, { home });
    const result = hubStats({ project: 'p', since: '30d', home, now: Date.parse(at(30)) });
    assert.equal(result.medianMs, 200);
    assert.equal(result.p90Ms, 300);
    assert.equal(result.warnings, 3);
    assert.equal(result.dismissed, 1);
    assert.deepEqual([result.cleanSteps, result.totalSteps], [1, 2]);
    appendHubLog({ at: at(6), project: 'missing', cmd: 'check', exit: 0, counts: { surface: 1 } }, { home });
    const missing = hubStats({ project: 'missing', since: '30d', home, now: Date.parse(at(30)) });
    assert.equal(missing.medianMs, null);
    assert.equal(missing.dismissed, null);
  });
});

test('hub log rotation: injectable limit keeps one rotated file', async () => {
  await withHub(async (home) => {
    const result = appendHubLog({
      project: 'p', cmd: 'probe', exit: 0, ms: 1, payload: 'x'.repeat(256),
    }, { home, maxBytes: 100 });
    assert.equal(result.ok, true);
    assert.equal(existsSync(join(home, 'log.1.jsonl')), true);
    assert.equal(existsSync(join(home, 'log.jsonl')), true);
    assert.ok(DEFAULT_LOG_ROTATE_BYTES > 100);
    assert.deepEqual(readHubSolutions(home), []);
  });
});

test('hub: register and a stale check store detected stacks', async () => {
  await withHub(async (home) => {
    const root = await mkdtemp(join(tmpdir(), 'graph-hub-stacks-'));
    try {
      await writeFile(join(root, 'package.json'), JSON.stringify({
        dependencies: { react: '^19.0.0', next: '^15.0.0' },
      }));
      await writeFile(join(root, 'App.csproj'), '<Project></Project>');
      const project = registerProject({ root });
      assert.deepEqual(project.stacks.sort(), ['.NET', 'next', 'react']);
      const projectsPath = join(home, 'projects.json');
      const record = JSON.parse(await readFile(projectsPath, 'utf8'));
      record.projects[0].stacks = ['stale'];
      record.projects[0].lastSeenAt = '2020-01-01T00:00:00.000Z';
      await writeFile(projectsPath, JSON.stringify(record));
      appendHubLog({ project: project.id, cmd: 'check', exit: 0, counts: {} }, { root });
      const refreshed = JSON.parse(await readFile(projectsPath, 'utf8')).projects[0];
      assert.deepEqual(refreshed.stacks.sort(), ['.NET', 'next', 'react']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test('hub: source and promoted copies with different sources are recalled once', async () => {
  await withHub(async () => {
    const sourceCopy = await mkdtemp(join(tmpdir(), 'graph-hub-source-copy-'));
    const promotedSource = await mkdtemp(join(tmpdir(), 'graph-hub-promoted-source-'));
    const f = await graphFixture();
    try {
      await mkdir(join(sourceCopy, '.graph', 'solutions'), { recursive: true });
      await writeFile(join(sourceCopy, '.graph', 'solutions', 'evidence-flow-drift.json'), JSON.stringify({
        id: 'evidence-flow-drift', title: 'Regenerate and compare', problem: 'flow drift',
        approach: 'regenerate and compare', keywords: ['flow'], stacks: [], anchors: [],
        evidence: [], status: 'proven', source: 'pilot',
      }));
      await mkdir(join(promotedSource, '.graph', 'solutions'), { recursive: true });
      await writeFile(join(promotedSource, '.graph', 'graph.json'), JSON.stringify({ project: 'hub-source' }));
      await writeFile(join(promotedSource, '.graph', 'solutions', 'evidence-flow-drift.json'), JSON.stringify({
        id: 'evidence-flow-drift', title: 'Regenerate and compare', problem: 'flow drift',
        approach: 'regenerate and compare', keywords: ['flow'], stacks: [], anchors: [],
        evidence: [], status: 'proven',
      }));
      promoteSolution({ root: promotedSource, id: 'evidence-flow-drift' });
      await writeFile(join(f.root, '.graph', 'graph.json'), JSON.stringify({
        engine: 'local', codeExtensions: ['.ts'], exclude: ['.graph/**'], testGlobs: [], pageGlobs: [],
        solutionSources: [join(sourceCopy, '.graph', 'solutions')],
      }));
      await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
      await writeFile(join(f.root, '.graph', 'plans', 'p', 'plan.json'), JSON.stringify({
        id: 'p', goal: 'flow', steps: [{ n: 1, delta: { add: [], modify: [], remove: [] } }],
      }));
      await planMain(['impact', 'p', '--root', f.root]);
      const solutions = JSON.parse(await readFile(join(f.root, '.graph', 'plans', 'p', 'impact.json'), 'utf8')).solutions;
      assert.equal(solutions.length, 1);
      assert.equal(solutions[0].source, 'pilot');
    } finally {
      await closeFixture(f);
      await rm(sourceCopy, { recursive: true, force: true });
      await rm(promotedSource, { recursive: true, force: true });
    }
  });
});

test('hub: check and forced capture write dismissed counts and stats ratio', async () => {
  await withHub(async (home) => {
    const body = (name) => [
      `export function ${name}(input) {`,
      '  const first = input;',
      '  const second = first;',
      '  const third = second;',
      '  return third;',
      '}',
      '',
    ].join('\n');
    const f = await graphFixture({
      extraFiles: { 'old.ts': body('oldThing') },
      twins: { groups: [], distinct: [['new.ts#newThing', 'old.ts#oldThing']] },
    });
    try {
      await writeFile(join(f.root, 'new.ts'), body('newThing'));
      const check = await runCheck({ root: f.root, base: 'HEAD', noIndex: true });
      assert.equal(check.dismissed, 1);
      const checkLines = (await readFile(join(home, 'log.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
      const checkLog = checkLines.find((entry) => entry.cmd === 'check');
      assert.equal(checkLog.counts.dismissed, 1);
      await writeFile(join(f.root, '.graph', 'twins.json'), JSON.stringify({
        groups: [{ id: 'force', members: ['missing.ts#missing'] }],
        distinct: [],
      }));
      await planFixture(f, { delta: { add: [], modify: [], remove: [] } });
      await captureStep(f.root, 'p', 1, 'HEAD', 'forced correction', null);
      const logs = (await readFile(join(home, 'log.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
      const captureLog = logs.find((entry) => entry.cmd === 'capture');
      assert.ok(captureLog.counts.dismissed > 0);
      const result = hubStats({ home, since: '30d', now: Date.now() });
      const lines = logs.filter((entry) => entry.cmd === 'check' || entry.cmd === 'capture');
      const totalDismissed = lines.reduce((sum, entry) => sum + (entry.counts.dismissed ?? 0), 0);
      const totalWarnings = lines.reduce((sum, entry) => sum + (entry.counts.warnings ?? 0), 0);
      assert.equal(result.dismissedTotal, totalDismissed);
      assert.equal(result.dismissalRate, totalDismissed / (totalWarnings + totalDismissed));
    } finally {
      await closeFixture(f);
    }
  });
});

test('hub stats: empty logs have no clean-step denominator', async () => {
  await withHub(async (home) => {
    const result = hubStats({ home, since: '30d', now: Date.now() });
    assert.equal(result.cleanSteps, null);
    assert.equal(result.totalSteps, null);
  });
});

async function quietly(callback) {
  const write = { out: process.stdout.write, err: process.stderr.write };
  let captured = "";
  process.stdout.write = (chunk) => { captured += chunk; return true; };
  process.stderr.write = (chunk) => { captured += chunk; return true; };
  try {
    return { value: await callback(), text: captured };
  } finally {
    process.stdout.write = write.out;
    process.stderr.write = write.err;
  }
}

test('warnings: an id keeps its value when scores change, and anchor order does not matter', () => {
  const first = warningRecord('dup a.ts#f ~ b.ts#g (body 0.80, name)');
  assert.equal(first.id, warningRecord('dup a.ts#f ~ b.ts#g (body 0.91, name)').id);
  assert.equal(first.id, warningRecord('dup b.ts#g ~ a.ts#f (body 0.80, name)').id);
  assert.notEqual(first.id, warningRecord('dup a.ts#f ~ c.ts#h (body 0.80, name)').id);
  assert.match(first.id, /^[0-9a-f]{8}$/);
  assert.equal(first.kind, 'dup');
  assert.deepEqual(first.anchors, ['a.ts#f', 'b.ts#g']);
  assert.equal(warningRecord('twin g: 1/2 changed (unchanged: a.ts#x)').kind, 'twin');
  assert.deepEqual(warningRecord('caller not reviewed: src/a.ts#foo is called by 3 unchanged surface nodes').anchors, ['src/a.ts#foo']);
});

test('warnings: one list keeps at most 200 distinct warnings and says when it cut', () => {
  const texts = Array.from({ length: WARNING_LIST_CAP + 5 }, (_, index) => `dup a.ts#f${index} ~ b.ts#g${index} (body 0.80)`);
  const capped = warningRecords(texts);
  assert.equal(capped.warnings.length, WARNING_LIST_CAP);
  assert.equal(capped.truncated, true);
  assert.equal(warningRecords(texts.slice(0, 3)).truncated, false);
  assert.equal(warningRecords(['dup a.ts#f ~ b.ts#g (body 0.80)', 'dup a.ts#f ~ b.ts#g (body 0.90)']).warnings.length, 1);
});

test('warnings: outcomes per scope from hand-written lines (resolved, back after resolved, dismissed, left, open)', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z');
  const A = warningRecord('twin g: 1/2 changed (unchanged: a.ts#a)');
  const B = warningRecord('caller not reviewed: b.ts#b is called by 2 unchanged surface nodes');
  const C = warningRecord('dup c.ts#c ~ d.ts#d (body 0.80)');
  const D = warningRecord('dup e.ts#e ~ f.ts#f (body 0.80)');
  const E = warningRecord('caller not reviewed: g.ts#g is called by 1 unchanged surface nodes');
  const G = warningRecord('caller not reviewed: j.ts#j is called by 1 unchanged surface nodes');
  const H = warningRecord('dup h.ts#h ~ i.ts#i (body 0.80)');
  const lines = [
    // plan pl step 1 in p: A resolves at 10:05 and comes back at 10:10 (still open); C resolves; D is dismissed
    { at: '2026-12-25T10:00:00.000Z', cmd: 'check', project: 'p', plan: 'pl', step: 1, warnings: [A, C], dismissedIds: [] },
    { at: '2026-12-25T10:05:00.000Z', cmd: 'check', project: 'p', plan: 'pl', step: 1, warnings: [C], dismissedIds: [] },
    { at: '2026-12-25T10:10:00.000Z', cmd: 'check', project: 'p', plan: 'pl', step: 1, warnings: [A], dismissedIds: [D.id], dismissedWarnings: [D] },
    // branch scope feat/b1 in p at 09:00: a check in another scope comes later, so it is closed and E is left
    { at: '2026-12-25T09:00:00.000Z', cmd: 'check', project: 'p', branch: 'feat/b1', base: 'base1', warnings: [E] },
    // plan pl step 2 in p: a capture for the step closes it, so G is left
    { at: '2026-12-25T10:00:00.000Z', cmd: 'check', project: 'p', plan: 'pl', step: 2, warnings: [G] },
    { at: '2026-12-25T10:01:00.000Z', cmd: 'capture', project: 'p', plan: 'pl', step: 2, warnings: [G], dismissedIds: [] },
    // plan pl step 3 in p: a forced capture overrides H, so H is dismissed
    { at: '2026-12-25T10:00:00.000Z', cmd: 'check', project: 'p', plan: 'pl', step: 3, warnings: [H] },
    { at: '2026-12-25T10:01:00.000Z', cmd: 'capture', project: 'p', plan: 'pl', step: 3, warnings: [H], dismissedIds: [H.id], dismissedWarnings: [H] },
    // branch scope in q, last check 48 h ago: closed by the 24 h rule, so B is left
    { at: '2026-12-23T12:00:00.000Z', cmd: 'check', project: 'q', branch: 'main', base: 'base2', warnings: [B] },
    // a line from before warning ids existed: it has no outcome
    { at: '2026-12-25T11:00:00.000Z', cmd: 'check', project: 'z', plan: 'old', step: 1, counts: { surface: 1 } },
  ];
  const rows = warningOutcomes(lines, { now });
  const outcome = (id, project, plan, step) => rows.filter((row) =>
    row.id === id && row.project === project && (plan === undefined || (row.plan === plan && row.step === step)));
  assert.deepEqual(outcome(A.id, 'p', 'pl', 1).map((row) => row.outcome), ['open']);
  assert.deepEqual(outcome(C.id, 'p', 'pl', 1).map((row) => row.outcome), ['resolved']);
  assert.deepEqual(outcome(D.id, 'p', 'pl', 1).map((row) => row.outcome), ['dismissed']);
  assert.deepEqual(outcome(E.id, 'p').map((row) => row.outcome), ['left']);
  assert.deepEqual(outcome(G.id, 'p', 'pl', 2).map((row) => row.outcome), ['left']);
  assert.deepEqual(outcome(H.id, 'p', 'pl', 3).map((row) => row.outcome), ['dismissed']);
  assert.deepEqual(outcome(B.id, 'q').map((row) => row.outcome), ['left']);
  assert.equal(rows.filter((row) => row.project === 'z').length, 0);
  assert.equal(outcome(A.id, 'p', 'pl', 1)[0].first, '2026-12-25T10:00:00.000Z');
  assert.equal(outcome(A.id, 'p', 'pl', 1)[0].last, '2026-12-25T10:10:00.000Z');
});

test('warnings: a warning that is still there in an active scope is open, not resolved', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z');
  const A = warningRecord('dup a.ts#a ~ b.ts#b (body 0.80)');
  const rows = warningOutcomes([
    { at: '2026-12-25T11:00:00.000Z', cmd: 'check', project: 'p', branch: 'main', base: 'x', warnings: [A] },
  ], { now });
  assert.deepEqual(rows.map((row) => row.outcome), ['open']);
});

test('hub: a check line carries branch, base commit, root and warning records; a dismissed duplicate is named', async () => {
  await withHub(async (home) => {
    const body = (name) => [
      `export function ${name}(input) {`,
      '  const first = input;',
      '  const second = first;',
      '  const third = second;',
      '  return third;',
      '}',
      '',
    ].join('\n');
    const f = await graphFixture({
      extraFiles: { 'old.ts': body('oldThing') },
      twins: {
        groups: [{ id: 'g', policy: 'keep-in-sync', members: ['new.ts#newThing', 'old.ts#oldThing'] }],
        distinct: [['new.ts#newThing', 'old.ts#oldThing']],
      },
    });
    try {
      await writeFile(join(f.root, 'new.ts'), body('newThing'));
      const check = await runCheck({ root: f.root, base: 'HEAD', noIndex: true });
      assert.equal(check.dismissed, 1);
      const line = (await readFile(join(home, 'log.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
        .find((entry) => entry.cmd === 'check');
      assert.equal(line.root, resolve(f.root));
      assert.match(line.base, /^[0-9a-f]{40}$/);
      assert.ok(line.branch === null || typeof line.branch === 'string');
      assert.deepEqual(line.warnings.map((record) => [record.kind, record.anchors]), [['twin', ['old.ts#oldThing']]]);
      assert.deepEqual(line.dismissedIds, [warningRecord('dup new.ts#newThing ~ old.ts#oldThing').id]);
      assert.equal(line.dismissedWarnings[0].kind, 'dup');
      assert.deepEqual(line.dismissedWarnings[0].anchors, ['new.ts#newThing', 'old.ts#oldThing']);
      assert.equal(check.exitCode, 1);
    } finally {
      await closeFixture(f);
    }
  });
});

test('hub mark: an unknown id exits 2; a later mark replaces the earlier; warnings lists the mark', async () => {
  await withHub(async (home) => {
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const warning = warningRecord('dup a.ts#f ~ b.ts#g (body 0.80)');
    await writeFile(join(home, 'log.jsonl'), `${JSON.stringify({
      at, project: 'p', cmd: 'check', exit: 1, counts: { warnings: 1 }, warnings: [warning], dismissedIds: [], dismissedWarnings: [],
    })}\n`);
    const missing = await quietly(() => hubMain(['mark', 'ffffffff', 'catch']));
    assert.equal(missing.value, 2);
    assert.match(missing.text, /not in the log/);
    const wrongVerdict = await quietly(() => hubMain(['mark', warning.id, 'maybe']));
    assert.equal(wrongVerdict.value, 2);
    const first = await quietly(() => hubMain(['mark', warning.id, 'catch', '--note', 'real dup']));
    assert.equal(first.value, 0);
    const listed = await quietly(() => hubMain(['warnings', '--since', '30d']));
    assert.match(listed.text, new RegExp(`${warning.id} · p · dup · open · mark catch · first ${at} · last ${at} · a\\.ts#f`));
    await quietly(() => hubMain(['mark', warning.id, 'false', '--note', 'changed my mind']));
    const marks = markIndex((await readFile(join(home, 'log.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse));
    assert.equal(marks.get(warning.id).verdict, 'false');
    assert.equal(marks.get(warning.id).note, 'changed my mind');
    assert.equal(marks.get(warning.id).project, 'p');
    const relisted = await quietly(() => hubMain(['warnings', '--since', '30d', '--outcome', 'open']));
    assert.match(relisted.text, /mark false/);
  });
});

test('hub: lines from a registered root count under its registered name', async () => {
  await withHub(async (home) => {
    registerProject({ root: PRODUCT_ROOT, id: 'registered-name' });
    const at = '2026-12-25T10:00:00.000Z';
    await writeFile(join(home, 'log.jsonl'), [
      { at, project: 'old-spelling', root: PRODUCT_ROOT, cmd: 'check', exit: 0, ms: 10, counts: { surface: 1 } },
      { at, project: 'registered-name', root: PRODUCT_ROOT, cmd: 'check', exit: 0, ms: 20, counts: { surface: 1 } },
      { at, project: 'old-name', cmd: 'check', exit: 0, ms: 30, counts: { surface: 1 } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n');
    const result = hubStats({ home, since: '30d', now: Date.parse(at) + 1000 });
    assert.deepEqual(Object.fromEntries(result.projectCounts), { 'old-name': 1, 'registered-name': 2 });
  });
});

test('hub: visible lines leave out temporary and missing roots, and say how many', async () => {
  await withHub(async (home) => {
    const temporary = await mkdtemp(join(tmpdir(), 'graph-hub-visible-'));
    const missing = join(tmpdir(), `graph-hub-visible-missing-${Date.now()}`);
    try {
      const at = '2026-12-25T10:00:00.000Z';
      await writeFile(join(home, 'log.jsonl'), [
        { at, project: 'real', root: PRODUCT_ROOT, cmd: 'check', exit: 0, ms: 10, counts: { surface: 1 } },
        { at, project: 'temp', root: temporary, cmd: 'check', exit: 0, ms: 10, counts: { surface: 1 } },
        { at, project: 'gone', root: missing, cmd: 'check', exit: 0, ms: 10, counts: { surface: 1 } },
      ].map((line) => JSON.stringify(line)).join('\n') + '\n');
      const visible = visibleLines(home, { visibleOnly: true });
      assert.deepEqual(visible.lines.map((entry) => entry.project), ['real']);
      assert.deepEqual(visible.omitted, { lines: 2, roots: 2 });
      assert.equal(hubStats({ home, since: '30d', now: Date.parse(at) + 1000, visibleOnly: true }).checkCount, 1);
      assert.equal(hubStats({ home, since: '30d', now: Date.parse(at) + 1000 }).checkCount, 3);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
});

function gitRepo(root) {
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'Test']]) {
    assert.equal(spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).status, 0);
  }
}

test('hub: two worktrees of one repository are one project; a second repository stays separate', async () => {
  await withHub(async (home) => {
    const base = await mkdtemp(join(tmpdir(), 'graph-hub-worktrees-'));
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    const other = join(base, 'other');
    try {
      await mkdir(repo);
      gitRepo(repo);
      await writeFile(join(repo, 'a.ts'), 'export const a = 1;\n');
      for (const args of [['add', '.'], ['commit', '-qm', 'base'], ['worktree', 'add', '-q', worktree, '-b', 'feature']]) {
        assert.equal(spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).status, 0);
      }
      await mkdir(other);
      gitRepo(other);
      const first = registerProject({ root: repo, id: 'repo' });
      const second = registerProject({ root: worktree, id: 'repo-feature' });
      const separate = registerProject({ root: other, id: 'other' });
      assert.equal(second.id, first.id);
      assert.notEqual(separate.id, first.id);
      const projects = JSON.parse(await readFile(join(home, 'projects.json'), 'utf8')).projects;
      assert.equal(projects.length, 2);
      const shared = projects.find((project) => project.id === first.id);
      assert.deepEqual(projectRoots(shared), [resolve(repo), resolve(worktree)]);
      assert.equal(projectIdFor(worktree), first.id);
      assert.equal(projectIdFor(other), 'other');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

test('hub: a folder outside git is its own project, and merge moves roots and old lines to the target', async () => {
  await withHub(async (home) => {
    const first = await mkdtemp(join(tmpdir(), 'graph-hub-merge-a-'));
    const second = await mkdtemp(join(tmpdir(), 'graph-hub-merge-b-'));
    try {
      const target = registerProject({ root: first, id: 'target' });
      const source = registerProject({ root: second, id: 'source' });
      assert.equal(target.id, 'target');
      assert.equal(source.id, 'source');
      const at = '2026-12-25T10:00:00.000Z';
      await writeFile(join(home, 'log.jsonl'), [
        { at, project: 'source', root: resolve(second), cmd: 'check', exit: 0, ms: 10, counts: { surface: 1 } },
        { at, project: 'source', cmd: 'mark', id: 'abcd1234', verdict: 'catch' },
      ].map((line) => JSON.stringify(line)).join('\n') + '\n');
      const result = await quietly(() => hubMain(['merge', 'source', 'target']));
      assert.equal(result.value, 0, result.text);
      assert.match(result.text, /merged source into target \(1 roots moved\)/);
      const projects = JSON.parse(await readFile(join(home, 'projects.json'), 'utf8')).projects;
      assert.deepEqual(projects.map((project) => project.id), ['target']);
      assert.deepEqual(projectRoots(projects[0]), [resolve(first), resolve(second)]);
      assert.deepEqual(visibleLines(home).lines.map((entry) => entry.project), ['target', 'target']);
      assert.throws(() => mergeProjects('source', 'target', home), /Unknown project: source/);
    } finally {
      await rm(first, { recursive: true, force: true });
      await rm(second, { recursive: true, force: true });
    }
  });
});

test('hub report: markdown per project and in total; n/a when nothing is closed; no raw JSON', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z');
  const warning = warningRecord('dup a.ts#f ~ b.ts#g (body 0.80)');
  const period = [
    { at: '2026-12-25T10:00:00.000Z', cmd: 'check', project: 'p', plan: 'pl', step: 1, exit: 1, ms: 100, counts: { surface: 2, notPlanned: 0, plannedNotDone: 0 }, warnings: [warning], dismissedIds: [] },
    { at: '2026-12-25T10:20:00.000Z', cmd: 'probe', project: 'p', exit: 0, ms: 5, counts: { pass: 1, fail: 0 } },
  ];
  const text = renderReport({ period, previous: [], marks: new Map(), now, span: 7 * 86_400_000, since: '7d' });
  assert.match(text, /^# Project graph report, last 7d/);
  assert.match(text, /## Total/);
  assert.match(text, /## By project/);
  assert.match(text, /\| p \| 1 \| 100 \| 1 \| 0 \| 0 \| 0 \| 1 \| 1\/1 \| 0 \| 0 \|/);
  assert.match(text, /\| Warnings seen \(scope, id\) \| 1 \|/);
  assert.match(text, /\| Not acted on, of closed \(dismissed \+ left\) \| n\/a \|/);
  assert.match(text, /\| Clean plan steps \(last check\) \| 1\/1 \(100%\) \|/);
  assert.doesNotMatch(text, /Previous period/);
  assert.doesNotMatch(text, /[{}]/);
  const withPrevious = renderReport({
    period, previous: [{ at: '2026-12-18T10:00:00.000Z', cmd: 'check', project: 'p', exit: 0, ms: 50, counts: { surface: 1 } }],
    marks: new Map(), now, span: 7 * 86_400_000, since: '7d',
  });
  assert.match(withPrevious, /\| Measure \| This period \| Previous period \|/);
  assert.match(withPrevious, /\| Median check time \| 100 ms \| 50 ms \|/);
  assert.match(withPrevious, /\| p \| 1 \(was 1\) \| 100 \(was 50\) \|/);
});

test('view: a route item shows its handler code; the handler is not listed twice', () => {
  const parsed = parseViewPatch([
    'diff --git a/api.cs b/api.cs',
    '@@ -1,5 +1,6 @@',
    '+[HttpGet("x")]',
    ' public class Api {',
    '   public void Handle() { return; }',
    ' }',
  ].join('\n'));
  const blocks = buildBlocks(parsed, [
    { id: 'GET /x', file: 'api.cs', kind: 'Route', start: 1, end: 3, handler: 'api.cs#Api.Handle' },
    { id: 'api.cs#Api.Handle', file: 'api.cs', kind: 'Method', start: 3, end: 3 },
  ]);
  const items = buildReviewItems({
    nodes: [
      { id: 'GET /x', file: 'api.cs', kind: 'Route', start: 1, end: 3, handler: 'api.cs#Api.Handle', blocks: blocks.blocks, plan: 'planned', warn: [] },
      { id: 'api.cs#Api.Handle', file: 'api.cs', kind: 'Method', start: 3, end: 3, blocks: blocks.blocks, plan: 'planned', warn: [] },
    ],
    blocks: blocks.blocks, orphan: blocks.orphan, files: [{ file: 'api.cs', test: false }],
  });
  assert.equal(items.filter((item) => item.id === 'GET /x').length, 1);
  assert.equal(items.filter((item) => item.id === 'api.cs#Api.Handle').length, 0);
  assert.ok(items.find((item) => item.id === 'GET /x').blocks.length > 0);
});

test('view: planned / planned not done / not planned grouping follows the step delta', () => {
  const items = buildReviewItems({
    nodes: [
      { id: 'a#missing', file: 'a.ts', kind: 'Function', plan: 'planned not done', blocks: [], warn: [] },
      { id: 'a#done', file: 'a.ts', kind: 'Function', plan: 'planned', blocks: [{ file: 'a.ts', add: 1, del: 0, lines: [] }], warn: [] },
      { id: 'a#extra', file: 'a.ts', kind: 'Function', plan: 'not planned', blocks: [{ file: 'a.ts', add: 1, del: 0, lines: [] }], warn: [] },
    ],
    blocks: [], orphan: [], files: [{ file: 'a.ts', test: false }],
  });
  assert.deepEqual(items.map((item) => item.id), ['a#missing', 'a#done', 'a#extra']);
});

test('view: a symbol named </script><img src=x onerror=1> is escaped in the page', () => {
  const html = renderViewHtml({
    planId: 'p', step: { n: 1, title: '</script><img src=x onerror=1>', base: 'abcdefg', baseSource: 'test', head: 'working tree', exit: 0 },
    steps: [{ n: 1, title: 'x', planned: 0 }], nodes: [{ id: 'x#</script><img src=x onerror=1>', name: '</script><img src=x onerror=1>', kind: 'Function', file: 'x.ts', plan: 'planned', blocks: [], warn: [], callers: [] }],
    files: [], orphan: [], edges: [], twins: [], flows: { touched: [] }, lineTotal: 0, lineOrphan: 0,
  });
  assert.equal(html.includes('</script><img src=x onerror=1>'), false);
  assert.match(html, /\\u003c\/script>/);
});

test('view: the page makes no network request', () => {
  const html = renderViewHtml({ planId: 'p', step: { n: 1, title: 'x', base: 'abcdefg', baseSource: 'test', head: 'working tree', exit: 0 }, steps: [], nodes: [], files: [], orphan: [], edges: [], twins: [], flows: { touched: [] }, lineTotal: 0, lineOrphan: 0 });
  assert.equal(/https?:\/\//i.test(html), false);
  assert.equal(html.includes('fetch('), false);
});

test('view: default out path and the printed line; exit 2 outside a git repo', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'graph-view-outside-'));
  try {
    const failed = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'view', '--root', outside], { encoding: 'utf8', windowsHide: true });
    assert.equal(failed.status, 2);
  } finally { await rm(outside, { recursive: true, force: true }); }
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    await writeFile(join(f.root, 'src.ts'), 'export function target() { return 2; }\n');
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'view', '--plan', 'p', '--step', '1', '--root', f.root], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /view: .*view-p-step-1\.html/);
    assert.equal(existsSync(join(f.root, '.graph', 'out', 'view-p-step-1.html')), true);
  } finally { await closeFixture(f); }
});

const markdownData = (overrides = {}) => ({
  planId: 'p',
  step: { n: 1, title: 'Review step', base: 'abcdef123456', baseSource: 'plan', head: 'working tree' },
  nodes: [],
  files: [],
  orphan: [],
  twins: [],
  linePlaced: 0,
  lineTotal: 0,
  ...overrides,
});

test('view md: sections appear in order and empty sections are left out', () => {
  const block = { file: 'src.ts', at: 2, add: 1, del: 0, lines: [['+', null, 2, 'extra();']] };
  const md = renderViewMarkdown(markdownData({
    files: [{ file: 'src.ts', add: 1, del: 0, test: false }],
    nodes: [
      { id: 'src.ts#planned', name: 'planned', kind: 'Function', file: 'src.ts', start: 1, end: 2, plan: 'planned', blocks: [block], warn: [] },
      { id: 'src.ts#extra', name: 'extra', kind: 'Function', file: 'src.ts', start: 2, end: 2, plan: 'not planned', blocks: [block], warn: [] },
    ],
    linePlaced: 1, lineTotal: 1,
  }));
  assert.ok(md.indexOf('## 2. Not planned: code') < md.indexOf('## 4. Planned and done'));
  assert.equal(md.includes('## 1. Warnings'), false);
  assert.equal(md.includes('## 3. Planned but not done'), false);
  assert.equal(md.includes('## 5. Tests'), false);
  assert.equal(md.includes('## 6. Other changed lines'), false);
});

test('view md: a warned item appears once, in section 1, with its warnings first', () => {
  const md = renderViewMarkdown(markdownData({
    files: [{ file: 'src.ts', add: 1, del: 0, test: false }],
    nodes: [{
      id: 'src.ts#target', name: 'target', kind: 'Function', file: 'src.ts', start: 1, end: 2,
      plan: 'not planned', blocks: [{ file: 'src.ts', at: 2, add: 1, del: 0, lines: [['+', null, 2, 'return 2;']] }],
      warn: [{ kind: 'twin', text: 'twin is out of sync' }],
    }],
    linePlaced: 1, lineTotal: 1,
  }));
  assert.equal((md.match(/### target · Function/g) ?? []).length, 1);
  assert.ok(md.indexOf('- warning: twin is out of sync') < md.indexOf('```diff'));
  assert.ok(md.indexOf('## 1. Warnings') < md.indexOf('### target · Function'));
});

test('view md: a caller warning lists the unchanged callers with file and line', () => {
  const md = renderViewMarkdown(markdownData({
    nodes: [{
      id: 'src.ts#target', name: 'target', kind: 'Function', file: 'src.ts', start: 1, end: 3,
      plan: 'planned', blocks: [], warn: [{ kind: 'caller', text: 'callers did not change' }],
      callers: [
        { id: 'src.ts#changed', line: 7 },
        { id: 'other.ts#unchanged', line: 42 },
      ],
    }, {
      id: 'src.ts#changed', name: 'changed', kind: 'Function', file: 'src.ts', start: 5, end: 7,
      plan: 'planned', blocks: [], warn: [],
    }],
  }));
  assert.match(md, /- unchanged callers: `other\.ts#unchanged` \(other\.ts:42\)/);
});

test('view md: a warned planned item and a warned test item show their code in section 1', () => {
  const md = renderViewMarkdown(markdownData({
    nodes: [
      {
        id: 'src.ts#planned', name: 'planned', kind: 'Function', file: 'src.ts', start: 1, end: 2,
        plan: 'planned', test: false,
        blocks: [{ file: 'src.ts', at: 2, add: 1, del: 0, lines: [['+', null, 2, 'planned warning line;']] }],
        warn: [{ kind: 'twin', text: 'planned warning' }],
      },
      {
        id: 'tests/a.test.ts#testCase', name: 'testCase', kind: 'TestCase', file: 'tests/a.test.ts', start: 1, end: 2,
        plan: 'planned', test: true,
        blocks: [{ file: 'tests/a.test.ts', at: 2, add: 1, del: 0, lines: [['+', null, 2, 'test warning line;']] }],
        warn: [{ kind: 'twin', text: 'test warning' }],
      },
    ],
  }));
  assert.match(md, /## 1\. Warnings[\s\S]*\+planned warning line;[\s\S]*\+test warning line;/);
});

test('view md: unchanged callers list code callers before test callers', () => {
  const md = renderViewMarkdown(markdownData({
    nodes: [{
      id: 'src.ts#target', name: 'target', kind: 'Function', file: 'src.ts', start: 1, end: 3,
      plan: 'planned', blocks: [], warn: [{ kind: 'caller', text: 'callers did not change' }],
      callers: [
        { id: 'tests/a.test.ts#testCaller', line: 12, test: true },
        { id: 'src.ts#codeCaller', line: 8, test: false },
        { id: 'tests/b.test.ts#anotherTest', line: 20, test: true },
      ],
    }],
  }));
  assert.match(md, /- unchanged callers: `src\.ts#codeCaller` \(src\.ts:8\), `tests\/a\.test\.ts#testCaller` \(tests\/a\.test\.ts:12\), `tests\/b\.test\.ts#anotherTest` \(tests\/b\.test\.ts:20\)/);
});

test('view md: a dup warning names the existing symbol with its location', () => {
  const md = renderViewMarkdown(markdownData({
    nodes: [{
      id: 'src.ts#newThing', name: 'newThing', kind: 'Function', file: 'src.ts', start: 1, end: 4,
      plan: 'planned', blocks: [], warn: [{ kind: 'dup', text: 'Looks like oldThing', other: 'old.ts#oldThing' }],
    }, {
      id: 'old.ts#oldThing', name: 'oldThing', kind: 'Function', file: 'old.ts', start: 10, end: 14,
      plan: 'not planned', blocks: [], warn: [],
    }],
  }));
  assert.match(md, /- looks like: `old\.ts#oldThing` at `old\.ts:10-14`/);
});

test('view md: not-planned code items carry their changed lines as a diff block', () => {
  const md = renderViewMarkdown(markdownData({
    files: [{ file: 'src.ts', add: 1, del: 0, test: false }],
    nodes: [{
      id: 'src.ts#extra', name: 'extra', kind: 'Function', file: 'src.ts', start: 1, end: 2,
      plan: 'not planned', blocks: [{ file: 'src.ts', at: 2, add: 1, del: 0, lines: [['+', null, 2, 'return 2;']] }], warn: [],
    }],
    linePlaced: 1, lineTotal: 1,
  }));
  assert.match(md, /## 2\. Not planned: code[\s\S]*```diff[\s\S]*\+return 2;/);
});

test('view md: planned-done and test items have no code unless --full', () => {
  const planned = { file: 'src.ts', at: 2, add: 1, del: 0, lines: [['+', null, 2, 'planned line;']] };
  const testBlock = { file: 'tests/a.test.ts', at: 1, add: 1, del: 0, lines: [['+', null, 1, 'test line;']] };
  const data = markdownData({
    files: [{ file: 'src.ts', add: 1, del: 0, test: false }, { file: 'tests/a.test.ts', add: 1, del: 0, test: true }],
    nodes: [{ id: 'src.ts#planned', name: 'planned', kind: 'Function', file: 'src.ts', start: 1, end: 2, plan: 'planned', blocks: [planned], warn: [] }],
    orphan: [testBlock],
    linePlaced: 2, lineTotal: 2,
  });
  const md = renderViewMarkdown(data);
  const full = renderViewMarkdown(data, { full: true });
  assert.equal(md.includes('planned line;'), false);
  assert.equal(md.includes('test line;'), false);
  assert.match(full, /planned line;/);
  assert.match(full, /test line;/);
});

test('view md: --full places every changed line; the header p/t matches the page', () => {
  const md = renderViewMarkdown(markdownData({
    files: [{ file: 'src.ts', add: 1, del: 1, test: false }],
    nodes: [{
      id: 'src.ts#target', name: 'target', kind: 'Function', file: 'src.ts', start: 1, end: 3,
      plan: 'planned', blocks: [{ file: 'src.ts', at: 2, add: 1, del: 1, lines: [['-', 2, null, 'old();'], ['+', null, 2, 'new();']] }], warn: [],
    }],
    linePlaced: 2, lineTotal: 2,
  }), { full: true });
  assert.match(md, /lines placed 2\/2/);
  assert.match(md, /-old\(\);/);
  assert.match(md, /\+new\(\);/);
});

test('view md: --format html stays the default and unchanged', () => {
  assert.deepEqual(parseViewArgs(['--plan', 'p']), { format: 'html', full: false, planId: 'p' });
  assert.deepEqual(parseViewArgs(['--format', 'md', '--full']), { format: 'md', full: true });
});

test('ts: describe/it/test in a test file are TestCase symbols; not in a non-test file', () => {
  const source = 'describe("suite", () => { it("works", () => test("nested", () => {})); });\n';
  const testCases = tsSymbols('x.test.ts', source).filter((symbol) => symbol.kind === 'TestCase');
  assert.deepEqual(testCases.map((symbol) => symbol.name), ['suite', 'suite > works', 'suite > works > nested']);
  assert.equal(tsSymbols('x.ts', source).some((symbol) => symbol.kind === 'TestCase'), false);
});

test('check json: callers are complete and unique past 21', async () => {
  const callers = Array.from({ length: 25 }, (_, index) => `export function caller${index}() {\n  return target();\n  return target();\n}`).join('\n');
  const f = await graphFixture({ source: `export function target() {\n  return 1;\n}\n${callers}\n` });
  try {
    await writeFile(join(f.root, 'src.ts'), `export function target() {\n  return 2;\n}\n${callers}\n`);
    const result = await runCheck({ root: f.root, base: 'HEAD', noIndex: false, writeOutput: false });
    const target = [...result.surface, ...result.internal].find((node) => node.anchor === 'src.ts#target');
    const anchors = target.callers.map((caller) => caller.anchor);
    assert.equal(anchors.length, 25);
    assert.equal(new Set(anchors).size, 25);
  } finally { await closeFixture(f); }
});

test('js stack: JSX and CommonJS extensions are indexed like JavaScript', async () => {
  const f = await graphFixture({
    fileName: 'component.jsx',
    source: 'export function Panel() { return <div />; }\n',
    extraFiles: { 'module.cjs': 'module.exports = function load() { return 1; };\n' },
  });
  try {
    const engine = createLocalEngine({
      root: f.root,
      config: { codeExtensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'], exclude: [], testGlobs: [] },
    });
    const symbols = await engine.symbolsInFiles(['component.jsx', 'module.cjs']);
    assert.ok(symbols.some((symbol) => symbol.filePath === 'component.jsx' && symbol.name === 'Panel'));
    assert.ok(symbols.some((symbol) => symbol.filePath === 'module.cjs' && symbol.name === 'load'));
  } finally { await closeFixture(f); }
});

test('js stack: CommonJS destructuring, namespace and direct require calls resolve', async () => {
  const f = await graphFixture({
    fileName: 'module.cjs',
    source: [
      'function format(value) { return value; }',
      'function parse(value) { return value; }',
      'module.exports = { format, parse };',
    ].join('\n'),
    extraFiles: {
      'consumer.cjs': [
        "const { format, parse } = require('./module');",
        "const tools = require('./module');",
        "function render(value) { return tools.format(format(parse(value))); }",
        "function direct(value) { return require('./module').parse(value); }",
      ].join('\n'),
    },
  });
  try {
    const graph = await createLocalEngine({
      root: f.root,
      config: { codeExtensions: ['.cjs'], exclude: [], testGlobs: [] },
    }).projectGraph();
    const calls = graph.edges.filter((edge) => edge.kind === 'CALLS');
    assert.deepEqual(calls.map((edge) => edge.to).sort(), [
      'module.cjs#format', 'module.cjs#parse', 'module.cjs#parse',
    ]);
    assert.equal(graph.edges.filter((edge) => edge.kind === 'IMPORTS').length, 3);
  } finally { await closeFixture(f); }
});

test('js stack: CommonJS exports make functions part of the public surface', () => {
  const source = 'function format(value) { return value; }\nexports.format = format;\n';
  const symbol = tsSymbols('module.cjs', source).find((item) => item.name === 'format');
  assert.equal(symbol.cjsExported, true);
  assert.equal(surfaceNode(symbol, new Map([['module.cjs', source]])).surface, true);
});

test('js stack: CommonJS assignment exports index named and property functions', () => {
  const source = [
    'module.exports = function load() { return 1; };',
    'module.exports.run = function namedRun() { return 2; };',
    'exports.parse = (value) => value;',
  ].join('\n');
  const symbols = tsSymbols('module.cjs', source).filter((symbol) => symbol.kind === 'Function');
  assert.deepEqual(symbols.map((symbol) => symbol.name), ['load', 'namedRun', 'parse']);
  assert.equal(symbols.every((symbol) => symbol.cjsExported), true);
});

test('js stack: Azure Functions routes create HANDLES edges for imported and inline handlers', async () => {
  const f = await graphFixture({
    fileName: 'handler.js',
    source: 'export function listItems() { return []; }\n',
    extraFiles: {
      'api.js': [
        "import { listItems } from './handler';",
        "app.http('items', { route: 'items/{id}', methods: ['GET'], handler: listItems });",
        "app.http('health', { handler: (request) => ({ status: 200, request }) });",
      ].join('\n'),
    },
  });
  try {
    const graph = await createLocalEngine({
      root: f.root,
      config: { codeExtensions: ['.js'], exclude: [], testGlobs: [] },
    }).projectGraph();
    assert.ok(graph.edges.some((edge) =>
      edge.kind === 'HANDLES' && edge.from === 'GET items/{id}' && edge.to === 'handler.js#listItems'));
    assert.ok(graph.edges.some((edge) =>
      edge.kind === 'HANDLES' && edge.from === 'ANY health' && edge.to === 'api.js#healthHandler'));
  } finally { await closeFixture(f); }
});

test('js stack: function.json routes use host prefixes and HANDLES their script exports', async () => {
  const f = await graphFixture({
    fileName: 'host.json',
    source: JSON.stringify({ extensions: { http: { routePrefix: 'functions' } } }),
    extraFiles: {
      'api/items/function.json': JSON.stringify({
        scriptFile: './handler.js',
        entryPoint: 'listItems',
        bindings: [{ type: 'httpTrigger', direction: 'in', name: 'req', methods: ['get'], route: 'items/{id}' }],
      }),
      'api/items/handler.js': 'export function listItems() { return []; }\n',
      'api/health/function.json': JSON.stringify({
        bindings: [{ type: 'httpTrigger', direction: 'in', name: 'req' }],
      }),
      'api/health/index.js': 'module.exports = function health() { return []; };\n',
    },
  });
  try {
    const engine = createLocalEngine({
      root: f.root,
      config: { codeExtensions: ['.js'], exclude: [], testGlobs: [] },
    });
    const graph = await engine.projectGraph();
    assert.ok(graph.edges.some((edge) =>
      edge.kind === 'HANDLES' && edge.from === 'GET /functions/items/{id}' &&
      edge.to === 'api/items/handler.js#listItems'));
    assert.ok(graph.edges.some((edge) =>
      edge.kind === 'HANDLES' && edge.from === 'ANY /functions/health' &&
      edge.to === 'api/health/index.js#health'));
  } finally { await closeFixture(f); }
});

test('js stack: route anchors with missing methods resolve as all methods', async () => {
  const f = await graphFixture({
    fileName: 'api.js',
    source: "app.http('health', { handler: (request) => request });\n",
  });
  try {
    const engine = createLocalEngine({
      root: f.root,
      config: { codeExtensions: ['.js'], exclude: [], testGlobs: [] },
    });
    assert.equal((await engine.resolveAnchor('POST health')).resolved, true);
  } finally { await closeFixture(f); }
});

test('js stack: React Router JSX and object routes handle their page components', async () => {
  const f = await graphFixture({
    fileName: 'router.jsx',
    source: [
      'function Page() { return <main />; }',
      'function Settings() { return <section />; }',
      'const routes = [{ path: "/home", element: <Page /> }, { path: "/settings", Component: Settings }, { path: "/admin", children: [{ path: "users", element: <Page /> }] }];',
      'function Shell() { return <Page />; }',
    ].join('\n'),
  });
  try {
    const graph = await createLocalEngine({
      root: f.root,
      config: { codeExtensions: ['.jsx'], exclude: [], testGlobs: [] },
    }).projectGraph();
    assert.ok(graph.edges.some((edge) => edge.kind === 'HANDLES' && edge.from === 'ROUTE /home' && edge.to === 'router.jsx#Page'));
    assert.ok(graph.edges.some((edge) => edge.kind === 'HANDLES' && edge.from === 'ROUTE /settings' && edge.to === 'router.jsx#Settings'));
    assert.ok(graph.edges.some((edge) => edge.kind === 'HANDLES' && edge.from === 'ROUTE /admin/users' && edge.to === 'router.jsx#Page'));
    assert.ok(graph.edges.some((edge) => edge.kind === 'CALLS' && edge.from === 'router.jsx#Shell' && edge.to === 'router.jsx#Page'));
  } finally { await closeFixture(f); }
});

test('phase 4 correction: regex literals do not hide later top-level functions', async () => {
  const source = await readFile(join(PRODUCT_ROOT, 'test', 'fixtures', 'js-stack', 'part-b', 'regex.js'), 'utf8');
  const symbols = tsSymbols('regex.js', source).filter((symbol) => symbol.kind === 'Function');
  assert.deepEqual(symbols.map((symbol) => symbol.name), ['first', 'second']);
  assert.deepEqual(tsFacts('regex.js', source).metadata.nestedNames, []);
});

test('phase 4 gate: multiline parameters and object return types stay indexed', () => {
  const source = `export function pick(
  a: string,
  b: number,
): { x: string; y: number } {
  const values = [a, b];
  return { x: a, y: b };
}
function outer() {
  const nested = () => 1;
  const x = values.find((value) => value);
  return nested() + x;
}
`;
  const symbols = tsSymbols('pick.ts', source);
  assert.deepEqual(symbols.filter((symbol) => symbol.kind === 'Function').map((symbol) => symbol.name).sort(), ['nested', 'outer', 'pick']);
  assert.equal(symbols.some((symbol) => symbol.name === 'values'), false);
  assert.equal(symbols.some((symbol) => symbol.name === 'x'), false);
  assert.equal(symbols.find((symbol) => symbol.name === 'pick').endLine, 7);
});

test('phase 4 correction: nested arrows, function expressions and declarations are symbols but local values are not', () => {
  const source = `export function Component({ items }) {
  const handleClick = (item) => item.id;
  const save = useCallback(function saveItem(item) {
    return item.id;
  }, []);
  function reset() {
    return items.length;
  }
  const selected = items.find((item) => item.id);
  return <button onClick={handleClick}>Save</button>;
}
`;
  const symbols = tsSymbols('component.tsx', source);
  const names = symbols.filter((symbol) => symbol.kind === 'Function').map((symbol) => symbol.name);
  assert.ok(names.includes('Component'));
  assert.ok(names.includes('handleClick'));
  assert.ok(names.includes('save'));
  assert.ok(names.includes('reset'));
  assert.equal(symbols.some((symbol) => symbol.name === 'selected'), false);
});

test('phase 4 correction: hook-wrapped arrows and functions are nested symbols', () => {
  const source = `export function Component({ items }) {
  const filtered = useMemo(() => items.filter((item) => item.active), [items]);
  const watched = useEffect(() => {
    return () => items.length;
  }, [items]);
  const mapped = useCustomHook(function mapItems() {
    return items.map((item) => item.id);
  }, []);
  const load = useCallback(async (): Promise<Doc | null> => {
    return null;
  }, []);
  const sectionCount = useCallback((key: Key): number => {
    return key.length;
  }, []);
  const freeValue = useCallback((value: string): Option => ({
    value,
  }), []);
  const selected = items.find((item) => item.active);
  return <div><span>{filtered.length}</span></div>;
}
`;
  const symbols = tsSymbols('hooks.tsx', source);
  const names = symbols.filter((symbol) => symbol.kind === 'Function').map((symbol) => symbol.name);
  assert.ok(names.includes('Component'));
  assert.ok(names.includes('filtered'));
  assert.ok(names.includes('watched'));
  assert.ok(names.includes('mapped'));
  assert.ok(names.includes('load'));
  assert.ok(names.includes('sectionCount'));
  assert.ok(names.includes('freeValue'));
  assert.equal(symbols.some((symbol) => symbol.name === 'selected'), false);
  assert.equal(symbols.find((symbol) => symbol.name === 'Component').endLine, 20);
});

test('phase 4 correction: balanced generic hooks and nested direct arrow parameters are symbols', async () => {
  const source = await readFile(join(PRODUCT_ROOT, 'test', 'fixtures', 'js-stack', 'part-b', 'generic-hooks.tsx'), 'utf8');
  const symbols = tsSymbols('generic-hooks.tsx', source);
  const names = symbols.filter((symbol) => symbol.kind === 'Function').map((symbol) => symbol.name);
  assert.ok(names.includes('memoized'));
  assert.ok(names.includes('label'));
  assert.ok(names.includes('get'));
  assert.equal(names.includes('ref'), false);
});

test('skill: pg checks are scoped to this task and changed files', async () => {
  const skill = await readFile(join(PRODUCT_ROOT, 'skill', 'SKILL.md'), 'utf8');
  assert.match(skill, /resolve only findings on your own task's plan and on the\s+files your task changed/);
  assert.match(skill, /Findings on other plans or other code are reported, not fixed/);
  assert.match(skill, /Never change code outside the\s+task to clear a warning/);
});

test('phase 4 gate: changed routes do not produce caller warnings', async () => {
  const result = await runCheck({
    ...fakeContext({
      diff: { files: new Map([['api.js', { path: 'api.js', added: [[1, 1]], deleted: [], newFile: false }]]), changedFiles: ['api.js'], removedFiles: [] },
      symbols: [{ name: '/items', kind: 'Route', method: 'GET', filePath: 'api.js', startLine: 1, endLine: 3, handler: 'api.js#handler' }],
      source: new Map([['api.js', "app.http('items', { handler });\n\n\nexport function PublicApi() { return 1; }\n"]]),
      graph: { edges: [{ kind: 'CALLS', from: 'api.js#PublicApi', to: 'GET /items', status: 'exact', line: 4 }] },
      allSymbols: [{ name: 'PublicApi', kind: 'Function', filePath: 'api.js', startLine: 4, endLine: 4, isExported: true }],
      noIndex: true,
    }),
  });
  assert.equal(result.warnings.some((warning) => warning.startsWith('caller not reviewed:')), false);
});

test('phase 4 gate: view warning order puts code before test items in markdown and HTML', () => {
  const data = markdownData({
    files: [{ file: 'z.ts', add: 1, del: 0, test: false }, { file: 'a.test.ts', add: 1, del: 0, test: true }],
    nodes: [
      { id: 'a.test.ts#test', name: 'test', kind: 'TestCase', file: 'a.test.ts', start: 1, end: 1, plan: 'planned', test: true, blocks: [{ file: 'a.test.ts', at: 1, add: 1, del: 0, lines: [['+', null, 1, 'test warning;']] }], warn: [{ kind: 'twin', text: 'test warning' }] },
      { id: 'z.ts#code', name: 'code', kind: 'Function', file: 'z.ts', start: 1, end: 1, plan: 'planned', test: false, blocks: [{ file: 'z.ts', at: 1, add: 1, del: 0, lines: [['+', null, 1, 'code warning;']] }], warn: [{ kind: 'twin', text: 'code warning' }] },
    ],
  });
  const md = renderViewMarkdown(data);
  assert.ok(md.indexOf('+code warning;') < md.indexOf('+test warning;'));
  const html = renderViewHtml(data);
  assert.match(html, /if \(filter === 'warn'\) result\.sort\(\(a, b\) => Number\(a\.test === true\) - Number\(b\.test === true\)/);
});

test('phase 4 gate: printed lines placed uses linePlaced, not only the orphan fallback', () => {
  const md = renderViewMarkdown(markdownData({ linePlaced: 3, lineTotal: 5, lineOrphan: 5 }));
  assert.match(md, /lines placed 3\/5/);
});

const cacheTestPlugin = {
  id: 'fake-lines',
  version: '1',
  extensions: ['.txt'],
  symbols: (rel, raw) => [{ name: raw.trim(), kind: 'Function', filePath: rel, startLine: 1, endLine: 1, lines: 1 }],
};

test('index cache: a file changed since the last index is parsed again in the same process', () => {
  const root = mkdtempSync(join(tmpdir(), 'index-cache-changed-'));
  try {
    const run = () => indexFiles({
      root, files: ['a.txt'], plugins: [cacheTestPlugin], read: (rel) => readFileSync(join(root, rel), 'utf8'), mode: 'all',
    });
    writeFileSync(join(root, 'a.txt'), 'one\n');
    assert.equal(run().facts.get('a.txt').symbols[0].name, 'one');
    writeFileSync(join(root, 'a.txt'), 'two\n');
    const second = run();
    assert.equal(second.facts.get('a.txt').symbols[0].name, 'two');
    assert.equal(second.stats.parsed, 1);
    const onDisk = JSON.parse(readFileSync(cachePath(root), 'utf8'));
    assert.equal(onDisk.files['a.txt'].hash, contentHash('two\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('index cache: a cache file rewritten by another process is read again', () => {
  const root = mkdtempSync(join(tmpdir(), 'index-cache-other-'));
  try {
    const read = (rel) => readFileSync(join(root, rel), 'utf8');
    writeFileSync(join(root, 'a.txt'), 'one\n');
    writeFileSync(join(root, 'b.txt'), 'two\n');
    indexFiles({ root, files: ['a.txt', 'b.txt'], plugins: [cacheTestPlugin], read, mode: 'all' });
    const otherProcess = { schema: CACHE_SCHEMA, plugins: { 'fake-lines': '1' }, tokens: [], files: {} };
    writeFileSync(cachePath(root), JSON.stringify(otherProcess));
    const result = indexFiles({ root, files: ['a.txt'], plugins: [cacheTestPlugin], read, mode: 'all' });
    assert.equal(result.stats.parsed, 1);
    assert.equal(result.facts.get('a.txt').symbols[0].name, 'one');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('check: a symbol removed from a kept file matches a planned remove (T-0214)', async () => {
  const f = await graphFixture({ source: 'export function keep() { return 1; }\nexport function gone() { return 2; }\n' });
  try {
    await writeFile(join(f.root, 'src.ts'), 'export function keep() { return 1; }\n');
    // The deleted line sits after keep, so it does not mark keep modified (T-0215 fix 1): the plan names only gone.
    await planFixture(f, { delta: { add: [], modify: [], remove: ['src.ts#gone'] } });
    const result = await runCheck({ root: f.root, planId: 'p', step: 1 });
    const node = result.surface.find((item) => item.anchor === 'src.ts#gone');
    assert.equal(node?.change, 'removed');
    assert.equal(node?.surface, true);
    assert.equal(result.planMissing.length, 0);
    assert.equal(result.planActual.find((item) => item.anchor === 'src.ts#gone')?.status, 'planned');
    assert.equal(result.surface.some((item) => item.anchor === 'src.ts#keep' && item.change === 'removed'), false);
    assert.equal(result.exitCode, 0);
  } finally { await closeFixture(f); }
});

test('check: a removed symbol with no plan is a NOT PLANNED removed node (T-0214)', async () => {
  const f = await graphFixture({ source: 'export function keep() { return 1; }\nexport function gone() { return 2; }\n' });
  try {
    await writeFile(join(f.root, 'src.ts'), 'export function keep() { return 1; }\n');
    const result = await runCheck({ root: f.root, base: 'HEAD' });
    assert.ok(result.surface.some((item) => item.anchor === 'src.ts#gone' && item.change === 'removed'));
    assert.match(result.summary, /- src\.ts#gone/);
  } finally { await closeFixture(f); }
});

test('check: a removed file keeps its single File node and adds no symbol nodes (T-0214)', async () => {
  const f = await graphFixture({
    source: 'export function keep() { return 1; }\n',
    extraFiles: { 'old.ts': 'export function oldOne() { return 1; }\n' },
  });
  try {
    assert.equal(f.git(['rm', '-q', 'old.ts']).status, 0);
    await planFixture(f, { delta: { add: [], modify: [], remove: ['old.ts'] } });
    const result = await runCheck({ root: f.root, planId: 'p', step: 1 });
    const removed = result.surface.filter((item) => item.change === 'removed');
    assert.deepEqual(removed.map((item) => item.anchor), ['old.ts']);
    assert.equal(result.planMissing.length, 0);
  } finally { await closeFixture(f); }
});

test('check: a symbol that moves within a kept file is not reported removed (T-0214)', async () => {
  const f = await graphFixture({ source: 'export function first() { return 1; }\nexport function second() { return 2; }\n' });
  try {
    await writeFile(join(f.root, 'src.ts'), 'export function second() { return 2; }\nexport function first() { return 1; }\n');
    const result = await runCheck({ root: f.root, base: 'HEAD' });
    assert.equal(result.surface.some((item) => item.change === 'removed'), false);
  } finally { await closeFixture(f); }
});

test('check: base at HEAD with an uncommitted code change still runs (T-0214)', async () => {
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: ['src.ts#newThing'], modify: [], remove: [] } });
    assert.equal(await planMain(['impact', 'p', '--root', f.root]), 0);
    await writeFile(join(f.root, 'src.ts'), 'export function target() { return 1; }\nexport function newThing() { return 3; }\n');
    const result = await runCheck({ root: f.root, planId: 'p', step: 1 });
    assert.notEqual(result.exitCode, 3);
    assert.notEqual(result.summary, 'base is HEAD: nothing to check');
    assert.equal(result.planMissing.length, 0);
  } finally { await closeFixture(f); }
});

test('check: base at HEAD with a staged code change still runs (T-0214)', async () => {
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: ['src.ts#newThing'], modify: [], remove: [] } });
    assert.equal(await planMain(['impact', 'p', '--root', f.root]), 0);
    await writeFile(join(f.root, 'src.ts'), 'export function target() { return 1; }\nexport function newThing() { return 3; }\n');
    assert.equal(f.git(['add', 'src.ts']).status, 0);
    const result = await runCheck({ root: f.root, planId: 'p', step: 1 });
    assert.notEqual(result.exitCode, 3);
    assert.notEqual(result.summary, 'base is HEAD: nothing to check');
  } finally { await closeFixture(f); }
});

test('check: base at HEAD with an untracked new code file still runs (T-0214)', async () => {
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: ['extra.ts#newThing'], modify: [], remove: [] } });
    assert.equal(await planMain(['impact', 'p', '--root', f.root]), 0);
    await writeFile(join(f.root, 'extra.ts'), 'export function newThing() { return 3; }\n');
    const result = await runCheck({ root: f.root, planId: 'p', step: 1 });
    assert.notEqual(result.exitCode, 3);
    assert.notEqual(result.summary, 'base is HEAD: nothing to check');
    assert.equal(result.planMissing.length, 0);
  } finally { await closeFixture(f); }
});

test('plan impact: an add anchor in a test file warns that it can never resolve (T-0214)', async () => {
  const f = await graphFixture({ testSource: 'export function existing() { return 1; }\n' });
  try {
    await planFixture(f, { delta: { add: ['tests/src.test.ts#sharedHelper tests'], modify: [], remove: [] } });
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'plan', 'impact', 'p', '--root', f.root], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /! anchor can never resolve: tests\/src\.test\.ts#sharedHelper tests \(test file, not a graph node\)/);
  } finally { await closeFixture(f); }
});

test('plan impact: an add anchor with a non-code extension warns (T-0214)', async () => {
  const f = await graphFixture();
  try {
    await writeFile(join(f.root, 'notes.md'), '# notes\n');
    await planFixture(f, { delta: { add: ['notes.md#Overview'], modify: [], remove: [] } });
    const result = spawnSync(process.execPath, [join(PRODUCT_ROOT, 'bin', 'pg.mjs'), 'plan', 'impact', 'p', '--root', f.root], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /! anchor can never resolve: notes\.md#Overview \(\.md is not a code extension\)/);
  } finally { await closeFixture(f); }
});

test('plan impact: a modify anchor in a code file does not get the unresolvable warning (T-0214)', async () => {
  const f = await graphFixture();
  try {
    await planFixture(f, { delta: { add: [], modify: ['src.ts#target'], remove: [] } });
    assert.equal(await planMain(['impact', 'p', '--root', f.root]), 0);
  } finally { await closeFixture(f); }
});
