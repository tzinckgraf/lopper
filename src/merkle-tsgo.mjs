import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { API, DiagnosticCategory } from "@typescript/native-preview/unstable/async";
import { parseSync } from "oxc-parser";
import { ResolverFactory } from "oxc-resolver";
import { isolatedDeclarationSync } from "oxc-transform";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const TSGO_BIN = path.resolve(__dirname, "../node_modules/.bin/tsgo");
const ENGINE_VERSION = "lopper-v3";
const MAX_SPAWN_BUFFER = 64 * 1024 * 1024;

function sha256(parts) {
  const h = crypto.createHash("sha256");
  for (const p of parts) {
    h.update(String(p));
    h.update("\0");
  }
  return h.digest("hex");
}

function isDeclarationFile(filePath) {
  return /\.d(?:\.[^/\\]+)?\.[cm]?ts$/.test(filePath);
}

function isTsSourceFile(filePath) {
  return !isDeclarationFile(filePath) && /\.[cm]?tsx?$/.test(filePath);
}

function isJsSourceFile(filePath) {
  return /\.[cm]?jsx?$/.test(filePath);
}

function isJsonFile(filePath) {
  return filePath.endsWith(".json");
}

function isWorkspaceTrackableFile(filePath) {
  return (
    isDeclarationFile(filePath) ||
    isTsSourceFile(filePath) ||
    isJsSourceFile(filePath) ||
    isJsonFile(filePath)
  );
}

function isRealNodeModulesPath(realPath) {
  return realPath.includes(`${path.sep}node_modules${path.sep}`);
}

function toDtsPath(filePath) {
  if (isDeclarationFile(filePath)) {
    return filePath;
  }
  if (filePath.endsWith(".mts")) return filePath.slice(0, -4) + ".d.mts";
  if (filePath.endsWith(".cts")) return filePath.slice(0, -4) + ".d.cts";
  if (/\.[cm]?jsx?$/.test(filePath)) {
    return filePath.replace(/\.[cm]?jsx?$/, ".d.ts");
  }
  return filePath.replace(/\.tsx?$/, ".d.ts");
}

/**
 * Compute deepest common ancestor directory across a non-empty list of absolute paths.
 */
export function computeCommonRoot(absPaths) {
  if (absPaths.length === 0) return process.cwd();
  let splitCommon = path.resolve(absPaths[0]).split(path.sep);
  for (let i = 1; i < absPaths.length; i++) {
    const parts = path.resolve(absPaths[i]).split(path.sep);
    let j = 0;
    const max = Math.min(splitCommon.length, parts.length);
    while (j < max && splitCommon[j] === parts[j]) j++;
    splitCommon = splitCommon.slice(0, j);
  }
  const joined = splitCommon.join(path.sep);
  return joined || path.sep;
}

/**
 * Extract all module specifiers (static imports, re-exports, dynamic literal imports,
 * inline `import("...")` type queries, `/// <reference path="..." />`, and
 * `/// <reference types="..." />`) using native Rust oxc-parser.
 */
export function extractModuleSpecifiers(filename, code) {
  if (isJsonFile(filename)) return [];
  const specs = new Set();

  try {
    const parsed = parseSync(filename, code);
    for (const imp of parsed.module.staticImports) {
      if (imp.moduleRequest?.value) {
        specs.add(imp.moduleRequest.value);
      }
    }
    for (const exp of parsed.module.staticExports) {
      for (const entry of exp.entries) {
        if (entry.moduleRequest?.value) {
          specs.add(entry.moduleRequest.value);
        }
      }
    }
  } catch {
    // Fallback regex scan if exotic syntax fails parser
  }

  // Catch inline `import("./foo").Bar` TSImportType expressions & literal dynamic imports
  const inlineImportRe = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  let m;
  while ((m = inlineImportRe.exec(code)) !== null) {
    specs.add(m[1]);
  }

  // Catch triple-slash `<reference path="..." />` directives (always relative to containing file!)
  const refPathRe = /\/\/\/\s*<reference\s+path=["']([^"']+)["']\s*\/>/g;
  while ((m = refPathRe.exec(code)) !== null) {
    const raw = m[1];
    specs.add(raw.startsWith(".") || path.isAbsolute(raw) ? raw : `./${raw}`);
  }

  // Catch triple-slash `<reference types="..." />` (may target a workspace package symlink)
  const refTypesRe = /\/\/\/\s*<reference\s+types=["']([^"']+)["']\s*\/>/g;
  while ((m = refTypesRe.exec(code)) !== null) {
    specs.add(m[1]);
  }

  return [...specs].sort();
}

function serializePkgTypeFields(pkgPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return `${pkgPath}:${JSON.stringify({
      name: pkg.name,
      type: pkg.type,
      main: pkg.main,
      module: pkg.module,
      types: pkg.types,
      typings: pkg.typings,
      typesVersions: pkg.typesVersions,
      imports: pkg.imports,
      exports: pkg.exports,
      dependencies: pkg.dependencies,
      devDependencies: pkg.devDependencies,
      peerDependencies: pkg.peerDependencies,
      optionalDependencies: pkg.optionalDependencies,
    })}`;
  } catch {
    return `${pkgPath}:${fs.readFileSync(pkgPath, "utf8")}`;
  }
}

/**
 * Compute base environment salt walking all ancestor directories from `absProjectDir` and `absTsconfigPath`
 * up to the monorepo/git root (covering Turborepo root lockfiles, pnpm-workspace.yaml, turbo.json, etc.).
 */
function computeBaseEnvSalt(absProjectDir, absTsconfigPath) {
  const parts = [ENGINE_VERSION];
  if (fs.existsSync(absTsconfigPath)) {
    parts.push(fs.readFileSync(absTsconfigPath, "utf8"));
  }

  const visitedDirs = new Set();
  const collectAncestors = (startDir) => {
    let cur = startDir;
    while (!visitedDirs.has(cur)) {
      visitedDirs.add(cur);
      const hasGit = fs.existsSync(path.join(cur, ".git"));
      const parent = path.dirname(cur);
      if (hasGit || parent === cur) break;
      cur = parent;
    }
  };
  collectAncestors(absProjectDir);
  collectAncestors(path.dirname(absTsconfigPath));

  for (const dir of [...visitedDirs].sort()) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      parts.push(serializePkgTypeFields(pkgPath));
    }
    for (const metaName of [
      "pnpm-lock.yaml",
      "package-lock.json",
      "yarn.lock",
      "bun.lock",
      "pnpm-workspace.yaml",
      "turbo.json",
    ]) {
      const mpath = path.join(dir, metaName);
      if (fs.existsSync(mpath)) {
        const st = fs.statSync(mpath);
        // Hash lockfiles directly (fast in C++ OpenSSL SHA-256 even for several MB)
        if (st.isFile()) {
          parts.push(`${mpath}:${fs.readFileSync(mpath, "utf8")}`);
        }
      }
    }
  }
  return sha256(parts);
}

/**
 * Find nearest workspace `package.json` files for all discovered workspace files (e.g. `packages/ui/package.json`)
 * so edits to workspace package `exports` or `types` maps invalidate affected slices and reload VFS state.
 */
function collectWorkspacePackageJsons(absFiles, commonRootDir) {
  const checkedDirs = new Set();
  const pkgJsonPaths = new Set();
  for (const absFile of absFiles) {
    let dir = path.dirname(absFile);
    while (!checkedDirs.has(dir)) {
      checkedDirs.add(dir);
      const candidate = path.join(dir, "package.json");
      if (fs.existsSync(candidate)) {
        pkgJsonPaths.add(candidate);
      }
      if (dir === commonRootDir) break;
      const parent = path.dirname(dir);
      if (parent === dir || !parent.startsWith(commonRootDir)) break;
      dir = parent;
    }
  }
  return [...pkgJsonPaths].sort();
}

/**
 * Compressed Content-Addressed Store (CAS) using zstd + in-process L1 Map cache.
 * Since entries are keyed by cryptographic SHA-256 content hashes, values are immutable.
 */
const L1_DTS_CACHE = new Map();
const L1_CHECK_CACHE = new Map();
const RESOLVER_CACHE = new Map();

