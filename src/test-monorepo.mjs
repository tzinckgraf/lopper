import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMerkleCheck, TsgoVfsDaemon, discoverFilesSync } from "./merkle-tsgo.mjs";

function writeFiles(root, fileMap) {
  for (const [rel, content] of Object.entries(fileMap)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

function createTurborepoFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lopper-turborepo-"));

  writeFiles(root, {
    "package.json": JSON.stringify(
      {
        name: "acme-turborepo",
        private: true,
        workspaces: ["apps/*", "packages/*"],
      },
      null,
      2
    ),
    "turbo.json": JSON.stringify({ $schema: "https://turbo.build/schema.json", tasks: {} }),

    // 1. JIT Internal TypeScript package with wildcard exports (`@acme/types/*`)
    "packages/types/package.json": JSON.stringify(
      {
        name: "@acme/types",
        version: "0.0.0",
        private: true,
        exports: {
          "./*": "./src/*.ts",
        },
      },
      null,
      2
    ),
    "packages/types/src/user.ts": `
export interface User {
  id: string;
  email: string;
}
`.trimStart(),

    // 2. Heavy internal DB package (imported ONLY privately inside @acme/user-service)
    "packages/heavy-db/package.json": JSON.stringify(
      {
        name: "@acme/heavy-db",
        version: "0.0.0",
        private: true,
        main: "./src/index.ts",
      },
      null,
      2
    ),
    "packages/heavy-db/src/index.ts": `
export interface InternalDbRow {
  pk: string;
  email_raw: string;
  secret_hash: string;
}
export function queryUserRow(id: string): InternalDbRow {
  return { pk: id, email_raw: "alice@acme.dev", secret_hash: "xyz" };
}
`.trimStart(),

    // 3. Shared service workspace package (`@acme/user-service`)
    "packages/user-service/package.json": JSON.stringify(
      {
        name: "@acme/user-service",
        version: "0.0.0",
        private: true,
        exports: {
          ".": "./src/index.ts",
        },
      },
      null,
      2
    ),
    "packages/user-service/src/index.ts": `
import type { User } from "@acme/types/user";
import { queryUserRow } from "@acme/heavy-db";

export function loadUser(id: string): User {
  const row = queryUserRow(id);
  return { id: row.pk, email: row.email_raw };
}
`.trimStart(),

    // 4. UI workspace package resolved via tsconfig `paths` (no node_modules symlink!)
    "packages/ui/src/button.ts": `
export function renderButton(label: string): string {
  return \`<button>\${label}</button>\`;
}
`.trimStart(),

    // 5. Prebuilt workspace package where `"import"` precedes `"types"` in `exports`
    "packages/prebuilt/package.json": JSON.stringify(
      {
        name: "@acme/prebuilt",
        version: "0.0.0",
        type: "module",
        exports: {
          ".": {
            import: "./dist/index.mjs",
            types: "./dist/index.d.mts",
          },
        },
      },
      null,
      2
    ),
    "packages/prebuilt/dist/index.mjs": `export const VERSION = 1;\n`,
    "packages/prebuilt/dist/index.d.mts": `export declare const VERSION: number;\n`,

    // 6. Turborepo App (`apps/web`) whose `include` ONLY covers `src`
    "apps/web/package.json": JSON.stringify(
      {
        name: "web",
        private: true,
        dependencies: {
          "@acme/types": "workspace:*",
          "@acme/user-service": "workspace:*",
          "@acme/prebuilt": "workspace:*",
        },
      },
      null,
      2
    ),
    "apps/web/tsconfig.json": JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          isolatedDeclarations: true,
          resolveJsonModule: true,
          skipLibCheck: true,
          noEmit: true,
          paths: {
            "@acme/ui/*": ["../../packages/ui/src/*"],
          },
        },
        include: ["src"],
      },
      null,
      2
    ),
    "apps/web/src/config.json": JSON.stringify({ appTitle: "Acme Portal" }, null, 2),
    "apps/web/src/page.ts": `
import { loadUser } from "@acme/user-service";
import { renderButton } from "@acme/ui/button";
import { VERSION } from "@acme/prebuilt";
import cfg from "./config.json";

export function renderUserPage(userId: string): string {
  const user = loadUser(userId);
  const uid: string = user.id;
  const ver: number = VERSION;
  return renderButton(\`\${cfg.appTitle}: \${uid} (\${user.email}) v\${ver}\`);
}
`.trimStart(),
  });

  // Create workspace symlinks (both at root node_modules and apps/web/node_modules)
  const rootScopeDir = path.join(root, "node_modules/@acme");
  fs.mkdirSync(rootScopeDir, { recursive: true });
  fs.symlinkSync(path.join(root, "packages/types"), path.join(rootScopeDir, "types"));
  fs.symlinkSync(path.join(root, "packages/heavy-db"), path.join(rootScopeDir, "heavy-db"));
  fs.symlinkSync(path.join(root, "packages/user-service"), path.join(rootScopeDir, "user-service"));
  fs.symlinkSync(path.join(root, "packages/prebuilt"), path.join(rootScopeDir, "prebuilt"));

  return root;
}

