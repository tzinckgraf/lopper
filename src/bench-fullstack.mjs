import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runMerkleCheck, TsgoVfsDaemon, TSGO_BIN } from "./merkle-tsgo.mjs";
import { migrateProjectToIsolatedDeclarations } from "./migrate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function runTimedTsgo(cwd, tsconfigRel, extraArgs = []) {
  const args = [
    "-v",
    TSGO_BIN,
    "--noEmit",
    "--pretty",
    "false",
    "-p",
    path.join(cwd, tsconfigRel),
    ...extraArgs,
  ];
  const t0 = performance.now();
  const proc = spawnSync("/usr/bin/time", args, { cwd, encoding: "utf8" });
  const ms = performance.now() - t0;
  const combined = `${proc.stdout || ""}\n${proc.stderr || ""}`;
  const m = (proc.stderr || "").match(/Maximum resident set size \(kbytes\):\s+(\d+)/);
  const peakRssMiB = m ? Number((Number(m[1]) / 1024).toFixed(1)) : null;
  const errors = combined.split(/\r?\n/).filter((l) => /:\s+error\s+TS\d+:/.test(l));
  return {
    ok: proc.status === 0 && errors.length === 0,
    ms: Number(ms.toFixed(1)),
    peakRssMiB,
    errorCount: errors.length,
    sampleErrors: errors.slice(0, 3),
  };
}

function getFileSizeMiB(p) {
  if (!fs.existsSync(p)) return 0;
  return Number((fs.statSync(p).size / (1024 * 1024)).toFixed(2));
}

function getDirSizeMiB(dir) {
  if (!fs.existsSync(dir)) return 0;
  let bytes = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) bytes += getDirSizeMiB(p) * 1024 * 1024;
    else bytes += fs.statSync(p).size;
  }
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

/**
 * Pick one leaf file (few/zero importers) and one shared module (with importers) for realistic edit & fault benchmarks.
 */
function pickTargetFiles(projectDir, relPaths) {
  const candidates = relPaths
    .filter(
      (r) =>
        !r.endsWith(".d.ts") &&
        !r.startsWith("..") &&
        !r.includes(".next/") &&
        !r.includes(".astro/") &&
        (r.endsWith(".ts") || r.endsWith(".tsx"))
    )
    .filter((r) => fs.existsSync(path.join(projectDir, r)));

  // Prefer a route/page/component file for leaf edits
  const leafRel =
    candidates.find((r) => r.includes("page.tsx") || r.includes("route.ts")) ||
    candidates[Math.floor(candidates.length * 0.7)];

  // Find an upstream file exporting a function/const/type imported by another file
  let shared = null;
  const exportRe =
    /\bexport\s+(?:async\s+)?(?:function|const|interface|type)\s+([A-Za-z_][A-Za-z0-9_]{4,})\b/g;
  const samplePool = candidates.slice(0, 250);
  const texts = new Map(
    samplePool.map((r) => [r, fs.readFileSync(path.join(projectDir, r), "utf8")])
  );

  for (const r of samplePool) {
    const src = texts.get(r);
    exportRe.lastIndex = 0;
    let m;
    while ((m = exportRe.exec(src)) !== null) {
      const sym = m[1];
      const impRe = new RegExp(`\\bimport\\b[^;]*\\b${sym}\\b`);
      const importer = samplePool.find((o) => o !== r && impRe.test(texts.get(o)));
      if (importer) {
        shared = { rel: r, sym, importer };
        break;
      }
    }
    if (shared) break;
  }

  return { leafRel, shared };
}

