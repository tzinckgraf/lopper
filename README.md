<p align="center">
  <img src="./assets/logo.svg" alt="Lopper Logo" width="140" height="140" />
</p>

<h1 align="center">lopper</h1>

<p align="center">
  <strong>Lop off 95% of your TypeScript graph before <code>tsgo</code> sees it.</strong><br/>
  Bazel-grade per-file Semantic Merkle caching, ABI early cutoff, and <code>.d.ts</code> memory slicing—zero Bazel required.
</p>

Large TypeScript applications (3,000+ file Next.js, Prisma, Zod, and monorepo apps) routinely consume **3 to 6+ GiB of RAM** during type-checking—even with `tsgo --incremental`—because standard TypeScript loads every `.ts`/`.tsx` implementation body and transitive `node_modules` dependency into memory at once. Worse, `.tsbuildinfo` only stores a single local snapshot, busting on git branch switches, rebases, parallel agent worktrees, and CI pull requests.

`lopper` wraps `tsgo` in a fast **Rust `oxc` `.d.ts` slicer + Two-Hash Semantic Merkle Content-Addressed Store (`zstd`) + In-Memory Virtual FileSystem**:
* **5.6x–6.5x lower peak RAM on 3,400-file Next.js apps** (`3,296 MiB` in `tsgo --incremental` $\rightarrow$ **`505–586 MiB`** on incremental edits, pruning **95%** of files out of `tsgo`'s memory—even *before* running any migration!).
* **ABI Early Cutoff:** Across real open-source git histories, **55%–71% of modified `.ts` files** only change function bodies without altering exported `.d.ts` types—cutting off downstream re-checks immediately.
* **Instant Branch Switches & Shared Worktree Cache:** Content-addressed `zstd` receipts turn branch switches and clean checks into **12ms–380ms** checks with **`0` `tsgo` invocations**, safely shareable across parallel AI agent worktrees and CI.
* **100% Real `tsgo` Type Semantics:** Validated across **90 real git commits + 23 injected local & cross-file type faults** (`0` mismatches, `100%` error detection).

---

## Quickstart

Requires **Node.js `>= 22.15.0`** (uses built-in native `zstd`).

```bash
# 1. Install dependencies
npm install

# 2. Check any TypeScript project out-of-the-box (zero code changes needed!)
npx lopper check /path/to/your/repo

# Custom tsconfig + cap cold-build memory on 4+ GiB repos:
npx lopper check /path/to/your/repo -p tsconfig.typecheck.json --max-batch-size 250

# 3. (Optional) Auto-annotate unannotated exports (includes React 19 JSX fixer & 0-regression self-heal):
npx lopper migrate /path/to/your/repo -p tsconfig.json
```

---

## Headline Benchmarks

### Next.js 16 + Prisma + Zod (`formbricks/formbricks` `apps/web` — 3,383 files)

| Mode | Initial / Populate Peak RAM | Branch Switch / No-Op | 1-File `page.tsx` Edit | 1-File Edit Peak RAM | Disk Cache |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Cold `tsgo --noEmit`** | `2,881 MiB` (`3.42 s`) | `3.42 s` | `3.42 s` | `2,881 MiB` | — |
| **Official `tsgo --incremental`** | `6,282 MiB (6.13 GiB)` (`10.27 s`) | `3.28 s` (`2,919 MiB`) | `4.77 s` | `3,296 MiB (3.22 GiB)` | `13.45 MiB` |
| **`lopper` (Zero Edits, `57.7%` clean)** | **`2,480 MiB`** *(sharded)* | **`355 ms`** *(0 `tsgo` runs)* | **`2.44 s`** *(2.0x faster)* | **`586 MiB` (5.6x less RAM)** | **`3.06 MiB`** |
| **`lopper` (Post-Migrate)** | **`2,197 MiB`** *(sharded)* | **`234 ms`** *(0 `tsgo` runs)* | **`2.07 s`** *(2.3x faster)* | **`505 MiB` (6.5x less RAM)** | **`2.87 MiB`** |

See **[docs/BENCHMARKS.md](./docs/BENCHMARKS.md)** for full Astro (`withastro/starlight`) and 90-commit replay (`valibot`, `h3`, `tsdown`) tables.

---

## How It Works (Summary)

1. **Extract `.d.ts` Contracts in Milliseconds (Rust `oxc`):** For every file with explicit export signatures (`isolatedDeclarations`), `oxc-transform` strips away function bodies and private imports (like internal `@prisma/client` queries) in `<0.1ms` per file. Unannotated files gracefully fall back to full-source contracts.
2. **Two-Hash Semantic Merkle DAG:** Each file gets an **ABI Contract Hash** (`effectiveAbiHash` = stripped `.d.ts` + public `.d.ts` imports) and a **Verification Receipt** (`checkKey` = raw `.ts` + imported Contract Hashes). Body-only edits leave `effectiveAbiHash` unchanged, stopping downstream rebuild cascades (**ABI Early Cutoff**).
3. **In-Memory Virtual FileSystem Slicing (`tsgo --api`):** Only cache-missing `.ts` files and their minimal `.d.ts` dependency closure are exposed to `tsgo` in RAM; pruned files return `null` so `tsgo` never parses or allocates memory for untouched subgraphs.

---

## Documentation

* **[How It Works (Executive Summary & Deep Architecture)](./docs/HOW_IT_WORKS_DETAILED.md)**
* **[Interactive Visual Guide & Graph Simulator (Offline HTML)](./HOW_IT_WORKS.html)**
* **[Setup, CI Caching, & Framework Recipes](./docs/SETUP_AND_USAGE.md)**
* **[Benchmarks & Differential Fault-Injection Results](./docs/BENCHMARKS.md)**
* **[Gotchas, Edge Cases, & When *Not* to Use This](./docs/GOTCHAS_AND_LIMITATIONS.md)**
* **[Open-Source Naming & Launch Checklist](./docs/OPEN_SOURCE_LAUNCH_CHECKLIST.md)**
* **[Pure-Rust Reference Port (`rust-reference/`)](./rust-reference/src/main.rs)**

## License

[MIT](./LICENSE)
