#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { runMerkleCheck, TsgoVfsDaemon } from "../src/merkle-tsgo.mjs";
import { migrateProjectToIsolatedDeclarations } from "../src/migrate.mjs";

const USAGE = `
lopper — Lop off 95% of your TypeScript graph before tsgo sees it

Usage:
  lopper check [project-dir] [options]     Run incremental Merkle type-check
  lopper migrate [project-dir] [options]   Auto-annotate exports for isolatedDeclarations
  lopper clean [project-dir] [options]     Remove local .merkle-cache directory

Options:
  -p, --project <tsconfig>      Path to tsconfig.json (default: tsconfig.json)
  --cache-dir <dir>             Custom cache directory (default: <project>/.merkle-cache)
  --max-batch-size <N>          Cap cold-build peak memory by checking in batches of N files
  --cli-slice                   Use stateless disk-slice CLI mode instead of in-memory VFS
  --tsgo-discover               Discover project files via tsgo --listFilesOnly instead of oxc-resolver
  --clear-cache                 Clear existing cache before checking
  --list-files                  List exact project files loaded into tsgo
  --include-workspace           In migrate, also annotate imported monorepo workspace packages (packages/*)
  --oxc-only                    In migrate, run only the <1s pure-Rust Oxc AST fast-path (0 tsgo calls)
  --dry-run                     Preview migration statistics without modifying source files
  --max-annotation-len <chars>  Skip auto-inlining types longer than N chars (default: 320)
  -h, --help                    Show this help message
`.trim();

function parseFlagValue(args, flag, shortFlag = null) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag || (shortFlag && args[i] === shortFlag)) {
      return args[i + 1];
    }
    if (args[i].startsWith(`${flag}=`)) {
      return args[i].slice(flag.length + 1);
    }
  }
  return null;
}

const rawArgs = process.argv.slice(2);
if (rawArgs.includes("-h") || rawArgs.includes("--help")) {
  console.log(USAGE);
  process.exit(0);
}

const subcommands = new Set(["check", "migrate", "clean"]);
const cmd = subcommands.has(rawArgs[0]) ? rawArgs[0] : "check";
const rest = subcommands.has(rawArgs[0]) ? rawArgs.slice(1) : rawArgs;

// Extract positional projectDir (skipping flag values)
const flagsWithValues = new Set([
  "-p",
  "--project",
  "--cache-dir",
  "--max-batch-size",
  "--max-annotation-len",
]);
let projectDir = ".";
for (let i = 0; i < rest.length; i++) {
  if (flagsWithValues.has(rest[i])) {
    i++;
    continue;
  }
  if (!rest[i].startsWith("-")) {
    projectDir = rest[i];
    break;
  }
}

const tsconfigPath = parseFlagValue(rest, "--project", "-p") || "tsconfig.json";
const cacheDir =
  parseFlagValue(rest, "--cache-dir") ||
  path.join(path.resolve(projectDir), ".merkle-cache");

if (cmd === "clean") {
  fs.rmSync(cacheDir, { recursive: true, force: true });
  console.log(`[lopper] Removed cache directory: ${cacheDir}`);
  process.exit(0);
}

if (cmd === "migrate") {
  const dryRun = rest.includes("--dry-run");
  const oxcOnly = rest.includes("--oxc-only");
  const includeWorkspace = rest.includes("--include-workspace");
  const maxLenRaw = parseFlagValue(rest, "--max-annotation-len");
  const maxAnnotationLength = maxLenRaw ? Number(maxLenRaw) : 320;
  const maxBatchRaw = parseFlagValue(rest, "--max-batch-size");
  const maxBatchSize = maxBatchRaw ? Number(maxBatchRaw) : 80;
  const summary = await migrateProjectToIsolatedDeclarations(projectDir, {
    tsconfigPath,
    dryRun,
    oxcOnly,
    includeWorkspace,
    maxAnnotationLength,
    maxBatchSize,
  });
  console.log(`\n[lopper migrate] Complete in ${(summary.totalMs / 1000).toFixed(1)}s:`);
  console.log(
    `  isolatedDeclarations clean: ${summary.cleanPctBefore}% (${summary.alreadyCleanBefore}/${summary.totalSourceFiles}) -> ${summary.cleanPctAfter}% (${summary.cleanAfter}/${summary.totalSourceFiles})`
  );
  console.log(
    `  oxc fast-path files: ${summary.oxcFastMigratedFiles} | edits applied: ${summary.editsApplied} | React 19 JSX imports: ${summary.react19JsxImportsAdded} | monster types skipped: ${summary.monsterEditsSkipped} | self-healed: ${summary.filesRevertedBySelfHeal}`
  );
  process.exit(0);
}

// Default: `check`
const clearCache = rest.includes("--clear-cache");
const listFiles = rest.includes("--list-files");
const useCliSlice = rest.includes("--cli-slice");
const tsgoDiscover = rest.includes("--tsgo-discover");
const maxBatchRaw = parseFlagValue(rest, "--max-batch-size");
const maxBatchSize = maxBatchRaw ? Number(maxBatchRaw) : undefined;

let result;
let mem = null;
if (useCliSlice) {
  result = runMerkleCheck(projectDir, {
    tsconfigPath,
    cacheDir,
    clearCache,
    listFiles,
    tsgoDiscover,
  });
} else {
  const daemon = new TsgoVfsDaemon(projectDir, tsconfigPath);
  try {
    result = await runMerkleCheck(projectDir, {
      tsconfigPath,
      cacheDir,
      clearCache,
      listFiles,
      tsgoDiscover,
      daemon,
      maxBatchSize,
      recycleDaemonPerBatch: Boolean(maxBatchSize),
    });
    mem = await daemon.getDaemonRssMiB();
  } finally {
    await daemon.close();
  }
}

const s = result.stats;
const peakMiB = s.peakBatchRssMiB || mem?.peakRssMiB;
console.log(
  `[lopper] ${result.ok ? "PASS" : "FAIL"} in ${s.totalMs.toFixed(1)}ms (oxc+merkle=${s.oxcMs.toFixed(1)}ms, tsgo=${s.tsgoMs.toFixed(1)}ms${peakMiB ? `, peak_rss=${peakMiB.toFixed(0)}MiB` : ""})`
);
console.log(
  `  files=${s.totalFiles}${s.workspaceFiles ? ` (workspace=${s.workspaceFiles})` : ""} | dirty(.ts)=${s.dirtyTsFiles.length} | stubs(.d.ts)=${s.slicedDtsStubs.length} | pruned=${s.prunedFiles.length} | fallbacks=${s.fallbackFiles}`
);

if (listFiles && s.tsgoLoadedProjectFiles.length > 0) {
  console.log(`  loaded files:\n    ${s.tsgoLoadedProjectFiles.join("\n    ")}`);
}

if (!result.ok) {
  console.error("\nDiagnostics:");
  for (const d of result.diagnostics) {
    console.error(`  ${d}`);
  }
  process.exit(1);
}