async function evaluateMerkleSuite(label, projectDir, tsconfigRel, cacheDir, maxBatchSize) {
  fs.rmSync(cacheDir, { recursive: true, force: true });

  // 1. Sharded Bounded-Memory Cold Build (populates zstd CAS while capping peak RAM!)
  const coldDaemon = new TsgoVfsDaemon(projectDir, tsconfigRel);
  let shardedCold;
  try {
    shardedCold = await runMerkleCheck(projectDir, {
      tsconfigPath: tsconfigRel,
      cacheDir,
      clearCache: true,
      daemon: coldDaemon,
      maxBatchSize,
      recycleDaemonPerBatch: true,
    });
  } finally {
    await coldDaemon.close();
  }
  assert.equal(
    shardedCold.ok,
    true,
    `${label} sharded cold check failed: ${shardedCold.diagnostics.slice(0, 3).join("; ")}`
  );

  // 2. Fresh Worker Warm Scenarios (simulating developer/agent/CI hitting populated CAS!)
  const warmDaemon = new TsgoVfsDaemon(projectDir, tsconfigRel);
  let warmNoOp, warmLeafEdit, leafEditMem, localFaultCaught, crossFileFaultCaught, revertHit;

  try {
    // 2a. 100% CAS Hit (Branch Switch / CI Cache Hit -> 0 tsgo work!)
    warmNoOp = await runMerkleCheck(projectDir, {
      tsconfigPath: tsconfigRel,
      cacheDir,
      daemon: warmDaemon,
    });
    assert.equal(warmNoOp.ok, true);

    const allRels = Object.keys(shardedCold.abiHashes);
    const { leafRel, shared } = pickTargetFiles(projectDir, allRels);
    const leafAbs = path.join(projectDir, leafRel);
    const origLeaf = fs.readFileSync(leafAbs, "utf8");

    // 2b. Realistic 1-file implementation edit (e.g. editing a Next.js page.tsx or Astro module)
    try {
      fs.writeFileSync(
        leafAbs,
        `${origLeaf}\n;\n{ const __merkleValidImplEdit = 42; void __merkleValidImplEdit; }\n`,
        "utf8"
      );
      warmLeafEdit = await runMerkleCheck(projectDir, {
        tsconfigPath: tsconfigRel,
        cacheDir,
        daemon: warmDaemon,
      });
      leafEditMem = await warmDaemon.getDaemonRssMiB();
      assert.equal(
        warmLeafEdit.ok,
        true,
        `${label} leaf edit failed: ${warmLeafEdit.diagnostics.slice(0, 2).join("; ")}`
      );

      // 2c. Inject Local Body Type Error
      fs.writeFileSync(
        leafAbs,
        `${origLeaf}\n;\n{ const __merkleBadImplEdit: number = "intentional_fullstack_fault"; void __merkleBadImplEdit; }\n`,
        "utf8"
      );
      const faultRes = await runMerkleCheck(projectDir, {
        tsconfigPath: tsconfigRel,
        cacheDir,
        daemon: warmDaemon,
      });
      localFaultCaught = !faultRes.ok;
      assert.equal(localFaultCaught, true, `${label} missed local body fault!`);
    } finally {
      fs.writeFileSync(leafAbs, origLeaf, "utf8");
    }

    // 2d. Inject Cross-File Shared Exported Signature Fault (downstream caller untouched!)
    crossFileFaultCaught = null;
    if (shared) {
      const sharedAbs = path.join(projectDir, shared.rel);
      const origShared = fs.readFileSync(sharedAbs, "utf8");
      try {
        const mutatedShared = origShared.replace(
          new RegExp(`\\b${shared.sym}\\b`, "g"),
          `${shared.sym}__broken_abi`
        );
        fs.writeFileSync(sharedAbs, mutatedShared, "utf8");
        const crossRes = await runMerkleCheck(projectDir, {
          tsconfigPath: tsconfigRel,
          cacheDir,
          daemon: warmDaemon,
        });
        crossFileFaultCaught = !crossRes.ok;
        assert.equal(
          crossFileFaultCaught,
          true,
          `${label} missed cross-file ABI fault on ${shared.rel} (${shared.sym})!`
        );
      } finally {
        fs.writeFileSync(sharedAbs, origShared, "utf8");
      }
    }

    // 2e. Revert back to original state -> instant historical CAS hit!
    revertHit = await runMerkleCheck(projectDir, {
      tsconfigPath: tsconfigRel,
      cacheDir,
      daemon: warmDaemon,
    });
    assert.equal(revertHit.ok, true);
  } finally {
    await warmDaemon.close();
  }

  return {
    totalFiles: shardedCold.stats.totalFiles,
    fallbackFiles: shardedCold.stats.fallbackFiles,
    isolatedDeclCleanPct: Number(
      (
        (100 * (shardedCold.stats.totalFiles - shardedCold.stats.fallbackFiles)) /
        Math.max(1, shardedCold.stats.totalFiles)
      ).toFixed(1)
    ),
    shardedCold: {
      mode: shardedCold.stats.mode,
      totalMs: Number(shardedCold.stats.totalMs.toFixed(1)),
      peakBatchRssMiB: shardedCold.stats.peakBatchRssMiB
        ? Number(shardedCold.stats.peakBatchRssMiB.toFixed(1))
        : null,
    },
    warm100PctCasHitMs: Number(warmNoOp.stats.totalMs.toFixed(1)),
    warm1FileEdit: {
      totalMs: Number(warmLeafEdit.stats.totalMs.toFixed(1)),
      oxcMs: Number(warmLeafEdit.stats.oxcMs.toFixed(1)),
      tsgoMs: Number(warmLeafEdit.stats.tsgoMs.toFixed(1)),
      dirtyFilesCount: warmLeafEdit.stats.dirtyTsFiles.length,
      slicedStubsCount: warmLeafEdit.stats.slicedDtsStubs.length,
      prunedFilesCount: warmLeafEdit.stats.prunedFiles.length,
      prunedPct: Number(
        (
          (100 * warmLeafEdit.stats.prunedFiles.length) /
          Math.max(1, warmLeafEdit.stats.totalFiles)
        ).toFixed(1)
      ),
      peakRssMiB: leafEditMem?.peakRssMiB
        ? Number(leafEditMem.peakRssMiB.toFixed(1))
        : null,
    },
    branchRevertCasHitMs: Number(revertHit.stats.totalMs.toFixed(1)),
    casDiskSizeMiB: getDirSizeMiB(path.join(cacheDir, "cas")),
    soundness: {
      localFaultCaught,
      crossFileFaultCaught,
    },
  };
}

