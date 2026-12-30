# How It Works: Executive Summary & Detailed Architecture

## Part 1: 60-Second Executive Summary

Standard TypeScript compilers (`tsc`, `tsgo`, and even `tsgo --incremental`) treat your repository as **one monolithic graph**: to check a 5-line edit in `Navbar.tsx`, they parse and bind thousands of `.ts`/`.tsx` implementation files and heavy transitive `node_modules` (like `@prisma/client`) into memory simultaneously—routinely consuming **3 to 6+ GiB of RAM**. Worse, `.tsbuildinfo` only stores a single local snapshot, so switching git branches or running on CI invalidates the cache.

**`lopper` puts a ~150ms Rust AST filter and an in-memory Virtual FileSystem firewall in front of `tsgo`:**

1. **Extract Contracts Without Type-Checking (`oxc`):** Using TypeScript's `isolatedDeclarations` discipline, Rust's `oxc-transform` strips function bodies and private imports from every file in milliseconds, leaving tiny `.d.ts` public contracts. (Files without explicit export types automatically fall back to full-source contracts—so **zero migration is required to start**.)
2. **Two-Hash Semantic Merkle Cutoff:** Every file gets two SHA-256 hashes: a **Contract Hash** (`effectiveAbiHash`, covering only its `.d.ts` + public `.d.ts` imports) and a **Verification Receipt** (`checkKey`, covering its `.ts` implementation + imported Contract Hashes). Because **55%–71% of real commits** only edit function bodies without changing exported types, downstream files hit **ABI Early Cutoff** and skip re-checking completely.
3. **In-Memory Virtual FileSystem Slicing (`tsgo --api`):** When $K$ files miss the `zstd`-compressed Content-Addressed Store (CAS), `lopper` intercepts `tsgo --api`'s file reads in RAM—handing `tsgo` real `.ts` code *only* for the $K$ dirty files, 3-line `.d.ts` stubs for their direct dependencies, and `null` ("does not exist") for the other 95% of your codebase and internal ORMs.

---

## Part 2: Detailed 5-Stage Architecture

```mermaid
flowchart TD
    A["1. Config Discovery (tsgo parseConfigFile / --showConfig)"] --> B["2. Native Rust Oxc Pass (oxc-transform + oxc-parser + oxc-resolver)"]
    B --> C["Split per file: stripped .d.ts + abiDeps vs. implDeps"]
    C --> D["3. Two-Hash Semantic Merkle DAG (effectiveAbiHash & checkKey)"]
    D --> E{"checkKey in zstd CAS?"}
    E -- "100% Hit (0 dirty)" --> F["Instant PASS/Diagnostics (0 tsgo calls!)"]
    E -- "K dirty files" --> G["4. Minimal .d.ts Projection Closure (Walk abiDeps ONLY!)"]
    G --> H["5. TsgoVfsDaemon In-Memory Check (or Sharded Batches of B files)"]
    H --> I["Store per-file zstd receipts in .merkle-cache/cas/"]
```

### Stage 1: Exact `tsconfig.json`, Monorepo Workspace, & Ambient Discovery
Rather than only checking files matched by `tsconfig.json` `include` globs (which misses `packages/*` in Turborepo/pnpm/npm/yarn monorepos!), `lopper` combines `tsgo`'s config parser (`api.parseConfigFile()` or `tsgo --showConfig`) with a **CAS-accelerated `oxc-resolver` workspace graph walk** (matching `tsgo --listFilesOnly` 100% file-for-file—or you can pass `--tsgo-discover` to query `tsgo --listFilesOnly` directly):
* Follows workspace symlinks (`node_modules/@repo/* -> ../../packages/*`), `tsconfig` `paths`, TypeScript project `references`, `<reference path/types="..." />`, `compilerOptions.types`/`typeRoots`, and `.json`/`.mjs` assets across the entire monorepo.
* Distinguishes root ambient `.d.ts` files (`next-env.d.ts`) from prunable workspace module `.d.ts` files (`packages/database/dist/*.d.ts`) so unused workspace packages are pruned completely out of `tsgo`'s memory.

