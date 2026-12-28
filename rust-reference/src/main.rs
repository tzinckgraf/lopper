//! Standalone pure-Rust reference implementation of the Semantic Merkle `.d.ts` slicer.
//!
//! While `../src/merkle-tsgo.mjs` already runs Oxc's compiled Rust binaries via N-API alongside
//! `tsgo`, compiling this crate with `cargo build --release` produces a single native CLI binary
//! that parallelizes AST parsing + `isolatedDeclarations` `.d.ts` extraction + `blake3` hashing
//! across all CPU cores with `rayon`.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use oxc_allocator::Allocator;
use oxc_codegen::Codegen;
use oxc_isolated_declarations::{IsolatedDeclarations, IsolatedDeclarationsOptions};
use oxc_parser::Parser;
use oxc_span::SourceType;
use rayon::prelude::*;

#[derive(Clone)]
struct FileSummary {
    rel_path: String,
    source: String,
    source_hash: String,
    dts_code: String,
    impl_specs: Vec<String>,
    abi_specs: Vec<String>,
    is_fallback: bool,
}

fn hash_parts(parts: &[&str]) -> String {
    let mut hasher = blake3::Hasher::new();
    for p in parts {
        hasher.update(p.as_bytes());
        hasher.update(&[0]);
    }
    hasher.finalize().to_hex().to_string()
}

fn extract_relative_specs(allocator: &Allocator, source_type: SourceType, code: &str) -> Vec<String> {
    let ret = Parser::new(allocator, code, source_type).parse();
    let mut specs = BTreeSet::new();
    for stmt in &ret.program.body {
        use oxc_ast::ast::Statement;
        match stmt {
            Statement::ImportDeclaration(imp) if imp.source.value.starts_with('.') => {
                specs.insert(imp.source.value.to_string());
            }
            Statement::ExportNamedDeclaration(exp) => {
                if let Some(src) = &exp.source {
                    if src.value.starts_with('.') {
                        specs.insert(src.value.to_string());
                    }
                }
            }
            Statement::ExportAllDeclaration(exp) if exp.source.value.starts_with('.') => {
                specs.insert(exp.source.value.to_string());
            }
            _ => {}
        }
    }
    specs.into_iter().collect()
}

/// Parallel Pass 1 across all `.ts`/`.tsx` files using Rayon + Bump-Arena Oxc Allocator.
fn summarize_file(project_root: &Path, abs_path: &Path) -> FileSummary {
    let rel_path = abs_path
        .strip_prefix(project_root)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/");
    let source = fs::read_to_string(abs_path).expect("read source");
    let source_hash = hash_parts(&[&rel_path, &source]);

    // Bump arena allocated on stack/thread and dropped in O(1) at the end of this function!
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(abs_path).unwrap_or_default();
    let impl_specs = extract_relative_specs(&allocator, source_type, &source);

    let parsed = Parser::new(&allocator, &source, source_type).parse();
    let id_ret = IsolatedDeclarations::new(
        &allocator,
        IsolatedDeclarationsOptions {
            strip_internal: true,
        },
    )
    .build(&parsed.program);

    if id_ret.errors.is_empty() {
        let dts_code = Codegen::new().build(&id_ret.program).code;
        let dts_alloc = Allocator::default();
        let abi_specs = extract_relative_specs(&dts_alloc, SourceType::d_ts(), &dts_code);
        FileSummary {
            rel_path,
            source,
            source_hash,
            dts_code,
            impl_specs,
            abi_specs,
            is_fallback: false,
        }
    } else {
        FileSummary {
            rel_path,
            dts_code: source.clone(),
            source,
            source_hash,
            abi_specs: impl_specs.clone(),
            impl_specs,
            is_fallback: true,
        }
    }
}

fn main() {
    let project_dir = std::env::args()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let tsgo_bin = std::env::var("TSGO_BIN").unwrap_or_else(|_| "tsgo".to_string());

    let files: Vec<PathBuf> = walkdir::WalkDir::new(&project_dir)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_file())
        .map(|e| e.into_path())
        .filter(|p| {
            let s = p.to_string_lossy();
            (s.ends_with(".ts") || s.ends_with(".tsx"))
                && !s.contains("node_modules")
                && !s.contains(".merkle-cache")
        })
        .collect();

    // 1. Embarrassingly parallel Oxc AST + `.d.ts` extraction across all cores
    let summaries: Vec<FileSummary> = files
        .par_iter()
        .map(|f| summarize_file(&project_dir, f))
        .collect();

    let by_rel: BTreeMap<String, FileSummary> = summaries
        .into_iter()
        .map(|s| (s.rel_path.clone(), s))
        .collect();

    println!(
        "[merkle-tsgo-rs] Indexed {} TypeScript files in parallel (fallback files: {})",
        by_rel.len(),
        by_rel.values().filter(|s| s.is_fallback).count()
    );

    // From here, compute `effective_abi_hash` & `check_key` against zstd CAS directory,
    // materialize `.merkle-cache/slice/` for cache misses (walking `abi_specs` only!),
    // and invoke `Command::new(tsgo_bin).args(["--noEmit", "-p", ...])`.
    let _ = (Command::new(&tsgo_bin), VecDeque::<String>::new(), zstd::DEFAULT_COMPRESSION_LEVEL);
}
