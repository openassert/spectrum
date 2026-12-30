//! Compiles the project's module graph once, so that no process has to transform TypeScript.
//!
//! The graph also tells hosts how each import resolves and which names the project writes to on
//! the global object. Hosts use both to give every concurrent slot its own copy of project state.

use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    path::{Path, PathBuf},
};

use anyhow::Result;
use globset::GlobSet;
use oxc::{
    allocator::Allocator,
    ast::ast::{
        Argument, AssignmentExpression, AssignmentTarget, CallExpression, ExportAllDeclaration, ExportFromDeclaration, Expression,
        ImportDeclaration, ImportExpression, SimpleAssignmentTarget, StringLiteral, UpdateExpression,
    },
    ast_visit::{Visit, walk},
    codegen::{Codegen, CodegenOptions},
    parser::Parser,
    semantic::SemanticBuilder,
    span::SourceType,
    transformer::{HelperLoaderMode, TransformOptions, Transformer},
    transformer_plugins::ModuleRunnerTransform,
};
use oxc_resolver::{ResolveOptions, Resolver, TsconfigDiscovery};
use rayon::prelude::*;
use serde::Serialize;

/// What spec files import.
pub const PACKAGE: &str = "@openassert/spectrum";

#[derive(Debug, Default, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    #[default]
    Module,
    /// Uses `require` and `module.exports`.
    CommonJs,
    Json,
}

#[derive(Debug, Default, Serialize)]
pub struct Module {
    pub kind: Kind,
    /// The body of a function, which receives everything that connects the module to others. JSON as it is.
    pub code: String,
    /// Only needed for errors, so it is not part of what every process reads.
    #[serde(skip)]
    pub map: String,
    /// Import specifier to absolute path. Anything missing here is left to Node.
    pub imports: BTreeMap<String, PathBuf>,
    pub shared: bool,
}

#[derive(Debug, Default)]
pub struct Graph {
    pub modules: BTreeMap<PathBuf, Module>,
    pub globals: BTreeSet<String>,
    pub errors: Vec<String>,
}

pub struct Compiler<'c> {
    resolver: Resolver,
    alias: &'c BTreeMap<String, String>,
    shared: GlobSet,
    root: &'c Path,
    runtime: PathBuf,
}

enum Compiled {
    Module(Module, BTreeSet<String>),
    /// Packages and other files that Node should load itself.
    External,
}

impl<'c> Compiler<'c> {
    pub fn new(root: &'c Path, runtime: &Path, alias: &'c BTreeMap<String, String>, shared: GlobSet) -> Self {
        let extensions = [".ts", ".mts", ".tsx", ".js", ".mjs", ".cjs", ".json"];
        let resolver = Resolver::new(ResolveOptions {
            tsconfig: Some(TsconfigDiscovery::Auto),
            condition_names: vec!["node".into(), "import".into(), "default".into()],
            extensions: extensions.map(String::from).to_vec(),
            extension_alias: vec![
                (".js".into(), vec![".ts".into(), ".tsx".into(), ".js".into()]),
                (".mjs".into(), vec![".mts".into(), ".mjs".into()]),
            ],
            main_fields: vec!["main".into()],
            builtin_modules: true,
            ..ResolveOptions::default()
        });
        Self {
            resolver,
            alias,
            shared,
            root,
            runtime: runtime.to_path_buf(),
        }
    }

    pub fn graph(&self, entries: &[PathBuf]) -> Graph {
        let mut graph = Graph::default();
        let mut seen: HashSet<PathBuf> = entries.iter().cloned().collect();
        let mut frontier = entries.to_vec();
        while !frontier.is_empty() {
            let compiled: Vec<_> =
                frontier.par_iter().map(|path| (path.clone(), self.compile(path))).collect();
            frontier.clear();
            for (path, result) in compiled {
                match result {
                    Ok(Compiled::Module(module, globals)) => {
                        for import in module.imports.values() {
                            if seen.insert(import.clone()) {
                                frontier.push(import.clone());
                            }
                        }
                        graph.globals.extend(globals);
                        graph.modules.insert(path, module);
                    }
                    Ok(Compiled::External) => {}
                    Err(error) => graph.errors.push(format!("{error:#}")),
                }
            }
        }
        graph
    }

