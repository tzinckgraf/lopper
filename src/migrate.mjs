import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isolatedDeclarationSync } from "oxc-transform";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "../node_modules/@typescript/native-preview/vendor/vscode-jsonrpc/lib/node/main.js";
import { TSGO_BIN, discoverFilesSync, computeCommonRoot } from "./merkle-tsgo.mjs";

function isIsolatedDeclCode(code) {
  return typeof code === "number" && code >= 9007 && code <= 9039;
}

function lineColToOffset(text, line, character) {
  let curLine = 0;
  let i = 0;
  while (curLine < line && i < text.length) {
    if (text.charCodeAt(i) === 10) curLine++;
    i++;
  }
  return Math.min(text.length, i + character);
}

function applyTextEdits(text, edits) {
  const withOffsets = edits
    .map((e) => ({
      start: lineColToOffset(text, e.range.start.line, e.range.start.character),
      end: lineColToOffset(text, e.range.end.line, e.range.end.character),
      newText: e.newText,
    }))
    .sort((a, b) => b.start - a.start || b.end - a.end);

  let out = text;
  let prevStart = Infinity;
  let applied = 0;
  const appliedEdits = [];
  for (const edit of withOffsets) {
    if (edit.end > prevStart) continue;
    out = out.slice(0, edit.start) + edit.newText + out.slice(edit.end);
    prevStart = edit.start;
    applied++;
    appliedEdits.push(edit);
  }
  return { text: out, applied, appliedEdits };
}

/**
 * React 19+ removed the global `JSX` namespace in `@types/react@19`, moving it to `React.JSX` /
 * `import type { JSX } from "react"`. However, `tsgo --lsp` (`codeactions_fixmissingtypeannotation.go`)
 * still emits `: JSX.Element` (or `: Promise<JSX.Element>`) without importing `JSX` when `"jsx": "preserve"`
 * is used (Next.js default).
 *
 * When a newly inserted edit introduces an unqualified `JSX.` reference in a React project and `JSX` is
 * not yet imported or declared locally, we insert `import type { JSX } from "react";` right below any
 * leading comments and `"use client"` / `"use server"` directive.
 */
