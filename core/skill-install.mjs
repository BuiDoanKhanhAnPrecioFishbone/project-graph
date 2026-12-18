import { mkdir, rm } from 'node:fs/promises';
import { existsSync, lstatSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { installHome, installedCliPath } from './install.mjs';

function agentHome(agent) {
  const variable = agent === 'claude' ? 'CLAUDE_HOME' : 'COPILOT_HOME';
  return resolve(process.env[variable] || join(homedir(), `.${agent}`));
}

function installedSkill() {
  const cli = installedCliPath();
  if (!cli) throw new Error(`no installed Project Graph version in ${installHome()}; run pg install first`);
  return resolve(cli, '..', '..', 'skill');
}

function isLink(path) {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

export async function installSkill(agent) {
  const target = installedSkill();
  const destination = join(agentHome(agent), 'skills', 'project-graph');
  if (existsSync(destination) && !isLink(destination)) {
    throw new Error(`refusing to replace existing non-link folder ${destination}`);
  }
  if (existsSync(destination)) await rm(destination, { recursive: true, force: true });
  await mkdir(join(agentHome(agent), 'skills'), { recursive: true });
  symlinkSync(target, destination, process.platform === 'win32' ? 'junction' : 'dir');
  return { agent, destination, target };
}

export async function skillInstallMain(argv = []) {
  let target = 'both';
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--target') target = argv[++index] ?? '';
    else throw new Error(`unknown skill argument: ${argv[index]}`);
  }
  if (!['claude', 'copilot', 'both'].includes(target)) {
    throw new Error(`invalid --target ${target}; use claude, copilot or both`);
  }
  const agents = target === 'both' ? ['claude', 'copilot'] : [target];
  const installed = [];
  for (const agent of agents) installed.push(await installSkill(agent));
  for (const item of installed) process.stdout.write(`skill ${item.agent}: ${item.destination} -> ${item.target}\n`);
  return installed;
}
