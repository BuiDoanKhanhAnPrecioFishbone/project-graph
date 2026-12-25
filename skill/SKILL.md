---
name: project-graph
description: Use when planning or making a code change of more than one function in a repository with a .graph/ folder; before adding a function, look for an existing one; and when pg check output or a Stop-hook block appears.
---

# Project Graph

Use the graph loop before and during code changes of more than one function in a repository with `.graph/`.
Before adding a new function, look for an existing function that already does the job and reuse it when appropriate.
Invoke `pg` when it is on PATH, or use `node <repo>/bin/pg.mjs` when it is not.
If `pg check` reports findings or a Stop-hook block appears, resolve only findings on your own task's plan and on the
files your task changed. Findings on other plans or other code are reported, not fixed. Never change code outside the
task to clear a warning.

1. Write `.graph/plans/<id>/plan.json` with steps containing `delta.add`, `delta.modify`, `delta.remove`, and `reuse` anchors. `delta.remove` takes symbol anchors too (`file#Name`), so a symbol deleted from a file that stays is matched by its anchor.
2. Run `pg plan impact <id> --step N`. Read callers, flows, twins, duplicate hints, and similar names. If a similar symbol already does the job, reuse it and put it in `reuse`.
3. Run `pg plan use <id> --step N`.
4. Code one step.
5. Run `pg check`.
6. Fix the mismatch, or change the plan on purpose: tell the user why, then re-run impact.
7. Run `pg capture <id> --step N`.

Exit 0 is clean, 1 has warnings, 3 has violations, and 2 is a tool error. `NOT PLANNED` means code changed outside the step; `PLANNED NOT DONE` means a planned anchor did not change. Read `caller not reviewed`, duplicate, twin, and `(callers N: ...)` messages instead of dismissing them.

Never add a pair to `distinct` or a twin policy to silence a warning without the user's approval. Never edit `plan.json` only to make a check pass. Never use `--force` for capture without the user's approval.

Anchors use `path#symbol`, for example `src/orders.ts#calculateTotal` or `api/Orders.cs#OrdersController.List`. Routes use `GET /orders/{id}`. Use the exact path and symbol name; name similarity is only an impact hint.

The user-level knowledge hub is stored at `PG_HOME` (or `~/.project-graph/`). `pg init` registers a project;
`pg hub promote <id>` shares a proven solution; `pg plan impact` recalls matching hub solutions unless
`graph.json` sets `"hub": false`; and `pg hub stats` reports timing and gate measures. The first `pg check`
registers the project in the hub. Hub writes are ancillary: if the hub is unavailable, the graph command keeps its
original exit code and prints one warning.

`pg hub warnings` lists each warning a check logged with its id, kind, outcome (resolved, dismissed, left, open) and
first anchor; `pg hub mark <id> catch|false` records whether a warning found a real defect or was a false alarm. Agents do
not mark: a person marks catches and false alarms.
`pg hub merge <from> <into>` moves the roots of one project into another (a repository registered before its worktrees joined one project).
`pg audit [--ref origin/main] [--since 7d]` checks the twins of a ref over a window on a clean checkout and lists any
group whose members changed on one side only (exit 1); it does not change the repository it reads.

After changing an indexer or plugin, diff its symbols against the previous version and read what was lost.
A probe needs a fail proof; never loosen a probe limit to make it pass.
Solution recall matches whole tokens.
Tenant or cloud exporters are GET-only: read schemas, never items, and redact before anyone else reads the output.
Resolve only findings on your own plan and changed files.
For a new project run `pg init --probes`, then `pg hook install`, then `pg hub promote` for proven solutions.