async function runSuiteForMode(modeName, useDaemon) {
  console.log(`\n=== Running Turborepo Monorepo Verification (${modeName}) ===`);
  const root = createTurborepoFixture();
  const webDir = path.join(root, "apps/web");
  const tsconfigPath = path.join(webDir, "tsconfig.json");
  const daemon = useDaemon ? new TsgoVfsDaemon(webDir) : null;

  const check = async (opts = {}) => {
    const res = runMerkleCheck(webDir, {
      ...opts,
      ...(daemon ? { daemon } : {}),
    });
    return res instanceof Promise ? await res : res;
  };

  try {
    // 0. Verify oxc workspace discovery matches `tsgo --listFilesOnly` 100% file-for-file!
    const oxcDiscovered = discoverFilesSync(webDir, tsconfigPath, { expandWorkspace: true });
    const tsgoDiscovered = discoverFilesSync(webDir, tsconfigPath, { tsgoDiscover: true });
    assert.deepEqual(
      [...oxcDiscovered.fileNames].sort(),
      [...tsgoDiscovered.fileNames].sort(),
      "oxc-resolver workspace discovery must match tsgo --listFilesOnly 1-for-1"
    );
    assert.equal(oxcDiscovered.fileNames.length, 7, "Should discover 2 app files + 5 workspace files");

    // 1. Cold check passes and tracks all 5 external workspace files
    const r1 = await check({ clearCache: true });
    assert.equal(r1.ok, true, `Cold check failed: ${r1.diagnostics.join("\n")}`);
    assert.equal(r1.stats.totalFiles, 7);
    assert.equal(r1.stats.workspaceFiles, 5);
    assert.equal(r1.stats.dirtyTsFiles.length, 5); // 1 app .ts + 4 workspace .ts (config.json & prebuilt.d.mts are passive)

    // 2. Warm check hits 100% CAS (0 dirty files)
    const r2 = await check();
    assert.equal(r2.ok, true);
    assert.equal(r2.stats.dirtyTsFiles.length, 0);

    // 3. Implementation-only edit inside `packages/user-service/src/index.ts` -> ABI Early Cutoff!
    const userSvcFile = path.join(root, "packages/user-service/src/index.ts");
    const origUserSvc = fs.readFileSync(userSvcFile, "utf8");
    fs.writeFileSync(
      userSvcFile,
      origUserSvc.replace(
        "return { id: row.pk, email: row.email_raw };",
        "return { id: row.pk.trim(), email: row.email_raw.toLowerCase() };"
      ),
      "utf8"
    );
    const r3 = await check({ listFiles: true });
    assert.equal(r3.ok, true);
    assert.deepEqual(r3.stats.dirtyTsFiles, ["../../packages/user-service/src/index.ts"]);
    assert.ok(
      r3.stats.prunedFiles.includes("src/page.ts"),
      "apps/web/src/page.ts should skip re-checking via cross-package ABI Early Cutoff!"
    );

    // 4. Leaf edit in `apps/web/src/page.ts` -> `packages/heavy-db` is pruned across workspace boundaries!
    const pageFile = path.join(webDir, "src/page.ts");
    const origPage = fs.readFileSync(pageFile, "utf8");
    fs.writeFileSync(pageFile, origPage.replace(") v${ver}", ") version=${ver}"), "utf8");
    const r4 = await check({ listFiles: true });
    assert.equal(r4.ok, true, `Leaf edit failed: ${r4.diagnostics.join("\n")}`);
    assert.deepEqual(r4.stats.dirtyTsFiles, ["src/page.ts"]);
    assert.ok(
      r4.stats.prunedFiles.includes("../../packages/heavy-db/src/index.ts"),
      "Private transitive workspace package @acme/heavy-db must be pruned!"
    );

    // 5. Local body error injected inside `packages/ui/src/button.ts` (outside apps/web!) -> MUST BE CAUGHT!
    const btnFile = path.join(root, "packages/ui/src/button.ts");
    const origBtn = fs.readFileSync(btnFile, "utf8");
    fs.writeFileSync(
      btnFile,
      `export function renderButton(label: string): string {\n  const bad: number = label;\n  return String(bad);\n}\n`,
      "utf8"
    );
    const r5 = await check();
    assert.equal(r5.ok, false, "Type error inside packages/ui/src/button.ts must be caught!");
    assert.ok(
      r5.diagnostics.some((d) => d.includes("../../packages/ui/src/button.ts") && d.includes("TS2322")),
      `Expected TS2322 in packages/ui/src/button.ts, got: ${r5.diagnostics.join("\n")}`
    );
    fs.writeFileSync(btnFile, origBtn, "utf8");
    const r5Revert = await check();
    assert.equal(r5Revert.ok, true);

    // 6. Cross-package breaking type change in `packages/types/src/user.ts` (`User.id: string -> number`)
    //    while `apps/web/src/page.ts` is UNTOUCHED on disk -> MUST INVALIDATE & CATCH ERROR IN apps/web!
    const userTypeFile = path.join(root, "packages/types/src/user.ts");
    const origUserType = fs.readFileSync(userTypeFile, "utf8");
    fs.writeFileSync(
      userTypeFile,
      origUserType.replace("id: string;", "id: number;"),
      "utf8"
    );
    const r6 = await check();
    assert.equal(r6.ok, false, "Cross-package breaking signature in packages/types must invalidate apps/web!");
    assert.ok(
      r6.diagnostics.some((d) => d.includes("src/page.ts") && d.includes("TS2322")),
      `Expected TS2322 in apps/web/src/page.ts, got: ${r6.diagnostics.join("\n")}`
    );
    fs.writeFileSync(userTypeFile, origUserType, "utf8");
    assert.equal((await check()).ok, true);

    // 7. Built workspace `.d.mts` change (`packages/prebuilt/dist/index.d.mts`) & JSON key deletion -> CAUGHT!
    const prebuiltDts = path.join(root, "packages/prebuilt/dist/index.d.mts");
    const origPrebuiltDts = fs.readFileSync(prebuiltDts, "utf8");
    fs.writeFileSync(prebuiltDts, `export declare const VERSION: string;\n`, "utf8");
    const r7 = await check();
    assert.equal(r7.ok, false, "Rebuilt workspace .d.mts change must invalidate apps/web!");
    assert.ok(r7.diagnostics.some((d) => d.includes("src/page.ts") && d.includes("TS2322")));
    fs.writeFileSync(prebuiltDts, origPrebuiltDts, "utf8");
    assert.equal((await check()).ok, true);

    const cfgJson = path.join(webDir, "src/config.json");
    const origJson = fs.readFileSync(cfgJson, "utf8");
    fs.writeFileSync(cfgJson, JSON.stringify({ renamedTitle: "Oops" }), "utf8");
    const r8 = await check();
    assert.equal(r8.ok, false, "Deleting imported JSON property must invalidate importing .ts file!");
    assert.ok(r8.diagnostics.some((d) => d.includes("src/page.ts") && d.includes("TS2339")));
    fs.writeFileSync(cfgJson, origJson, "utf8");
    assert.equal((await check()).ok, true);

    console.log(`  [PASS] All 8 Turborepo scenarios passed in ${modeName}!`);
  } finally {
    if (daemon) await daemon.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

await runSuiteForMode("CLI Slice Mode (discoverFilesSync)", false);
await runSuiteForMode("Warm VFS Daemon Mode (tsgo --api)", true);
console.log("\nAll Turborepo monorepo verification checks passed (16/16)!");