class ZstdCas {
  constructor(cacheDir) {
    this.cacheDir = cacheDir;
    this.dtsDir = path.join(cacheDir, "cas", "dts");
    this.checkDir = path.join(cacheDir, "cas", "checks");
    fs.mkdirSync(this.dtsDir, { recursive: true });
    fs.mkdirSync(this.checkDir, { recursive: true });
  }

  getDts(sourceHash) {
    const l1Key = `${this.dtsDir}:${sourceHash}`;
    if (L1_DTS_CACHE.has(l1Key)) return L1_DTS_CACHE.get(l1Key);
    const p = path.join(this.dtsDir, `${sourceHash}.zst`);
    if (!fs.existsSync(p)) return null;
    const val = JSON.parse(zlib.zstdDecompressSync(fs.readFileSync(p)).toString("utf8"));
    L1_DTS_CACHE.set(l1Key, val);
    return val;
  }

  putDts(sourceHash, payload) {
    const l1Key = `${this.dtsDir}:${sourceHash}`;
    L1_DTS_CACHE.set(l1Key, payload);
    const p = path.join(this.dtsDir, `${sourceHash}.zst`);
    const compressed = zlib.zstdCompressSync(Buffer.from(JSON.stringify(payload), "utf8"));
    fs.writeFileSync(p, compressed);
    return compressed.length;
  }

  getCheck(checkKey) {
    const l1Key = `${this.checkDir}:${checkKey}`;
    if (L1_CHECK_CACHE.has(l1Key)) return L1_CHECK_CACHE.get(l1Key);
    const p = path.join(this.checkDir, `${checkKey}.zst`);
    if (!fs.existsSync(p)) return null;
    const val = JSON.parse(zlib.zstdDecompressSync(fs.readFileSync(p)).toString("utf8"));
    L1_CHECK_CACHE.set(l1Key, val);
    return val;
  }

  putCheck(checkKey, diagnostics) {
    const l1Key = `${this.checkDir}:${checkKey}`;
    L1_CHECK_CACHE.set(l1Key, diagnostics);
    const p = path.join(this.checkDir, `${checkKey}.zst`);
    const compressed = zlib.zstdCompressSync(Buffer.from(JSON.stringify(diagnostics), "utf8"));
    fs.writeFileSync(p, compressed);
    return compressed.length;
  }
}

function getOrCreateWorkspaceResolver(absTsconfigPath, compilerOptions, baseEnvSalt) {
  const customConds = Array.isArray(compilerOptions.customConditions)
    ? compilerOptions.customConditions
    : [];
  const resolverKey = `${absTsconfigPath}:${baseEnvSalt}:${customConds.join(",")}`;
  let resolverState = RESOLVER_CACHE.get(resolverKey);
  if (!resolverState) {
    const resolver = new ResolverFactory({
      tsconfig: { configFile: absTsconfigPath, references: "auto" },
      extensions: [
        ".ts",
        ".tsx",
        ".d.ts",
        ".mts",
        ".cts",
        ".d.mts",
        ".d.cts",
        ".js",
        ".jsx",
        ".mjs",
        ".cjs",
        ".json",
      ],
      extensionAlias: {
        ".js": [".ts", ".tsx", ".d.ts", ".js"],
        ".jsx": [".tsx", ".d.ts", ".jsx"],
        ".mjs": [".mts", ".d.mts", ".mjs"],
        ".cjs": [".cts", ".d.cts", ".cjs"],
      },
      conditionNames: [...customConds, "types", "import", "require", "node", "default"],
      mainFields: ["types", "typings", "module", "main"],
    });
    resolverState = {
      resolver,
      wsMemo: new Map(),
      bareRootMemo: new Map(),
      extAmbientMemo: new Map(),
    };
    RESOLVER_CACHE.set(resolverKey, resolverState);
  }
  return resolverState;
}

/**
 * Resolve a module specifier from `fromAbsPath` to a canonical workspace file path
 * (any `.ts`/`.tsx`/`.d.ts`/`.js`/`.json` file whose `realpathSync` is outside `node_modules`,
 * including Turborepo/pnpm/npm/yarn symlinked `packages/*`, `tsconfig` `paths`, and `references`).
 */
function getBareResolutionRoot(resolverState, dir) {
  if (resolverState.bareRootMemo.has(dir)) {
    return resolverState.bareRootMemo.get(dir);
  }
  let root = dir;
  if (
    !fs.existsSync(path.join(dir, "node_modules")) &&
    !fs.existsSync(path.join(dir, "package.json")) &&
    !fs.existsSync(path.join(dir, "tsconfig.json"))
  ) {
    const parent = path.dirname(dir);
    if (parent !== dir) {
      root = getBareResolutionRoot(resolverState, parent);
    }
  }
  resolverState.bareRootMemo.set(dir, root);
  return root;
}

function resolveWorkspaceDep(resolverState, fromAbsPath, specifier) {
  if (!specifier || specifier.startsWith("node:")) return null;
  const dir = path.dirname(fromAbsPath);
  const isRelativeOrAbs = specifier.startsWith(".") || specifier.startsWith("/");
  const lookupDir = isRelativeOrAbs ? dir : getBareResolutionRoot(resolverState, dir);
  const memoKey = `${lookupDir}\0${specifier}`;
  if (resolverState.wsMemo.has(memoKey)) return resolverState.wsMemo.get(memoKey);

  let resolvedTarget = null;
  try {
    const r = resolverState.resolver.sync(lookupDir, specifier);
    let cand = r?.path || null;
    // If runtime exports resolved to compiled `.js`/`.mjs`/`.cjs` (e.g. `"import"` key before `"types"` key)
    // or failed on a types-only package, prefer TypeScript's `.d.ts` resolution entrypoint!
    if (!cand || isJsSourceFile(cand)) {
      try {
        const probeFrom = isRelativeOrAbs ? fromAbsPath : path.join(lookupDir, "__probe__.ts");
        const rd = resolverState.resolver.resolveDtsSync(probeFrom, specifier);
        if (rd?.path) cand = rd.path;
      } catch {}
    }
    if (cand && fs.existsSync(cand)) {
      const real = fs.realpathSync(cand);
      if (!isRealNodeModulesPath(real) && isWorkspaceTrackableFile(real)) {
        resolvedTarget = real;
      }
    }
  } catch {}

  resolverState.wsMemo.set(memoKey, resolvedTarget);
  return resolvedTarget;
}

/**
 * Collect seed workspace files referenced indirectly via `compilerOptions.types`,
 * non-`node_modules` `compilerOptions.typeRoots`, or `compilerOptions.jsxImportSource`.
 */
function collectCompilerOptionWorkspaceSeeds(configDir, compilerOptions, resolverState) {
  const seeds = new Set();
  const probeFile = path.join(configDir, "__tsconfig_probe__.ts");

  if (Array.isArray(compilerOptions.types)) {
    for (const typeName of compilerOptions.types) {
      for (const spec of [typeName, `@types/${typeName}`]) {
        const target = resolveWorkspaceDep(resolverState, probeFile, spec);
        if (target) seeds.add(target);
      }
    }
  }

  if (Array.isArray(compilerOptions.typeRoots)) {
    for (const tr of compilerOptions.typeRoots) {
      const absTr = path.resolve(configDir, tr);
      if (!fs.existsSync(absTr)) continue;
      let realTr;
      try {
        realTr = fs.realpathSync(absTr);
      } catch {
        continue;
      }
      if (isRealNodeModulesPath(realTr)) continue;
      const walkDts = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            if (ent.name !== "node_modules" && !ent.name.startsWith(".")) walkDts(full);
          } else if (isDeclarationFile(ent.name)) {
            try {
              const realF = fs.realpathSync(full);
              if (!isRealNodeModulesPath(realF)) seeds.add(realF);
            } catch {}
          }
        }
      };
      if (fs.statSync(realTr).isDirectory()) walkDts(realTr);
    }
  }

  if (typeof compilerOptions.jsxImportSource === "string") {
    for (const sub of ["jsx-runtime", "jsx-dev-runtime"]) {
      const target = resolveWorkspaceDep(
        resolverState,
        probeFile,
        `${compilerOptions.jsxImportSource}/${sub}`
      );
      if (target) seeds.add(target);
    }
  }

  return [...seeds];
}

