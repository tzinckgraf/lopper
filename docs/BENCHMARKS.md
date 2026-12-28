# Empirical Benchmarks: Speed, Peak Memory, & Soundness

All benchmarks were executed on Linux x64 (`Node.js v26.6.0`, `@typescript/native-preview` `tsgo 7.0`, `oxc 0.163`) and raw telemetry is checked into [`BENCHMARK_RESULTS.json`](../BENCHMARK_RESULTS.json) and [`FULLSTACK_BENCHMARK_RESULTS.json`](../FULLSTACK_BENCHMARK_RESULTS.json).

---

## 1. Full-Stack Application Benchmarks (Next.js 16 & Astro)

### A. `formbricks/formbricks` (`apps/web` — 3,383 `.ts`/`.tsx` files)
*Stack:* Next.js 16 App Router + Prisma + Zod + React 19 (pinned at VoidZero/Cloudflare's official `tsrs` benchmark commit `ec45c28e4d20`).

| Runner / Mode | Populate / Cold Peak RAM | Branch Switch / No-Op | 1-File `page.tsx` Edit Time | 1-File Edit Peak RAM | Disk Cache Size |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Cold `tsgo --noEmit`** | `2,881 MiB` (`3.42 s`) | `3.42 s` (`2,881 MiB`) | `3.42 s` | `2,881 MiB` | — |
| **Official `tsgo --incremental`** | **`6,282 MiB / 6.13 GiB`** (`10.27 s`) | `3.28 s` (`2,919 MiB`) | `4.77 s` | **`3,296 MiB (3.22 GiB)`** | `13.45 MiB` (`.tsbuildinfo`) |
| **`lopper` (Out-of-the-Box, Zero Code Edits, `57.7%` clean)** | **`2,480 MiB`** *(12x300 sharded)* | **`355–461 ms`** *(0 `tsgo` runs)* | **`2.44 s`** *(2.0x faster vs incr)* | **`586 MiB`** *(**5.6x less RAM**, `95.0%` pruned)* | **`3.06 MiB`** (`zstd` CAS) |
| **`lopper` (Post-Migrate)** | **`2,197 MiB`** *(12x300 sharded)* | **`234–389 ms`** *(0 `tsgo` runs)* | **`2.07 s`** *(2.3x faster vs incr)* | **`505 MiB`** *(**6.5x less RAM**, `95.5%` pruned)* | **`2.87 MiB`** (`zstd` CAS) |

**Key Takeaways:**
* Enabling `tsgo --incremental` on a 3,383-file Next.js + Prisma codebase actually **increased** peak memory to **`6.13 GiB`** during `.tsbuildinfo` generation and consumed **`3.22 GiB` / `4.77s`** on a single `page.tsx` edit.
* Even **without touching a single line of source code** (pre-migrate), `lopper` pruned **95.0% (`3,215 / 3,383` files)** on a `page.tsx` edit, cutting peak RAM from **`3,296 MiB` down to `586 MiB` (`5.6x` reduction — saving `2.71 GiB` per run)**.

---

### B. `withastro/starlight` (Astro Documentation Framework — 132 files)

| Runner / Mode | Populate / Cold Peak RAM | Branch Switch / No-Op | 1-File Edit Time | 1-File Edit Peak RAM |
| :--- | :---: | :---: | :---: | :---: |
| **Cold `tsgo --noEmit`** | `681 MiB` (`1.24 s`) | `1.24 s` | `1.24 s` | `681 MiB` |
| **Official `tsgo --incremental`** | `715 MiB` (`1.54 s`) | `602 ms` (`317 MiB`) | `953 ms` | `408 MiB` |
| **`lopper` (Out-of-the-Box, `39.4%` clean)** | **`372 MiB`** *(3x50 sharded)* | **`41 ms`** | **`758 ms`** | **`213 MiB`** *(1.9x less vs incr, 3.2x vs cold)* |
| **`lopper` (Post-Migrate, `67.4%` clean)** | **`350 MiB`** *(3x50 sharded)* | **`12 ms`** *(50x faster)* | **`819 ms`** | **`209 MiB`** *(64.4% pruned)* |

---

## 2. Historical Git Commit Replay & Differential Fault Injection

To test soundness (guaranteeing **zero stale-cache false negatives**), [`src/bench-repos.mjs`](../src/bench-repos.mjs) replayed **90 consecutive real `main` commits** (30 per repo) across three `isolatedDeclarations`-enabled open-source repositories while deterministically injecting and reverting **23 random type errors**:
* **50% Local Body Faults:** Injecting a `number <- string` bug inside an implementation body while leaving the file's `.d.ts` unchanged.
* **50% Cross-File Upstream ABI Faults:** Mutating an exported symbol in an *upstream* file so the upstream file itself still compiled with **0 errors**, while leaving all downstream caller files **untouched on disk** (forcing transitive `effectiveAbiHash` invalidation to catch the error).

| Metric | `rolldown/tsdown` (121 files) | `unjs/h3` (187 files) | `fabian-hiller/valibot` (588 files) |
| :--- | :---: | :---: | :---: |
| **Commit Oracle Parity vs. Cold `tsgo`** | **`30 / 30` (100%)** | **`30 / 30` (100%)** | **`30 / 30` (100%)** |
| **Random Injected Errors Caught** | **`3 / 3` (100%)** | **`10 / 10` (100%)** | **`10 / 10` (100%)** |
| **Post-Fault Revert Recovery** | **`4 / 4` (100%)** | **`10 / 10` (100%)** | **`10 / 10` (100%)** |
| **Cold `tsgo` Median (`p50`)** | `299.9 ms` | `676.2 ms` | `597.6 ms` |
| **Official `tsgo --incremental` Median (`p50`)** | `292.1 ms` | `715.0 ms` | `209.7 ms` |
| **`lopper` Warm Median (`p50`)** | `378.4 ms` *(0.79x)* | **`239.5 ms` (2.99x vs incr)** | **`73.6 ms` (8.12x vs cold, 2.85x vs incr)** |
| **Real Modified `.ts` Files With Unchanged `.d.ts` ABI** | **`55.2%`** (`32/58`) | **`62.3%`** (`71/114`) | **`70.6%`** (`12/17`) |
| **TS-Editing Commits With Zero ABI Change** | **`56%`** (`9/16`) | **`59%`** (`13/22`) | **`86%`** (`12/14`) |
| **`zstd` CAS Disk Size After 30 Commits** | `124 KiB` | `276 KiB` | `298 KiB` |
