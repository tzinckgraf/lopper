import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrateProjectToIsolatedDeclarations } from "./migrate.mjs";
import { runMerkleCheck, TsgoVfsDaemon } from "./merkle-tsgo.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lopper-migrate-test-"));

try {
  // Minimal React 19-style scoped JSX mock (no global JSX namespace, must import `{ JSX } from "react"`)
  fs.mkdirSync(path.join(tmp, "node_modules/react"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, "node_modules/react/package.json"),
    JSON.stringify({ name: "react", types: "./index.d.ts", exports: { ".": "./index.d.ts", "./jsx-runtime": "./jsx-runtime.d.ts" } })
  );
  fs.writeFileSync(
    path.join(tmp, "node_modules/react/index.d.ts"),
    `export namespace JSX { export interface Element { type: any; props: any; } export interface IntrinsicElements { [elem: string]: any; } }\n`
  );
  fs.writeFileSync(
    path.join(tmp, "node_modules/react/jsx-runtime.d.ts"),
    `import type { JSX } from "./index";\nexport { JSX };\nexport declare function jsx(type: any, props: any): JSX.Element;\n`
  );

  fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          jsxImportSource: "react",
          strict: true,
          noEmit: true,
        },
        include: ["src"],
      },
      null,
      2
    )
  );

  // 1. Pure Oxc Tier-1 Fast-Path file: React 19 "use client" JSX + void + boolean + typed Map/Set
  fs.writeFileSync(
    path.join(tmp, "src/fast-ui.tsx"),
    `"use client";

export function Badge(props: { label: string; hidden?: boolean }) {
  if (props.hidden) return null;
  return <span>{props.label}</span>;
}

export const AsyncBanner = async ({ title }: { title: string }) => {
  return <div>{title}</div>;
};

export function trackClick(id: string) {
  void id;
}

export function isNonEmpty(s: string) {
  return s.length > 0 && !s.startsWith(" ");
}

export const TAG_CACHE = new Map<string, number>();
`
  );

  // 2. Upstream models + repo
  fs.writeFileSync(
    path.join(tmp, "src/models.ts"),
    `export interface AccountRecord {
  id: string;
  tier: "free" | "pro";
}
export interface CollidingType {
  fromModels: boolean;
}
`
  );

  fs.writeFileSync(
    path.join(tmp, "src/repo.ts"),
    `import type { AccountRecord, CollidingType } from "./models";

export function findAccount(id: string): AccountRecord {
  return { id, tier: "pro" };
}

export function getColliding(): CollidingType {
  return { fromModels: true };
}
`
  );

  // 3. Tier-2 `tsgo --api` Checker file: cross-file unimported return type, collision test, generic fn, class, local export
  fs.writeFileSync(
    path.join(tmp, "src/service.ts"),
    `import { findAccount, getColliding } from "./repo";

// Local symbol named CollidingType to verify collision-safe inline import("./models").CollidingType
const CollidingType = "shadow";
void CollidingType;

export function loadActiveAccount(id: string) {
  return findAccount(id);
}

export function loadShadowed() {
  return getColliding();
}

export function boxValue<T>(item: T) {
  return { item, ok: true };
}

export class AccountStore {
  count = 0;
  private secret = "hidden";
  bump(delta = 1) {
    this.count += delta;
    return this.count;
  }
  get total() {
    return this.count;
  }
}

const exportedViaClause = (id: string) => findAccount(id);
export { exportedViaClause };
`
  );

  const summary = await migrateProjectToIsolatedDeclarations(tmp, {
    maxBatchSize: 2, // Force multi-batch topological `.d.ts` slicing!
  });

  console.log("Migration summary:", summary);

  assert.equal(summary.oxcFastMigratedFiles, 1, "src/fast-ui.tsx should be 100% migrated by Oxc fast-path without tsgo!");
  assert.equal(summary.cleanPctAfter, 100, "All 4 files should be 100% isolatedDeclarations clean after migration!");
  assert.equal(summary.filesRevertedBySelfHeal, 0, "Zero files should fail verification or be reverted!");

  const fastUiAfter = fs.readFileSync(path.join(tmp, "src/fast-ui.tsx"), "utf8");
  assert.match(
    fastUiAfter,
    /^"use client";\s+import type \{ JSX \} from "react";/,
    `import type { JSX } must be placed AFTER "use client", got:\n${fastUiAfter}`
  );
  assert.ok(fastUiAfter.includes("): JSX.Element | null {"));
  assert.ok(fastUiAfter.includes("): Promise<JSX.Element> =>"));
  assert.ok(fastUiAfter.includes("): void {"));
  assert.ok(fastUiAfter.includes("): boolean {"));
  assert.ok(fastUiAfter.includes("TAG_CACHE: Map<string, number> ="));

  const serviceAfter = fs.readFileSync(path.join(tmp, "src/service.ts"), "utf8");
  assert.ok(
    serviceAfter.includes(`import type { AccountRecord } from "./models";`),
    `AccountRecord should be hoisted to top-level import type, got:\n${serviceAfter}`
  );
  assert.ok(
    serviceAfter.includes(`import("./models").CollidingType`),
    `CollidingType should stay inline import("./models").CollidingType due to local shadow, got:\n${serviceAfter}`
  );
  assert.ok(!serviceAfter.includes(`private secret:`), "Private class members must not be annotated");

  // Verify the migrated project passes `lopper check` cleanly with `isolatedDeclarations: true`!
  const tsconfigWithId = JSON.parse(fs.readFileSync(path.join(tmp, "tsconfig.json"), "utf8"));
  tsconfigWithId.compilerOptions.declaration = true;
  tsconfigWithId.compilerOptions.isolatedDeclarations = true;
  fs.writeFileSync(path.join(tmp, "tsconfig.json"), JSON.stringify(tsconfigWithId, null, 2));

  const daemon = new TsgoVfsDaemon(tmp);
  try {
    const checkRes = await runMerkleCheck(tmp, { daemon, clearCache: true });
    assert.equal(
      checkRes.ok,
      true,
      `Project must pass strict isolatedDeclarations check with 0 errors, got:\n${checkRes.diagnostics.join("\n")}`
    );
    assert.equal(checkRes.stats.fallbackFiles, 0);
  } finally {
    await daemon.close();
  }

  console.log("\n[PASS] All Tier-1 Oxc + Tier-2 tsgo --api migration tests passed!");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
