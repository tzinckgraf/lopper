# Gotchas, Edge Cases, & Architectural Limitations

We believe open-source developer tools earn trust by being upfront about **where they shine** and **where they don't**. Read these seven gotchas before deploying `lopper` in production.

---

### 1. Small Repos (`< 300–500` files) Don't Need This
On a 120-file package (like `rolldown/tsdown`), native `tsgo` checks the entire codebase from scratch in **~300ms** using ~240 MiB of RAM. At that scale, Node-to-Go VFS IPC overhead costs roughly as much as a full native check (`0.79x` in our benchmark).
* **Rule of thumb:** Use standalone `tsgo` (or Oxc's `tsrs --fast`) on `< 500`-file packages. Reach for `lopper` on **1,000 to 50,000+ file applications/monoliths**, memory-constrained laptops/CI runners, or multi-worktree agent loops.

### 2. Sharded Cold Builds Trade Wall Time for Bounded Peak RAM
Passing `--max-batch-size 300` on a cold 3,400-file Next.js app cuts peak memory dramatically (e.g., `6.13 GiB` in `tsgo --incremental` $\rightarrow$ `~2.0–2.4 GiB`), **but** running 12 sequential worker batches takes longer end-to-end (~70s cold) than a single unsharded cold `tsgo` pass (~3.5–11s) because `tsgo` re-parses `lib.dom.d.ts` and `@types/react` per recycled worker.
* **Best practice:** Populate `.merkle-cache/cas` once on CI (or without `--max-batch-size` if your machine has 8+ GiB free RAM); once populated, warm edits run in a single slice (~500 MiB RAM, ~0.2–2s).

### 3. Barrel Files (`index.ts` Re-Export Hubs) Widen Slices
If `src/components/index.ts` writes `export * from "./Button"; export * from "./HeavyChart"; ...` across 100 files, any page importing `Button` from `src/components` pulls `src/components/index.d.ts` and all 100 component `.d.ts` stubs into its slice, and changing one component's ABI invalidates `index.d.ts`.
* **Mitigation:** Prefer direct module imports (or Biome/Oxlint's `noBarrelFile` rule and Next.js `optimizePackageImports`). A future symbol-level barrel tree-shaker in `oxc` can eliminate this automatically.

### 4. Unannotated "Monster" Exports (tRPC Routers, Huge Zod/Prisma Objects)
Patterns like `export const appRouter = router({ ... })` intentionally omit explicit return types because the inferred type is thousands of characters long.
* **How `lopper` handles it:** `lopper migrate` intentionally **skips** annotations over `--max-annotation-len` (default `320` chars), and `lopper check` falls back to treating that file's full `.ts` source as its ABI. Everything stays 100% type-safe—you just don't get ABI Early Cutoff when editing inside `appRouter` itself.

### 5. Implicit Global Side-Effects Across Unrelated Files
In messy `tsconfig.json` setups (especially when `"include": ["src", "test"]` mixes source and tests together under TypeScript 7's `types: []` default), `src/foo.ts` might accidentally rely on `test/setup.ts` importing `"node:fs"` or `"@formbricks/js"` to inject `process` or `Window.formbricks` into `globalThis`.
* **How `lopper` handles it:** `lopper` automatically detects project `declare global`/`declare module` blocks, `"node:*"` builtin usage, bare side-effect imports (`import "polyfill"`), and external npm `.d.ts` entrypoints containing `declare global` (via `oxc-resolver`'s `resolveDtsSync`), synthesizing them into `__merkle_ambient_externals.d.ts`.
* **Remaining edge case:** If an external package buries a `declare global` three internal `.d.ts` hops below its `package.json` entry file (and isn't imported as a bare side-effect), add that package to `compilerOptions.types` or a project `env.d.ts`.

### 6. Next.js `.next/types` Route Validation Files
Next.js generates `.next/types/app/**/page.ts` files that import your `app/**/page.tsx` components to verify `PageProps`.
* Because the dependency arrow points *from* `.next/types/.../page.ts` *into* `app/.../page.tsx`, editing a `page.tsx`'s implementation without changing its exported signature cuts off cleanly (`.next/types` is not invalidated!). However, run `next typegen` whenever you add or rename route folders in `app/`.

### 7. Diagnostics (`--noEmit`) Only—Not a Replacement for Editor "Find All References"
Slicing untouched downstream files out of `tsgo` is 100% sound for **type-checking and diagnostics** (CI, pre-commit, watch verification, coding agents). It is **not** meant to replace `tsgo --lsp` for workspace-wide editor refactorings like *"Rename Symbol"* or *"Find All References"*, which must inspect untouched downstream files.