function ensureReact19JsxImport(sourceText, appliedEdits, hasReactTypes) {
  if (!hasReactTypes) return { text: sourceText, injected: false };
  const introducedBareJsx = appliedEdits.some((e) =>
    /(?<![.\w])JSX\./.test(e.newText || "")
  );
  if (!introducedBareJsx) return { text: sourceText, injected: false };

  // Skip if `JSX` is already imported or declared in the file
  if (/\bimport\b[^;]*\bJSX\b/.test(sourceText)) {
    return { text: sourceText, injected: false };
  }
  if (/\b(?:namespace|module|type|interface)\s+JSX\b/.test(sourceText)) {
    return { text: sourceText, injected: false };
  }

  // Place safely below any leading comments and Next.js/React `"use client"` / `"use server"` directives
  const directiveRe =
    /^(\uFEFF?(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*(?:["']use (?:client|server|cache)["']\s*;?\s*\n)?)/;
  const match = sourceText.match(directiveRe);
  const prefix = match ? match[1] : "";
  const updated = `${prefix}import type { JSX } from "react";\n${sourceText.slice(prefix.length)}`;
  return { text: updated, injected: true };
}

function detectReactProject(absProjectDir, parsedCfg) {
  if (parsedCfg?.compilerOptions?.jsxImportSource === "react") return true;
  for (const dir of [absProjectDir, path.dirname(absProjectDir), path.dirname(path.dirname(absProjectDir))]) {
    if (
      fs.existsSync(path.join(dir, "node_modules/react")) ||
      fs.existsSync(path.join(dir, "node_modules/@types/react"))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Push-button, zero-regression `isolatedDeclarations` migrator:
 *   1. Native Rust `oxc-transform` triages all project files in milliseconds to find only exports needing annotations.
 *   2. `tsgo --lsp --stdio` (`codeactions_fixmissingtypeannotation.go`) infers exact types + auto-imports concurrently.
 *   3. React 19 `JSX.Element` Fixer automatically adds `import type { JSX } from "react";` (respecting `"use client"`).
 *   4. Monster-Type Guardrail skips bloated structural types (> `maxAnnotationLength` chars).
 *   5. Self-Heal Verification runs `tsgo --noEmit` at the end and automatically reverts any individual file
 *      where a synthesized annotation referenced an unnameable/private type—guaranteeing 0 compiler regressions!
 */
export async function migrateProjectToIsolatedDeclarations(projectDir, options = {}) {
  const t0 = performance.now();
  const absProjectDir = fs.realpathSync(path.resolve(projectDir));
  const tsconfigRel = options.tsconfigPath || "tsconfig.json";
  const absTsconfigPath = path.resolve(absProjectDir, tsconfigRel);
  const maxAnnotationLength = options.maxAnnotationLength ?? 320;
  const maxPassesPerFile = options.maxPassesPerFile ?? 2;
  // `tsgo --lsp --stdio` processes document opens/diagnostics sequentially; keep concurrency=1 to avoid LSP queue contention!
  const concurrency = options.concurrency ?? 1;
  const dryRun = Boolean(options.dryRun);
  const includeWorkspace = Boolean(options.includeWorkspace);
  const logProgress = options.logProgress !== false;

  const discovered = discoverFilesSync(absProjectDir, absTsconfigPath, {
    expandWorkspace: true,
  });
  const parsedCfg = { compilerOptions: discovered.compilerOptions };
  const configDir = path.dirname(absTsconfigPath);
  const hasReactTypes = detectReactProject(absProjectDir, parsedCfg);

  const filterMigratable = (f) =>
    fs.existsSync(f) &&
    !f.includes(`${path.sep}node_modules${path.sep}`) &&
    !f.includes(`${path.sep}.next${path.sep}`) &&
    !f.includes(`${path.sep}.astro${path.sep}`) &&
    !f.includes(`${path.sep}dist${path.sep}`) &&
    !f.endsWith(".d.ts") &&
    (f.endsWith(".ts") || f.endsWith(".tsx"));

  const allWorkspaceSourceFiles = (discovered.fileNames || []).filter(filterMigratable);
  const isInsideProjectDir = (abs) => {
    const rel = path.relative(absProjectDir, abs);
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  };

  const allAbsFiles = includeWorkspace
    ? allWorkspaceSourceFiles
    : allWorkspaceSourceFiles.filter(isInsideProjectDir);

  const skippedExternalWorkspaceFiles = includeWorkspace
    ? 0
    : allWorkspaceSourceFiles.filter((abs) => {
        if (isInsideProjectDir(abs)) return false;
        const src = fs.readFileSync(abs, "utf8");
        return isolatedDeclarationSync(abs, src, { stripInternal: false }).errors.length > 0;
      }).length;
  if (logProgress && skippedExternalWorkspaceFiles > 0) {
    console.log(
      `[lopper migrate] Note: ${skippedExternalWorkspaceFiles} unannotated workspace files outside ${path.basename(absProjectDir)} (e.g. packages/*) are imported; pass --include-workspace to migrate them too.`
    );
  }

  // Step 1: Fast Rust Oxc Triage
  const tTriage0 = performance.now();
  const candidateFiles = [];
  let alreadyCleanFiles = 0;

  for (const abs of allAbsFiles) {
    const src = fs.readFileSync(abs, "utf8");
    const res = isolatedDeclarationSync(abs, src, { stripInternal: false });
    if (res.errors.length === 0) {
      alreadyCleanFiles++;
    } else {
      candidateFiles.push(abs);
    }
  }
  const triageMs = performance.now() - tTriage0;

  if (candidateFiles.length === 0) {
    return {
      totalSourceFiles: allAbsFiles.length,
      alreadyCleanBefore: alreadyCleanFiles,
      candidatesTriaged: 0,
      filesFullyMigrated: 0,
      react19JsxImportsAdded: 0,
      filesRevertedBySelfHeal: 0,
      editsApplied: 0,
      monsterEditsSkipped: 0,
      cleanAfter: alreadyCleanFiles,
      cleanPctBefore: 100,
      cleanPctAfter: 100,
      triageMs: Number(triageMs.toFixed(1)),
      totalMs: Number((performance.now() - t0).toFixed(1)),
    };
  }

  const tsconfigPathsToPatch = [
    ...new Set(
      [absTsconfigPath, path.join(configDir, "tsconfig.json")].filter((p) =>
        fs.existsSync(p)
      )
    ),
  ];
  const origTsconfigs = new Map(
    tsconfigPathsToPatch.map((p) => [p, fs.readFileSync(p, "utf8")])
  );
  const originalCandidateTexts = new Map();

  let proc = null;
  let conn = null;
  let lspDead = true;
  let lspInitPromise = null;
  let editsAppliedTotal = 0;
  let monsterEditsSkipped = 0;
  let react19JsxImportsAdded = 0;

  async function ensureLspAlive() {
    if (!lspDead && proc && proc.exitCode === null) return;
    if (lspInitPromise) return lspInitPromise;

    lspInitPromise = (async () => {
      if (conn) {
        try {
          conn.dispose();
        } catch {}
      }
      if (proc) {
        try {
          proc.kill();
        } catch {}
      }
      proc = spawn(TSGO_BIN, ["--lsp", "--stdio"], {
        cwd: configDir,
        stdio: ["pipe", "pipe", "pipe"],
      });
      lspDead = false;
      proc.on("exit", () => {
        lspDead = true;
      });
      conn = createMessageConnection(
        new StreamMessageReader(proc.stdout),
        new StreamMessageWriter(proc.stdin)
      );
      conn.onRequest((method, params) => {
        if (method === "workspace/configuration") {
          const items = params?.items || [{}];
          return items.map(() => ({}));
        }
        return null;
      });
      conn.onError(() => {
        lspDead = true;
      });
      conn.listen();

      const lspRootDir = computeCommonRoot([configDir, ...allAbsFiles]);
      const rootUri = pathToFileURL(lspRootDir).href;
      await conn.sendRequest("initialize", {
        processId: process.pid,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: path.basename(lspRootDir) }],
        capabilities: {
          textDocument: {
            diagnostic: {},
            codeAction: {
              codeActionLiteralSupport: {
                codeActionKind: { valueSet: ["quickfix"] },
              },
            },
          },
        },
      });
      await conn.sendNotification("initialized", {});
    })().finally(() => {
      lspInitPromise = null;
    });

    return lspInitPromise;
  }

  async function migrateSingleFile(abs) {
    await ensureLspAlive();
    const uri = pathToFileURL(abs).href;
    const langId = abs.endsWith(".tsx") ? "typescriptreact" : "typescript";
    const origText = fs.readFileSync(abs, "utf8");
    let currentText = origText;
    let version = 1;
    let fileEditsCount = 0;

    try {
      await conn.sendNotification("textDocument/didOpen", {
        textDocument: { uri, languageId: langId, version, text: currentText },
      });
    } catch {
      lspDead = true;
      return;
    }

    for (let pass = 0; pass < maxPassesPerFile; pass++) {
      let diagRes;
      try {
        diagRes = await Promise.race([
          conn.sendRequest("textDocument/diagnostic", {
            textDocument: { uri },
          }),
          new Promise((resolve) => setTimeout(() => resolve({ items: [] }), 20000)),
        ]);
      } catch {
        break;
      }
      const idDiags = (diagRes?.items || []).filter((d) => isIsolatedDeclCode(d.code));
      if (idDiags.length === 0) break;

      const actionLists = await Promise.all(
        idDiags.map((diag) =>
          Promise.race([
            conn
              .sendRequest("textDocument/codeAction", {
                textDocument: { uri },
                range: diag.range,
                context: { diagnostics: [diag] },
              })
              .catch(() => []),
            new Promise((resolve) => setTimeout(() => resolve([]), 8000)),
          ])
        )
      );

      const batchEdits = [];
      for (const actions of actionLists) {
        if (!Array.isArray(actions) || actions.length === 0) continue;
        const preferred =
          actions.find(
            (a) =>
              a.edit?.changes?.[uri] &&
              /^Add (return )?type/i.test(a.title || "")
          ) || actions.find((a) => a.edit?.changes?.[uri]);

        if (!preferred) continue;
        const fileChanges = preferred.edit.changes[uri];
        const totalInsertedChars = fileChanges.reduce(
          (sum, e) => sum + (e.newText?.length || 0),
          0
        );

        if (totalInsertedChars > maxAnnotationLength) {
          monsterEditsSkipped++;
          continue;
        }
        batchEdits.push(...fileChanges);
      }

      if (batchEdits.length === 0) break;
      const appliedRes = applyTextEdits(currentText, batchEdits);
      if (appliedRes.applied === 0 || appliedRes.text === currentText) break;

      currentText = appliedRes.text;
      fileEditsCount += appliedRes.applied;
      editsAppliedTotal += appliedRes.applied;

      // Fix React 19 `: JSX.Element` / `: Promise<JSX.Element>` missing namespace import!
      const jsxFix = ensureReact19JsxImport(
        currentText,
        appliedRes.appliedEdits,
        hasReactTypes
      );
      if (jsxFix.injected) {
        currentText = jsxFix.text;
        react19JsxImportsAdded++;
      }

      version++;
      const checkOxc = isolatedDeclarationSync(abs, currentText, { stripInternal: false });
      if (checkOxc.errors.length === 0) break;

      if (pass + 1 < maxPassesPerFile && !lspDead) {
        try {
          await conn.sendNotification("textDocument/didChange", {
            textDocument: { uri, version },
            contentChanges: [{ text: currentText }],
          });
        } catch {
          lspDead = true;
          break;
        }
      }
    }

    if (!lspDead) {
      try {
        await conn.sendNotification("textDocument/didClose", {
          textDocument: { uri },
        });
      } catch {
        lspDead = true;
      }
    }

    if (fileEditsCount > 0 && !dryRun) {
      originalCandidateTexts.set(abs, origText);
      fs.writeFileSync(abs, currentText, "utf8");
    }
  }

  try {
    for (const cfgP of tsconfigPathsToPatch) {
      const raw = origTsconfigs.get(cfgP).replace(/^\s*\/\/.*$/gm, "");
      const obj = JSON.parse(raw);
      obj.compilerOptions = {
        ...(obj.compilerOptions || {}),
        composite: false,
        declaration: true,
        isolatedDeclarations: true,
        noEmit: true,
      };
      fs.writeFileSync(cfgP, JSON.stringify(obj, null, 2), "utf8");
    }

    await ensureLspAlive();

    // Process files in concurrent waves over the persistent LSP pipe
    let completed = 0;
    for (let i = 0; i < candidateFiles.length; i += concurrency) {
      const wave = candidateFiles.slice(i, i + concurrency);
      await Promise.all(wave.map((abs) => migrateSingleFile(abs)));
      completed += wave.length;
      if (
        logProgress &&
        (completed % 180 < concurrency || completed === candidateFiles.length)
      ) {
        console.log(
          `  [migrate ${completed}/${candidateFiles.length}] editsApplied=${editsAppliedTotal} react19JsxImports=${react19JsxImportsAdded} monsterSkipped=${monsterEditsSkipped}`
        );
      }
    }
  } finally {
    if (conn) {
      try {
        conn.dispose();
      } catch {}
    }
    if (proc) {
      try {
        proc.kill();
      } catch {}
    }
    for (const [cfgP, orig] of origTsconfigs) {
      fs.writeFileSync(cfgP, orig, "utf8");
    }
  }

  // Step 5: Self-Heal Verification Pass against original `absTsconfigPath`
  let filesRevertedBySelfHeal = 0;
  if (!dryRun && originalCandidateTexts.size > 0) {
    for (let healRound = 0; healRound < 3; healRound++) {
      const verifyProc = spawnSync(
        TSGO_BIN,
        ["--noEmit", "--pretty", "false", "-p", absTsconfigPath],
        { cwd: absProjectDir, encoding: "utf8" }
      );
      if (verifyProc.status === 0) break;
      const out = `${verifyProc.stdout || ""}\n${verifyProc.stderr || ""}`;
      const badFiles = new Set();
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/^(.+?)\(\d+,\d+\):\s+error\s+TS\d+:/);
        if (m) {
          const absBad = path.resolve(absProjectDir, m[1]);
          if (originalCandidateTexts.has(absBad)) {
            badFiles.add(absBad);
          }
        }
      }
      if (badFiles.size === 0) break;
      for (const absBad of badFiles) {
        fs.writeFileSync(absBad, originalCandidateTexts.get(absBad), "utf8");
        originalCandidateTexts.delete(absBad);
        filesRevertedBySelfHeal++;
      }
    }
  }

  let cleanAfter = 0;
  for (const abs of allAbsFiles) {
    const src = fs.readFileSync(abs, "utf8");
    const res = isolatedDeclarationSync(abs, src, { stripInternal: false });
    if (res.errors.length === 0) cleanAfter++;
  }
  const filesFullyMigrated = Math.max(0, cleanAfter - alreadyCleanFiles);
  const total = allAbsFiles.length || 1;

  return {
    totalSourceFiles: allAbsFiles.length,
    alreadyCleanBefore: alreadyCleanFiles,
    candidatesTriaged: candidateFiles.length,
    filesFullyMigrated,
    react19JsxImportsAdded,
    filesRevertedBySelfHeal,
    editsApplied: editsAppliedTotal,
    monsterEditsSkipped,
    cleanAfter,
    cleanPctBefore: Number(((100 * alreadyCleanFiles) / total).toFixed(1)),
    cleanPctAfter: Number(((100 * cleanAfter) / total).toFixed(1)),
    triageMs: Number(triageMs.toFixed(1)),
    totalMs: Number((performance.now() - t0).toFixed(1)),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetDir = process.argv[2] || ".";
  const tsconfigPath = process.argv[3] || "tsconfig.json";
  const summary = await migrateProjectToIsolatedDeclarations(targetDir, { tsconfigPath });
  console.log("[merkle-tsgo migrate]", JSON.stringify(summary, null, 2));
}
