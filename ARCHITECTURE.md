# Semantic Merkle Caching & `.d.ts` Slicing for `tsgo`

This guide explains the compiler theory, key terminology, and systems architecture behind wrapping **`tsgo`** (TypeScript 7.0's native Go compiler) in a **Semantic Merkle Cache** powered by **`isolatedDeclarations`** and **`.d.ts` graph slicing**.

---

## 1. Key Terms Glossary

### Compiler & Type-System Concepts

* **AST (Abstract Syntax Tree):** The tree representation of a single file's source code produced by a parser (e.g., `FunctionDeclaration` $\rightarrow$ `Parameter` $\rightarrow$ `TypeAnnotation`). An AST only knows *syntax* within one file—it does not yet know what imported names refer to or whether types match.
* **Binder vs. Checker:**
  * **Binder:** Walks a file's AST to create *Symbols* and lexical scopes (connecting variable uses to declarations inside that file and recording imports/exports). Fast and local to each file.
  * **Checker:** Connects symbols *across* files, evaluates generic/conditional types, performs control-flow narrowing, and verifies structural assignability. This is where **80–90% of TypeScript's CPU time and RAM** are spent.
* **Nominal vs. Structural Typing:**
  * **Nominal (Go, Java, Python classes):** `Admin` is assignable to `User` only if `Admin` explicitly inherits from `User`. Checking assignability is a tiny ID/hierarchy lookup.
  * **Structural (TypeScript):** Names don't matter—only shapes do. Checking `TypeA <: TypeB` requires recursively comparing every property, method parameter, return type, and generic constraint, while memoizing `(TypeA_ID, TypeB_ID)` pairs in hash tables so cyclic types (like `Node { next?: Node }`) terminate.
* **`isolatedDeclarations` (TypeScript 5.5+):** A compiler constraint requiring exported functions, variables, and classes to carry explicit enough type annotations that a fast, non-type-checking parser (like Rust's `oxc`) can generate a file's `.d.ts` signature **purely from that single file's syntax**, without looking at any imported files or inferring through function bodies.
* **ABI (Application Binary Interface) / Public Type Surface:** Borrowed from C/Rust compilers: a module's *ABI* is the externally visible contract it exposes to importers. In TypeScript, a file's ABI is its normalized **`.d.ts` declaration file** (stripped of private variables, function bodies, comments, and implementation-only imports).
* **Barrel File (`index.ts`):** A file whose sole purpose is re-exporting symbols from many sibling files (`export * from "./Button"; export * from "./Modal";`). Barrel files artificially couple unrelated dependency subgraphs unless pruned.

### Build-System & Memory Concepts

* **Merkle Tree (Merkle DAG):** A dependency graph where every node's hash is computed from its own content *plus* the hashes of its dependency children. If any leaf changes, hashes change along ancestor paths—*unless* an intermediate transformation produces identical output (**Early Cutoff**).
* **Early Cutoff (ABI Cutoff):** The single biggest optimization in modern build systems (Bazel, Buck2, Salsa). If you edit `login.ts`'s implementation (e.g., changing business logic or adding logs), its raw source hash changes, **but its extracted `.d.ts` (`abi_hash`) is byte-for-byte identical**. Because downstream importers only depend on `login.ts`'s `abi_hash`, the invalidation wave **stops immediately** ("cuts off early") instead of cascading through hundreds of downstream files.
* **`.d.ts` Graph Slicing (Projection):** Instead of feeding `tsgo` all 5,000 `.ts` files in a repo, constructing a minimal temporary projection containing **only the dirty `.ts` files** that missed cache, paired with **lightweight `.d.ts` stubs** for their upstream dependencies.
* **Content-Addressed Storage (CAS):** A cache indexed by cryptographic content hash (`sha256` / `blake3`) rather than file path or timestamp. Switching git branches, rebasing, or pulling from CI hits the cache automatically if that exact `(file + dependency ABI)` state was ever checked before.
* **Arena Allocation & Interning (`ty` / Rust compilers):** Allocating compiler objects linearly inside a contiguous block of memory (`Vec<u8>`) and referring to types via 4-byte `u32` IDs instead of 64-bit GC pointers. When a thread finishes checking a file, the entire scratch arena is wiped in $O(1)$ by resetting one offset pointer to `0`.
* **Demand-Driven Queries (`Salsa`):** The architecture used by Astral's `ty` and `rust-analyzer`. Instead of running eager whole-program passes, every step is a memoized function query (*"What is the type of symbol `X`?"*). Dependencies between queries are tracked dynamically so editing one line only re-runs affected fine-grained queries.

---

## 2. How `tsgo` Works Today—and Why It Doesn't Cache Like This

Microsoft's **Project Corsa (`tsgo` / TypeScript 7.0)** ported `tsc` 1-to-1 from JavaScript (Node.js/V8) into native **Go**, yielding roughly **8x–12x faster** full builds. Understanding its internal pipeline explains both why it's fast and why it still consumes significant memory and re-work on large codebases.

### `tsgo`'s Internal 4-Stage Pipeline

```mermaid
flowchart LR
    subgraph Stage1["1. Parallel Parse & Bind"]
        F1["a.ts"] --> AST1["AST + Symbols"]
        F2["b.ts"] --> AST2["AST + Symbols"]
        F3["node_modules/*.d.ts"] --> AST3["AST + Symbols"]
    end
    subgraph Stage2["2. Monolithic Program"]
        AST1 & AST2 & AST3 --> Prog["Shared Immutable Program Graph (All ASTs retained in RAM)"]
    end
    subgraph Stage3["3. Concurrent Checkers (N Goroutines)"]
        Prog --> C1["Checker #1 (Own Type & Relation Cache)"]
        Prog --> C2["Checker #2 (Own Type & Relation Cache)"]
        Prog --> C3["Checker #N (Own Type & Relation Cache)"]
    end
    C1 & C2 & C3 --> Diag["Diagnostics"]
```

1. **Whole-Program Ingestion:** `tsgo` discovers every file reachable from `tsconfig.json`, parses all `.ts` and `.d.ts` files concurrently via goroutines, binds local scopes, and holds **all ASTs simultaneously** in a central `Program`.
2. **Isolated Parallel `Checker` Instances:** TypeScript's `Checker` heavily mutates internal caches while instantiating generics and proving structural assignability. To parallelize without drowning in mutex lock contention, `tsgo` creates **$N$ separate `Checker` structs** (typically one per CPU core) and shards source files across them.
   * **The Memory Trade-off:** Each parallel `Checker` maintains its own `cachedTypes` and relation tables. When 8 files on 8 threads use complex library generics (Zod, Prisma, tRPC, React), all 8 `Checker` threads independently instantiate and allocate copies of those transient types, putting heavy pressure on Go's garbage collector.

### Why Doesn't `tsgo --incremental` (`.tsbuildinfo`) Already Do Semantic Merkle Slicing?

`tsgo` supports `--incremental`, which writes a `.tsbuildinfo` JSON file containing per-file version hashes and signature hashes. Why isn't that enough?

1. **Without `isolatedDeclarations`, `tsgo` *cannot* know a file's signature without loading the whole `Program`:**
   In standard TypeScript, `export const getUser = (id: string) => db.user.findUnique(...)` has no explicit return type. To find out if editing `user.ts` changed its exported signature, `tsgo` *must* load `user.ts`, `db.ts`, and `@prisma/client` into memory and run full type inference first. By the time `.tsbuildinfo` notices the signature didn't change, **you already paid the memory and startup cost of loading the entire project graph**.
2. **No `.d.ts` Slicing / No Implementation-Import Pruning:**
   Even with `--incremental`, `tsgo` loads the full `.ts` `Program` into memory rather than replacing clean upstream `.ts` files with stripped `.d.ts` stubs. If `service.ts` uses a 300 MB generated ORM *only inside its function body*, `tsgo` still loads and binds that 300 MB ORM when checking `controller.ts`.
3. **Stateful Single-Snapshot Cache (Not a Content-Addressed Store):**
   `.tsbuildinfo` only remembers the * single most recent* build state on local disk. Switching git branches, stashing, or running on fresh CI containers invalidates or misses `.tsbuildinfo`, whereas a `zstd`-compressed Content-Addressed Store keyed by Merkle hashes remembers *every* historical `(file + dependency ABI)` state across branches and CI workers.

---

## 3. How Our Prototype Works

Our prototype (`src/merkle-tsgo.mjs`) wraps `tsgo` in a 4-stage Rust (`oxc`) + Merkle engine:

```mermaid
flowchart TD
    Scan["1. Scan .ts/.tsx files"] --> Oxc["2. Native Rust Oxc Pass (isolatedDeclarationSync + parseSync)"]
    Oxc --> Extract["Extract stripped .d.ts + split implImports vs. abiImports"]
    Extract --> Merkle["3. Compute Two-Hash Semantic Merkle DAG"]
    Merkle --> CAS{"checkKey in zstd CAS?"}
    CAS -- "All Hit (0 dirty)" --> Instant["Return cached diagnostics (~5-15ms, 0 tsgo spawns!)"]
    CAS -- "Miss (K dirty files)" --> Slice["4. Build Minimal .d.ts Projection Slice"]
    Slice --> Prune["Include ONLY K dirty .ts files + transitive abiImports .d.ts stubs"]
    Prune --> Tsgo["Run 1 batched tsgo --noEmit on tiny slice"]
    Tsgo --> Store["Compress diagnostics + .d.ts with zstd into CAS"]
```

### The Two-Hash Merkle Equations

For every source file $F$, Rust's `oxc` gives us:
* $\text{dts}(F)$: The stripped `.d.ts` public declaration text (or raw source fallback if $F$ violates `isolatedDeclarations`).
* $\text{implImports}(F)$: Every module imported anywhere in $F$'s `.ts` implementation.
* $\text{abiImports}(F)$: **Only** the modules still imported in $\text{dts}(F)$ (automatically pruning private/implementation-only dependencies!).

We compute two cryptographic hashes per file in topological order:

1. **Transitive Public ABI Hash (`effectiveAbiHash`):**
   $$\text{effectiveAbiHash}(F) = \text{SHA256}\Big(\text{dts}(F) \;\Big\|\; \big[\text{effectiveAbiHash}(D) \text{ for } D \in \text{abiImports}(F)\big]\Big)$$
   * *Why include `abiImports`?* Suppose `user-repo.d.ts` exports `function getUser(): User` where `User` comes from `models.ts`. If `models.ts` changes `User.id` from `string` to `number`, `user-repo.d.ts`'s *text* didn't change, **but the type `User` flowing through `user-repo.d.ts` did**! Mixing `abiImports` makes transitive re-exported types 100% sound, while still completely ignoring implementation-only imports (`heavy-orm.ts` $\notin \text{abiImports}(\text{user-repo})$)!

2. **Body Verification Cache Key (`checkKey`):**
   $$\text{checkKey}(F) = \text{SHA256}\Big(\text{rawSource}(F) \;\Big\|\; \text{globalAmbientHash} \;\Big\|\; \big[\text{effectiveAbiHash}(D) \text{ for } D \in \text{implImports}(F)\big]\Big)$$
   * If $\text{checkKey}(F)$ exists in `.merkle-cache/cas/ checks/`, **$F$ is provably type-valid (or has the exact same cached diagnostics)**—without ever invoking `tsgo`!

---

## 4. Automated Migration (`codeactions_fixmissingtypeannotation.go`)

Adopting `isolatedDeclarations` on an existing repository does not require manually annotating thousands of exports. `tsgo` compiles `internal/ls/codeactions_fixmissingtypeannotation.go` directly into its binary and exposes a batch `"fixMissingTypeAnnotationOnExports"` code action over `tsgo --lsp` (stdio JSON-RPC) covering all 18 `isolatedDeclarations` diagnostic codes (`TS9007`–`TS9038`).

A 3-step `migrate` pipeline works as follows:
1. **Fast Oxc Triage (~50ms repo-wide):** Run `oxc-transform`'s `isolatedDeclarationSync()` across all `.ts`/`.tsx` files to isolate only the subset of files with missing export annotations.
2. **Batch Code-Fix Extraction via `tsgo --lsp`:** Open each flagged file in a single `tsgo --lsp` session, pull its `TS9007+` diagnostics, and request `textDocument/codeAction` (`fixMissingTypeAnnotationOnExports`). `tsgo` infers the exact types and generates `TextEdit[]` patches—including auto-inserting missing `import type { ... }` declarations via `internal/ls/autoimport`.
3. **"Monster Type" Length Guardrail:** Inspect each proposed `TextEdit` before writing to disk:
   * **Small/clean annotations (`< 250 chars`):** Apply automatically (~85–90% of exports).
   * **Oversized inferred structural blobs (`>= 250 chars`, e.g., tRPC routers or massive Zod schemas):** Skip inlining so Git stays readable, letting the Merkle engine automatically use its per-file full-source ABI fallback for those few files.

---

## 5. Cache Synchronization & Preventing Stale Drift Against `tsgo`

To guarantee **zero stale cache hits (false negatives)** where the Merkle wrapper reports `PASS` when `tsgo` would report an error, a production wrapper enforces four invariants:

1. **Resolver Lockstep + Verifying Traces:**
   * Resolve `tsconfig.json` via `tsgo` itself (`api.parseConfigFile()` / `tsgo --showConfig`) so `extends`, `paths`, and `moduleSuffixes` are never guessed by hand, then feed those merged options into Rust's `oxc-resolver`.
   * Whenever `tsgo --api` checks a dirty file $F$, record the actual resolved source file paths `tsgo` bound for $F$ inside the cache entry (**verifying traces**), validating future cache hits against the exact files `tsgo` read.
2. **Environment & External Dependency Salt (`envSalt`):**
   * Mix `sha256(tsgoBinaryVersion + oxcVersion + effectiveTsconfigJson + lockfileOrPackageHashes)` into every `checkKey` so compiler upgrades, `tsconfig.json` edits, or `npm`/`pnpm` updates invalidate affected cache entries automatically.
3. **Implicit "Zero-Import" Globals:**
   * Include all repo `.d.ts` / `declare global` / `declare module` files (`globalAmbientHash`) plus implicit compiler-injected packages (`compilerOptions.types` and `compilerOptions.jsxImportSource`) in every file's `checkKey`.
4. **Warm VFS Daemon Cache Flush on External Writes:**
   * Because `TsgoVfsDaemon` lets `node_modules` fall through to the OS filesystem (`return undefined`), watch `package-lock.json` / `pnpm-lock.yaml`; whenever external packages change on disk, call `api.updateSnapshot({ fileChanges: { invalidateAll: true } })` to flush Go's internal library cache.

---

## 6. Curated Reading List to Go Deeper

1. **[A 10x Faster TypeScript (Anders Hejlsberg, Microsoft TypeScript Blog, 2025)](https://devblogs.microsoft.com/typescript/typescript-native-port/)**
   * *Why read it:* The official announcement and architectural overview of Project Corsa (`tsgo`), explaining why the TypeScript team ported `tsc` to Go instead of rewriting in Rust, and how pipeline + checker concurrency gives ~10x speedups.
2. **[Announcing TypeScript 5.5 — Isolated Declarations (Microsoft TypeScript Blog)](https://devblogs.microsoft.com/typescript/announcing-typescript-5-5/#isolated-declarations)**
   * *Why read it:* Explains why standard `.d.ts` generation serializes monorepo builds and how `isolatedDeclarations` decouples module boundaries from cross-file type inference.
3. **[Oxc Isolated Declarations Guide (`oxc.rs`)](https://oxc.rs/docs/guide/usage/transformer/isolated-declarations.html)**
   * *Why read it:* Shows how Oxc's Rust AST transformer strips `.ts` files down to `.d.ts` declarations and prunes unused/implementation-only imports at native speeds without running a type checker.
4. **[Three Architectures for a Responsive IDE (`matklad` / `rust-analyzer` creator)](https://rust-analyzer.github.io/blog/2020/07/20/three-architectures-for-responsive-ide.html)**
   * *Why read it:* Arguably the best essay ever written on modern type-checker design. Explains the **MapReduce / two-phase indexing** trick (separating file-surface facts from function-body checking) that directly underpins `rust-analyzer`, Astral's `ty`, Meta's Flow *Types-First*, and this prototype.
5. **[Salsa Overview & The Red-Green Algorithm (`salsa-rs.github.io`)](https://salsa-rs.github.io/salsa/overview.html)**
   * *Why read it:* Explains demand-driven incremental computation and dynamic Early Cutoff (the "Red-Green" algorithm) powering Astral's `ty` Python type checker.
6. **[Build Systems à la Carte (Mokhov, Mitchell, Peyton Jones — ICFP / JFP)](https://dl.acm.org/doi/10.1145/3236774)**
   * *Why read it:* The foundational computer science paper unifying Make, Ninja, Shake, Bazel, and Buck—formally defining constructive traces, verifying traces, and **Early Cutoff** over Merkle dependency graphs.
