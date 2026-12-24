# Roadmap

Project Graph grows with use. Each project it runs in leaves something behind: a plugin, a stack preset, a known
false-positive pattern, a probe for a real defect, a reusable solution. These start in the project's `.graph/` and are
promoted to the core once proven. So the next project starts stronger.

Every phase ends at a gate. The next phase starts only when the gate is met. There are no dates.

| Phase | What | Gate |
| --- | --- | --- |
| 0. M1 in the pilot (done) | `check`: delta, plan compare, twins, duplicate scan, C# routes, flows touched; local engine, no external indexer | 8/8 probes on the pilot's real code; a check with a change under 20 s |
| 1. Own repo (done) | Move the core and the C#/TS readers here; the pilot keeps only `.graph/`; install the CLI once per machine | The pilot's probes pass when run from this repo; no pilot-specific code here |
| 2. Own engine (done) | `CALLS`, `HANDLES` and `IMPORTS` edges; a per-file content-hash cache; `check` shows the callers of changed symbols | Callers are right on probes; no third-party indexer in the loop |
| 3. Full loop (done) | `plan` with an impact block, `capture`, an agent skill (SKILL.md, Claude Code hooks), brief templates for worker agents | One real feature of the pilot goes through plan, check and capture |
| 4. View (done, gate revised) | `pg view`: one step's delta as a static page (people) and as Markdown (agents): plan against actual, warnings, callers, look-alikes, changed code | Planned gate: reviewing a step in the UI is faster than reading its diff. Measured with agents: same accuracy and time as the diff, 15% cheaper (see below) |
| 5. Second project (done) | A different stack: new language plugin, presets, solution recall from the pilot | Set-up in under a day; at least one solution reused |
| 6. Knowledge hub (done) | User-level `~/.project-graph/` (project list, solution library, check log), probe and preset libraries, packaging | A third project set up in under an hour |
| 7. Real use (now) | The loop in daily work on the three projects for 2 to 3 weeks: checks under 20 s, warning outcomes and real catches recorded, a weekly report from the hub | The measures below hold for the period, and at least 3 real catches on 2 projects |

## Where things live

| Layer | Location | Holds |
| --- | --- | --- |
| Core | this repo, `core/` | CLI (`plan`, `check`, `capture`, `hook`, `dups`, `probe`, `sample`, `callers`), delta, plan compare, twins, duplicate scan, cache |
| Language plugins | this repo, `plugins/lang-*` | symbols, routes and call edges for one stack |
| Domain plugins | this repo, `plugins/*` | flow overlays, business rules; they start in a project and move here when reusable |
| Agent skill | this repo, `skill/` | SKILL.md, hooks, brief templates |
| Probes | this repo, `probes/` | checks on real code for defects that unit tests missed |
| Project data | each project, `.graph/` | config, twins, flows, rules, solutions, plans; committed with the code |
| Personal knowledge | `~/.project-graph/` | project list, solution library, `log.jsonl` (one line per check) |

The core knows nothing about any one project. Anything specific lives in that project's `.graph/` or in a plugin.

## How the core learns from projects

1. Write it in the project's `.graph/` and use it at once.
2. `capture` marks it as a candidate, with its evidence: probes that pass, how often it is used, false warnings.
3. It moves to the core when a second project needs it, or when it has its own tests and probes. `promote` copies it
   here and replaces the project copy with a reference.
4. Each promotion is a release. Projects that update get the new plugins, presets and probes.

## Measures

| Measure | Target |
| --- | --- |
| Check time with a change | under 20 s |
| Warnings dismissed (`distinct` or ignored) / all warnings | under 20% |
| Twins out of sync that reach main | 0 |
| Steps with no `NOT PLANNED` and no `PLANNED NOT DONE` / all steps | rising |
| Time from `init` to the first useful check | second project: a day; third: under an hour |
| Solutions recalled from another project and used | at least 1 in the second project |

If these do not improve after the second project, stop and review the design before building more.

In phase 3, `promote` moves to phase 5 because the roadmap promotes only what a second project needs. Solution records
live in `.graph/solutions/<id>.json` and contain a candidate status, resolving anchors, and capture evidence.

## Phase 7: real use

The gates so far proved that `pg` is fast to set up and right on seeded changes. None proved that it helps in daily
work, which is the reason it exists. Phase 7 answers that before anything else is built.

**Before the period starts:**
- the check with a change is under 20 s on the pilot (it is about 28 s on a large branch);
- each warning gets an outcome from the log: acted on (its code changed before the step ended), dismissed, or left;
- `pg hub mark` records a real catch or a false alarm by hand, with one line of why;
- `pg hub report` writes the weekly measures as Markdown;
- `pg audit` replays the commits that reached main in a period and lists twins that went out of sync;
- `pg probe` uses the working `.graph/`, and stats skip temp and missing projects.

**During the period:** hooks and plans on in normal work on all three projects. Each week the lead reads the report,
marks catches and false alarms, and writes one line on what changed in how the agents worked.

**Gate:**
- check time with a change: median under 20 s on every project;
- warnings dismissed or left: under 20%;
- twins out of sync that reach main: 0;
- steps with no `NOT PLANNED` and no `PLANNED NOT DONE`: higher in the last week than in the first;
- at least 3 real catches on 2 projects, where a real catch is a defect that `pg` flagged and a normal review would
  likely have missed.

