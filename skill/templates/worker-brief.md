# Worker brief

## Plan

- Plan id: `<id>`
- Step: `<N>`
- Goal: `<goal>`
- Anchors:
  - add: `<path#symbol>`
  - modify: `<path#symbol>`
  - remove: `<path#symbol>`
  - reuse: `<path#symbol>`

## Definition of done

Run:

```text
pg check --plan <id> --step <N>
pg capture <id> --step <N>
```

Return the check and capture exit codes, the step record path, and any warnings that remain.