    fn compile(&self, path: &Path) -> Result<Compiled> {
        if in_node_modules(path) || path.starts_with(&self.runtime) {
            return Ok(Compiled::External);
        }
        let relative = path.strip_prefix(self.root).unwrap_or(path);
        let shared = self.shared.is_match(relative);
        let source = std::fs::read_to_string(path)
            .map_err(|error| anyhow::anyhow!("Cannot read {}: {error}", path.display()))?;

        let extension = path.extension().and_then(|extension| extension.to_str()).unwrap_or_default();
        if extension == "json" {
            serde_json::from_str::<serde::de::IgnoredAny>(&source)
                .map_err(|error| anyhow::anyhow!("Invalid JSON in {}: {error}", path.display()))?;
            let module = Module { kind: Kind::Json, code: source, shared, ..Module::default() };
            return Ok(Compiled::Module(module, BTreeSet::new()));
        }
        let Ok(source_type) = SourceType::from_path(path) else { return Ok(Compiled::External) };

        let allocator = Allocator::default();
        let parsed = Parser::new(&allocator, &source, source_type).parse();
        let fail = |diagnostics: Vec<String>| {
            anyhow::anyhow!("{}\n{}", relative.display(), diagnostics.join("\n"))
        };
        if !parsed.diagnostics.is_empty() {
            return Err(fail(parsed.diagnostics.iter().map(|d| format!("{:?}", d.clone().with_source_code(source.clone()))).collect()));
        }
        let has_module_syntax = parsed.module_record.as_ref().is_some_and(|record| record.has_module_syntax);
        let common_js = matches!(extension, "cjs" | "cts") || (extension == "js" && !has_module_syntax);

        let mut program = parsed.program;
        let scoping = SemanticBuilder::new()
            .with_excess_capacity(2.0)
            .with_enum_eval(true)
            .build(&program)
            .semantic
            .into_scoping();
        let options = self.transform_options(path);
        let transformed =
            Transformer::new(&allocator, path, &options).build_with_scoping(scoping, &mut program);
        if !transformed.diagnostics.is_empty() {
            return Err(fail(transformed.diagnostics.iter().map(|d| format!("{:?}", d.clone().with_source_code(source.clone()))).collect()));
        }

        // Scan after the transform, which has already dropped type-only imports.
        let mut scan = Scan::default();
        scan.visit_program(&program);
        let imports = scan
            .imports
            .into_iter()
            .filter_map(|specifier| Some((specifier.clone(), self.resolve(path, &specifier)?)))
            .collect();

        if !common_js {
            ModuleRunnerTransform::new().transform(&allocator, &mut program, transformed.scoping);
        }
        let printed = Codegen::new()
            .with_options(CodegenOptions {
                source_map_path: Some(path.to_path_buf()),
                ..CodegenOptions::default()
            })
            .build(&program);
        let map = printed.map.map(|map| map.to_json_string()).unwrap_or_default();
        let kind = if common_js { Kind::CommonJs } else { Kind::Module };
        let module = Module { kind, code: printed.code, map, imports, shared };
        Ok(Compiled::Module(module, scan.globals))
    }

    fn transform_options(&self, path: &Path) -> TransformOptions {
        let mut options = TransformOptions::default();
        options.helper_loader.mode = HelperLoaderMode::External;
        if let Ok(Some(tsconfig)) = self.resolver.find_tsconfig(path) {
            let compiler = &tsconfig.compiler_options;
            options.typescript.only_remove_type_imports = compiler.verbatim_module_syntax.unwrap_or(false);
            options.decorator.legacy = compiler.experimental_decorators.unwrap_or(false);
            options.decorator.emit_decorator_metadata = compiler.emit_decorator_metadata.unwrap_or(false);
            if compiler.use_define_for_class_fields == Some(false) {
                options.assumptions.set_public_class_fields = true;
                options.typescript.remove_class_fields_without_initializer = true;
            }
        }
        options
    }

