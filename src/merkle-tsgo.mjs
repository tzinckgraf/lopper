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
const ENGINE_VERSION = "merkle-tsgo-v2";

function sha256(parts) {
  const h = crypto.createHash("sha256");
  for (const p of parts) {
    h.update(String(p));
    h.update("\0");
  }
  return h.digest("hex");
}

function toDtsPath(filePath) {
  if (filePath.endsWith(".d.ts") || filePath.endsWith(".d.mts") || filePath.endsWith(".d.cts")) {
    return filePath;
  }
  if (filePath.endsWith(".mts")) return filePath.slice(0, -4) + ".d.mts";
  if (filePath.endsWith(".cts")) return filePath.slice(0, -4) + ".d.cts";
  return filePath.replace(/\.tsx?$/, ".d.ts");
}

function isDeclarationFile(filePath) {
  return (
    filePath.endsWith(".d.ts") ||
    filePath.endsWith(".d.mts") ||
    filePath.endsWith(".d.cts")
  );
}

/**
 * Extract all module specifiers (static imports, re-exports, dynamic literal imports,
 * inline `import("...")` type queries, and `/// <reference path="..." />`) using native Rust oxc-parser.
 */
function extractModuleSpecifiers(filename, code) {
  const parsed = parseSync(filename, code);
  const specs = new Set();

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

  // Catch inline `import("./foo").Bar` TSImportType expressions & literal dynamic imports
  const inlineImportRe = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  let m;
  while ((m = inlineImportRe.exec(code)) !== null) {
    specs.add(m[1]);
  }

  // Catch triple-slash `<reference path="..." />` directives
  const refPathRe = /\/\/\/\s*<reference\s+path=["']([^"']+)["']\s*\/>/g;
  while ((m = refPathRe.exec(code)) !== null) {
    specs.add(m[1]);
  }

  return [...specs].sort();
}

/**
 * Compute environment salt from tsconfig + package.json + lockfile (if present).
 */
