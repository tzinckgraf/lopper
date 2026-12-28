import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runMerkleCheck, TsgoVfsDaemon, TSGO_BIN } from "./merkle-tsgo.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const HAS_GNU_TIME = fs.existsSync("/usr/bin/time");

/**
 * Deterministic seeded PRNG (Mulberry32) so fault injection is 100% reproducible.
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sortedArr, p) {
  if (sortedArr.length === 0) return 0;
  const idx = Math.min(
    sortedArr.length - 1,
    Math.max(0, Math.floor(sortedArr.length * p))
  );
  return sortedArr[idx];
}

function git(repoRoot, args) {
  const res = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${repoRoot}: ${res.stderr}`);
  }
  return res.stdout.trim();
}

/**
 * Run standalone `tsgo` CLI (cold or `--incremental`) and capture wall time, peak RSS MiB, and pass/fail.
 */
function runStandaloneTsgo(projectDir, tsconfigRel, extraArgs = []) {
  const tsgoArgs = [
    "--noEmit",
    "--pretty",
    "false",
    "-p",
    path.join(projectDir, tsconfigRel),
    ...extraArgs,
  ];

  const t0 = performance.now();
  let proc;
  let peakRssMiB = null;

  if (HAS_GNU_TIME) {
    proc = spawnSync("/usr/bin/time", ["-v", TSGO_BIN, ...tsgoArgs], {
      cwd: projectDir,
      encoding: "utf8",
    });
    const m = (proc.stderr || "").match(/Maximum resident set size \(kbytes\):\s+(\d+)/);
    if (m) peakRssMiB = Number(m[1]) / 1024;
  } else {
    proc = spawnSync(TSGO_BIN, tsgoArgs, {
      cwd: projectDir,
      encoding: "utf8",
    });
  }
  const ms = performance.now() - t0;

  const combined = `${proc.stdout || ""}\n${proc.stderr || ""}`;
  const errorLines = combined
    .split(/\r?\n/)
    .filter((l) => /:\s+error\s+TS\d+:/.test(l));

  return {
    ok: proc.status === 0 && errorLines.length === 0,
    ms,
    peakRssMiB,
    errorCount: errorLines.length,
    sampleErrors: errorLines.slice(0, 4),
  };
}

/**
 * Try to inject a Cross-File Upstream ABI Fault:
 * Finds an upstream `.ts` file U that exports an identifier explicitly imported by another project file D,
 * renames that identifier throughout U (`foo` -> `foo__merkle_abi_fault`) so U itself compiles cleanly
 * with 0 errors while untouched downstream D fails typechecking!
 */
function tryInjectCrossFileAbiFault(projectDir, relSourceFiles, rng) {
  const absFiles = relSourceFiles
    .filter((r) => !r.endsWith(".d.ts") && !r.includes(".test"))
    .map((r) => ({ rel: r, abs: path.join(projectDir, r) }))
    .filter((f) => fs.existsSync(f.abs));

  if (absFiles.length < 2) return null;

  const contents = new Map(
    absFiles.map((f) => [f.rel, fs.readFileSync(f.abs, "utf8")])
  );

  // Collect candidate (upstreamFile, exportedSymbol) pairs imported by at least 1 other file
  const candidates = [];
  const exportRe =
    /\bexport\s+(?:async\s+)?(?:function|interface|type|const|class)\s+([A-Za-z_][A-Za-z0-9_]{3,})\b/g;

  for (const f of absFiles) {
    const src = contents.get(f.rel);
    let m;
    exportRe.lastIndex = 0;
    while ((m = exportRe.exec(src)) !== null) {
      const sym = m[1];
      const importPattern = new RegExp(`\\bimport\\b[^;]*\\b${sym}\\b`);
      const hasDownstreamImporter = absFiles.some(
        (other) => other.rel !== f.rel && importPattern.test(contents.get(other.rel))
      );
      if (hasDownstreamImporter) {
        candidates.push({ rel: f.rel, abs: f.abs, sym });
        if (candidates.length >= 60) break;
      }
    }
    if (candidates.length >= 60) break;
  }

  if (candidates.length === 0) return null;
  const pick = candidates[Math.floor(rng() * candidates.length)];
  const orig = contents.get(pick.rel);
  const wordRe = new RegExp(`\\b${pick.sym}\\b`, "g");
  const mutated = orig.replace(wordRe, `${pick.sym}__merkle_abi_fault`);
  if (mutated === orig) return null;

  return {
    kind: "cross-file-abi",
    targetRel: pick.rel,
    targetAbs: pick.abs,
    description: `Renamed exported '${pick.sym}' in ${pick.rel} (downstream importers untouched on disk)`,
    originalText: orig,
    mutatedText: mutated,
  };
}