    /// The file behind a reporter's name: a path relative to the root, or a package.
    pub fn entry(&self, name: &str) -> Option<PathBuf> {
        let path = self.root.join(name);
        if path.is_file() {
            return dunce::canonicalize(path).ok();
        }
        Some(self.resolver.resolve(self.root, name).ok()?.into_path_buf())
    }

    fn resolve(&self, from: &Path, specifier: &str) -> Option<PathBuf> {
        let specifier = self.alias.get(specifier).map_or(specifier, String::as_str);
        match specifier.strip_prefix(PACKAGE) {
            Some("") => return Some(self.runtime.join("index.js")),
            Some("/cucumber") => return Some(self.runtime.join("cucumber.js")),
            _ => {}
        }
        if specifier.starts_with("node:") || specifier.starts_with("data:") {
            return None;
        }
        let path = self.resolver.resolve_file(from, specifier).ok()?.into_path_buf();
        // Node finds packages itself. Only a path alias into a package needs our answer.
        (!in_node_modules(&path) || !is_package_import(specifier, &path)).then_some(path)
    }
}

fn in_node_modules(path: &Path) -> bool {
    path.components().any(|component| component.as_os_str() == "node_modules")
}

fn is_package_import(specifier: &str, path: &Path) -> bool {
    if specifier.starts_with(['.', '/']) {
        return false;
    }
    let depth = if specifier.starts_with('@') { 2 } else { 1 };
    let name: Vec<&str> = specifier.split('/').take(depth).collect();
    path.to_string_lossy().replace('\\', "/").contains(&format!("node_modules/{}/", name.join("/")))
}

#[derive(Default)]
struct Scan {
    imports: BTreeSet<String>,
    globals: BTreeSet<String>,
}

impl Scan {
    fn import(&mut self, source: &StringLiteral) {
        if let Some(specifier) = source.value.as_str() {
            self.imports.insert(specifier.to_string());
        }
    }

    fn global_write(&mut self, object: &Expression, name: &str) {
        if let Expression::Identifier(identifier) = object.without_parentheses()
            && matches!(identifier.name.as_str(), "global" | "globalThis")
        {
            self.globals.insert(name.to_string());
        }
    }
}

impl<'a> Visit<'a> for Scan {
    fn visit_import_declaration(&mut self, it: &ImportDeclaration<'a>) {
        self.import(&it.source);
    }

    fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'a>) {
        self.import(&it.source);
    }

    fn visit_export_from_declaration(&mut self, it: &ExportFromDeclaration<'a>) {
        self.import(&it.source);
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        if let Expression::StringLiteral(literal) = &it.source {
            self.import(literal);
        }
        walk::walk_import_expression(self, it);
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        if let (Expression::Identifier(callee), Some(Argument::StringLiteral(source))) = (&it.callee, it.arguments.first())
            && callee.name == "require"
        {
            self.import(source);
        }
        walk::walk_call_expression(self, it);
    }

    fn visit_assignment_expression(&mut self, it: &AssignmentExpression<'a>) {
        if let AssignmentTarget::StaticMemberExpression(member) = &it.left {
            self.global_write(&member.object, &member.property.name);
        }
        walk::walk_assignment_expression(self, it);
    }

    fn visit_update_expression(&mut self, it: &UpdateExpression<'a>) {
        if let SimpleAssignmentTarget::StaticMemberExpression(member) = &it.argument {
            self.global_write(&member.object, &member.property.name);
        }
        walk::walk_update_expression(self, it);
    }
}
