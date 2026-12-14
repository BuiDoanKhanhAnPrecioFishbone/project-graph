# Project Graph

Keep control of code that coding agents write faster than a person can read it.

Project Graph is a dependency-free local graph checker for source surfaces, plans, twins, duplicate code, and
project-owned probes. The core knows only language and project-plugin seams; project-specific data stays in `.graph/`.

## Install

From this clone, run `npm link` to install the `pg` command, or invoke it directly with
`node <clone>/bin/pg.mjs`.

## Usage

Run `pg check` after a planned change, `pg dups --top 30` to audit duplicate code, and
`pg probe` to run the probes committed by the project under test. Project configuration lives in `.graph/`;
the core loads project plugins from the project root before built-in plugins.

## License

MIT. See [LICENSE](LICENSE).