async function benchmarkFullstackApp(app) {
  console.log(`\n================================================================================`);
  console.log(`  FULL-STACK APP BENCHMARK: ${app.name}`);
  console.log(`================================================================================`);

  const tsbuildInfoPath = `/tmp/tsbuildinfo-${app.slug}.json`;
  fs.rmSync(tsbuildInfoPath, { force: true });

  // Snapshot git-tracked files or restore via git checkout in finally
  try {
    console.log(`  [1/5] Measuring Baseline Cold tsgo --noEmit...`);
    const baselineCold = runTimedTsgo(app.projectDir, app.tsconfigRel);
    assert.equal(
      baselineCold.ok,
      true,
      `Baseline tsgo failed on ${app.name}: ${baselineCold.sampleErrors.join("; ")}`
    );
    console.log(
      `        -> Cold tsgo: ${(baselineCold.ms / 1000).toFixed(2)}s | Peak RSS: ${baselineCold.peakRssMiB} MiB`
    );

    console.log(`  [2/5] Measuring Official tsgo --incremental (.tsbuildinfo)...`);
    const incrPopulate = runTimedTsgo(app.projectDir, app.tsconfigRel, [
      "--incremental",
      "--tsBuildInfoFile",
      tsbuildInfoPath,
    ]);
    const incrWarmNoOp = runTimedTsgo(app.projectDir, app.tsconfigRel, [
      "--incremental",
      "--tsBuildInfoFile",
      tsbuildInfoPath,
    ]);

    // Measure 1-file edit under `tsgo --incremental`
    const leafEditFile = path.join(app.projectDir, app.sampleEditRel);
    const origEditText = fs.readFileSync(leafEditFile, "utf8");
    let incrWarm1FileEdit;
    try {
      fs.writeFileSync(
        leafEditFile,
        `${origEditText}\n;\n{ const __tsgoIncrEdit = 1; void __tsgoIncrEdit; }\n`,
        "utf8"
      );
      incrWarm1FileEdit = runTimedTsgo(app.projectDir, app.tsconfigRel, [
        "--incremental",
        "--tsBuildInfoFile",
        tsbuildInfoPath,
      ]);
    } finally {
      fs.writeFileSync(leafEditFile, origEditText, "utf8");
    }
    const tsbuildInfoSizeMiB = getFileSizeMiB(tsbuildInfoPath);
    console.log(
      `        -> tsgo --incremental (1-file edit): ${(incrWarm1FileEdit.ms / 1000).toFixed(2)}s | Peak RSS: ${incrWarm1FileEdit.peakRssMiB} MiB | .tsbuildinfo: ${tsbuildInfoSizeMiB} MiB`
    );

    console.log(`  [3/5] Evaluating merkle-tsgo BEFORE migrate (Out-of-the-Box Zero-Touch)...`);
    const preMigrate = await evaluateMerkleSuite(
      `${app.name} [pre-migrate]`,
      app.projectDir,
      app.tsconfigRel,
      `/tmp/merkle-fullstack-${app.slug}-pre`,
      app.maxBatchSize
    );
    console.log(
      `        -> Pre-migrate (${preMigrate.isolatedDeclCleanPct}% clean): 1-file edit=${preMigrate.warm1FileEdit.totalMs}ms (Peak RSS: ${preMigrate.warm1FileEdit.peakRssMiB} MiB, pruned=${preMigrate.warm1FileEdit.prunedPct}%), Sharded Cold Peak RSS=${preMigrate.shardedCold.peakBatchRssMiB} MiB`
    );

    console.log(`  [4/5] Running Automated tsgo --lsp Migration (migrate.mjs)...`);
    const migration = await migrateProjectToIsolatedDeclarations(app.projectDir, {
      tsconfigPath: app.tsconfigRel,
      maxAnnotationLength: 320,
    });
    console.log(
      `        -> Migrated in ${(migration.totalMs / 1000).toFixed(1)}s: isolatedDeclarations clean ${migration.cleanPctBefore}% -> ${migration.cleanPctAfter}% (edits=${migration.editsApplied}, monsterSkipped=${migration.monsterEditsSkipped}, selfHealed=${migration.filesRevertedBySelfHeal})`
    );

    console.log(`  [5/5] Evaluating merkle-tsgo AFTER migrate...`);
    const postMigrate = await evaluateMerkleSuite(
      `${app.name} [post-migrate]`,
      app.projectDir,
      app.tsconfigRel,
      `/tmp/merkle-fullstack-${app.slug}-post`,
      app.maxBatchSize
    );
    console.log(
      `        -> Post-migrate (${postMigrate.isolatedDeclCleanPct}% clean): 1-file edit=${postMigrate.warm1FileEdit.totalMs}ms (Peak RSS: ${postMigrate.warm1FileEdit.peakRssMiB} MiB, pruned=${postMigrate.warm1FileEdit.prunedPct}%), Sharded Cold Peak RSS=${postMigrate.shardedCold.peakBatchRssMiB} MiB`
    );

    return {
      app: app.name,
      framework: app.framework,
      baselineColdTsgo: baselineCold,
      officialTsgoIncremental: {
        populateMs: incrPopulate.ms,
        populatePeakRssMiB: incrPopulate.peakRssMiB,
        warmNoOpMs: incrWarmNoOp.ms,
        warmNoOpPeakRssMiB: incrWarmNoOp.peakRssMiB,
        warm1FileEditMs: incrWarm1FileEdit.ms,
        warm1FileEditPeakRssMiB: incrWarm1FileEdit.peakRssMiB,
        tsbuildInfoDiskMiB: tsbuildInfoSizeMiB,
      },
      merklePreMigrate: preMigrate,
      migrationSummary: migration,
      merklePostMigrate: postMigrate,
    };
  } finally {
    // Restore repo working tree cleanly (preserving overlay config files)
    spawnSync("git", ["checkout", "--", "."], { cwd: app.repoRoot });
    if (app.restoreOverlays) app.restoreOverlays();
  }
}

