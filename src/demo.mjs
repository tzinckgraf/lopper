import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runMerkleCheck, TsgoVfsDaemon } from "./merkle-tsgo.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, "../demo-project");

function banner(title) {
  console.log(`\n======================================================================`);
  console.log(`  ${title}`);
  console.log(`======================================================================`);
}

function printStats(result) {
  const s = result.stats;
  console.log(
    `  Status         : ${result.ok ? "PASS" : "FAIL (Type Error Caught!)"}`
  );
  console.log(
    `  Timing         : total=${s.totalMs.toFixed(1)}ms | oxc+merkle=${s.oxcMs.toFixed(1)}ms | tsgo=${s.tsgoMs.toFixed(1)}ms`
  );
  console.log(`  tsgo spawned?  : ${s.tsgoSpawned}`);
  console.log(
    `  Dirty .ts (${s.dirtyTsFiles.length})  : ${s.dirtyTsFiles.join(", ") || "(none)"}`
  );
  console.log(
    `  .d.ts stubs (${s.slicedDtsStubs.length}): ${s.slicedDtsStubs.join(", ") || "(none)"}`
  );
  console.log(
    `  Pruned out (${s.prunedFiles.length}) : ${s.prunedFiles.join(", ") || "(none)"}`
  );
  if (s.tsgoLoadedProjectFiles.length > 0) {
    console.log(
      `  tsgo --listFiles verified loaded project files:\n    -> ${s.tsgoLoadedProjectFiles.join("\n    -> ")}`
    );
  }
  if (result.diagnostics.length > 0) {
    console.log(`  Diagnostics:\n    -> ${result.diagnostics.join("\n    -> ")}`);
  }
}

// Snapshot original files so the demo always restores demo-project cleanly
const filesToSnapshot = [
  "src/user-repo.ts",
  "src/api-handler.ts",
  "src/models.ts",
];
const snapshots = new Map(
  filesToSnapshot.map((rel) => [
    rel,
    fs.readFileSync(path.join(PROJECT_DIR, rel), "utf8"),
  ])
);