If the gate fails, the next phase is a design review, not new features.

## Phase 4 result

The gate was measured with agents instead of people.
- **Setup:**
  - a real 31-file step of the pilot, seeded with defects and harmless decoys;
  - each run is a fresh repository with no history;
  - each arm gets either the plain diff or `pg view --format md`;
  - 3 runs per cell, with the answer key kept outside the runs.
- **Result:**
  - Accuracy was the same: 15/18 defects found in each arm, and no decoy reported.
  - Mean time was the same (142 s against 141 s).
  - Markdown cost 15% less (25% less on the larger seed set).
- **What it means:** for an agent, the diff is already a good review medium. The value of the graph is in the loop:
  `check` catches unplanned changes, unchanged callers and copies while the code is written, not afterwards.
- **What the gate found in `pg`:** duplicates renamed beyond raw-token similarity (now caught by shape tokens), changed
  exported helpers with unchanged callers (now warned), parameters read from the previous function, and TS
  constructors counted as duplicates.
- **Open:**
  - a TS function with multi-line parameters and an object-literal return type is not indexed;
  - caller warnings on test helpers draw agents away from real defects;
  - a defect inside a helper that is new in the same step is invisible to both arms;
  - the human version of the gate is not measured.

## Phase 6 result

**The hub.** A user-level `~/.project-graph/` (or `PG_HOME`) holds:
- a project registry: `init` and the first check register a project, and `pg hub prune` removes temp and missing
  roots;
- a solution library: `pg hub promote` adds a solution, recall reads it from every project, and duplicates are
  merged by content hash;
- `log.jsonl`, one line per check, plan impact, probe and capture. `pg hub stats` turns it into the measures below.

Internal checks run by probes never record.

**Libraries:**
- stack presets: built-in, plus hub presets that `pg hub preset learn` takes from a project, keeping only generic
  globs;
- probe generators that `pg init --probes` points at real targets: speed, callers, route, duplicate, new surface and
  twin. Each probe is kept only if it passes and also fails once its edit is removed, and its expectations come
  from the graph, not from a recorded run.

**Install.** `pg install` puts a released copy in the hub. `pg hook install` and `pg skill install` point the agent
hook and the skill at that copy, so a branch under development never runs as the hook.

**Gate: met.** The third project was a .NET solution of about 160 C# files. A fresh agent got one sentence, "set up
project graph for <repo>", and no product access. It finished in 4 minutes from its first `pg` command (8 minutes
including agent start-up):
- 5 generated probes on real code, each with a fail proof;
- a tuned configuration;
- hub registration;
- a plan impact.

It was fast because of the presets and the generated probes. On the second project, writing probes by hand took
most of the 49 minutes. Solution recall found nothing: the hub had no solution for that stack.

**What the hub showed at once:** the pilot's median check time with a change is about 28 s, over the 20 s target.

**Open:**
- `pg probe` should copy an uncommitted `.graph/` into its clone;
- stats should skip pruned projects;
- the callers probe should prefer a non-test caller.

## Phase 5 result

**The second project's stack:**
- a React + Vite site in plain JavaScript;
- CommonJS tools;
- Azure Functions in both the v4 model and the `function.json` model;
- a content back end in SharePoint lists, driven by Power Automate flows and a Copilot Studio agent.

**Set-up time.** `pg init` indexed the project in 3.3 s. Tuned configuration, mirror twins (EN/SV locales) and 7
probes on real code were ready about 49 minutes after `init`. The gate was under a day.

**Reuse.** The project's own system map was built through the full loop. `pg plan impact` recalled a pilot solution
by keyword and stack: "regenerate a flow graph and compare it with a reviewed snapshot". The feature applied it:
- a domain plugin joins code routes, SharePoint lists, flows and agent actions (670 edges);
- a read-only tenant exporter;
- a drift check against the committed snapshot;
- a repository-versus-tenant report.

The report found that most running flows were not exported to the repository.

**New in the core:**
- `.jsx` and `.cjs` files, CommonJS edges, JSX component calls;
- React Router routes and Azure Functions routes, in both models;
- `pg init`;
- mirror-folder twins, with duplicate output hiding declared twins;
- solution records with `approach`, `keywords` and `stacks`, `solutionSources`, and token-based recall.

**What the gate taught:**
- Every indexer change needs a symbol diff against the previous version. Passing probes hid large losses of top-level
  and nested functions.
- Recall must match whole tokens. A substring match (`header` in `Header.jsx`) recalled an unrelated solution.
- An exporter that reads a live tenant must be GET-only, read schemas and never items, and redact secrets before
  anything else reads the output. One exported flow held a literal function key.

## Lessons so far (pilot)

- Unit tests with fake engines missed every real defect (0-based lines, empty query results, wrong export flags, a 74 s
  check). Every milestone is accepted by probes on a clone of a real repository.
- An external code indexer was tried. Its incremental indexing corrupted the index, in two versions. Its routes and
  export flags were also wrong for this stack. A dependency-free local reader indexes a 2,400-file repository in seconds.
- Measure a view with the reader who will use it. The first page, built for people, made agents slower than the diff:
  they had to dig JSON out of HTML. A Markdown file ordered by risk removed that cost.
- A seeded-defect probe must show each defect absent before seeding and present after. A "lines placed p/t" check
  must count t from the raw diff, or it can never fail.

Licence: MIT.
