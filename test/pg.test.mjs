import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { parseUnifiedDiff } from '../core/git-diff.mjs';
import { classifySymbols, surfaceNode } from '../core/delta.mjs';
import { comparePlan } from '../core/plan.mjs';
import { compareTwins } from '../core/twins.mjs';
import { runCheck } from '../core/check.mjs';
import { createLocalEngine } from '../core/engine-local.mjs';
import { auditDuplicates, findDuplicates } from '../core/dups.mjs';
import { runPlugins, compareFlowPlan, rangesTouch } from '../core/plugins.mjs';
import { renderSummary } from '../core/report.mjs';
import { copyFunction, insertInFunction } from '../core/probe-kit.mjs';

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
  ], parsed.files);
  assert.equal(symbol.change, 'modified');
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

test('dups: a copied body under a new name is a candidate (body >= 0.75)', () => {
  const result = findDuplicates([dupSymbol('newThing', ['a', 'b', 'c', 'd'])], [
    dupSymbol('oldThing', ['a', 'b', 'c', 'd']),
  ], { dup: { minLines: 4, bodyThreshold: 0.75, nameBodyThreshold: 0.45 } }, { groups: [], distinct: [] }, null);
  assert.equal(result[0].body >= 0.75, true);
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
