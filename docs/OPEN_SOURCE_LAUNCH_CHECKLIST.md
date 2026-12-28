# Open-Source Launch Guide: Naming, Branding, Packaging, & Release Checklist

## 1. Name & Visual Identity: `lopper`

* **Package & CLI Name:** **`lopper`** (`npx lopper check`, `npx lopper migrate`, `npx lopper clean`) — verified **unclaimed and available** on the npm registry.
* **Logo Assets:**
  * Vector SVG: [`assets/logo.svg`](../assets/logo.svg) (embedded in `README.md` and `HOW_IT_WORKS.html`; scales cleanly on GitHub dark & light backgrounds).
  * High-DPI Raster PNG (`512x512`): [`assets/logo.png`](../assets/logo.png) (ready for GitHub repo social preview / OpenGraph card or npm/docs avatar).

---

## 2. What Is Already Ready in This Repo

- [x] **Core Engine (`src/merkle-tsgo.mjs`)** — Oxc `.d.ts` extraction, `oxc-resolver` path/symlink resolution, global-augmenting npm package detection, `zstd` CAS, `tsgo --api` Virtual FileSystem daemon, and `--max-batch-size` memory capping.
- [x] **Push-Button Migrator (`src/migrate.mjs`)** — `tsgo --lsp` auto-annotator with React 19 `import type { JSX } from "react"` auto-injection, `<320 char` monster-type guardrail, and zero-regression `tsgo --noEmit` self-heal.
- [x] **Unified CLI (`bin/cli.mjs`)** — `lopper check`, `lopper migrate`, `lopper clean`.
- [x] **Logo & Branding (`assets/logo.svg`, `assets/logo.png`)** — Minimalist pruning shears snipping a Merkle tree branch.
- [x] **CI Workflow (`.github/workflows/ci.yml`), MIT `LICENSE`, & `.gitignore`** — Excludes `.bench-repos/`, `.merkle-cache*/`, and `node_modules/`.
- [x] **Documentation Suite** — `README.md`, `docs/HOW_IT_WORKS_DETAILED.md`, `docs/SETUP_AND_USAGE.md`, `docs/GOTCHAS_AND_LIMITATIONS.md`, `docs/BENCHMARKS.md`, and `HOW_IT_WORKS.html` (interactive visual explainer).

---

## 3. Final Steps Before `git push` & `npm publish`

1. **Set your GitHub org/user URL & author field in `package.json`:**
   * Fill in `"author"`, `"repository": { "type": "git", "url": "https://github.com/<you>/lopper.git" }`, and `"homepage"`.
2. **Pin `@typescript/native-preview` exact version:**
   * `TsgoVfsDaemon` uses `@typescript/native-preview/unstable/async` (`tsgo --api`). Pin the exact `@typescript/native-preview` version in `package.json` (rather than `^` or `latest`) so upstream `unstable/*` protocol bumps never break existing installs unexpectedly—and keep `--cli-slice` as an always-working fallback that only uses stable `tsgo --noEmit` CLI flags.
3. **High-Impact v0.2 Roadmap Items (Great "Good First Issues" for Contributors):**
   * **`tsrs` Backend Flag (`--backend tsrs`):** Allow swapping `tsgo` for Oxc's `tsrs --fast` on the dirty slice.
   * **Remote S3 / HTTP CAS Sync (`LOPPER_REMOTE_CACHE_URL`):** Push/pull missing `.zst` receipts over HTTP PUT/GET (like Turborepo Remote Cache, at per-file ABI granularity).
   * **Watch Daemon (`lopper watch`):** Keep `TsgoVfsDaemon` persistent across file saves in local dev for sub-50ms terminal feedback.
   * **Symbol-Level Barrel Pruning:** Rewrite `index.d.ts` barrel stubs to only retain symbols actually imported by the dirty slice.