/**
 * Inject a Local Body Type Error inside a single `.ts` file WITHOUT altering its exported `.d.ts` signature!
 */
function injectLocalBodyFault(projectDir, preferredRelFiles, allRelFiles, rng) {
  const pool = (preferredRelFiles.length > 0 ? preferredRelFiles : allRelFiles)
    .filter((r) => (r.endsWith(".ts") || r.endsWith(".tsx")) && !r.endsWith(".d.ts"))
    .filter((r) => fs.existsSync(path.join(projectDir, r)));

  if (pool.length === 0) return null;
  const rel = pool[Math.floor(rng() * pool.length)];
  const abs = path.join(projectDir, rel);
  const orig = fs.readFileSync(abs, "utf8");
  const mutated = `${orig}\n;\n{ const __merkleInjectedBodyFault: number = "intentional_type_mismatch"; void __merkleInjectedBodyFault; }\n`;

  return {
    kind: "local-body",
    targetRel: rel,
    targetAbs: abs,
    description: `Appended local number<-string mismatch inside ${rel} body (.d.ts unchanged)`,
    originalText: orig,
    mutatedText: mutated,
  };
}

function getDirSizeKiB(dir) {
  if (!fs.existsSync(dir)) return 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) bytes += getDirSizeKiB(p) * 1024;
    else bytes += fs.statSync(p).size;
  }
  return bytes / 1024;
}