function computeEnvSalt(absProjectDir, absTsconfigPath) {
  const parts = [ENGINE_VERSION];
  if (fs.existsSync(absTsconfigPath)) {
    parts.push(fs.readFileSync(absTsconfigPath, "utf8"));
  }
  // Hash only type-affecting fields of package.json (so release version bumps or script edits don't bust the cache!)
  for (const dir of [absProjectDir, path.dirname(absProjectDir)]) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        parts.push(
          `${pkgPath}:${JSON.stringify({
            type: pkg.type,
            imports: pkg.imports,
            exports: pkg.exports,
            dependencies: pkg.dependencies,
            devDependencies: pkg.devDependencies,
            peerDependencies: pkg.peerDependencies,
            optionalDependencies: pkg.optionalDependencies,
          })}`
        );
      } catch {
        parts.push(`${pkgPath}:${fs.readFileSync(pkgPath, "utf8")}`);
      }
    }
    for (const lockName of ["pnpm-lock.yaml", "package-lock.json"]) {
      const lpath = path.join(dir, lockName);
      if (fs.existsSync(lpath)) {
        parts.push(`${lpath}:${fs.readFileSync(lpath, "utf8")}`);
      }
    }
  }
  return sha256(parts);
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
 * Uses exact `managedPaths` interception:
 * - Only project `.ts`/`.tsx` files discovered via `parseConfigFile()` (and their `.d.ts` counterparts)
 *   are virtualized in memory.
 * - Clean upstream files return their stripped `.d.ts` from RAM; pruned files return `null` (invisible to `tsgo`).
 * - `tsconfig.json`, `package.json`, and `node_modules` fall through (`undefined`) to native Go OS reads.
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
   * Ask `tsgo` itself to parse `tsconfig.json` (`include`, `exclude`, `extends`, `files`)
   * against the real OS filesystem so our file discovery matches `tsgo` 100%.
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
    slicedTsconfig,
    sliceAbsFilesMap,
    dirtyAbsFiles,
    absToRel,
    checkIsolatedDecl,
    envSalt,
    listFiles,
  }) {
    const nextManaged = new Set([this.virtualConfigPath, ...sliceAbsFilesMap.keys()]);
    for (const abs of allAbsProjectFiles) {
      nextManaged.add(abs);
      nextManaged.add(toDtsPath(abs));
    }

    const nextFiles = new Map();
    const nextDirs = new Set([this.absProjectDir, path.dirname(this.absTsconfigPath)]);
    nextFiles.set(this.virtualConfigPath, JSON.stringify(slicedTsconfig));

    for (const [abs, content] of sliceAbsFilesMap) {
      nextFiles.set(abs, content);
      let dir = path.dirname(abs);
      while (dir.length >= this.absProjectDir.length && !nextDirs.has(dir)) {
        nextDirs.add(dir);
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }

    const envChanged = this.lastEnvSalt !== null && this.lastEnvSalt !== envSalt;
    this.lastEnvSalt = envSalt;
    if (envChanged && this.opened) {
      // External tsconfig/dependencies changed: restart the Go API worker cleanly so all external caches & @types reload!
      await this.close();
      this.opened = false;
      this.managedPaths = new Set();
      this.vfsFiles = new Map();
      this._initApi();
    }

    const created = [];
    const changed = [];
    const deleted = [];

    // Any path previously in vfsFiles OR newly added to managedPaths (hiding a real disk file) must notify tsgo!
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
        // Newly managed & pruned file that tsgo may have previously seen on real disk
        deleted.push(abs);
      }
    }

    this.managedPaths = nextManaged;
    this.vfsFiles = nextFiles;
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
        .filter((f) => nextManaged.has(f) && f !== this.virtualConfigPath)
        .map((f) => path.relative(this.absProjectDir, f).split(path.sep).join("/"));
    }

    const diagByAbsPath = new Map(dirtyAbsFiles.map((a) => [a, []]));
    const dirtyLookup = new Set(dirtyAbsFiles);

    if (dirtyAbsFiles.length <= 6) {
      // Few dirty files: query per-file diagnostics directly (avoids checking stubs)
      await Promise.all(
        dirtyAbsFiles.map(async (abs) => {
          const rel = absToRel.get(abs) || path.relative(this.absProjectDir, abs);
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
      // Larger batch: use single multi-threaded Go batch RPCs instead of 3*N individual IPC calls!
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
          if (!d.fileName || !dirtyLookup.has(d.fileName)) continue;
          const seen = seenPerFile.get(d.fileName);
          const key = `${d.pos}:${d.end}:${d.code}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const rel = absToRel.get(d.fileName) || path.relative(this.absProjectDir, d.fileName);
          const srcText = sliceAbsFilesMap.get(d.fileName) || "";
          diagByAbsPath.get(d.fileName).push(...formatApiDiagnostic(rel, srcText, d));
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
    // Read RSS of child tsgo process(es) via /proc if available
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
 * Fallback recursive discovery when running in synchronous CLI mode without a daemon,
 * or via `tsgo --showConfig`.
 */
function discoverFilesSync(absProjectDir, absTsconfigPath) {
  const proc = spawnSync(TSGO_BIN, ["--showConfig", "-p", absTsconfigPath], {
    cwd: absProjectDir,
    encoding: "utf8",
  });
  if (proc.status === 0 && proc.stdout) {
    try {
      const parsed = JSON.parse(proc.stdout);
      if (Array.isArray(parsed.files)) {
        const configDir = path.dirname(absTsconfigPath);
        return {
          fileNames: parsed.files
            .map((f) => path.resolve(configDir, f))
            .filter((f) => fs.existsSync(f)),
          compilerOptions: parsed.compilerOptions || {},
        };
      }
    } catch {}
  }
  throw new Error(
    `Failed to parse tsconfig via tsgo --showConfig (${absTsconfigPath}): ${proc.stderr || proc.stdout}`
  );
}

/**
 * Core Semantic Merkle preparation + execution (supports both sync CLI mode and async VFS Daemon mode).
 */
function executeMerklePipeline(absProjectDir, absTsconfigPath, discovered, options) {
  const { t0, cas, envSalt } = options._ctx;
  const compilerOptions = discovered.compilerOptions || {};
  const isIsolatedDeclarations = Boolean(
    compilerOptions.isolatedDeclarations
  );

  // Normalize all project files to canonical paths
  const absFiles = [];
  const realToCanonical = new Map();
  for (const rawFile of discovered.fileNames) {
    if (!fs.existsSync(rawFile)) continue;
    if (rawFile.includes(`${path.sep}node_modules${path.sep}`)) continue;
    const abs = path.resolve(rawFile);
    absFiles.push(abs);
    try {
      realToCanonical.set(fs.realpathSync(abs), abs);
    } catch {
      realToCanonical.set(abs, abs);
    }
  }
  absFiles.sort();

  const absToRel = new Map();
  const relPaths = [];
  for (const abs of absFiles) {
    const rel = path.relative(absProjectDir, abs).split(path.sep).join("/");
    absToRel.set(abs, rel);
    relPaths.push(rel);
  }

  // Configure or reuse native Rust oxc-resolver keyed by (absTsconfigPath, envSalt, fileSetHash)
  const fileSetHash = sha256(absFiles);
  const resolverKey = `${absTsconfigPath}:${envSalt}:${fileSetHash}`;
  let resolverState = RESOLVER_CACHE.get(resolverKey);
  if (!resolverState) {
    const resolver = new ResolverFactory({
      tsconfig: { configFile: absTsconfigPath },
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
      conditionNames: ["dev", "types", "import", "node", "default"],
    });
    resolverState = { resolver, memo: new Map() };
    RESOLVER_CACHE.set(resolverKey, resolverState);
  }

  const resolveProjectDep = (fromAbsPath, specifier) => {
    const dir = path.dirname(fromAbsPath);
    const memoKey = `${dir}\0${specifier}`;
    if (resolverState.memo.has(memoKey)) return resolverState.memo.get(memoKey);
    let resolvedTarget = null;
    try {
      const res = resolverState.resolver.sync(dir, specifier);
      if (res?.path) {
        if (absToRel.has(res.path)) {
          resolvedTarget = res.path;
        } else {
          try {
            const real = fs.realpathSync(res.path);
            if (realToCanonical.has(real)) resolvedTarget = realToCanonical.get(real);
          } catch {}
        }
      }
    } catch {}
    resolverState.memo.set(memoKey, resolvedTarget);
    return resolvedTarget;
  };

  const nodes = new Map(); // absPath -> node
  const ambientAbsFiles = [];
  let dtsCasHits = 0;
  let fallbackCount = 0;

  const tOxcStart = performance.now();
  for (const absPath of absFiles) {
    const relPath = absToRel.get(absPath);
    const source = fs.readFileSync(absPath, "utf8");
    const sourceHash = sha256([ENGINE_VERSION, relPath, source]);
    const isDts = isDeclarationFile(absPath);

    let cached = cas.getDts(sourceHash);
    if (cached) {
      dtsCasHits++;
    } else if (isDts) {
      const specs = extractModuleSpecifiers(relPath, source);
      cached = {
        dtsCode: source,
        implSpecs: specs,
        abiSpecs: specs,
        isAmbient: true,
        isFallback: false,
      };
      cas.putDts(sourceHash, cached);
    } else {
      const implSpecs = extractModuleSpecifiers(relPath, source);
      const isAmbient =
        /\bdeclare\s+(global|module)\b/.test(source) ||
        /\/\/\/\s*<reference\s+/.test(source);
      // Match TypeScript's default: stripInternal is FALSE unless explicitly enabled in compilerOptions!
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

    if (cached.isFallback) fallbackCount++;
    if (cached.isAmbient) ambientAbsFiles.push(absPath);

    nodes.set(absPath, {
      absPath,
      relPath,
      source,
      sourceHash,
      isDts,
      ...cached,
      implDeps: [],
      abiDeps: [],
      effectiveAbiHash: null,
      checkKey: null,
    });
  }

  // Track implicit external ambient triggers across the whole project:
  // 1. In TypeScript 7 (`tsgo`), `compilerOptions.types` defaults to `[]`, so `@types/node` globals
  //    only enter the Program if at least one file imports `"node:*"`.
  // 2. Bare side-effect external imports (`import "@happy-dom/global-registrator"`).
  // 3. External npm packages whose `.d.ts` entry contains `declare global` or `declare module`
  //    (e.g. `@formbricks/js` augmenting `Window.formbricks` globally when imported anywhere!).
  if (!resolverState.extAmbientMemo) {
    resolverState.extAmbientMemo = new Map();
  }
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
      if (dtsRes?.path && !absToRel.has(dtsRes.path) && fs.existsSync(dtsRes.path)) {
        const dtsContent = fs.readFileSync(dtsRes.path, "utf8");
        augmentsGlobal = /\bdeclare\s+(global|module)\b/.test(dtsContent);
      }
    } catch {}
    resolverState.extAmbientMemo.set(specifier, augmentsGlobal);
    return augmentsGlobal;
  };

  let hasNodeBuiltinImport = false;
  const bareExternalSideEffectImports = new Set();

  for (const node of nodes.values()) {
    for (const s of node.implSpecs) {
      if (s.startsWith("node:")) {
        hasNodeBuiltinImport = true;
      }
    }
    // Detect bare external side-effect imports: `import "some-global-polyfill"`
    const sideEffectRe = /^\s*import\s+["']([^."'][^"']*)["']\s*;?/gm;
    let m;
    while ((m = sideEffectRe.exec(node.source)) !== null) {
      if (!m[1].startsWith("node:")) {
        bareExternalSideEffectImports.add(m[1]);
      } else {
        hasNodeBuiltinImport = true;
      }
    }

    const resolvedImpl = [];
    for (const s of node.implSpecs) {
      const target = resolveProjectDep(node.absPath, s);
      if (target && target !== node.absPath) {
        resolvedImpl.push(target);
      } else if (!target && checkExternalGlobalAugmenter(node.absPath, s)) {
        bareExternalSideEffectImports.add(s);
      }
    }
    node.implDeps = [...new Set(resolvedImpl)].sort();

    node.abiDeps = [
      ...new Set(
        node.abiSpecs
          .map((s) => resolveProjectDep(node.absPath, s))
          .filter((target) => target && target !== node.absPath)
      ),
    ].sort();
  }
  const oxcMs = performance.now() - tOxcStart;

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

  // Compute global ambient hash + Two-Hash Semantic Merkle DAG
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
  for (const node of nodes.values()) {
    abiHashesMap[node.relPath] = computeEffectiveAbiHash(node.absPath);
  }

  const dirtyAbsFiles = [];
  const cachedDiagnostics = [];

  for (const node of nodes.values()) {
    if (node.isDts) continue;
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
      dirtyAbsFiles.push(node.absPath);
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
        checkedSourceFiles: absFiles.filter((a) => !isDeclarationFile(a)).length,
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

  const configDir = path.dirname(absTsconfigPath);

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

    const slicedTsconfig = {
      extends: `./${path.basename(absTsconfigPath)}`,
      compilerOptions: {
        composite: false,
        ...(isIsolatedDeclarations ? { declaration: true } : {}),
        noEmit: true,
      },
      include: [],
      files: [...sliceAbsFilesMap.keys()]
        .map((abs) => path.relative(configDir, abs).split(path.sep).join("/"))
        .sort(),
    };

    if (forDaemon) {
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

  // Branch A: Warm In-Memory Virtual FS Daemon (`tsgo --api`), with optional Bounded-Memory Sharded Batching!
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

        // Recycle Go worker between sharded cold batches so OS peak RSS stays strictly bounded!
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
          checkedSourceFiles: absFiles.filter((a) => !isDeclarationFile(a)).length,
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

  const singleSlice = buildSliceForBatch(dirtyAbsFiles, false);
  const { sliceAbsFilesMap, materializedStubs, prunedFiles } = singleSlice;

  // Branch B: Cold CLI Slice Mode
  const sliceDir = path.join(cas.cacheDir, "slice");
  fs.rmSync(sliceDir, { recursive: true, force: true });
  fs.mkdirSync(sliceDir, { recursive: true });

  for (const dirCandidate of [absProjectDir, path.dirname(absProjectDir)]) {
    const nm = path.join(dirCandidate, "node_modules");
    if (fs.existsSync(nm) && !fs.existsSync(path.join(sliceDir, "node_modules"))) {
      fs.symlinkSync(nm, path.join(sliceDir, "node_modules"));
    }
  }

  const cliFiles = [];
  for (const [abs, content] of sliceAbsFilesMap) {
    const rel = path.relative(absProjectDir, abs).split(path.sep).join("/");
    const dest = path.join(sliceDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, "utf8");
    cliFiles.push(rel);
  }

  const cliTsconfig = {
    extends: absTsconfigPath,
    compilerOptions: {
      composite: false,
      ...(isIsolatedDeclarations ? { declaration: true } : {}),
      noEmit: true,
    },
    include: [],
    files: cliFiles.sort(),
  };
  const slicedTsconfigPath = path.join(sliceDir, "tsconfig.json");
  fs.writeFileSync(slicedTsconfigPath, JSON.stringify(cliTsconfig, null, 2), "utf8");

  const tTsgoStart = performance.now();
  const args = ["--noEmit", "--pretty", "false", "-p", slicedTsconfigPath];
  if (options.listFiles) args.push("--listFiles");
  const proc = spawnSync(TSGO_BIN, args, {
    cwd: sliceDir,
    encoding: "utf8",
  });
  const tsgoMs = performance.now() - tTsgoStart;

  const rawOutput = `${proc.stdout || ""}\n${proc.stderr || ""}`.trim();
  const lines = rawOutput ? rawOutput.split(/\r?\n/) : [];

  const tsgoLoadedProjectFiles = [];
  const diagByRelPath = new Map(dirtyRelFiles.map((r) => [r, []]));
  const unmappedDiagnostics = [];
  let lastDiagBucket = unmappedDiagnostics;

  for (const line of lines) {
    if (!line.trim()) continue;
    if (options.listFiles && line.startsWith(sliceDir)) {
      tsgoLoadedProjectFiles.push(
        path.relative(sliceDir, line.trim()).split(path.sep).join("/")
      );
      continue;
    }
    if (options.listFiles && line.startsWith("/")) continue;

    const match = line.match(/^(.+?)\((\d+,\d+)\):\s+(error|warning)\s+(TS\d+:\s+.+)$/);
    if (match) {
      const absDiagFile = path.resolve(sliceDir, match[1]);
      const relFromSlice = path.relative(sliceDir, absDiagFile).split(path.sep).join("/");
      const remappedLine = `${relFromSlice}(${match[2]}): ${match[3]} ${match[4]}`;
      if (diagByRelPath.has(relFromSlice)) {
        lastDiagBucket = diagByRelPath.get(relFromSlice);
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
      checkedSourceFiles: absFiles.filter((a) => !isDeclarationFile(a)).length,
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
  const envSalt = computeEnvSalt(absProjectDir, absTsconfigPath);
  const optsWithCtx = { ...options, _ctx: { t0, cas, envSalt } };

  if (options.daemon) {
    return (async () => {
      const cfg = await options.daemon.discoverProjectConfig();
      return executeMerklePipeline(
        absProjectDir,
        absTsconfigPath,
        { fileNames: cfg.fileNames, compilerOptions: cfg.options },
        optsWithCtx
      );
    })();
  }

  const discovered = discoverFilesSync(absProjectDir, absTsconfigPath);
  return executeMerklePipeline(absProjectDir, absTsconfigPath, discovered, optsWithCtx);
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const targetDir = args.find((a) => !a.startsWith("--")) || ".";
  const clearCache = args.includes("--clear-cache");
  const listFiles = args.includes("--list-files");

  const result = runMerkleCheck(targetDir, { clearCache, listFiles });
  const s = result.stats;

  console.log(
    `[merkle-tsgo] total=${s.totalMs.toFixed(1)}ms (oxc+merkle=${s.oxcMs.toFixed(1)}ms, tsgo=${s.tsgoMs.toFixed(1)}ms)`
  );
  console.log(
    `  files=${s.totalFiles} | dirty(.ts)=${s.dirtyTsFiles.length} | stubs(.d.ts)=${s.slicedDtsStubs.length} | pruned=${s.prunedFiles.length} | fallbacks=${s.fallbackFiles}`
  );
  if (result.diagnostics.length > 0) {
    console.error("\nDiagnostics:");
    for (const d of result.diagnostics) {
      console.error(`  ${d}`);
    }
    process.exit(1);
  }
}
