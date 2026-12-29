# Setup, Configuration, & Usage Guide

## 1. Prerequisites

* **Node.js `>= 22.15.0`** (uses Node's built-in native `node:zlib` `zstdCompressSync` / `zstdDecompressSync`—Node 24 or 26 recommended).
* An existing TypeScript project with a valid `tsconfig.json` that passes `tsgo --noEmit`.

---

## 2. Installation

### Local / Workspace Development
```bash
git clone https://github.com/tzinckgraf/lopper.git lopper
cd lopper
npm install
npm link   # Exposes `lopper` globally on your PATH
```

### Installing as a Dev Dependency (Once Published to npm)
```bash
npm install -D lopper
# or
pnpm add -D lopper
```

---

## 3. Running `lopper` on Any Repository (Step-by-Step)

### Step 1: Run Out-of-the-Box (Zero Code Changes Required!)
You do **not** need `"isolatedDeclarations": true` enabled in your `tsconfig.json` to start using `lopper`. Roughly 40%–65% of files in typical Next.js, Astro, and Node apps already have explicit export signatures; `lopper` automatically slices those into `.d.ts` stubs and uses full-source fallback for the rest:

```bash
# Default tsconfig.json in current directory:
npx lopper check .

# Custom tsconfig (e.g., Next.js monorepo app):
npx lopper check apps/web -p tsconfig.typecheck.json
```

* **First run (Cold Cache):** Populates `.merkle-cache/cas/` with `zstd`-compressed `.d.ts` contracts and per-file check receipts.
* **Subsequent runs / 1-file edits / `git checkout` branch switches:** Only re-checks files whose `checkKey` missed in `.merkle-cache/cas/`, pruning untouched subgraphs out of `tsgo`'s memory.

### Step 2: Cap Peak Memory on 4+ GiB Repositories (`--max-batch-size`)
If a cold type-check on your repository normally consumes 4–6+ GiB of RAM (e.g., OOM-ing 8 GiB CI runners or laptops running parallel coding agents), cap cold-build memory by sharding dirty files into batches:

```bash
npx lopper check apps/web -p tsconfig.typecheck.json --max-batch-size 250
```
Each batch of 250 dirty files is checked against `.d.ts` stubs and flushed to `.merkle-cache/cas/` before recycling the Go checker worker.

### Step 3: (Optional) Boost Slicing Coverage With Push-Button `migrate`
To raise `.d.ts` stub coverage from ~55% to ~85%–95%+ automatically:

```bash
# 1. Create a clean git branch first:
git checkout -b chore/isolated-declarations

# 2. Preview or run the automated tsgo --lsp migrator
#    (add --include-workspace in Turborepo/pnpm monorepos to also annotate imported packages/*):
npx lopper migrate apps/web -p tsconfig.typecheck.json --include-workspace

# 3. Review git diff (bloated >320-char types are automatically skipped,
#    and any file causing a compiler error is automatically self-healed/reverted):
git status
```

---

## 4. Recipes for Common Workflows

### A. Sharing One Cache Across Multiple Git Worktrees / Parallel AI Agents
Because `.merkle-cache/cas/` is **100% content-addressed** (keyed by cryptographic SHA-256 Merkle hashes, never file timestamps or absolute paths), multiple git worktrees on the same machine can safely share a single cache directory:

```bash
npx lopper check . --cache-dir ~/.cache/lopper/my-monorepo
```
When 6 parallel coding agents run in 6 worktrees, all 6 share warm cache hits and each check consumes ~500 MiB instead of 6 $\times$ 4 GiB = 24 GiB.

### B. Caching Across CI Pull Requests (GitHub Actions)
Persist `.merkle-cache/cas` with `actions/cache` (a 3,400-file Next.js app's `zstd` CAS is only **~3 MiB**, compared to 15–200+ MiB for `.tsbuildinfo`!):

```yaml
- uses: actions/cache@v4
  with:
    path: .merkle-cache/cas
    key: lopper-${{ runner.os }}-${{ github.sha }}
    restore-keys: |
      lopper-${{ runner.os }}-

- run: npx lopper check apps/web -p tsconfig.typecheck.json --max-batch-size 300
```

### C. Next.js App Router Projects
Next.js `tsconfig.json` typically includes `.next/types/**/*.ts`. Make sure route types exist once before checking (`npx next typegen`), then run `lopper check`.

### D. Astro Projects
Run `npx astro sync` once so `.astro/types.d.ts` exists on disk, then run `lopper check`. (Note: checking inside `.astro` SFC templates requires Astro's `astro check` or a TypeScript 7.1+ Content Mapper; `lopper` checks all `.ts`/`.tsx` modules importing Astro's generated types.)