try {
  // -------------------------------------------------------------------------
  // SCENARIO 1: Cold Build (Empty Cache)
  // -------------------------------------------------------------------------
  banner("SCENARIO 1: Cold Check (Empty zstd CAS)");
  const r1 = runMerkleCheck(PROJECT_DIR, { clearCache: true });
  printStats(r1);
  assert.equal(r1.ok, true);
  assert.equal(r1.stats.dirtyTsFiles.length, 7);

  // -------------------------------------------------------------------------
  // SCENARIO 2: Warm Check (Zero Changes -> 0 tsgo processes spawned!)
  // -------------------------------------------------------------------------
  banner("SCENARIO 2: Warm Check (100% Merkle CAS Hit -> tsgo NOT spawned)");
  const r2 = runMerkleCheck(PROJECT_DIR);
  printStats(r2);
  assert.equal(r2.ok, true);
  assert.equal(r2.stats.tsgoSpawned, false);
  assert.equal(r2.stats.dirtyTsFiles.length, 0);

  // -------------------------------------------------------------------------
  // SCENARIO 3: Implementation-Only Edit in `user-repo.ts` (ABI Early Cutoff!)
  // -------------------------------------------------------------------------
  banner(
    "SCENARIO 3: Implementation Edit in user-repo.ts (ABI Early Cutoff!)"
  );
  console.log(
    "  Editing internal query/formatting inside user-repo.ts WITHOUT changing its exported types..."
  );
  const modifiedRepo = snapshots
    .get("src/user-repo.ts")
    .replace(
      'displayName: `User ${id}`',
      'displayName: `Verified Member #${id.trim()}`'
    );
  fs.writeFileSync(path.join(PROJECT_DIR, "src/user-repo.ts"), modifiedRepo);

  const r3 = runMerkleCheck(PROJECT_DIR, { listFiles: true });
  printStats(r3);
  assert.equal(r3.ok, true);
  assert.deepEqual(
    r3.stats.dirtyTsFiles,
    ["src/user-repo.ts"],
    "ABI Early Cutoff should isolate re-checking ONLY to user-repo.ts! All 4 downstream importers are skipped!"
  );

  // -------------------------------------------------------------------------
  // SCENARIO 4: Edit Leaf `api-handler.ts` -> Heavy Internal ORM is Pruned!
  // -------------------------------------------------------------------------
  banner(
    "SCENARIO 4: Edit Leaf api-handler.ts (heavy-orm.ts Completely Pruned from tsgo!)"
  );
  console.log(
    "  Editing api-handler.ts... Notice user-repo.ts uses heavy-orm.ts internally, but user-repo.d.ts stripped it!"
  );
  const modifiedApi = snapshots
    .get("src/api-handler.ts")
    .replace("4900", "9900");
  fs.writeFileSync(path.join(PROJECT_DIR, "src/api-handler.ts"), modifiedApi);

  const r4 = runMerkleCheck(PROJECT_DIR, { listFiles: true });
  printStats(r4);
  assert.equal(r4.ok, true);
  assert.deepEqual(r4.stats.dirtyTsFiles, ["src/api-handler.ts"]);
  assert.equal(
    r4.stats.tsgoLoadedProjectFiles.some((f) => f.includes("heavy-orm")),
    false,
    "heavy-orm should NEVER be loaded by tsgo when checking api-handler.ts!"
  );

  // -------------------------------------------------------------------------
  // SCENARIO 5: Breaking Type Change in `models.ts` -> Transitive ABI Catch!
  // -------------------------------------------------------------------------
  banner(
    "SCENARIO 5: Breaking Signature Edit in models.ts (User.id: string -> number)"
  );
  console.log(
    "  Changing User.id from `string` to `number` in models.ts -> ripples through user-repo.d.ts effectiveAbiHash!"
  );
  const brokenModels = snapshots
    .get("src/models.ts")
    .replace("id: string;", "id: number;");
  fs.writeFileSync(path.join(PROJECT_DIR, "src/models.ts"), brokenModels);

  const r5 = runMerkleCheck(PROJECT_DIR);
  printStats(r5);
  assert.equal(
    r5.ok,
    false,
    "Transitive ABI invalidation must catch downstream type errors!"
  );
  assert.equal(
    r5.diagnostics.some((d) => d.includes("src/api-handler.ts")),
    true,
    "Expected type error caught in downstream src/api-handler.ts!"
  );

  // -------------------------------------------------------------------------
  // SCENARIO 6: Git Revert / Branch Switch Simulation -> Instant CAS Hit!
  // -------------------------------------------------------------------------
  banner(
    "SCENARIO 6: Revert Back to Previous State (Historical CAS Hit -> 0 tsgo spawns!)"
  );
  for (const [rel, content] of snapshots) {
    fs.writeFileSync(path.join(PROJECT_DIR, rel), content);
  }
  // Notice: user-repo.ts and api-handler.ts were already checked in their original state during Scenario 1!
  const r6 = runMerkleCheck(PROJECT_DIR);
  printStats(r6);
  assert.equal(r6.ok, true);
  assert.equal(
    r6.stats.tsgoSpawned,
    false,
    "Reverting to an earlier git state hits the historical zstd CAS with 0 tsgo invocations!"
  );

  console.log("\nAll 6 CLI Slice scenarios passed! Now running Warm In-Memory VFS Daemon (`tsgo --api`)...\n");

  // =========================================================================
  // PART 2: Warm In-Memory Virtual FileSystem Daemon (`tsgo --api`, ZERO disk slice!)
  // =========================================================================
  const vfsCacheDir = path.join(PROJECT_DIR, ".merkle-cache-vfs");
  fs.rmSync(vfsCacheDir, { recursive: true, force: true });
  const daemon = new TsgoVfsDaemon(PROJECT_DIR);

  try {
    banner("VFS DAEMON 1: Initial Project Load + Full Check (In-Memory VFS)");
    const v1 = await runMerkleCheck(PROJECT_DIR, {
      cacheDir: vfsCacheDir,
      clearCache: true,
      daemon,
    });
    printStats(v1);
    assert.equal(v1.ok, true);
    assert.equal(
      fs.existsSync(path.join(vfsCacheDir, "slice")),
      false,
      "VFS Daemon mode must NEVER write a .merkle-cache/slice directory to disk!"
    );

    banner("VFS DAEMON 2: Warm Implementation Edit in user-repo.ts (ABI Early Cutoff + Warm Go Heap!)");
    fs.writeFileSync(path.join(PROJECT_DIR, "src/user-repo.ts"), modifiedRepo);
    const v3 = await runMerkleCheck(PROJECT_DIR, {
      cacheDir: vfsCacheDir,
      daemon,
      listFiles: true,
    });
    printStats(v3);
    assert.equal(v3.ok, true);
    assert.deepEqual(v3.stats.dirtyTsFiles, ["src/user-repo.ts"]);

    banner("VFS DAEMON 3: Warm Leaf Edit in api-handler.ts (heavy-orm Pruned via VFS readFile -> null!)");
    fs.writeFileSync(path.join(PROJECT_DIR, "src/api-handler.ts"), modifiedApi);
    const v4 = await runMerkleCheck(PROJECT_DIR, {
      cacheDir: vfsCacheDir,
      daemon,
      listFiles: true,
    });
    printStats(v4);
    assert.equal(v4.ok, true);
    assert.deepEqual(v4.stats.dirtyTsFiles, ["src/api-handler.ts"]);
    assert.equal(
      v4.stats.tsgoLoadedProjectFiles.some((f) => f.includes("heavy-orm")),
      false,
      "VFS readFile -> null must block tsgo from loading heavy-orm.ts off real disk!"
    );

    banner("VFS DAEMON 4: Warm Breaking Signature Edit in models.ts (User.id: string -> number)");
    fs.writeFileSync(path.join(PROJECT_DIR, "src/models.ts"), brokenModels);
    const v5 = await runMerkleCheck(PROJECT_DIR, {
      cacheDir: vfsCacheDir,
      daemon,
    });
    printStats(v5);
    assert.equal(v5.ok, false);
    assert.equal(
      v5.diagnostics.some((d) => d.includes("src/api-handler.ts")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(vfsCacheDir, "slice")),
      false,
      "Still zero disk slice files created!"
    );

    banner("HEAD-TO-HEAD SUMMARY: Cold CLI Slice vs. Warm In-Memory VFS Daemon");
    const rows = [
      ["1. Initial Cold Check (7 .ts)", r1.stats.totalMs, v1.stats.totalMs],
      ["2. Impl Edit (ABI Cutoff -> 1 .ts)", r3.stats.totalMs, v3.stats.totalMs],
      ["3. Leaf Edit (ORM Pruned -> 1 .ts)", r4.stats.totalMs, v4.stats.totalMs],
      ["4. Breaking Type Edit (6 .ts)", r5.stats.totalMs, v5.stats.totalMs],
      ["5. 100% CAS Hit / Branch Revert", r6.stats.totalMs, r2.stats.totalMs],
    ];
    for (const [label, cliMs, vfsMs] of rows) {
      const speedup = (cliMs / vfsMs).toFixed(1);
      console.log(
        `  ${label.padEnd(36)} | CLI: ${cliMs.toFixed(1).padStart(6)}ms | VFS Daemon: ${vfsMs.toFixed(1).padStart(6)}ms (${speedup}x)`
      );
    }
    console.log("");
  } finally {
    await daemon.close();
    fs.rmSync(vfsCacheDir, { recursive: true, force: true });
  }
} finally {
  for (const [rel, content] of snapshots) {
    fs.writeFileSync(path.join(PROJECT_DIR, rel), content);
  }
}
