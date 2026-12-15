---
name: project-graph
description: Use before and while changing code in a repository that has a .graph/ folder.
---

# Project Graph

Use the graph loop before and during code changes.

1. Write `.graph/plans/<id>/plan.json` with steps containing `delta.add`, `delta.modify`, `delta.remove`, and `reuse` anchors.
2. Run `pg plan impact <id> --step N`. Read callers, flows, twins, duplicate hints, and similar names. If a similar symbol already does the job, reuse it and put it in `reuse`.
3. Run `pg plan use <id> --step N`.
4. Code one step.
5. Run `pg check`.
6. Fix the mismatch, or change the plan on purpose: tell the user why, then re-run impact.
7. Run `pg capture <id> --step N`.

Exit 0 is clean, 1 has warnings, 3 has violations, and 2 is a tool error. `NOT PLANNED` means code changed outside the step; `PLANNED NOT DONE` means a planned anchor did not change. Read `caller not reviewed`, duplicate, twin, and `(callers N: ...)` messages instead of dismissing them.

Never add a pair to `distinct` or a twin policy to silence a warning without the user's approval. Never edit `plan.json` only to make a check pass. Never use `--force` for capture without the user's approval.

Anchors use `path#symbol`, for example `src/orders.ts#calculateTotal` or `api/Orders.cs#OrdersController.List`. Routes use `GET /orders/{id}`. Use the exact path and symbol name; name similarity is only an impact hint.