function offsetToLineCol(text, pos) {
  let line = 1;
  let lastNewline = -1;
  const clamped = Math.max(0, Math.min(pos ?? 0, text.length));
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastNewline = i;
    }
  }
  return `${line},${clamped - lastNewline}`;
}

function formatApiDiagnostic(relPath, sourceText, diag, indent = "") {
  const lines = [];
  if (!indent) {
    const lc = offsetToLineCol(sourceText, diag.pos);
    const sev = diag.category === DiagnosticCategory.Warning ? "warning" : "error";
    lines.push(`${relPath}(${lc}): ${sev} TS${diag.code}: ${diag.text}`);
  } else {
    lines.push(`${indent}${diag.text}`);
  }
  if (diag.messageChain) {
    for (const child of diag.messageChain) {
      lines.push(...formatApiDiagnostic(relPath, sourceText, child, `${indent}  `));
    }
  }
  return lines;
}

/**
 * Persistent Warm `tsgo --api` Daemon backed by an In-Memory Virtual FileSystem.
 *
 * Uses exact `managedPaths` interception across the entire monorepo workspace:
 * - Every project & workspace `.ts`/`.tsx`/`.d.ts`/`.js` file (including Turborepo `packages/*`)
 *   is virtualized in memory.
 * - Clean upstream files return their stripped `.d.ts` from RAM; pruned files return `null` (invisible to `tsgo`).
 * - `tsconfig.json`, `package.json` (`*.json`), and external `node_modules` fall through (`undefined`) to native Go OS reads.
 */
export class TsgoVfsDaemon {
  constructor(projectDir, tsconfigPath = null) {
    this.absProjectDir = fs.realpathSync(path.resolve(projectDir));
    this.absTsconfigPath = tsconfigPath
      ? path.resolve(this.absProjectDir, tsconfigPath)
      : path.join(this.absProjectDir, "tsconfig.json");
    this.virtualConfigPath = path.join(
      path.dirname(this.absTsconfigPath),
      "__tsconfig.merkle.json"
    );

    this.bypassVfs = false;
    this.managedPaths = new Set();
    this.vfsFiles = new Map();
    this.jsonContents = new Map();
    this.vfsDirs = new Set([this.absProjectDir]);
    this.opened = false;
    this.lastSnapshot = null;
    this.lastEnvSalt = null;
    this.fsCallbackCount = 0;

    this._initApi();
  }

  _initApi() {
    this.api = new API({
      cwd: this.absProjectDir,
      fs: {
        fileExists: (p) => {
          if (this.bypassVfs) return undefined;
          if (p === this.virtualConfigPath) return this.vfsFiles.has(p);
          if (!this.managedPaths.has(p)) return undefined;
          this.fsCallbackCount++;
          return this.vfsFiles.has(p);
        },
        readFile: (p) => {
          if (this.bypassVfs) return undefined;
          if (p === this.virtualConfigPath) return this.vfsFiles.get(p) ?? null;
          if (!this.managedPaths.has(p)) return undefined;
          this.fsCallbackCount++;
          return this.vfsFiles.has(p) ? this.vfsFiles.get(p) : null;
        },
        directoryExists: (p) => {
          if (this.bypassVfs) return undefined;
          if (this.vfsDirs.has(p)) return true;
          return undefined;
        },
      },
    });
  }

  /**
   * Ask `tsgo` to parse `tsconfig.json` (`include`, `exclude`, `extends`, `files`)
   * against the real OS filesystem for root seeds & merged `compilerOptions`.
   */
  async discoverProjectConfig() {
    this.bypassVfs = true;
    try {
      return await this.api.parseConfigFile(this.absTsconfigPath);
    } finally {
      this.bypassVfs = false;
    }
  }

