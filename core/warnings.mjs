import { createHash } from 'node:crypto';

// Pure functions over hub log lines. No file or git access here: hub.mjs reads the log, this module decides.

export const WARNING_LIST_CAP = 200;
const DAY_MS = 86_400_000;
export const OUTCOMES = ['resolved', 'dismissed', 'left', 'open'];

function timeOf(entry) {
  const time = Date.parse(entry?.at ?? '');
  return Number.isFinite(time) ? time : 0;
}

// Anchors are path#symbol tokens. Punctuation that can follow a token in a warning text is not part of it.
export function anchorsIn(text) {
  const found = String(text ?? '').match(/[^\s(),~]+#[^\s(),~]+/g) ?? [];
  return [...new Set(found)].sort();
}

export function warningKind(text) {
  return String(text ?? '').trim().split(/\s+/)[0] ?? '';
}

// The id covers the kind and the sorted anchors only, so scores and counts in the wording do not change it.
// A warning without anchors falls back to its wording with numbers replaced, so two such warnings differ.
export function warningId(kind, anchors, text = '') {
  const basis = anchors.length ? anchors : [String(text).replace(/\d+(?:\.\d+)?/g, 'N')];
  return createHash('sha1').update([kind, ...basis].join('\n'), 'utf8').digest('hex').slice(0, 8);
}

export function warningRecord(text) {
  const kind = warningKind(text);
  const anchors = anchorsIn(text);
  return { id: warningId(kind, anchors, text), kind, anchors };
}

// One record per distinct id, capped. `truncated` says whether the cap cut anything.
export function warningRecords(texts = []) {
  const byId = new Map();
  for (const text of texts) {
    const record = warningRecord(text);
    if (!byId.has(record.id)) byId.set(record.id, record);
  }
  const all = [...byId.values()];
  return { warnings: all.slice(0, WARNING_LIST_CAP), truncated: all.length > WARNING_LIST_CAP };
}

// A scope is project + plan + step when a plan step is given, otherwise project + branch + base.
export function scopeOf(entry) {
  const project = entry.project ?? 'n/a';
  if (entry.plan && entry.step != null) return ['plan', project, entry.plan, String(entry.step)].join('\u0001');
  return ['branch', project, entry.branch ?? '', entry.base ?? ''].join('\u0001');
}

// Lines in log order: by time, then by file position. `seq` is the position in that order.
export function orderLog(lines) {
  return lines
    .map((entry, index) => ({ entry, index, time: timeOf(entry) }))
    .sort((a, b) => a.time - b.time || a.index - b.index)
    .map((item, seq) => ({ ...item, seq }));
}

// Outcomes per (scope, warning id), computed from the log only.
// Each observation is a check or capture line that carries a `warnings` list. Within a scope, the latest
// observation decides the state of each id: present, dismissed (suppressed by distinct or overridden by a forced
// capture), or gone (it was seen before and is not any more). The outcome is then:
//   dismissed -> dismissed; gone -> resolved; present -> left when the scope is closed, otherwise open.
// A scope is closed when a later check exists for the same project in another scope, when a capture for the
// step comes at or after its last observation, or when 24 h passed since its last observation.
export function warningOutcomes(lines, { now = Date.now() } = {}) {
  const ordered = orderLog(lines);
  const lastCheckByProject = new Map();
  const lastCaptureByScope = new Map();
  const observations = new Map();
  for (const item of ordered) {
    const { entry, seq } = item;
    const scope = scopeOf(entry);
    const project = entry.project ?? 'n/a';
    if (entry.cmd === 'check') {
      if (!lastCheckByProject.has(project)) lastCheckByProject.set(project, new Map());
      lastCheckByProject.get(project).set(scope, seq);
    }
    if (entry.cmd === 'capture') lastCaptureByScope.set(scope, seq);
    if ((entry.cmd === 'check' || entry.cmd === 'capture') && Array.isArray(entry.warnings)) {
      if (!observations.has(scope)) observations.set(scope, []);
      observations.get(scope).push(item);
    }
  }

  const isClosed = (scope, project, last) => {
    for (const [other, seq] of lastCheckByProject.get(project) ?? []) {
      if (other !== scope && seq > last.seq) return true;
    }
    if ((lastCaptureByScope.get(scope) ?? -1) >= last.seq) return true;
    return now - last.time >= DAY_MS;
  };

  const rows = [];
  for (const [scope, items] of observations) {
    const last = items.at(-1);
    const project = last.entry.project ?? 'n/a';
    const closed = isClosed(scope, project, last);
    const states = new Map();
    for (const { entry, time } of items) {
      const present = entry.warnings ?? [];
      const dismissedRecords = entry.dismissedWarnings ?? [];
      const dismissed = new Set([
        ...(entry.dismissedIds ?? []),
        ...dismissedRecords.map((record) => record.id),
      ]);
      const known = new Map([...dismissedRecords, ...present].map((record) => [record.id, record]));
      const touched = new Set([...present.map((record) => record.id), ...dismissed]);
      for (const id of touched) {
        const previous = states.get(id);
        const stamp = isoOf(time);
        states.set(id, {
          record: known.get(id) ?? previous?.record ?? { id, kind: '?', anchors: [] },
          state: dismissed.has(id) ? 'dismissed' : 'present',
          first: previous?.first ?? stamp,
          last: stamp,
        });
      }
      for (const [id, state] of states) {
        if (!touched.has(id)) state.state = 'gone';
      }
    }
    for (const [id, state] of states) {
      const outcome = state.state === 'dismissed' ? 'dismissed'
        : state.state === 'gone' ? 'resolved'
          : closed ? 'left' : 'open';
      rows.push({
        id,
        kind: state.record.kind,
        anchors: state.record.anchors,
        outcome,
        project,
        plan: last.entry.plan ?? null,
        step: last.entry.step ?? null,
        branch: last.entry.branch ?? null,
        base: last.entry.base ?? null,
        first: state.first,
        last: state.last,
      });
    }
  }
  return rows.sort((a, b) => a.first.localeCompare(b.first) || a.id.localeCompare(b.id));
}

function isoOf(time) {
  return new Date(time).toISOString();
}

// The latest mark per id wins. Marks are read from the whole log, not from one window.
export function markIndex(lines) {
  const marks = new Map();
  for (const { entry } of orderLog(lines)) {
    if (entry.cmd !== 'mark') continue;
    marks.set(entry.id, {
      verdict: entry.verdict,
      note: entry.note ?? '',
      project: entry.project ?? null,
      at: entry.at ?? null,
    });
  }
  return marks;
}

function warningIdsOf(entry) {
  if (entry.cmd !== 'check' && entry.cmd !== 'capture') return new Set();
  return new Set([
    ...(entry.warnings ?? []).map((record) => record.id),
    ...(entry.dismissedWarnings ?? []).map((record) => record.id),
    ...(entry.dismissedIds ?? []),
  ]);
}

// The projects whose check or capture lines name this id. Empty when the id is not in the log.
export function projectsOfId(lines, id) {
  const projects = new Set();
  for (const { entry } of orderLog(lines)) {
    if (warningIdsOf(entry).has(id)) projects.add(entry.project ?? 'n/a');
  }
  return projects;
}

function median(values) {
  if (!values.length) return null;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function percentile(values, fraction) {
  if (!values.length) return null;
  return values[Math.max(0, Math.ceil(values.length * fraction) - 1)];
}

function share(part, whole) {
  return whole ? `${Math.round((part / whole) * 100)}%` : 'n/a';
}

// The figures for any slice of the log. Both periods use the same function, so they line up by name.
export function measures(lines, { now = Date.now(), marks = new Map() } = {}) {
  const rows = warningOutcomes(lines, { now });
  const checks = lines.filter((entry) => entry.cmd === 'check');
  const changed = checks.filter((entry) => Number(entry.counts?.surface) > 0);
  const times = changed.map((entry) => Number(entry.ms)).filter(Number.isFinite).sort((a, b) => a - b);
  const count = (outcome) => rows.filter((row) => row.outcome === outcome).length;
  const resolved = count('resolved');
  const dismissed = count('dismissed');
  const left = count('left');
  const open = count('open');
  const closed = resolved + dismissed + left;
  const kinds = new Map();
  for (const row of rows) kinds.set(row.kind, (kinds.get(row.kind) ?? 0) + 1);
  const lastCheckByStep = new Map();
  for (const entry of checks) {
    if (!entry.plan || entry.step == null) continue;
    lastCheckByStep.set(`${entry.project ?? 'n/a'}\u0001${entry.plan}\u0001${entry.step}`, entry);
  }
  const stepsChecked = [...lastCheckByStep.values()].filter((entry) =>
    Number.isFinite(entry.counts?.notPlanned) && Number.isFinite(entry.counts?.plannedNotDone));
  const cleanSteps = stepsChecked.filter((entry) => entry.counts.notPlanned === 0 && entry.counts.plannedNotDone === 0).length;
  const markedRows = [...new Map(rows.filter((row) => marks.has(row.id))
    .map((row) => [`${row.project}\u0001${row.id}`, row])).values()];
  const probes = lines.filter((entry) => entry.cmd === 'probe');
  const probesPassed = probes.filter((entry) => entry.exit === 0).length;
  const figures = {
    changed: changed.length,
    median: median(times),
    p90: percentile(times, 0.9),
    warnings: rows.length,
    kinds,
    resolved,
    dismissed,
    left,
    open,
    notActed: dismissed + left,
    closed,
    cleanSteps,
    stepsChecked: stepsChecked.length,
    catches: markedRows.filter((row) => marks.get(row.id).verdict === 'catch').length,
    falseAlarms: markedRows.filter((row) => marks.get(row.id).verdict === 'false').length,
    probesPassed,
    probesFailed: probes.length - probesPassed,
    captures: lines.filter((entry) => entry.cmd === 'capture').length,
  };
  return {
    figures,
    markedRows,
    items: [
      ['Checks with a change', String(figures.changed)],
      ['Median check time', figures.median == null ? 'n/a' : `${Math.round(figures.median)} ms`],
      ['p90 check time', figures.p90 == null ? 'n/a' : `${Math.round(figures.p90)} ms`],
      ['Warnings seen (scope, id)', String(figures.warnings)],
      ['Warnings by kind', kinds.size ? [...kinds].map(([kind, n]) => `${kind} ${n}`).join(' · ') : 'none'],
      ['Outcomes: resolved / dismissed / left / open', `${resolved} / ${dismissed} / ${left} / ${open}`],
      ['Not acted on, of closed (dismissed + left)', closed ? `${figures.notActed}/${closed} (${share(figures.notActed, closed)})` : 'n/a'],
      ['Clean plan steps (last check)', stepsChecked.length ? `${cleanSteps}/${stepsChecked.length} (${share(cleanSteps, stepsChecked.length)})` : 'n/a'],
      ['Marks: catch / false alarm', `${figures.catches} / ${figures.falseAlarms}`],
      ['Probe runs: pass / fail', probes.length ? `${probesPassed} / ${figures.probesFailed}` : 'n/a'],
      ['Captures', String(figures.captures)],
    ],
  };
}

// Rows for `pg hub warnings`, after the optional filters.
export function warningRows(lines, { now = Date.now(), project = null, outcome = null, marks = new Map() } = {}) {
  return warningOutcomes(lines, { now })
    .filter((row) => (!project || row.project === project) && (!outcome || row.outcome === outcome))
    .map((row) => ({ ...row, mark: marks.get(row.id) ?? null }));
}

export function formatWarningRow(row) {
  const mark = row.mark ? `${row.mark.verdict}` : '-';
  return `${row.id} · ${row.project} · ${row.kind} · ${row.outcome} · mark ${mark} · first ${row.first} · last ${row.last} · ${row.anchors[0] ?? '-'}`;
}

function cell(value) {
  return String(value).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

function projectName(entry) {
  return entry.project ?? 'n/a';
}

function shortSha(sha) {
  return String(sha ?? '').slice(0, 7);
}

function isoDay(time) {
  return new Date(time).toISOString().slice(0, 10);
}

// The markdown report. A total table with the previous period beside it, a compact per-project table, and the marks.
export function renderReport({
  period = [], previous = [], marks = new Map(), now = Date.now(), previousNow = now, span, since, omitted = {},
}) {
  const out = [`# Project graph report, last ${since}`, ''];
  out.push(`Period: ${isoDay(now - span)} to ${isoDay(now)}.`);
  if (omitted.lines) {
    out.push(`Left out ${omitted.lines} log lines from ${omitted.roots} temporary or missing roots (pg hub prune would remove them).`);
  }
  const unlogged = period.filter((entry) => entry.cmd === 'check' && !Array.isArray(entry.warnings)).length;
  if (unlogged) out.push(`${unlogged} checks were logged before warning ids existed; they count in no outcome.`);
  out.push('', 'Outcomes: resolved = gone at a later check; dismissed = suppressed by a distinct entry or overridden by a forced capture; '
    + 'left = still there when its scope closed; open = still there, scope still active.');

  const total = measures(period, { now, marks });
  const prior = previous.length ? measures(previous, { now: previousNow, marks }) : null;
  out.push('', '## Total', '');
  if (prior) {
    out.push('| Measure | This period | Previous period |', '| --- | --- | --- |');
    total.items.forEach(([label, value], index) => out.push(`| ${cell(label)} | ${cell(value)} | ${cell(prior.items[index][1])} |`));
  } else {
    out.push('| Measure | This period |', '| --- | --- |');
    for (const [label, value] of total.items) out.push(`| ${cell(label)} | ${cell(value)} |`);
  }

  const names = [...new Set(period.map(projectName))].sort();
  if (names.length) {
    out.push('', '## By project', '');
    out.push('| Project | Checks with a change | Median ms | Warnings | Resolved | Dismissed | Left | Open | Clean steps | Catches | False alarms |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const name of names) {
      const current = measures(period.filter((entry) => projectName(entry) === name), { now, marks }).figures;
      const before = prior ? measures(previous.filter((entry) => projectName(entry) === name), { now: previousNow, marks }).figures : null;
      const withPrevious = (value, old) => (before ? `${value} (was ${old})` : `${value}`);
      const cleanText = current.stepsChecked ? `${current.cleanSteps}/${current.stepsChecked}` : 'n/a';
      out.push(`| ${cell(name)} | ${withPrevious(current.changed, before?.changed)} | ${withPrevious(current.median == null ? 'n/a' : Math.round(current.median), before ? (before.median == null ? 'n/a' : Math.round(before.median)) : null)} | ${withPrevious(current.warnings, before?.warnings)} | ${withPrevious(current.resolved, before?.resolved)} | ${withPrevious(current.dismissed, before?.dismissed)} | ${withPrevious(current.left, before?.left)} | ${withPrevious(current.open, before?.open)} | ${cleanText} | ${withPrevious(current.catches, before?.catches)} | ${withPrevious(current.falseAlarms, before?.falseAlarms)} |`);
    }
  }

  const audits = period.filter((entry) => entry.cmd === 'audit');
  const auditNames = [...new Set([...names, ...audits.map(projectName)])].sort();
  if (auditNames.length) {
    out.push('', '## Audit', '', '| Project | Latest audit | Out of sync |', '| --- | --- | --- |');
    for (const name of auditNames) {
      const latest = orderLog(audits.filter((entry) => projectName(entry) === name)).at(-1)?.entry;
      out.push(latest
        ? `| ${cell(name)} | ${cell(`${String(latest.at ?? '').slice(0, 10)} � ${latest.ref} � ${shortSha(latest.base)}..${shortSha(latest.tip)} � ${latest.commits} commits`)} | ${(latest.outOfSync ?? []).length} |`
        : `| ${cell(name)} | no audit | - |`);
    }
  }

  if (total.markedRows.length) {
    out.push('', '## Marks', '');
    for (const row of total.markedRows) {
      const mark = marks.get(row.id);
      out.push(`- ${mark.verdict} · ${cell(row.project)} · ${cell(row.kind)} · ${cell(row.anchors[0] ?? '-')} · ${cell(mark.note || '(no note)')}`);
    }
  }
  return `${out.join('\n')}\n`;
}
