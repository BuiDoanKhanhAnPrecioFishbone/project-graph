import { readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { matchesGlob, readGraphConfig } from './config.mjs';
import { createLocalEngine } from './engine-local.mjs';

const TS_EXTENSIONS = new Set(['.js', '.jsx', '.cjs', '.mjs', '.ts', '.tsx']);

function randomUnit(seed) {
  let state = Number(seed) >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function shuffled(items, random) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function languageOf(edge) {
  const file = String(edge.from ?? '').split('#', 1)[0];
  if (file.endsWith('.cs')) return 'C#';
  if (TS_EXTENSIONS.has(extname(file))) return 'TS';
  return null;
}

// A seeded random sample of CALLS edges for checking by hand: recall against an oracle says nothing about edges that
// should not exist, so precision is judged on edges drawn from the whole graph. Edges whose caller is a test file
// (graph.json testGlobs) are left out; half the sample is C#, half TS/JS.
export function sampleEdges(edges, { seed = 1, n = 20, exclude = [], via = null } = {}) {
  if (!Number.isInteger(n) || n < 1) throw new Error('--n must be a positive integer');
  if (!Number.isFinite(Number(seed))) throw new Error('--seed must be a number');
  const calls = (edges ?? []).filter((edge) => edge.kind === 'CALLS' &&
    (!via || edge.via === via) &&
    !matchesGlob(String(edge.from ?? '').split('#', 1)[0], exclude));
  const random = randomUnit(seed);
  if (via) {
    if (calls.length < n) throw new Error(`not enough CALLS edges via ${via} for ${n} samples`);
    return shuffled(calls, random).slice(0, n);
  }
  const groups = new Map([
    ['C#', calls.filter((edge) => languageOf(edge) === 'C#')],
    ['TS', calls.filter((edge) => languageOf(edge) === 'TS')],
  ]);
  const csharpCount = Math.ceil(n / 2);
  const tsCount = n - csharpCount;
  if (groups.get('C#').length < csharpCount || groups.get('TS').length < tsCount) {
    throw new Error(`not enough non-test CALLS edges for ${csharpCount} C# and ${tsCount} TS samples`);
  }
  return shuffled([
    ...shuffled(groups.get('C#'), random).slice(0, csharpCount),
    ...shuffled(groups.get('TS'), random).slice(0, tsCount),
  ], random);
}

export function sourceLine(root, edge) {
  if (!Number.isInteger(edge.line) || edge.line < 1) throw new Error(`CALLS edge has no source line: ${edge.from}`);
  const file = String(edge.from).split('#', 1)[0];
  const lines = readFileSync(join(root, ...file.split('/')), 'utf8').split(/\r?\n/);
  return lines[edge.line - 1] ?? '';
}

export function formatSampleEdge(root, edge, index) {
  const language = languageOf(edge) ?? '?';
  const line = sourceLine(root, edge).trim();
  return `${String(index).padStart(2, '0')} ${language} ${edge.status ?? '?'} ${edge.from} line ${edge.line}: ${line}\n    -> ${edge.to}${edge.via ? ` (via ${edge.via})` : ''}`;
}

function parseArgs(argv) {
  const args = { seed: 1, n: 20 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--seed') args.seed = Number(argv[++i]);
    else if (argv[i] === '--n') args.n = Number(argv[++i]);
    else if (argv[i] === '--via') args.via = argv[++i];
    else if (argv[i] === '--root') args.root = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const root = resolve(args.root ?? process.cwd());
  const config = readGraphConfig(root);
  const graph = await createLocalEngine({ root, config }).projectGraph();
  const edges = sampleEdges(graph.edges, { ...args, exclude: config.testGlobs ?? [] });
  process.stdout.write(`sample edges: seed ${args.seed}, n ${args.n}\n`);
  process.stdout.write(`${edges.map((edge, index) => formatSampleEdge(root, edge, index + 1)).join('\n')}\n`);
  return 0;
}
