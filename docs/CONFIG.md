# Project Graph configuration

Projects keep graph data in `.graph/`.

## `pg init`

Run `pg init [--root DIR]` in a repository to detect its source stacks without network access, create `.graph/graph.json`, add starter probes and documentation, and print the next graph commands. Use `--dry-run` to print the proposed configuration without writing files. Existing configurations are protected; pass `--force` to replace one deliberately.

Detection reads package manifests up to three directories deep, tracked source extensions, and `.sln`/`.csproj` files. It reports package evidence for each detected stack, adds only matching test globs, excludes existing build output, and indexes the project once for a file/symbol/route/edge summary.

## `graph.json`

- `engine`: must be `local`; the removed `gitnexus` value exits with an explicit error.
- `codeExtensions`: source extensions indexed by the built-in language plugins.
- `exclude`: glob patterns ignored by the diff and local engine.
- `pageGlobs`: files represented as one `Page` surface node.
- `testGlobs`: files whose symbols are internal.
- `dup`: `minLines`, `bodyThreshold`, `nameBodyThreshold`, and optional `exclude` patterns.
- `plugins`: objects with `id`, `module`, and `when`; modules export `run(...)`.
- `repo`: the initialized repository folder name.
- `hook`: optional Stop-hook settings. `stop` is `"warnings"` by default and may be `"violations"`; `timeoutSeconds` defaults to 90. The hook reads `cwd` and `stop_hook_active`, runs the active plan when present, and never blocks malformed input, a missing `.graph/`, a clean tree at its base, a timeout, or a tool error.

The local engine indexes each file into `{ symbols, imports, callSites }` facts. It stores SHA-1 hashes and plugin
versions in `.graph/out/index-cache.json`; corrupt or stale caches are discarded and rebuilt atomically. A warm check
reports parsed and cached file counts on its first summary line. `IMPORTS`, `CALLS`, and `HANDLES` edges are rebuilt in
memory per run. Calls that cannot be resolved are counted per file and are not guessed.

TypeScript imports resolve relative files, `index.*`, and the nearest `tsconfig.json` `paths` aliases. C# calls use
receiver types and DI registrations; one implementation is `exact`, several are `candidate`. C# method parameters,
explicitly typed locals, `var x = new T(...)` locals, `foreach (T x in ...)`, and `using` declarations are typed only
within their method and before the call. A `var x = SomeCall()` local, lambda parameter without a type, or pattern
variable remains unresolved; a name declared with conflicting types is unresolved. Fields still resolve, but locals
and parameters shadow them. Extension methods require a known receiver type, a compatible repo base/interface, and a
calling namespace or `using`; global usings from `GlobalUsings.cs` are included, while project-file `<Using>` items are
not read. `HANDLES` connects a route to its action. `check --json` includes edges touching changed symbols, including
depth-one callers and callees.

Every `CALLS` edge has `via` provenance. C# values are `field`, `registration`, `param`, `local`, `extension`, `static`,
or `same-class`; TypeScript values are `import`, `same-file`, or `object-member`. BCL static calls are skipped by their
receiver (`Math.Max`, `string.Join`), never by method name alone. `pg sample --via KIND` restricts the seeded sample to
one provenance kind.

`pg callers <anchor> [--depth N]` prints the callers tree (depth defaults to 1 and is capped at 3). Add `--json` for
machine-readable caller anchors, statuses, and call lines. Probe clones copy the project's index cache before warm
probes; a probe may set `cold: true` to measure a cold index. The optional `command` field is an argv array replacing
the default `check --root {root} --base HEAD` command; `{root}` tokens become the temporary clone path.

## `twins.json`

`groups` contains `{ id, policy, members, note }` or a mirror rule
`{ id, mirror: ["src/locales/en/", "src/locales/sv/"], policy: "keep-in-sync" }`; policies are `keep-in-sync`,
`consolidate`, or `intentional-divergence`. A mirror rule pairs every symbol under one folder with the same relative
file and anchor under the other folder and warns `twin <id>: no counterpart for <anchor>` when it is missing.
`distinct` contains anchor pairs that duplicate scanning must ignore. Duplicate audits hide pairs where both symbols are
declared twins unless `--include-twins` is passed.

## `plan.json`

Plans under `.graph/plans/<id>/plan.json` contain `id`, `goal`, and `steps`. Each step has `n`, optional `flows`,
`delta.add`, `delta.modify`, `delta.remove`, and optional `reuse` anchors.

`pg plan impact` records callers, twins, flows, similarity hints and solution candidates in `impact.json`. `pg capture`
records the check and prediction result in `steps/<N>.json` and `log.jsonl`. Similarity hints are name-based: camelCase,
PascalCase, snake_case and kebab-case names are tokenized and compared by Jaccard similarity (at least 0.5). Test files
are excluded. This can miss identical bodies with different names and can suggest unrelated symbols with similar names.

Solutions live in `.graph/solutions/<id>.json` with `{ "id", "title", "problem", "approach", "keywords", "stacks", "anchors", "evidence", "status", "source" }`.
`approach` explains the reusable implementation in 1 to 5 sentences. `keywords` are terms used to recall the
solution from a plan, and `stacks` are stack ids reported by `pg init`. `status` is `candidate` or `proven`, while
`source` identifies the project that captured the record. `pg capture solution` accepts `--approach`, `--keywords a,b`
and `--stacks x,y`; `pg capture --solution` attaches a step record as evidence.

Add `solutionSources` to `graph.json` to recall records from other projects. Each entry is a folder containing solution
JSON files and may start with `~` for the user's home directory. Missing folders warn once and do not fail the impact
run. `pg plan impact` matches keywords as whole tokens, splitting punctuation and camelCase; multi-part keywords match
their token sequence. A solution is recalled for a text hit in the plan goal or step text, two distinct keyword hits
in planned symbols or paths, or an own-repository anchor match. Stack overlap adds a ranking bonus but does not recall
a solution by itself. The full ranked records appear in `impact.json` under `solutions`; the text output prints the
top three as `solution <id> (<source>): <title> · matched: <terms> · <status>`.

## `probes.mjs`

The default export is an array of probes. Each probe has `name`, an async `edit(root, kit)` function, optional `args`,
`command`, `expect` and `notExpect` regular-expression strings, expected `exit`, and optional `maxSeconds`.

## Checking the edges by hand

`pg sample --seed N --n K` draws K random `CALLS` edges whose caller is not a test file (`testGlobs`), half C#, half
TS/JS, and prints each with the line of the call. Recall against an existing graph says nothing about edges that should
not exist; judge precision on such a sample, and re-run it with another seed after any change to call resolution.
