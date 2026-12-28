# Historical Commit-Replay & Fault-Injection Benchmark Spec

## 1. Goal

Empirically validate both the **soundness** (zero missed type errors / zero stale cache hits) and **real-world performance & memory gains** of **`merkle-tsgo`** against standalone **`tsgo`** by replaying **12 months of real `main`-branch commit history** across open-source TypeScript repositories—augmented with **deterministic synthetic type-fault injection**.

---

## 2. Candidate Open-Source Repositories (Verified on GitHub)

We selected **4 active TypeScript repositories** (~400–600 commits each over the past 12 months, compact 8–15 MB clones) covering four distinct architectural shapes—including three that **already enable `"isolatedDeclarations": true` in production** and one control repo that does **not** (to stress-test our automatic fallback path):

| # | Repository | Stars | 1-Yr Commits | `isolatedDeclarations` | Architectural Shape & Why Test It |
| :- | :--- | :---: | :---: | :---: | :--- |
| **1** | **[`rolldown/tsdown`](https://github.com/rolldown/tsdown)** | ~4.4k | ~500+ | **Enabled** (`tsconfig.json`) | Real-world CLI/bundler codebase with internal plugin graphs, config loaders, and `node_modules` dependencies. |
| **2** | **[`fabian-hiller/valibot`](https://github.com/fabian-hiller/valibot)** | ~9.2k | ~400+ | **Enabled** (`library/tsconfig.json`) | Heavy generic & schema-validation library structured as hundreds of small modular `.ts` files—ideal stress test for transitive `.d.ts` ABI hashing and graph slicing. |
| **3** | **[`unjs/h3`](https://github.com/unjs/h3)** | ~5.6k | ~400+ | **Enabled** (`tsconfig.json`) | High-performance HTTP server framework (powers Nuxt/Nitro); tests typical web-framework middleware & request/event type graphs. |
| **4** | **[`honojs/hono`](https://github.com/honojs/hono)** *(Fallback Control)* | ~33.5k | ~500+ | **Disabled** | Complex type-level router/RPC inference without `isolatedDeclarations`; measures graceful fallback behavior when unannotated exports exist. |

*(Recommendation for initial run: start with **`rolldown/tsdown`**, **`unjs/h3`**, and **`fabian-hiller/valibot`**, or subset to every $k$-th commit / last $N=150$ first-parent commits first for a fast ~2-minute smoke pass before running full 500-commit histories.)*

---

## 3. Pre-Benchmark Prerequisites Needed in `merkle-tsgo`

Before running on real OSS repositories (instead of `demo-project`), `src/merkle-tsgo.mjs` needs three small production upgrades (~60 lines total):

1. **Real TypeScript Module Resolution (`oxc-resolver`):**
   * Replace the toy `resolveRelativeImport()` helper with Rust's **`oxc-resolver`** (`ResolverFactory` configured with `tsconfig: { configFile }`, `conditionNames: ["types", "import", "default"]`, and `.js` $\rightarrow$ `.ts` extension aliasing `extensionAlias: { ".js": [".ts", ".tsx", ".d.ts", ".js"] }`, which `tsdown`, `valibot`, and `h3` all use in ESM TypeScript!).
2. **Environment & External Package Salt (`envSalt`):**
   * Mix `sha256(tsgoVersion + effectiveTsconfigRaw + lockfileHash)` into `checkKey`, and automatically trigger `daemon.invalidateAll()` whenever `package.json` or lockfiles change between historical commits.
3. **Respect `tsconfig.json` `include` / `exclude` / `files`:**
   * Discover the project's root file set using `tsgo` config rules (or matching `tsconfig.json` `include`/`exclude` globs) so test fixtures or intentionally excluded scratch files aren't erroneously pulled into the slice.

---

## 4. Commit-Replay & Fault-Injection Protocol

### Step A: Chronological First-Parent Commit Stream
For each target repo, collect the chronological sequence of commits merged to `main` over the past 12 months:
```bash
git rev-list --first-parent --reverse --since="1 year ago" HEAD
```
Using `--first-parent` replays the exact sequence of PR merges that CI and developers pulling `main` actually experienced.

### Step B: Dependency Synchronization Across History
Over 12 months of history, `package.json` / lockfiles change ~10–25 times (not on every commit).
* Track `depsHash = sha256(package.json + lockfile)`.
* Only re-sync dependencies when `depsHash` changes (or install at `HEAD` and compare **exact diagnostic equivalence** against baseline `tsgo` on every commit—see Step D).

### Step C: Deterministic Synthetic Fault Injection (Testing Against Stale Cache Bugs!)
Because nearly 100% of commits merged to `main` pass type-checking, a broken cache that always returned `"PASS"` would look 100% accurate on clean commits.

Using a seeded PRNG (`--seed 20261222 --fault-rate 0.05` — configurable to `0.01` [1%] or `0.05` [5%]; 5% yields ~25 fault trials across 500 commits instead of just ~5, adding only ~4 seconds of runtime), we inject and revert **two distinct classes of purposeful type errors**:

1. **Class 1 — Local Implementation Fault (50% of faults):**
   * Pick a `.ts` file touched in the current commit and append a guaranteed local type error inside a function body or module scope (e.g., `const __merkle_fault_check: number = "intentional_type_mismatch";`).
   * *What it proves:* Dirty files are never falsely served from cache, and `TsgoVfsDaemon` accurately reports intra-file errors.

2. **Class 2 — Cross-File Public Signature / ABI Fault (50% of faults — The Ultimate Merkle Stress Test!):**
   * Pick an **imported upstream `.ts` file** (a file with $\ge 1$ downstream importer in the Merkle graph) and mutate an **explicitly annotated exported signature** while keeping it valid `isolatedDeclarations` syntax—for example:
     * Changing an exported function parameter or return annotation (`: string` $\rightarrow$ `: unique symbol` or `: { readonly __broken_abi_brand: never }`), or
     * Changing an exported `interface` / `type` property type (`string` $\rightarrow$ `never`).
   * **Notice what happens here:** The downstream caller files on disk **were NOT edited at all**! The *only* way `merkle-tsgo` catches the type error inside the untouched downstream callers is if:
     1. Oxc extracts the mutated `.d.ts`,
     2. `effectiveAbiHash` propagates across every `abiImports` hop,
     3. Downstream `checkKey`s miss in the `zstd` CAS, and
     4. `TsgoVfsDaemon` slices and checks all affected downstream callers!
   * **Immediate Revert & Recovery Check:** After asserting both `tsgo` and `merkle-tsgo` catch the injected fault, **revert the mutation immediately** before advancing—which *also* tests that reverting back to the clean commit hits the `zstd` CAS cleanly with zero residual poison in the warm VFS daemon!

---

## 5. Four Configurations Compared Side-by-Side

On each replayed commit (and each injected fault), we compare:

| Runner | What It Represents |
| :--- | :--- |
| **1. `tsgo --noEmit` (Cold CLI)** | Ground-truth oracle (100% full-program check from scratch). |
| **2. `tsgo --incremental --noEmit`** | Official `tsgo` incremental mode using `.tsbuildinfo` on disk. |
| **3. `merkle-tsgo` (CLI Slice + `zstd` CAS)** | Stateless process mode (simulating CI workers sharing a remote/disk CAS). |
| **4. `merkle-tsgo` (Warm VFS Daemon + `zstd` CAS)** | Persistent watch/daemon mode (`tsgo --api` in-memory Virtual FS). |

*(Note: To keep total benchmark runtime fast—under ~3–5 minutes per repo—we can run Runners #2, #3, and #4 on 100% of commits, and run full cold oracle Runner #1 on 100% of fault-injected commits + every $5\text{th}$ normal commit, or 100% of all commits on smaller 150–300 commit windows.)*

---

## 6. Metrics & Pass/Fail Acceptance Criteria

### Hard Soundness Criteria (Must Be 100.0%)
* **Zero False Negatives (Stale Cache Misses):** Every commit or fault trial where ground-truth `tsgo` exits non-zero **must** also exit non-zero in `merkle-tsgo`, flagging the exact same failing `(file, TS_error_code)` pairs.
* **Zero Poisoned Recovery:** Every post-fault revert **must** match the clean commit's ground-truth status.

### Performance & Memory Telemetry Collected
1. **Wall-Clock Latency Distribution:** Total cumulative replay time, `p50`, `p90`, `p99`, and `max` latency per commit across all 4 runners.
2. **Peak Resident Memory (RSS):** Peak `VmHWM` / RSS (in MiB) of the `tsgo` process under full-project mode vs. VFS `.d.ts`-sliced mode.
3. **Real-World ABI Early-Cutoff Rate:** Out of all real git commits over 12 months, what `%` of modified `.ts` files had **unchanged `.d.ts` signatures** (proving empirically how often the "types rarely change" hypothesis holds on real open-source development!).
4. **Graph Slicing Ratio:** Average `%` of project `.ts` files pruned out of `tsgo` per commit.
5. **CAS Hit Rate & Disk Footprint:** Total `.merkle-cache/cas/` size in KiB (`zstd`-compressed) after 1 year of commits.

---

## 7. Open Knobs Before We Run It

Before building the harness and cloning the repos, confirm any preferences on:
1. **Repo selection:** Run on the 3 `isolatedDeclarations`-enabled repos (**`rolldown/tsdown`**, **`unjs/h3`**, **`fabian-hiller/valibot`**) first, or include **`honojs/hono`** (fallback control) in the first batch too?
2. **Commit window & fault rate:** Full 12 months of `--first-parent` commits (~400–500 commits/repo) with **1%** (`0.01`) vs. **5%** (`0.05`, ~25 faults/repo) fault injection?
