# Roadmap

Project Graph grows with use. Each project it runs in leaves something behind: a plugin, a stack preset, a known
false-positive pattern, a probe for a real defect, a reusable solution. These start in the project's `.graph/` and are
promoted to the core once proven. So the next project starts stronger.

Every phase ends at a gate. The next phase starts only when the gate is met. There are no dates.

| Phase | What | Gate |
| --- | --- | --- |
| 0. M1 in the pilot (in progress) | `check`: delta, plan compare, twins, duplicate scan, C# routes, flows touched; local engine, no external indexer | 8/8 probes on the pilot's real code; a check with a change under 20 s |
| 1. Own repo | Move the core and the C#/TS readers here; the pilot keeps only `.graph/`; install the CLI once per machine | The pilot's probes pass when run from this repo; no pilot-specific code here |
| 2. Own engine | `CALLS`, `HANDLES` and `IMPORTS` edges; a per-file content-hash cache; `check` shows the callers of changed symbols | Callers are right on probes; no third-party indexer in the loop |
| 3. Full loop | `plan` with an impact block, `capture`, an agent skill (SKILL.md, Claude Code hooks), brief templates for worker agents | One real feature of the pilot goes through plan, check and capture |
| 4. View | A UI for one step's delta: plan against actual, surface nodes, flows touched, twins out of sync | Reviewing a step in the UI is faster than reading its diff |
| 5. Second project | A different stack: new language plugin, presets, solution recall from the pilot | Set-up in under a day; at least one solution reused |
| 6. Knowledge hub | User-level `~/.project-graph/` (project list, solution library, check log), probe and preset libraries, packaging | A third project set up in under an hour |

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

## Lessons so far (pilot)

- Unit tests with fake engines missed every real defect (0-based lines, empty query results, wrong export flags, a 74 s
  check). Every milestone is accepted by probes on a clone of a real repository.
- An external code indexer was tried. Its incremental indexing corrupted the index, in two versions. Its routes and
  export flags were also wrong for this stack. A dependency-free local reader indexes a 2,400-file repository in seconds.