  async checkSlice({
    allAbsProjectFiles,
    commonRootDir,
    slicedTsconfig,
    sliceAbsFilesMap,
    dirtyAbsFiles,
    absToRel,
    checkIsolatedDecl,
    envSalt,
    listFiles,
  }) {
    const nextManaged = new Set([this.virtualConfigPath]);
    for (const abs of sliceAbsFilesMap.keys()) {
      if (!isJsonFile(abs)) nextManaged.add(abs);
    }
    for (const abs of allAbsProjectFiles) {
      // Never mask `.json` (especially `package.json`!) with VFS `null`—module resolution always needs `package.json`!
      if (isJsonFile(abs)) continue;
      nextManaged.add(abs);
      nextManaged.add(toDtsPath(abs));
    }

    const nextFiles = new Map();
    const nextDirs = new Set([
      this.absProjectDir,
      path.dirname(this.absTsconfigPath),
      commonRootDir,
    ]);
    nextFiles.set(this.virtualConfigPath, JSON.stringify(slicedTsconfig));

    const nextJsonContents = new Map();
    for (const [abs, content] of sliceAbsFilesMap) {
      if (isJsonFile(abs)) {
        nextJsonContents.set(abs, content);
        continue;
      }
      nextFiles.set(abs, content);
      let dir = path.dirname(abs);
      while (!nextDirs.has(dir)) {
        nextDirs.add(dir);
        if (dir === commonRootDir) break;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }

    const envChanged = this.lastEnvSalt !== null && this.lastEnvSalt !== envSalt;
    this.lastEnvSalt = envSalt;
    if (envChanged && this.opened) {
      // External tsconfig/workspace package.json/dependencies changed: restart Go API worker cleanly!
      await this.close();
      this.opened = false;
      this.managedPaths = new Set();
      this.vfsFiles = new Map();
      this._initApi();
    }

    const created = [];
    const changed = [];
    const deleted = [];

    const allCandidatePaths = new Set([
      ...this.vfsFiles.keys(),
      ...nextFiles.keys(),
      ...this.managedPaths,
      ...nextManaged,
    ]);

    for (const abs of allCandidatePaths) {
      const had = this.vfsFiles.has(abs);
      const has = nextFiles.has(abs);
      if (!had && has) {
        created.push(abs);
      } else if (had && !has) {
        deleted.push(abs);
      } else if (had && has && this.vfsFiles.get(abs) !== nextFiles.get(abs)) {
        changed.push(abs);
      } else if (!had && !has && !this.managedPaths.has(abs) && nextManaged.has(abs)) {
        deleted.push(abs);
      }
    }

    for (const [jsonAbs, jsonText] of nextJsonContents) {
      if (this.jsonContents.has(jsonAbs) && this.jsonContents.get(jsonAbs) !== jsonText) {
        changed.push(jsonAbs);
      }
    }

    this.managedPaths = nextManaged;
    this.vfsFiles = nextFiles;
    this.jsonContents = nextJsonContents;
    this.vfsDirs = nextDirs;
    this.fsCallbackCount = 0;

    let snapshot;
    if (!this.opened) {
      snapshot = await this.api.updateSnapshot({
        openProjects: [this.virtualConfigPath],
      });
      this.opened = true;
    } else {
      snapshot = await this.api.updateSnapshot({
        fileChanges: { created, changed, deleted },
      });
    }

    if (this.lastSnapshot && this.lastSnapshot !== snapshot) {
      try {
        await this.lastSnapshot.dispose();
      } catch {}
    }
    this.lastSnapshot = snapshot;

    const project = snapshot.getProject(this.virtualConfigPath);
    if (!project) {
      throw new Error(`tsgo --api failed to load virtual project ${this.virtualConfigPath}`);
    }

    let loadedProjectFiles = [];
    if (listFiles) {
      const allSourceNames = await project.program.getSourceFileNames();
      loadedProjectFiles = allSourceNames
        .filter((f) => (nextManaged.has(f) || absToRel.has(f)) && f !== this.virtualConfigPath)
        .map((f) => absToRel.get(f) || path.relative(this.absProjectDir, f).split(path.sep).join("/"));
    }

    const diagByAbsPath = new Map(dirtyAbsFiles.map((a) => [a, []]));
    const dirtyLookup = new Set(dirtyAbsFiles);

    if (dirtyAbsFiles.length <= 6) {
      await Promise.all(
        dirtyAbsFiles.map(async (abs) => {
          const rel =
            absToRel.get(abs) || path.relative(this.absProjectDir, abs).split(path.sep).join("/");
          const srcText = sliceAbsFilesMap.get(abs) || "";
          const queries = [
            project.program.getSyntacticDiagnostics(abs),
            project.program.getSemanticDiagnostics(abs),
          ];
          if (checkIsolatedDecl) {
            queries.push(project.program.getDeclarationDiagnostics(abs));
          }
          const groups = await Promise.all(queries);
          const formatted = [];
          const seen = new Set();
          for (const group of groups) {
            for (const d of group) {
              const key = `${d.pos}:${d.end}:${d.code}`;
              if (seen.has(key)) continue;
              seen.add(key);
              formatted.push(...formatApiDiagnostic(rel, srcText, d));
            }
          }
          diagByAbsPath.set(abs, formatted);
        })
      );
    } else {
      const queries = [
        project.program.getSyntacticDiagnostics(),
        project.program.getSemanticDiagnostics(),
      ];
      if (checkIsolatedDecl) {
        queries.push(project.program.getDeclarationDiagnostics());
      }
      const groups = await Promise.all(queries);
      const seenPerFile = new Map(dirtyAbsFiles.map((a) => [a, new Set()]));
      for (const group of groups) {
        for (const d of group) {
          let targetAbs = d.fileName;
          if (!targetAbs) continue;
          if (!dirtyLookup.has(targetAbs)) {
            try {
              const realD = fs.realpathSync(targetAbs);
              if (dirtyLookup.has(realD)) targetAbs = realD;
              else continue;
            } catch {
              continue;
            }
          }
          const seen = seenPerFile.get(targetAbs);
          const key = `${d.pos}:${d.end}:${d.code}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const rel =
            absToRel.get(targetAbs) ||
            path.relative(this.absProjectDir, targetAbs).split(path.sep).join("/");
          const srcText = sliceAbsFilesMap.get(targetAbs) || "";
          diagByAbsPath.get(targetAbs).push(...formatApiDiagnostic(rel, srcText, d));
        }
      }
    }

    return {
      diagByAbsPath,
      loadedProjectFiles,
      fsCallbackCount: this.fsCallbackCount,
    };
  }

  async getDaemonRssMiB() {
    try {
      const pid = this.api?.client?.process?.pid;
      if (pid && fs.existsSync(`/proc/${pid}/status`)) {
        const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
        const hwm = status.match(/VmHWM:\s+(\d+)\s+kB/);
        const rss = status.match(/VmRSS:\s+(\d+)\s+kB/);
        return {
          rssMiB: rss ? Number(rss[1]) / 1024 : null,
          peakRssMiB: hwm ? Number(hwm[1]) / 1024 : null,
        };
      }
    } catch {}
    return { rssMiB: null, peakRssMiB: null };
  }

  async restartWorker() {
    await this.close();
    this.opened = false;
    this.managedPaths = new Set();
    this.vfsFiles = new Map();
    this._initApi();
  }

  async close() {
    if (this.lastSnapshot) {
      try {
        await this.lastSnapshot.dispose();
      } catch {}
      this.lastSnapshot = null;
    }
    await this.api.close();
  }
}

/**
 * Synchronous project config + full workspace file discovery.
 *
 * - Reads `compilerOptions` and root `include`/`files` seeds via `tsgo --showConfig`.
 * - When `options.tsgoDiscover` is true, also queries `tsgo --listFilesOnly` directly for every
 *   non-`node_modules` file loaded by the compiler.
 * - By default (`expandWorkspace !== false`), expands transitive monorepo/workspace dependencies
 *   (`packages/*`, `tsconfig` `paths`, `references`, workspace symlinks) via native Rust `oxc-resolver`,
 *   matching `tsgo --listFilesOnly` 100% without paying full-program parse overhead on warm runs.
 */
export function discoverFilesSync(absProjectDir, absTsconfigPath, options = {}) {
  const proc = spawnSync(TSGO_BIN, ["--showConfig", "-p", absTsconfigPath], {
    cwd: absProjectDir,
    encoding: "utf8",
    maxBuffer: MAX_SPAWN_BUFFER,
  });
  if (proc.status !== 0 || !proc.stdout) {
    throw new Error(
      `Failed to parse tsconfig via tsgo --showConfig (${absTsconfigPath}): ${proc.stderr || proc.stdout}`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(proc.stdout);
  } catch (err) {
    throw new Error(`Invalid JSON from tsgo --showConfig (${absTsconfigPath}): ${err.message}`);
  }

  const configDir = path.dirname(absTsconfigPath);
  const compilerOptions = parsed.compilerOptions || {};
  const rootFiles = (Array.isArray(parsed.files) ? parsed.files : [])
    .map((f) => path.resolve(configDir, f))
    .filter((f) => fs.existsSync(f));

  if (options.tsgoDiscover) {
    const listProc = spawnSync(TSGO_BIN, ["--listFilesOnly", "-p", absTsconfigPath], {
      cwd: absProjectDir,
      encoding: "utf8",
      maxBuffer: MAX_SPAWN_BUFFER,
    });
    if (listProc.status === 0 && listProc.stdout) {
      const allFromTsgo = [];
      const seen = new Set();
      for (const rawLine of listProc.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const abs = path.resolve(absProjectDir, line);
        if (!fs.existsSync(abs)) continue;
        try {
          const real = fs.realpathSync(abs);
          if (isRealNodeModulesPath(real) || !isWorkspaceTrackableFile(real)) continue;
          if (!seen.has(real)) {
            seen.add(real);
            allFromTsgo.push(real);
          }
        } catch {}
      }
      return {
        fileNames: allFromTsgo,
        rootFileNames: rootFiles,
        compilerOptions,
      };
    }
  }

  if (options.expandWorkspace === false) {
    return {
      fileNames: rootFiles,
      rootFileNames: rootFiles,
      compilerOptions,
    };
  }

  // Standalone full workspace discovery via oxc-resolver BFS
  const baseEnvSalt = computeBaseEnvSalt(absProjectDir, absTsconfigPath);
  const resolverState = getOrCreateWorkspaceResolver(absTsconfigPath, compilerOptions, baseEnvSalt);
  const extraSeeds = collectCompilerOptionWorkspaceSeeds(configDir, compilerOptions, resolverState);

  const seen = new Set();
  const queue = [];
  for (const rawFile of [...rootFiles, ...extraSeeds]) {
    if (!fs.existsSync(rawFile)) continue;
    try {
      const real = fs.realpathSync(rawFile);
      if (isRealNodeModulesPath(real) || !isWorkspaceTrackableFile(real)) continue;
      if (!seen.has(real)) {
        seen.add(real);
        queue.push(real);
      }
    } catch {}
  }

  while (queue.length > 0) {
    const curAbs = queue.shift();
    if (isJsonFile(curAbs)) continue;
    const code = fs.readFileSync(curAbs, "utf8");
    for (const spec of extractModuleSpecifiers(curAbs, code)) {
      const target = resolveWorkspaceDep(resolverState, curAbs, spec);
      if (target && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }

  return {
    fileNames: [...seen].sort(),
    rootFileNames: rootFiles,
    compilerOptions,
  };
}

/**
 * Link `node_modules` inside CLI `sliceDir` while redirecting any monorepo workspace symlinks
 * (e.g. `node_modules/@repo/ui -> ../../packages/ui`) to their mirrored directory inside `sliceDir`
 * so `tsgo` loads stripped `.d.ts` stubs rather than escaping back to real disk.
 */
function linkMirroredNodeModules(commonRootDir, sliceDir, candidateDirs) {
  const realNmDirs = new Set();
  for (const startDir of candidateDirs) {
    let cur = startDir;
    while (true) {
      const nm = path.join(cur, "node_modules");
      if (fs.existsSync(nm)) realNmDirs.add(nm);
      if (cur === commonRootDir) break;
      const parent = path.dirname(cur);
      if (parent === dirOrRootStop(cur, parent, commonRootDir)) break;
      cur = parent;
    }
  }

  const linkEntry = (srcEntry, destEntry) => {
    if (fs.existsSync(destEntry)) return;
    let realTarget;
    try {
      realTarget = fs.realpathSync(srcEntry);
    } catch {
      return;
    }
    const relToCommon = path.relative(commonRootDir, realTarget);
    const isWorkspacePkg =
      !relToCommon.startsWith("..") &&
      !path.isAbsolute(relToCommon) &&
      !isRealNodeModulesPath(realTarget);

    fs.mkdirSync(path.dirname(destEntry), { recursive: true });
    if (isWorkspacePkg) {
      const mirroredTarget = path.join(sliceDir, relToCommon);
      fs.mkdirSync(mirroredTarget, { recursive: true });
      fs.symlinkSync(mirroredTarget, destEntry);
    } else {
      fs.symlinkSync(srcEntry, destEntry);
    }
  };

  for (const realNm of realNmDirs) {
    const relNm = path.relative(commonRootDir, realNm);
    const destNm = relNm.startsWith("..")
      ? path.join(sliceDir, "node_modules")
      : path.join(sliceDir, relNm);
    fs.mkdirSync(destNm, { recursive: true });

    for (const ent of fs.readdirSync(realNm, { withFileTypes: true })) {
      const srcPath = path.join(realNm, ent.name);
      const destPath = path.join(destNm, ent.name);
      if (ent.name.startsWith("@") && !ent.name.startsWith("@types") && ent.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true });
        for (const sub of fs.readdirSync(srcPath, { withFileTypes: true })) {
          linkEntry(path.join(srcPath, sub.name), path.join(destPath, sub.name));
        }
      } else {
        linkEntry(srcPath, destPath);
      }
    }
  }
}

function dirOrRootStop(cur, parent, commonRootDir) {
  if (parent === cur) return parent;
  return null;
}

/**
 * Core Semantic Merkle preparation + execution (supports both sync CLI mode and async VFS Daemon mode).
 */
function executeMerklePipeline(absProjectDir, absTsconfigPath, discovered, options) {
  const { t0, cas, baseEnvSalt } = options._ctx;
  const compilerOptions = discovered.compilerOptions || {};
  const isIsolatedDeclarations = Boolean(compilerOptions.isolatedDeclarations);
  const checkJs = Boolean(compilerOptions.checkJs);
  const configDir = path.dirname(absTsconfigPath);

  const resolverState = getOrCreateWorkspaceResolver(
    absTsconfigPath,
    compilerOptions,
    baseEnvSalt
  );

  // Track which files came directly from root tsconfig `files` / `include` / `typeRoots`
  // (Root `.d.ts` files like `next-env.d.ts` are always ambient, whereas transitive `.d.ts` modules
  // in `packages/*/dist/*.d.ts` are normal prunable modules unless they augment global scope!)
  const rootFileSet = new Set();
  const rawRoots = discovered.rootFileNames || discovered.fileNames || [];
  for (const rf of rawRoots) {
    if (!fs.existsSync(rf)) continue;
    try {
      const real = fs.realpathSync(rf);
      if (!isRealNodeModulesPath(real) && isWorkspaceTrackableFile(real)) {
        rootFileSet.add(real);
      }
    } catch {}
  }

  const extraOptionSeeds = collectCompilerOptionWorkspaceSeeds(
    configDir,
    compilerOptions,
    resolverState
  );
  for (const s of extraOptionSeeds) rootFileSet.add(s);

  const checkExternalGlobalAugmenter = (fromAbsPath, specifier) => {
    if (
      specifier.startsWith(".") ||
      specifier.startsWith("/") ||
      specifier.startsWith("node:")
    ) {
      return false;
    }
    if (resolverState.extAmbientMemo.has(specifier)) {
      return resolverState.extAmbientMemo.get(specifier);
    }
    let augmentsGlobal = false;
    try {
      const dtsRes = resolverState.resolver.resolveDtsSync(fromAbsPath, specifier);
      if (dtsRes?.path && fs.existsSync(dtsRes.path)) {
        const realDts = fs.realpathSync(dtsRes.path);
        if (isRealNodeModulesPath(realDts)) {
          const dtsContent = fs.readFileSync(realDts, "utf8");
          augmentsGlobal = /\bdeclare\s+(global|module)\b/.test(dtsContent);
        }
      }
    } catch {}
    resolverState.extAmbientMemo.set(specifier, augmentsGlobal);
    return augmentsGlobal;
  };

  // Single-pass CAS-accelerated workspace BFS:
  // Discovers every root file AND every transitive monorepo workspace file (`packages/*`, root shared
  // components, tsconfig `paths`, `references`, `.json`, `.mjs`/`.js`) in one pass!
  const nodes = new Map(); // canonical realAbsPath -> node
  const workQueue = [];
  const queued = new Set();

  const enqueueFile = (rawFile) => {
    if (!rawFile || !fs.existsSync(rawFile)) return null;
    let real;
    try {
      real = fs.realpathSync(rawFile);
    } catch {
      return null;
    }
    if (isRealNodeModulesPath(real) || !isWorkspaceTrackableFile(real)) return null;
    if (!queued.has(real)) {
      queued.add(real);
      workQueue.push(real);
    }
    return real;
  };

  for (const f of discovered.fileNames || []) enqueueFile(f);
  for (const s of extraOptionSeeds) enqueueFile(s);

  let dtsCasHits = 0;
  let fallbackCount = 0;
  let hasNodeBuiltinImport = false;
  const bareExternalSideEffectImports = new Set();

  const tOxcStart = performance.now();

  while (workQueue.length > 0) {
    const absPath = workQueue.shift();
    const relPath = path.relative(absProjectDir, absPath).split(path.sep).join("/");
    const source = fs.readFileSync(absPath, "utf8");
    const isRootFile = rootFileSet.has(absPath);
    const isDts = isDeclarationFile(absPath);
    const isJson = isJsonFile(absPath);
    const isJs = isJsSourceFile(absPath);
    const isCheckable = !isDts && !isJson && (!isJs || checkJs);

    const sourceHash = sha256([
      ENGINE_VERSION,
      relPath,
      isRootFile ? "root" : "ws",
      source,
    ]);

    let cached = cas.getDts(sourceHash);
    if (cached) {
      dtsCasHits++;
    } else if (isJson) {
      cached = {
        dtsCode: source,
        implSpecs: [],
        abiSpecs: [],
        isAmbient: false,
        isFallback: true,
      };
      cas.putDts(sourceHash, cached);
    } else if (isDts) {
      const specs = extractModuleSpecifiers(relPath, source);
      const isAmbient =
        isRootFile ||
        /\bdeclare\s+(global|module)\b/.test(source) ||
        /\/\/\/\s*<reference\s+/.test(source) ||
        !/\b(?:import|export)\b/.test(source);
      cached = {
        dtsCode: source,
        implSpecs: specs,
        abiSpecs: specs,
        isAmbient,
        isFallback: false,
      };
      cas.putDts(sourceHash, cached);
    } else if (isJs) {
      const implSpecs = extractModuleSpecifiers(relPath, source);
      cached = {
        dtsCode: source,
        implSpecs,
        abiSpecs: implSpecs,
        isAmbient: false,
        isFallback: true,
      };
      cas.putDts(sourceHash, cached);
    } else {
      const implSpecs = extractModuleSpecifiers(relPath, source);
      const isAmbient =
        /\bdeclare\s+(global|module)\b/.test(source) ||
        /\/\/\/\s*<reference\s+/.test(source);
      const declResult = isolatedDeclarationSync(relPath, source, {
        stripInternal: Boolean(compilerOptions.stripInternal),
      });

      if (declResult.errors.length === 0) {
        const abiSpecs = extractModuleSpecifiers(toDtsPath(relPath), declResult.code);
        cached = {
          dtsCode: declResult.code,
          implSpecs,
          abiSpecs,
          isAmbient,
          isFallback: false,
        };
      } else {
        cached = {
          dtsCode: source,
          implSpecs,
          abiSpecs: implSpecs,
          isAmbient,
          isFallback: true,
        };
      }
      cas.putDts(sourceHash, cached);
    }

    if (cached.isFallback && isCheckable) fallbackCount++;

    // Resolve implSpecs & abiSpecs immediately and enqueue any newly discovered workspace files!
    for (const s of cached.implSpecs) {
      if (s.startsWith("node:")) {
        hasNodeBuiltinImport = true;
      }
    }
    if (!isJson) {
      const sideEffectRe = /^\s*import\s+["']([^."'][^"']*)["']\s*;?/gm;
      let m;
      while ((m = sideEffectRe.exec(source)) !== null) {
        const spec = m[1];
        if (spec.startsWith("node:")) {
          hasNodeBuiltinImport = true;
        } else {
          // Only treat bare side-effect imports as external if they do NOT resolve to a workspace file!
          const wsTarget = resolveWorkspaceDep(resolverState, absPath, spec);
          if (wsTarget) {
            enqueueFile(wsTarget);
          } else {
            bareExternalSideEffectImports.add(spec);
          }
        }
      }
    }

    const resolvedImpl = [];
    for (const s of cached.implSpecs) {
      const target = resolveWorkspaceDep(resolverState, absPath, s);
      if (target) {
        enqueueFile(target);
        if (target !== absPath) resolvedImpl.push(target);
      } else if (checkExternalGlobalAugmenter(absPath, s)) {
        bareExternalSideEffectImports.add(s);
      }
    }

    const resolvedAbi = [];
    for (const s of cached.abiSpecs) {
      const target = resolveWorkspaceDep(resolverState, absPath, s);
      if (target) {
        enqueueFile(target);
        if (target !== absPath) resolvedAbi.push(target);
      }
    }

    nodes.set(absPath, {
      absPath,
      relPath,
      source,
      sourceHash,
      isDts,
      isJson,
      isJs,
      isCheckable,
      isRootFile,
      ...cached,
      implDeps: [...new Set(resolvedImpl)].sort(),
      abiDeps: [...new Set(resolvedAbi)].sort(),
      effectiveAbiHash: null,
      checkKey: null,
    });
  }

  const oxcMs = performance.now() - tOxcStart;

  // Final sorted canonical file table across the entire discovered workspace graph
  const absFiles = [...nodes.keys()].sort();
  const absToRel = new Map();
  const relPaths = [];
  const ambientAbsFiles = [];
  let workspaceExternalFilesCount = 0;

  for (const abs of absFiles) {
    const node = nodes.get(abs);
    absToRel.set(abs, node.relPath);
    relPaths.push(node.relPath);
    if (node.isAmbient) ambientAbsFiles.push(abs);
    if (node.relPath.startsWith("..")) workspaceExternalFilesCount++;
  }

  const commonRootDir = computeCommonRoot([absProjectDir, configDir, ...absFiles]);
  const workspacePkgJsons = collectWorkspacePackageJsons(absFiles, commonRootDir);
  const envSalt = sha256([
    baseEnvSalt,
    ...workspacePkgJsons.map((p) => serializePkgTypeFields(p)),
  ]);

  const syntheticAmbientLines = [];
  if (hasNodeBuiltinImport && !Array.isArray(compilerOptions.types)) {
    syntheticAmbientLines.push(`/// <reference types="node" />`);
  }
  for (const pkg of [...bareExternalSideEffectImports].sort()) {
    syntheticAmbientLines.push(`import "${pkg}";`);
  }
  if (syntheticAmbientLines.length > 0) {
    syntheticAmbientLines.push(`export {};`);
  }
  const syntheticAmbientCode = syntheticAmbientLines.join("\n");

  const globalAmbientHash = sha256([
    syntheticAmbientCode,
    ...ambientAbsFiles.map((a) => `${absToRel.get(a)}:${nodes.get(a).sourceHash}`),
  ]);

  const visiting = new Set();
  function computeEffectiveAbiHash(absPath) {
    const node = nodes.get(absPath);
    if (node.effectiveAbiHash) return node.effectiveAbiHash;
    if (visiting.has(absPath)) {
      return sha256(["cycle", node.relPath, node.dtsCode]);
    }
    visiting.add(absPath);
    const depAbiParts = node.abiDeps.map(
      (dep) => `${absToRel.get(dep)}:${computeEffectiveAbiHash(dep)}`
    );
    visiting.delete(absPath);
    node.effectiveAbiHash = sha256([node.relPath, node.dtsCode, ...depAbiParts]);
    return node.effectiveAbiHash;
  }

  const abiHashesMap = {};
  for (const abs of absFiles) {
    const node = nodes.get(abs);
    abiHashesMap[node.relPath] = computeEffectiveAbiHash(abs);
  }

  const dirtyAbsFiles = [];
  const cachedDiagnostics = [];
  let checkedSourceFilesCount = 0;

  for (const abs of absFiles) {
    const node = nodes.get(abs);
    if (!node.isCheckable) continue;
    checkedSourceFilesCount++;

    const depAbiHashes = node.implDeps.map(
      (dep) => `${absToRel.get(dep)}:${nodes.get(dep).effectiveAbiHash}`
    );
    node.checkKey = sha256([
      ENGINE_VERSION,
      envSalt,
      globalAmbientHash,
      node.relPath,
      node.sourceHash,
      ...depAbiHashes,
    ]);

    const hit = cas.getCheck(node.checkKey);
    if (hit !== null) {
      cachedDiagnostics.push(...hit);
    } else {
      dirtyAbsFiles.push(abs);
    }
  }

  const dirtyRelFiles = dirtyAbsFiles.map((a) => absToRel.get(a));

  if (dirtyAbsFiles.length === 0) {
    const totalMs = performance.now() - t0;
    return {
      ok: cachedDiagnostics.length === 0,
      diagnostics: cachedDiagnostics,
      abiHashes: abiHashesMap,
      stats: {
        totalFiles: absFiles.length,
        workspaceFiles: workspaceExternalFilesCount,
        checkedSourceFiles: checkedSourceFilesCount,
        fallbackFiles: fallbackCount,
        dtsCasHits,
        dirtyTsFiles: [],
        slicedDtsStubs: [],
        prunedFiles: relPaths,
        tsgoSpawned: false,
        tsgoLoadedProjectFiles: [],
        oxcMs,
        tsgoMs: 0,
        totalMs,
      },
    };
  }

  function buildSliceForBatch(batchDirtyAbs, forDaemon) {
    const dirtySet = new Set(batchDirtyAbs);
    const stubDtsSet = new Set();
    const fullTsFallbackSet = new Set();

    const queue = [];
    for (const dirtyAbs of batchDirtyAbs) {
      for (const dep of nodes.get(dirtyAbs).implDeps) {
        queue.push(dep);
      }
    }
    for (const amb of ambientAbsFiles) {
      queue.push(amb);
    }

    const seenClosure = new Set();
    while (queue.length > 0) {
      const currentAbs = queue.shift();
      if (seenClosure.has(currentAbs)) continue;
      seenClosure.add(currentAbs);

      if (dirtySet.has(currentAbs)) continue;
      const currentNode = nodes.get(currentAbs);

      if (currentNode.isDts || !currentNode.isFallback) {
        stubDtsSet.add(currentAbs);
        for (const abiDep of currentNode.abiDeps) {
          queue.push(abiDep);
        }
      } else {
        fullTsFallbackSet.add(currentAbs);
        for (const implDep of currentNode.implDeps) {
          queue.push(implDep);
        }
      }
    }

    const sliceAbsFilesMap = new Map();
    if (syntheticAmbientCode) {
      const synthAbs = path.join(configDir, "__merkle_ambient_externals.d.ts");
      sliceAbsFilesMap.set(synthAbs, syntheticAmbientCode);
    }
    for (const abs of [...dirtySet, ...fullTsFallbackSet]) {
      sliceAbsFilesMap.set(abs, nodes.get(abs).source);
    }
    const materializedStubs = [];
    for (const abs of stubDtsSet) {
      const node = nodes.get(abs);
      const dtsAbs = toDtsPath(abs);
      sliceAbsFilesMap.set(dtsAbs, node.dtsCode);
      materializedStubs.push(
        path.relative(absProjectDir, dtsAbs).split(path.sep).join("/")
      );
    }

    const includedOrigSet = new Set([
      ...dirtySet,
      ...fullTsFallbackSet,
      ...stubDtsSet,
    ]);
    const prunedFiles = absFiles
      .filter((a) => !includedOrigSet.has(a))
      .map((a) => absToRel.get(a));

    // Only pass TS/JS/d.ts files (never `.json`) into `tsconfig.files`!
    const tsconfigFileEntries = [...sliceAbsFilesMap.keys()]
      .filter((abs) => !isJsonFile(abs))
      .map((abs) => path.relative(configDir, abs).split(path.sep).join("/"))
      .sort();

    const slicedTsconfig = {
      extends: `./${path.basename(absTsconfigPath)}`,
      compilerOptions: {
        composite: false,
        ...(isIsolatedDeclarations ? { declaration: true } : {}),
        noEmit: true,
      },
      include: [],
      files: tsconfigFileEntries,
    };

    if (forDaemon) {
      // Also expose stripped declaration stubs at original `.ts`/`.tsx` paths so workspace `package.json#exports`
      // pointing directly to `./src/index.ts` resolve in-memory without touching full implementation files!
      for (const abs of stubDtsSet) {
        if (!sliceAbsFilesMap.has(abs)) {
          sliceAbsFilesMap.set(abs, nodes.get(abs).dtsCode);
        }
      }
    }

    return {
      sliceAbsFilesMap,
      slicedTsconfig,
      materializedStubs,
      prunedFiles,
      fallbackIncludedCount: fullTsFallbackSet.size,
    };
  }

  // Branch A: Warm In-Memory Virtual FS Daemon (`tsgo --api`), with optional Bounded-Memory Sharded Batching
  if (options.daemon) {
    return (async () => {
      const batchSize =
        options.maxBatchSize && options.maxBatchSize > 0
          ? options.maxBatchSize
          : dirtyAbsFiles.length;
      const chunks = [];
      for (let i = 0; i < dirtyAbsFiles.length; i += batchSize) {
        chunks.push(dirtyAbsFiles.slice(i, i + batchSize));
      }

      const tTsgoStart = performance.now();
      const freshDiagnostics = [];
      let peakRssAcrossBatchesMiB = 0;
      let totalVfsCallbacks = 0;
      let lastSlice = null;
      let lastLoadedFiles = [];

      for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
        const chunkDirty = chunks[cIdx];
        const slice = buildSliceForBatch(chunkDirty, true);
        lastSlice = slice;

        const vfsRes = await options.daemon.checkSlice({
          allAbsProjectFiles: absFiles,
          commonRootDir,
          slicedTsconfig: slice.slicedTsconfig,
          sliceAbsFilesMap: slice.sliceAbsFilesMap,
          dirtyAbsFiles: chunkDirty,
          absToRel,
          checkIsolatedDecl: isIsolatedDeclarations,
          envSalt,
          listFiles: Boolean(options.listFiles) && chunks.length === 1,
        });

        totalVfsCallbacks += vfsRes.fsCallbackCount;
        lastLoadedFiles = vfsRes.loadedProjectFiles;

        const mem = await options.daemon.getDaemonRssMiB();
        if (mem.peakRssMiB && mem.peakRssMiB > peakRssAcrossBatchesMiB) {
          peakRssAcrossBatchesMiB = mem.peakRssMiB;
        }

        for (const dirtyAbs of chunkDirty) {
          const fileDiags = vfsRes.diagByAbsPath.get(dirtyAbs) || [];
          freshDiagnostics.push(...fileDiags);
          cas.putCheck(nodes.get(dirtyAbs).checkKey, fileDiags);
        }

        if (chunks.length > 1 && cIdx < chunks.length - 1 && options.recycleDaemonPerBatch !== false) {
          await options.daemon.restartWorker();
        }
      }

      const tsgoMs = performance.now() - tTsgoStart;
      const allDiagnostics = [...cachedDiagnostics, ...freshDiagnostics];
      const totalMs = performance.now() - t0;
      return {
        ok: allDiagnostics.length === 0,
        diagnostics: allDiagnostics,
        abiHashes: abiHashesMap,
        stats: {
          mode: chunks.length > 1 ? `vfs-sharded(${chunks.length}x${batchSize})` : "vfs-daemon",
          batchesExecuted: chunks.length,
          peakBatchRssMiB: peakRssAcrossBatchesMiB || null,
          totalFiles: absFiles.length,
          workspaceFiles: workspaceExternalFilesCount,
          checkedSourceFiles: checkedSourceFilesCount,
          fallbackFiles: fallbackCount,
          dtsCasHits,
          dirtyTsFiles: dirtyRelFiles,
          slicedDtsStubs: lastSlice ? lastSlice.materializedStubs.sort() : [],
          prunedFiles: lastSlice ? lastSlice.prunedFiles : [],
          tsgoSpawned: false,
          tsgoRpcQueried: true,
          vfsCallbackCount: totalVfsCallbacks,
          tsgoLoadedProjectFiles: lastLoadedFiles,
          oxcMs,
          tsgoMs,
          totalMs,
        },
      };
    })();
  }

  // Branch B: Cold CLI Slice Mode (mirrors `commonRootDir` inside `sliceDir` so monorepo `packages/*` never escape!)
  const singleSlice = buildSliceForBatch(dirtyAbsFiles, false);
  const { sliceAbsFilesMap, materializedStubs, prunedFiles } = singleSlice;

  const sliceDir = path.join(cas.cacheDir, "slice");
  fs.rmSync(sliceDir, { recursive: true, force: true });
  fs.mkdirSync(sliceDir, { recursive: true });

  // Copy workspace package.json files so workspace package exports/types resolve inside sliceDir
  for (const pkgJsonAbs of workspacePkgJsons) {
    const relFromCommon = path.relative(commonRootDir, pkgJsonAbs);
    if (!relFromCommon.startsWith("..")) {
      const destPkg = path.join(sliceDir, relFromCommon);
      fs.mkdirSync(path.dirname(destPkg), { recursive: true });
      fs.copyFileSync(pkgJsonAbs, destPkg);
    }
  }

  linkMirroredNodeModules(commonRootDir, sliceDir, [
    absProjectDir,
    configDir,
    ...workspacePkgJsons.map((p) => path.dirname(p)),
  ]);

  const sliceConfigDir = path.join(sliceDir, path.relative(commonRootDir, configDir));
  fs.mkdirSync(sliceConfigDir, { recursive: true });

  const cliFiles = [];
  for (const [abs, content] of sliceAbsFilesMap) {
    const relFromCommon = path.relative(commonRootDir, abs).split(path.sep).join("/");
    const dest = path.join(sliceDir, relFromCommon);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, "utf8");
    if (!isJsonFile(abs)) {
      cliFiles.push(path.relative(sliceConfigDir, dest).split(path.sep).join("/"));
    }
  }

  // Remap compilerOptions.paths into sliceDir (relative to sliceConfigDir; TS7 removed baseUrl!)
  const remappedPathOptions = {};
  if (compilerOptions.paths && typeof compilerOptions.paths === "object") {
    const origPathsBase = compilerOptions.baseUrl
      ? path.resolve(configDir, compilerOptions.baseUrl)
      : configDir;
    const newPaths = {};
    for (const [k, targets] of Object.entries(compilerOptions.paths)) {
      if (Array.isArray(targets)) {
        newPaths[k] = targets.map((t) => {
          const absTarget = path.resolve(origPathsBase, t);
          const relToCommon = path.relative(commonRootDir, absTarget);
          if (!relToCommon.startsWith("..")) {
            const sliceTarget = path.join(sliceDir, relToCommon);
            const relFromSliceCfg = path
              .relative(sliceConfigDir, sliceTarget)
              .split(path.sep)
              .join("/");
            return relFromSliceCfg.startsWith(".") ? relFromSliceCfg : `./${relFromSliceCfg}`;
          }
          return t;
        });
      }
    }
    remappedPathOptions.paths = newPaths;
  }

  const cliTsconfig = {
    extends: absTsconfigPath,
    compilerOptions: {
      composite: false,
      ...(isIsolatedDeclarations ? { declaration: true } : {}),
      noEmit: true,
      ...remappedPathOptions,
    },
    include: [],
    files: cliFiles.sort(),
  };
  const slicedTsconfigPath = path.join(sliceConfigDir, "__tsconfig.merkle.json");
  fs.writeFileSync(slicedTsconfigPath, JSON.stringify(cliTsconfig, null, 2), "utf8");

  const tTsgoStart = performance.now();
  const args = ["--noEmit", "--pretty", "false", "-p", slicedTsconfigPath];
  if (options.listFiles) args.push("--listFiles");
  const proc = spawnSync(TSGO_BIN, args, {
    cwd: sliceConfigDir,
    encoding: "utf8",
    maxBuffer: MAX_SPAWN_BUFFER,
  });
  const tsgoMs = performance.now() - tTsgoStart;

  const rawOutput = `${proc.stdout || ""}\n${proc.stderr || ""}`.trim();
  const lines = rawOutput ? rawOutput.split(/\r?\n/) : [];

  const realSliceDir = fs.existsSync(sliceDir) ? fs.realpathSync(sliceDir) : sliceDir;
  const mapSliceAbsToOrigRel = (absInSlice) => {
    for (const rootCand of [sliceDir, realSliceDir]) {
      const relToSlice = path.relative(rootCand, absInSlice);
      if (!relToSlice.startsWith("..") && !path.isAbsolute(relToSlice)) {
        const origAbs = path.join(commonRootDir, relToSlice);
        if (absToRel.has(origAbs)) return absToRel.get(origAbs);
        return path.relative(absProjectDir, origAbs).split(path.sep).join("/");
      }
    }
    if (absToRel.has(absInSlice)) return absToRel.get(absInSlice);
    return path.relative(absProjectDir, absInSlice).split(path.sep).join("/");
  };

  const tsgoLoadedProjectFiles = [];
  const diagByRelPath = new Map(dirtyRelFiles.map((r) => [r, []]));
  const unmappedDiagnostics = [];
  let lastDiagBucket = unmappedDiagnostics;

  for (const line of lines) {
    if (!line.trim()) continue;
    if (options.listFiles && (line.startsWith(sliceDir) || line.startsWith(realSliceDir))) {
      tsgoLoadedProjectFiles.push(mapSliceAbsToOrigRel(line.trim()));
      continue;
    }
    if (options.listFiles && line.startsWith("/")) continue;

    const match = line.match(/^(.+?)\((\d+,\d+)\):\s+(error|warning)\s+(TS\d+:\s+.+)$/);
    if (match) {
      const absDiagFile = path.resolve(sliceConfigDir, match[1]);
      const origRel = mapSliceAbsToOrigRel(absDiagFile);
      const remappedLine = `${origRel}(${match[2]}): ${match[3]} ${match[4]}`;
      if (diagByRelPath.has(origRel)) {
        lastDiagBucket = diagByRelPath.get(origRel);
      } else {
        lastDiagBucket = unmappedDiagnostics;
      }
      lastDiagBucket.push(remappedLine);
    } else if (/^\s+/.test(line)) {
      lastDiagBucket.push(line);
    } else if (proc.status !== 0) {
      unmappedDiagnostics.push(line);
      lastDiagBucket = unmappedDiagnostics;
    }
  }

  const freshDiagnostics = [...unmappedDiagnostics];
  for (let i = 0; i < dirtyAbsFiles.length; i++) {
    const rel = dirtyRelFiles[i];
    const abs = dirtyAbsFiles[i];
    const fileDiags = diagByRelPath.get(rel) || [];
    freshDiagnostics.push(...fileDiags);
    if (unmappedDiagnostics.length === 0) {
      cas.putCheck(nodes.get(abs).checkKey, fileDiags);
    }
  }

  const allDiagnostics = [...cachedDiagnostics, ...freshDiagnostics];
  const totalMs = performance.now() - t0;
  return {
    ok: allDiagnostics.length === 0 && proc.status === 0,
    diagnostics: allDiagnostics,
    abiHashes: abiHashesMap,
    stats: {
      mode: "cli-slice",
      totalFiles: absFiles.length,
      workspaceFiles: workspaceExternalFilesCount,
      checkedSourceFiles: checkedSourceFilesCount,
      fallbackFiles: fallbackCount,
      dtsCasHits,
      dirtyTsFiles: dirtyRelFiles,
      slicedDtsStubs: materializedStubs.sort(),
      prunedFiles,
      tsgoSpawned: true,
      tsgoLoadedProjectFiles,
      oxcMs,
      tsgoMs,
      totalMs,
    },
  };
}

/**
 * Entry point supporting both sync CLI Slice mode and async Warm VFS Daemon mode.
 */
export function runMerkleCheck(projectDir, options = {}) {
  const t0 = performance.now();
  const absProjectDir = fs.realpathSync(path.resolve(projectDir));
  const absTsconfigPath = options.tsconfigPath
    ? path.resolve(absProjectDir, options.tsconfigPath)
    : options.daemon
      ? options.daemon.absTsconfigPath
      : path.join(absProjectDir, "tsconfig.json");

  const cacheDir = options.cacheDir
    ? path.resolve(options.cacheDir)
    : path.join(absProjectDir, ".merkle-cache");

  if (options.clearCache && fs.existsSync(cacheDir)) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    L1_DTS_CACHE.clear();
    L1_CHECK_CACHE.clear();
    RESOLVER_CACHE.clear();
  }

  const cas = new ZstdCas(cacheDir);
  const baseEnvSalt = computeBaseEnvSalt(absProjectDir, absTsconfigPath);
  const optsWithCtx = { ...options, _ctx: { t0, cas, baseEnvSalt } };

  if (options.daemon) {
    return (async () => {
      let discovered;
      if (options.tsgoDiscover) {
        discovered = discoverFilesSync(absProjectDir, absTsconfigPath, {
          tsgoDiscover: true,
        });
      } else {
        const cfg = await options.daemon.discoverProjectConfig();
        discovered = {
          fileNames: cfg.fileNames,
          rootFileNames: cfg.fileNames,
          compilerOptions: cfg.options,
        };
      }
      return executeMerklePipeline(absProjectDir, absTsconfigPath, discovered, optsWithCtx);
    })();
  }

  const discovered = discoverFilesSync(absProjectDir, absTsconfigPath, {
    expandWorkspace: false,
    tsgoDiscover: Boolean(options.tsgoDiscover),
  });
  return executeMerklePipeline(absProjectDir, absTsconfigPath, discovered, optsWithCtx);
}

// Standalone CLI entrypoint (`node src/merkle-tsgo.mjs <dir>`)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const targetDir = args.find((a) => !a.startsWith("-")) || ".";
  const clearCache = args.includes("--clear-cache");
  const listFiles = args.includes("--list-files");
  const useCliSlice = args.includes("--cli-slice");
  const tsgoDiscover = args.includes("--tsgo-discover");

  let result;
  if (useCliSlice) {
    result = runMerkleCheck(targetDir, { clearCache, listFiles, tsgoDiscover });
  } else {
    const daemon = new TsgoVfsDaemon(targetDir);
    try {
      result = await runMerkleCheck(targetDir, {
        clearCache,
        listFiles,
        tsgoDiscover,
        daemon,
      });
    } finally {
      await daemon.close();
    }
  }
  const s = result.stats;

  console.log(
    `[lopper] ${result.ok ? "PASS" : "FAIL"} in ${s.totalMs.toFixed(1)}ms (oxc+merkle=${s.oxcMs.toFixed(1)}ms, tsgo=${s.tsgoMs.toFixed(1)}ms)`
  );
  console.log(
    `  files=${s.totalFiles}${s.workspaceFiles ? ` (workspace=${s.workspaceFiles})` : ""} | dirty(.ts)=${s.dirtyTsFiles.length} | stubs(.d.ts)=${s.slicedDtsStubs.length} | pruned=${s.prunedFiles.length} | fallbacks=${s.fallbackFiles}`
  );
  if (!result.ok) {
    console.error("\nDiagnostics:");
    for (const d of result.diagnostics) {
      console.error(`  ${d}`);
    }
    process.exit(1);
  }
}