async function benchmarkRepo(cfg, opts) {
  const { name, repoRoot, projectDir, tsconfigRel, extraWriteFiles = {} } = cfg;
  const { maxCommits, faultRate, rng } = opts;

  console.log(`\n================================================================================`);
  console.log(`  REPO: ${name} (maxCommits=${maxCommits}, faultRate=${(faultRate * 100).toFixed(0)}%)`);
  console.log(`================================================================================`);

  const origHead = git(repoRoot, ["rev-parse", "HEAD"]);
  const allCommits = git(repoRoot, ["rev-list", "--first-parent", "--reverse", "HEAD"])
    .split(/\r?\n/)
    .filter(Boolean);
  const commits = allCommits.slice(-maxCommits);

  const cacheDir = `/tmp/merkle-bench-cas-${name}`;
  const tsbuildInfoPath = `/tmp/merkle-bench-tsbuildinfo-${name}.json`;
  fs.rmSync(cacheDir, { recursive: true, force: true });
  fs.rmSync(tsbuildInfoPath, { force: true });

  const daemon = new TsgoVfsDaemon(projectDir, tsconfigRel);

  const coldTimes = [];
  const incrTimes = [];
  const merkleTimes = [];
  const coldRssSamples = [];
  const merkleRssSamples = [];

  let commitsEvaluated = 0;
  let cleanAgreements = 0;
  let mismatchCount = 0;

  // ABI Early-Cutoff tracking across consecutive commits
  let prevAbiHashes = null;
  let prevFileSources = null;
  let totalModifiedTsAcrossCommits = 0;
  let abiUnchangedModifiedTs = 0;
  let commitsWithZeroAbiChange = 0;
  let commitsWithTsEdits = 0;
  const prunedRatios = [];

  // Fault injection counters
  let faultsAttempted = 0;
  let faultsConfirmedByOracle = 0;
  let faultsCaughtByMerkle = 0;
  let faultsLocalCaught = 0;
  let faultsCrossFileCaught = 0;
  let postFaultRecoveriesOk = 0;

  try {
    for (let idx = 0; idx < commits.length; idx++) {
      const sha = commits[idx];
      git(repoRoot, ["checkout", "--force", "--quiet", sha]);

      // Ensure any benchmark helper files (like valibot tsconfig.bench.json) exist
      for (const [relFile, content] of Object.entries(extraWriteFiles)) {
        fs.writeFileSync(path.join(projectDir, relFile), content, "utf8");
      }

      // 1. Ground-Truth Cold `tsgo --noEmit`
      const cold = runStandaloneTsgo(projectDir, tsconfigRel);

      // 2. Official `tsgo --incremental` (.tsbuildinfo)
      const incr = runStandaloneTsgo(projectDir, tsconfigRel, [
        "--incremental",
        "--tsBuildInfoFile",
        tsbuildInfoPath,
      ]);

      // 3. `merkle-tsgo` Warm In-Memory VFS Daemon + zstd CAS
      const merkle = await runMerkleCheck(projectDir, {
        tsconfigPath: tsconfigRel,
        cacheDir,
        daemon,
      });

      const mem = await daemon.getDaemonRssMiB();
      if (cold.peakRssMiB) coldRssSamples.push(cold.peakRssMiB);
      if (mem.rssMiB) merkleRssSamples.push(mem.rssMiB);

      coldTimes.push(cold.ms);
      incrTimes.push(incr.ms);
      merkleTimes.push(merkle.stats.totalMs);
      commitsEvaluated++;

      const totalFiles = merkle.stats.totalFiles || 1;
      prunedRatios.push(merkle.stats.prunedFiles.length / totalFiles);

      // Track real-world ABI Early-Cutoff frequency across git commits!
      const curSources = new Map();
      for (const rel of Object.keys(merkle.abiHashes)) {
        const abs = path.join(projectDir, rel);
        if (fs.existsSync(abs) && !rel.endsWith(".d.ts")) {
          curSources.set(rel, fs.readFileSync(abs, "utf8"));
        }
      }

      const modifiedRelInCommit = [];
      if (prevAbiHashes && prevFileSources) {
        let anyAbiChanged = false;
        for (const [rel, src] of curSources) {
          if (prevFileSources.has(rel) && prevFileSources.get(rel) !== src) {
            modifiedRelInCommit.push(rel);
            totalModifiedTsAcrossCommits++;
            if (prevAbiHashes[rel] === merkle.abiHashes[rel]) {
              abiUnchangedModifiedTs++;
            } else {
              anyAbiChanged = true;
            }
          } else if (!prevFileSources.has(rel)) {
            anyAbiChanged = true;
          }
        }
        if (modifiedRelInCommit.length > 0) {
          commitsWithTsEdits++;
          if (!anyAbiChanged) commitsWithZeroAbiChange++;
        }
      }
      prevAbiHashes = merkle.abiHashes;
      prevFileSources = curSources;

      if (merkle.ok === cold.ok) {
        cleanAgreements++;
      } else {
        mismatchCount++;
        console.error(
          `  [MISMATCH] ${name}@${sha.slice(0, 7)}: cold.ok=${cold.ok} (${cold.sampleErrors[0] || ""}) vs merkle.ok=${merkle.ok} (${merkle.diagnostics[0] || ""})`
        );
      }

      // 4. Random Error Injection Trial on a subset of clean commits!
      if (cold.ok && idx > 0 && rng() < faultRate) {
        const allRel = Object.keys(merkle.abiHashes);
        const preferCrossFile = faultsAttempted % 2 === 0;
        const fault = preferCrossFile
          ? tryInjectCrossFileAbiFault(projectDir, allRel, rng) ||
            injectLocalBodyFault(projectDir, modifiedRelInCommit, allRel, rng)
          : injectLocalBodyFault(projectDir, modifiedRelInCommit, allRel, rng);

        if (fault) {
          faultsAttempted++;
          fs.writeFileSync(fault.targetAbs, fault.mutatedText, "utf8");
          try {
            const faultCold = runStandaloneTsgo(projectDir, tsconfigRel);
            const faultMerkle = await runMerkleCheck(projectDir, {
              tsconfigPath: tsconfigRel,
              cacheDir,
              daemon,
            });

            if (!faultCold.ok) {
              faultsConfirmedByOracle++;
              if (!faultMerkle.ok) {
                faultsCaughtByMerkle++;
                if (fault.kind === "local-body") faultsLocalCaught++;
                else faultsCrossFileCaught++;
              } else {
                mismatchCount++;
                console.error(
                  `  [STALE CACHE BUG!] ${name}@${sha.slice(0, 7)} missed injected ${fault.kind}: ${fault.description}`
                );
              }
            }
          } finally {
            // Immediately revert injected error & verify clean CAS recovery!
            fs.writeFileSync(fault.targetAbs, fault.originalText, "utf8");
          }

          const recovered = await runMerkleCheck(projectDir, {
            tsconfigPath: tsconfigRel,
            cacheDir,
            daemon,
          });
          if (recovered.ok === cold.ok) {
            postFaultRecoveriesOk++;
          } else {
            mismatchCount++;
            console.error(`  [RECOVERY MISMATCH] ${name}@${sha.slice(0, 7)} failed recovery!`);
          }
        }
      }

      if ((idx + 1) % 10 === 0 || idx === commits.length - 1) {
        console.log(
          `  [${idx + 1}/${commits.length}] commit=${sha.slice(0, 7)} | cold=${cold.ms.toFixed(0)}ms | incr=${incr.ms.toFixed(0)}ms | merkle=${merkle.stats.totalMs.toFixed(1)}ms (dirty=${merkle.stats.dirtyTsFiles.length}, pruned=${merkle.stats.prunedFiles.length}/${merkle.stats.totalFiles})`
        );
      }
    }
  } finally {
    await daemon.close();
    git(repoRoot, ["checkout", "--force", "--quiet", origHead]);
    for (const [relFile, content] of Object.entries(extraWriteFiles)) {
      fs.writeFileSync(path.join(projectDir, relFile), content, "utf8");
    }
  }

  const sCold = [...coldTimes].sort((a, b) => a - b);
  const sIncr = [...incrTimes].sort((a, b) => a - b);
  const sMerkle = [...merkleTimes].sort((a, b) => a - b);
  // Warm steady-state times (commits 2..N after initial cold populate)
  const sMerkleWarm = merkleTimes.slice(1).sort((a, b) => a - b);
  const sIncrWarm = incrTimes.slice(1).sort((a, b) => a - b);

  const sum = (arr) => arr.reduce((a, b) => a + b, 0);
  const avg = (arr) => (arr.length ? sum(arr) / arr.length : 0);

  return {
    repo: name,
    commitsReplayed: commitsEvaluated,
    soundness: {
      commitOracleAgreement: `${cleanAgreements}/${commitsEvaluated}`,
      mismatches: mismatchCount,
      faultsInjectedConfirmed: faultsConfirmedByOracle,
      faultsCaughtByMerkle,
      faultsLocalCaught,
      faultsCrossFileCaught,
      postFaultRecoveriesOk: `${postFaultRecoveriesOk}/${faultsAttempted}`,
    },
    latencyMs: {
      coldTotalMs: Number(sum(coldTimes).toFixed(1)),
      incrTotalMs: Number(sum(incrTimes).toFixed(1)),
      merkleTotalMs: Number(sum(merkleTimes).toFixed(1)),
      coldP50Ms: Number(percentile(sCold, 0.5).toFixed(1)),
      incrWarmP50Ms: Number(percentile(sIncrWarm, 0.5).toFixed(1)),
      merkleWarmP50Ms: Number(percentile(sMerkleWarm, 0.5).toFixed(1)),
      merkleWarmP90Ms: Number(percentile(sMerkleWarm, 0.9).toFixed(1)),
      speedupTotalVsCold: Number((sum(coldTimes) / sum(merkleTimes)).toFixed(2)),
      speedupTotalVsIncr: Number((sum(incrTimes) / sum(merkleTimes)).toFixed(2)),
      speedupP50VsCold: Number(
        (percentile(sCold, 0.5) / Math.max(0.1, percentile(sMerkleWarm, 0.5))).toFixed(2)
      ),
      speedupP50VsIncr: Number(
        (percentile(sIncrWarm, 0.5) / Math.max(0.1, percentile(sMerkleWarm, 0.5))).toFixed(2)
      ),
    },
    memoryAndGraph: {
      coldPeakRssMedianMiB: Number(
        percentile([...coldRssSamples].sort((a, b) => a - b), 0.5).toFixed(1)
      ),
      merkleDaemonRssMedianMiB: Number(
        percentile([...merkleRssSamples].sort((a, b) => a - b), 0.5).toFixed(1)
      ),
      modifiedTsFilesTotal: totalModifiedTsAcrossCommits,
      modifiedTsFilesWithUnchangedAbi: abiUnchangedModifiedTs,
      abiEarlyCutoffFilePct: totalModifiedTsAcrossCommits
        ? Number(((100 * abiUnchangedModifiedTs) / totalModifiedTsAcrossCommits).toFixed(1))
        : null,
      commitsWithTsEdits,
      commitsWithZeroAbiChange,
      avgFilesPrunedPct: Number((100 * avg(prunedRatios)).toFixed(1)),
      casDiskSizeKiB: Number(getDirSizeKiB(path.join(cacheDir, "cas")).toFixed(1)),
    },
  };
}