const FORMBRICKS_ROOT = path.join(ROOT_DIR, ".bench-repos/formbricks");
const STARLIGHT_ROOT = path.join(ROOT_DIR, ".bench-repos/starlight");

function restoreFormbricksOverlays() {
  fs.writeFileSync(
    path.join(FORMBRICKS_ROOT, "apps/web/next-env.d.ts"),
    `/// <reference types="next" />\n/// <reference types="next/image-types/global" />\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(FORMBRICKS_ROOT, "apps/web/tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          jsx: "preserve",
          jsxImportSource: "react",
          paths: { "@/*": ["./*"], "*": ["./*"] },
          plugins: [{ name: "next" }],
          skipLibCheck: true,
          strictNullChecks: true,
        },
        exclude: ["../../.env", "node_modules", "integration"],
        extends: "@formbricks/config-typescript/nextjs.json",
        include: [
          "next-env.d.ts",
          "**/*.ts",
          "**/*.tsx",
          ".next/types/**/*.ts",
          "../../packages/types/*.d.ts",
        ],
      },
      null,
      2
    ),
    "utf8"
  );
}

function restoreStarlightOverlays() {
  fs.writeFileSync(
    path.join(STARLIGHT_ROOT, "tsconfig.bench.json"),
    JSON.stringify(
      {
        extends: "./tsconfig.json",
        include: [
          "docs/.astro/types.d.ts",
          "docs/.astro/content.d.ts",
          "packages/starlight/virtual.d.ts",
          "packages/docsearch/virtual.d.ts",
          "packages/*/index.ts",
          "packages/*/**/*.ts",
        ],
        exclude: [
          "**/dist/**",
          "**/__tests__/**",
          "**/*.test-d.ts",
          "**/components.ts",
        ],
      },
      null,
      2
    ),
    "utf8"
  );
}

restoreStarlightOverlays();
restoreFormbricksOverlays();

// Pick real existing files in Astro Starlight and Formbricks Web for the 1-file edit probe
const starlightCandidates = spawnSync(
  "find",
  ["packages/starlight", "-name", "*.ts", "-not", "-name", "*.d.ts"],
  { cwd: STARLIGHT_ROOT, encoding: "utf8" }
)
  .stdout.trim()
  .split(/\r?\n/)
  .filter((p) => p && !p.includes("__tests__") && !p.endsWith("components.ts"));
const formbricksWebDir = path.join(FORMBRICKS_ROOT, "apps/web");
const formbricksCandidates = spawnSync(
  "find",
  ["app", "-name", "page.tsx"],
  { cwd: formbricksWebDir, encoding: "utf8" }
)
  .stdout.trim()
  .split(/\r?\n/)
  .filter(Boolean);

const APPS = [
  {
    name: "withastro/starlight",
    slug: "starlight",
    framework: "Astro + Starlight",
    repoRoot: STARLIGHT_ROOT,
    projectDir: STARLIGHT_ROOT,
    tsconfigRel: "tsconfig.bench.json",
    sampleEditRel: starlightCandidates[0],
    maxBatchSize: 50,
    restoreOverlays: restoreStarlightOverlays,
  },
  {
    name: "formbricks/formbricks (apps/web — Official tsrs Benchmark Target)",
    slug: "formbricks-web",
    framework: "Next.js 16 App Router + Prisma + Zod + React",
    repoRoot: FORMBRICKS_ROOT,
    projectDir: formbricksWebDir,
    tsconfigRel: "tsconfig.typecheck.json",
    sampleEditRel: formbricksCandidates[0],
    maxBatchSize: 300,
    restoreOverlays: restoreFormbricksOverlays,
  },
];

const results = [];
for (const app of APPS) {
  results.push(await benchmarkFullstackApp(app));
}

const outPath = path.join(ROOT_DIR, "FULLSTACK_BENCHMARK_RESULTS.json");
fs.writeFileSync(outPath, JSON.stringify(results, null, 2), "utf8");

console.log(`\n================================================================================`);
console.log(`  FULL-STACK FRAMEWORK BENCHMARK COMPLETE (Next.js + Astro)`);
console.log(`================================================================================`);
console.log(JSON.stringify(results, null, 2));
