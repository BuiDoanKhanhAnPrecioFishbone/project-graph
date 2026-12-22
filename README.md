# Project Graph

Keep control of code that coding agents write faster than a person can read it.

Project Graph keeps a small knowledge graph per project: the code's surface (routes, classes, exported functions, pages,
tests), the business flows on top of it, known near-duplicates ("twins"), and the solutions the project uses. A plan
states which part of the graph each step will change. After each step, `check` compares the real change with the plan.
You review the **graph delta**, not the diff:

```
check · base HEAD · engine local · 4 surface changed (2 added, 2 modified) · 2 internal · 11.4 s
  ~ POST /api/orders                                  planned
  + POST /api/orders/{id}/cancel                      NOT PLANNED
  + web/lib/order-total.ts#sumOrderLines              NOT PLANNED
  ! dup web/lib/order-total.ts#sumOrderLines ~ web/app/cart/cart-view.tsx#orderTotal (body 1.00)
      (add it to twin group order-total)
  ! twin order-total: 1/3 changed (unchanged: ...)
flows touched: order.checkout (NOT PLANNED)
anchors: 10/10 resolve · exit 1 (warn)
```

It answers four questions after every agent step:

1. Did the step change what the plan said, and nothing else?
2. Did it copy code that already exists, instead of reusing it?
3. Did it change one copy of a known twin and leave the others behind?
4. Which business flows did it touch?

## Status

Phase 1 of the [roadmap](docs/ROADMAP.md): the `check`, `dups` and `probe` commands work and are proven on a
.NET + Next.js product of about 2,400 code files (the pilot). Research by Precio Fishbone.

## Design in one paragraph

A dependency-free Node core (delta, plan compare, twins, duplicate scan, per-file cache) and one plugin per language
(C#, TypeScript first). Each project keeps its own data in `.graph/`, committed with its code. The local engine keeps a
content-hash index cache in `.graph/out/index-cache.json` and builds `IMPORTS`, `CALLS` and `HANDLES` edges in memory.
What one project learns
(a plugin, a stack preset, a false-positive pattern, a probe for a real defect, a solution) starts in that project and is
promoted to the core once proven. So each new project starts stronger than the one before.

## Install

Node 24 or later, no dependencies. In a clone of this repo run `npm link` to get the `pg` command, or call
`node <clone>/bin/pg.mjs` directly.

## Usage

```
pg init [--root DIR] [--dry-run] [--force]                create a stack-aware starter `.graph/`
pg check [--base REF] [--plan ID] [--step N] [--json]   after each step: the graph delta against the plan
pg dups [--top N] [--include-twins]                      audit near-duplicate functions; include declared twins
pg probe [--verbose] [--only P1,P3]                      run the project's probes on a throwaway clone
pg callers <anchor> [--depth N] [--json]                 show callers up to depth 3
pg sample [--seed N] [--n K]                             random call edges with their source line, to check by hand
pg hub <register|list|forget|prune|promote|solutions|stats> manage the user-level knowledge hub
```

Exit codes: 0 clean, 1 warnings, 3 a broken twin anchor or flow invariant, 2 a tool error. A project keeps its data in
`.graph/`: see [docs/CONFIG.md](docs/CONFIG.md).

`pg init` is offline and safe by default: it detects package and .NET stacks, writes matching graph presets, creates starter probes, indexes once, and prints the next plan/check commands. Use `--dry-run` to inspect the proposed configuration or `--force` to replace an existing graph configuration.

The optional user-level hub lives at `PG_HOME` (or `~/.project-graph/`). It registers projects, stores promoted
solutions, recalls them during `pg plan impact`, and records lightweight command timings in `log.jsonl`. Hub write
failures are warnings and never change a graph command's exit code; set `"hub": false` in `graph.json` to disable hub
solution recall for a project. The first `pg check` registers the project in the hub.

## License

MIT. See [LICENSE](LICENSE).