// Main runner
const args = process.argv.slice(2);
const maxCommitsArg = args.find((a) => a.startsWith("--commits="));
const faultRateArg = args.find((a) => a.startsWith("--fault-rate="));
const maxCommits = maxCommitsArg ? Number(maxCommitsArg.split("=")[1]) : 35;
const faultRate = faultRateArg ? Number(faultRateArg.split("=")[1]) : 0.25;

const rng = mulberry32(20261223);

const VALIBOT_BENCH_TSCONFIG = JSON.stringify(
  {
    extends: "./tsconfig.json",
    compilerOptions: { moduleResolution: "bundler" },
    include: ["src"],
    exclude: ["**/*.test.ts", "**/*.test-d.ts"],
  },
  null,
  2
);

const REPOS = [
  {
    name: "rolldown/tsdown",
    repoRoot: path.join(ROOT_DIR, ".bench-repos/tsdown"),
    projectDir: path.join(ROOT_DIR, ".bench-repos/tsdown"),
    tsconfigRel: "tsconfig.json",
  },
  {
    name: "unjs/h3",
    repoRoot: path.join(ROOT_DIR, ".bench-repos/h3"),
    projectDir: path.join(ROOT_DIR, ".bench-repos/h3"),
    tsconfigRel: "tsconfig.json",
  },
  {
    name: "fabian-hiller/valibot",
    repoRoot: path.join(ROOT_DIR, ".bench-repos/valibot"),
    projectDir: path.join(ROOT_DIR, ".bench-repos/valibot/library"),
    tsconfigRel: "tsconfig.bench.json",
    extraWriteFiles: {
      "tsconfig.bench.json": VALIBOT_BENCH_TSCONFIG,
    },
  },
];

const results = [];
for (const repoCfg of REPOS) {
  const res = await benchmarkRepo(repoCfg, { maxCommits, faultRate, rng });
  results.push(res);
}

const outPath = path.join(ROOT_DIR, "BENCHMARK_RESULTS.json");
fs.writeFileSync(outPath, JSON.stringify(results, null, 2), "utf8");

console.log(`\n================================================================================`);
console.log(`  FINAL MULTI-REPO COMMIT-REPLAY + RANDOM FAULT BENCHMARK RESULTS`);
console.log(`================================================================================`);
console.log(JSON.stringify(results, null, 2));

for (const r of results) {
  assert.equal(r.soundness.mismatches, 0, `Soundness mismatch in ${r.repo}!`);
  assert.equal(
    r.soundness.faultsCaughtByMerkle,
    r.soundness.faultsInjectedConfirmed,
    `Missed injected fault in ${r.repo}!`
  );
}
console.log(`\nZERO mismatches and 100% of random injected errors caught across all repositories!`);
