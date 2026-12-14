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

Research by Precio Fishbone. It was built and proven inside one internal .NET + Next.js product (the pilot). The code
moves here in phase 1 of the [roadmap](docs/ROADMAP.md). Until then, this repo holds the design.

## Design in one paragraph

A dependency-free Node core (delta, plan compare, twins, duplicate scan, per-file cache) and one plugin per language
(C#, TypeScript first). Each project keeps its own data in `.graph/`, committed with its code. What one project learns
(a plugin, a stack preset, a false-positive pattern, a probe for a real defect, a solution) starts in that project and is
promoted to the core once proven. So each new project starts stronger than the one before.

## License

MIT. See [LICENSE](LICENSE).