Simultaneously, `lopper` scans for three sources of global/ambient type mutations so sliced checks match whole-program `tsgo` 100% bug-for-bug:
* Project `.d.ts` files and `.ts`/`.tsx` files containing `declare global`, `declare module`, or `/// <reference ... />`.
* Implicit `"node:*"` imports under TypeScript 7's `types: []` default (synthesizing `/// <reference types="node" />` when needed).
* External npm packages whose `.d.ts` entrypoints contain `declare global` or `declare module` (detected automatically once per package via `oxc-resolver`'s `resolveDtsSync`, e.g., `@formbricks/js` augmenting `Window`).

### Stage 2: Native Rust Oxc Extraction & Import Splitting
For each source file $F$ (cached in the `zstd` CAS by `sha256(path + content)`):
* `oxc-transform`'s `isolatedDeclarationSync(F)` attempts to extract $F$'s stripped `.d.ts` declaration text (`stripInternal` defaults to `false` unless enabled in `compilerOptions`).
  * **Clean Path:** $F$ yields a compact `.d.ts` string (`dtsCode`) with all function bodies and implementation-only imports removed.
  * **Graceful Fallback Path:** If $F$ exports an unannotated complex expression, `isFallback = true` and `dtsCode` falls back to $F$'s raw source.
* `oxc-parser` + `oxc-resolver` (`ResolverFactory` with `tsconfig` paths, workspace symlinks, `extensionAlias`, and `customConditions`) resolve two distinct dependency sets:
  * **`implDeps(F)`:** Every project module imported anywhere in $F$'s `.ts` body.
  * **`abiDeps(F)`:** **Only** the project modules still referenced in $F$'s stripped `.d.ts` signature.

### Stage 3: Two-Hash Semantic Merkle Equations
Hashes are computed bottom-up over the dependency graph (with cycle-safe local fallback on strongly connected components):

1. **Transitive Public Contract Hash (`effectiveAbiHash`):**
   $$\text{effectiveAbiHash}(F) = \text{SHA256}\Big(\text{relPath}(F) \;\|\; \text{dtsCode}(F) \;\|\; \big[\text{effectiveAbiHash}(D) \text{ for } D \in \text{abiDeps}(F)\big]\Big)$$
   * *Why include `abiDeps`?* If `userRepo.d.ts` returns `User` imported from `models.ts`, and `models.ts` changes `User.id` from `string` to `number`, `userRepo.d.ts`'s text didn't change—but the type `User` exposed through `userRepo.d.ts` did! Mixing `abiDeps` guarantees transitive type soundness while completely ignoring private `implDeps` (like `@prisma/client`).

2. **Environment-Salted Verification Receipt (`checkKey`):**
   $$\text{envSalt} = \text{SHA256}\big(\text{engineVersion} \;\|\; \text{tsconfig} \;\|\; \text{packageJsonTypeDeps} \;\|\; \text{lockfile}\big)$$
   $$\text{checkKey}(F) = \text{SHA256}\Big(\text{envSalt} \;\|\; \text{globalAmbientHash} \;\|\; \text{sourceHash}(F) \;\|\; \big[\text{effectiveAbiHash}(D) \text{ for } D \in \text{implDeps}(F)\big]\Big)$$

### Stage 4: Minimal `.d.ts` Graph Slicing & 3-Way Virtual FileSystem
For the subset of files whose `checkKey` missed in `.merkle-cache/cas/checks/`, we build a minimal closure:
* Start from `implDeps` of dirty `.ts` files.
* Whenever we hit a clean non-fallback upstream file $U$, include $U$ **only as a stripped `.d.ts` stub** and **only traverse `abiDeps(U)`**—never `implDeps(U)`!
* Feed this slice to `tsgo --api` via its 3-way `readFile(path)` Virtual FileSystem callback:
  * **`string`** $\rightarrow$ Serves dirty `.ts` code or clean `.d.ts` stubs straight from RAM (zero temp files written to disk).
  * **`null`** $\rightarrow$ Tells `tsgo` the file does not exist without falling back to disk (hiding the other ~95% of `.ts` files in your repo).
  * **`undefined`** $\rightarrow$ Lets `tsgo` read `lib.*.d.ts` and `node_modules` directly from the OS filesystem in native Go.

#### Bounded-Memory Sharded Cold Builds (`--max-batch-size <N>`)
On a 100% cold build of a 4–6 GiB repository, checking all 3,500 dirty files in one `tsgo` snapshot would still hit peak memory. Passing `--max-batch-size 300` splits dirty files into chunks of 300, checking each chunk against `.d.ts` stubs, writing `zstd` receipts to disk, and recycling the Go worker between chunks so peak OS RAM stays bounded.

### Stage 5: Two-Tier Automated Migration (`lopper migrate`)
To maximize `.d.ts` stub coverage on legacy repos without manual toil—and without ever invoking `tsgo --lsp` (which rebuilds whole programs per file and can deadlock on large monorepos):
1. **Tier 1 — Pure Rust `oxc-parser` Syntactic Fast-Path (<0.5s, 0 `tsgo` calls; available standalone via `--oxc-only`):** Directly inspects the AST to annotate React JSX components (`: JSX.Element`, `: JSX.Element | null`, `: Promise<JSX.Element>`), `void`/`Promise<void>` functions, boolean predicates, and typed collection constructors (`new Map<K, V>()`, `new Set<T>()`). On `formbricks/apps/web` (3,380 files), Tier 1 alone resolves **53.7% (`769 / 1,433`)** of all unannotated files in under a second!
2. **Tier 2 — Direct `tsgo --api` `Checker` in Topological `.d.ts`-Sliced Batches:** Remaining cross-file inferred exports are sorted bottom-up and processed in bounded memory batches (`--max-batch-size`, default `80`) using `TsgoVfsDaemon`'s in-memory `.d.ts` slicer—building **one** sliced `Program` per batch (never mutating `tsconfig.json` on disk) and querying `Checker.typeToTypeNode` + `Emitter.printNode` directly, hoisting collision-free `import("...").Type` references into top-level `import type` statements and normalizing React 19 `import type { JSX } from "react"`.
3. **Monster-Type Filter & Sliced VFS Self-Heal:** Skips annotations longer than `--max-annotation-len` (default `320` chars) and verifies modified files in-memory, raising Formbricks from **`57.6%` $\rightarrow$ `93.8%` (`3,172 / 3,380` files)** `isolatedDeclarations`-clean in ~97s.
