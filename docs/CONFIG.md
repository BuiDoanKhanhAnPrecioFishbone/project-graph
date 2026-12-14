# Project Graph configuration

Projects keep graph data in `.graph/`.

## `graph.json`

- `engine`: must be `local`; the removed `gitnexus` value exits with an explicit error.
- `codeExtensions`: source extensions indexed by the built-in language plugins.
- `exclude`: glob patterns ignored by the diff and local engine.
- `pageGlobs`: files represented as one `Page` surface node.
- `testGlobs`: files whose symbols are internal.
- `dup`: `minLines`, `bodyThreshold`, `nameBodyThreshold`, and optional `exclude` patterns.
- `plugins`: objects with `id`, `module`, and `when`; modules export `run(...)`.

## `twins.json`

`groups` contains `{ id, policy, members, note }`; policies are `keep-in-sync`, `consolidate`, or
`intentional-divergence`. `distinct` contains anchor pairs that duplicate scanning must ignore.

## `plan.json`

Plans under `.graph/plans/<id>/plan.json` contain `id`, `goal`, and `steps`. Each step has `n`, optional `flows`,
`delta.add`, `delta.modify`, `delta.remove`, and optional `reuse` anchors.

## `probes.mjs`

The default export is an array of probes. Each probe has `name`, an async `edit(root, kit)` function, optional
`args`, `expect` and `notExpect` regular-expression strings, expected `exit`, and optional `maxSeconds`.
