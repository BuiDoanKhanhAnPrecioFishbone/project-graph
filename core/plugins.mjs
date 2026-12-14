import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { matchesGlob } from './config.mjs';

export function rangesTouch(provenance, diffFile) {
  if (!provenance || !diffFile) return false;
  const ranges = [...(diffFile.added ?? []), ...(diffFile.deleted ?? [])];
  return ranges.some(([start, end]) =>
    Number(provenance.startLine) <= end && start <= Number(provenance.endLine));
}

function selectedFlows(plan, step) {
  if (!plan) return [];
  const steps = step == null ? (plan.steps ?? []) : (plan.steps ?? []).filter((item) => Number(item.n) === Number(step));
  return [...new Set(steps.flatMap((item) => item.flows ?? []))];
}

export function compareFlowPlan(touched, planFlows) {
  const plannedList = Array.isArray(planFlows) ? planFlows : (planFlows?.flows ?? []);
  const planned = new Set(plannedList);
  const touchedIds = new Set((touched ?? []).map((flow) => flow.id));
  return {
    warnings: (touched ?? [])
      .filter((flow) => !planned.has(flow.id))
      .map((flow) => `flow ${flow.id} touched, NOT PLANNED`),
    infos: plannedList
      .filter((id) => !touchedIds.has(id))
      .map((id) => `flow ${id} planned, not touched`),
  };
}

async function loadDefault(root, module) {
  const productRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const candidates = [
    resolve(root, module),
    resolve(productRoot, 'plugins', module),
  ];
  for (const absolute of candidates) {
    try {
      return await import(pathToFileURL(absolute).href);
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND' || absolute === candidates.at(-1)) throw error;
    }
  }
  throw new Error(`Unable to load project plugin ${module}`);
}

export async function runPlugins({
  root = process.cwd(),
  base = 'HEAD',
  diff = { files: new Map() },
  changed = [],
  changedSymbols = [],
  config = {},
  plan = null,
  step = null,
  loader = loadDefault,
} = {}) {
  const reports = [];
  for (const definition of config.plugins ?? []) {
    if (!(changed ?? []).some((file) => matchesGlob(file, definition.when ?? []))) continue;
    const started = Date.now();
    try {
      const module = await loader(root, definition.module);
      const result = await module.run({
        root, base, diff, changed, changedSymbols, plan, step,
      });
      reports.push({
        id: definition.id,
        exitCode: result?.exitCode ?? 0,
        lines: result?.lines ?? [],
        flowsTouched: result?.flowsTouched ?? [],
        durationMs: Date.now() - started,
      });
    } catch (error) {
      reports.push({
        id: definition.id,
        exitCode: 2,
        lines: [`${error instanceof Error ? error.message : String(error)}`],
        flowsTouched: [],
        durationMs: Date.now() - started,
      });
    }
  }
  return reports;
}

export { selectedFlows, spawnSync };
