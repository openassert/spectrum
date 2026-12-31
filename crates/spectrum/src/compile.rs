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
    allocator::{Allocator, CloneIn, TakeIn, Vec as ArenaVec},
    ast::{
        builder::AstBuilder,
        ast::{
            Argument, ArrowFunctionExpression, AssignmentExpression, AssignmentTarget, AwaitExpression, CallExpression,
            ExportAllDeclaration, ExportFromDeclaration, Expression, ForOfStatement, Function, ImportDeclaration,
            ImportDeclarationSpecifier, ImportExpression, Program, SimpleAssignmentTarget, Statement, StringLiteral,
            TaggedTemplateExpression, UpdateExpression, VariableDeclaration, VariableDeclarationKind,
        },
    },
    ast_visit::{Visit, VisitMut, walk, walk_mut},
    codegen::{Codegen, CodegenOptions},
    diagnostics::OxcDiagnostic,
    parser::Parser,
    semantic::{ScopeFlags, SemanticBuilder},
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

/// What leads from compiled code back to the source.
#[derive(Debug, Default, Serialize)]
pub struct Origin {
    pub map: String,
    /// What each import is called in the source, by the name that the other module gives it. Only if they differ.
    pub names: Vec<BTreeMap<String, String>>,
}

#[derive(Debug, Default, Serialize)]
pub struct Module {
    pub kind: Kind,
    /// The body of a function, which receives everything that connects the module to others. Modules yield what they
    /// import, so that the other side can wait for it or not. JSON as it is.
    pub code: String,
    /// Whether a module has an `await` outside of functions.
    pub waits: bool,
    /// Only needed for errors, so it is not part of what every process reads.
    #[serde(skip)]
    pub origin: Origin,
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
        let Ok(mut source_type) = SourceType::from_path(path) else { return Ok(Compiled::External) };
        if extension == "js" && in_module_package(path) {
            source_type = source_type.with_module(true);
        }

        let allocator = Allocator::default();
        let mut parsed = Parser::new(&allocator, &source, source_type).parse();
        if source_type.is_unambiguous() && !parsed.diagnostics.is_empty() {
            // Such as an `await` outside of functions. As in Node, that alone makes a file a module.
            let module = Parser::new(&allocator, &source, source_type.with_module(true)).parse();
            if module.diagnostics.is_empty() {
                parsed = module;
            }
        }
        let fail = |diagnostics: &[OxcDiagnostic]| {
            let problems: Vec<String> = diagnostics.iter().map(|problem| explain(relative, &source, problem)).collect();
            anyhow::anyhow!("{}", problems.join("\n\n"))
        };
        if !parsed.diagnostics.is_empty() {
            return Err(fail(&parsed.diagnostics));
        }
        let mut program = parsed.program;
        // Only the first line of a file may start with `#!`.
        program.hashbang = None;
        let common_js = matches!(extension, "cjs" | "cts") || (extension == "js" && !program.source_type.is_module());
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
            return Err(fail(&transformed.diagnostics));
        }

        // Scan after the transform, which has already dropped type-only imports.
        let mut scan = Scan::default();
        scan.visit_program(&program);
        let imports = scan
            .imports
            .into_iter()
            .filter_map(|specifier| Some((specifier.clone(), self.resolve(path, &specifier)?)))
            .collect();

        let mut names = vec![];
        if common_js {
            LaterImports(AstBuilder::from_program(&allocator, &program)).visit_program(&mut program);
        } else {
            prepare_imports(&allocator, &mut program);
            names = import_names(&program);
            ModuleRunnerTransform::new().transform(&allocator, &mut program, transformed.scoping);
            yield_imports(&allocator, &mut program);
        }
        let printed = Codegen::new()
            .with_options(CodegenOptions {
                source_map_path: Some(path.to_path_buf()),
                ..CodegenOptions::default()
            })
            .build(&program);
        let map = printed.map.map(|map| map.to_json_string()).unwrap_or_default();
        let kind = if common_js { Kind::CommonJs } else { Kind::Module };
        let module = Module { kind, code: printed.code, waits: scan.waits, origin: Origin { map, names }, imports, shared };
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

/// A problem with the place in the source, in the form that failed tests have as well.
fn explain(path: &Path, source: &str, problem: &OxcDiagnostic) -> String {
    let mut text = path.display().to_string();
    let label = problem.labels.iter().find(|label| label.primary()).or(problem.labels.first());
    let mut excerpt = String::new();
    if let Some(label) = label {
        let start = source.floor_char_boundary(label.span().start as usize);
        let (row, column) = (source[..start].matches('\n').count(), source[..start].chars().rev().take_while(|&each| each != '\n').count());
        text.push_str(&format!(":{}:{}", row + 1, column + 1));
        for (index, line) in source.lines().enumerate().skip(row.saturating_sub(1)).take(if row == 0 { 2 } else { 3 }) {
            excerpt.push_str(&format!("\n{} {:>4} | {line}", if index == row { '>' } else { ' ' }, index + 1));
            if index == row {
                excerpt.push_str(&format!("\n       | {}^", " ".repeat(column)));
            }
        }
    }
    let help = problem.help.as_ref().map(|help| format!("\n{help}")).unwrap_or_default();
    format!("{text}\n{}{help}{excerpt}", problem.message)
}

/// Whether the next `package.json` makes its `.js` files modules.
fn in_module_package(path: &Path) -> bool {
    let package = path.ancestors().skip(1).find_map(|folder| std::fs::read(folder.join("package.json")).ok());
    package
        .and_then(|content| serde_json::from_slice::<serde_json::Value>(&content).ok())
        .is_some_and(|package| package["type"] == "module")
}

/// Rewrites what `ModuleRunnerTransform` would get wrong.
fn prepare_imports<'a>(allocator: &'a Allocator, program: &mut Program<'a>) {
    // It forgets `a` in `import a, * as b`, so that becomes two imports.
    let mut index = 0;
    while index < program.body.len() {
        if let Statement::ImportDeclaration(import) = &mut program.body[index]
            && let Some([ImportDeclarationSpecifier::ImportDefaultSpecifier(_), ImportDeclarationSpecifier::ImportNamespaceSpecifier(_)]) =
                import.specifiers.as_ref().map(|specifiers| specifiers.as_slice())
        {
            let mut other = import.clone_in_with_semantic_ids(allocator);
            import.specifiers.iter_mut().for_each(|specifiers| specifiers.truncate(1));
            other.specifiers.iter_mut().for_each(|specifiers| _ = specifiers.remove(0));
            index += 1;
            program.body.insert(index, Statement::ImportDeclaration(other));
        }
        index += 1;
    }
    Tags(AstBuilder::from_program(allocator, program)).visit_program(program);
}

/// Imports become properties, so an imported tag of a template would be called as a method. `(0, tag)` prevents that.
struct Tags<'a>(AstBuilder<'a>);

impl<'a> VisitMut<'a> for Tags<'a> {
    fn visit_tagged_template_expression(&mut self, it: &mut TaggedTemplateExpression<'a>) {
        if let Expression::Identifier(tag) = &it.tag {
            let span = tag.span;
            let zero = Expression::new_numeric_literal(span, 0.0, None, &self.0);
            let tag = it.tag.take_in(&self.0);
            it.tag = Expression::new_sequence_expression(span, [zero, tag], &self.0);
        }
        walk_mut::walk_tagged_template_expression(self, it);
    }
}

/// Turns `await __vite_ssr_import__(…)` into `yield __vite_ssr_import__(…)`.
fn yield_imports<'a>(allocator: &'a Allocator, program: &mut Program<'a>) {
    let builder = AstBuilder::from_program(allocator, program);
    let declarations = program.body.iter_mut().filter_map(|statement| match statement {
        Statement::VariableDeclaration(declaration) => Some(declaration),
        _ => None,
    });
    for init in declarations.flat_map(|declaration| &mut declaration.declarations).filter_map(|each| each.init.as_mut()) {
        if let Expression::AwaitExpression(waiting) = init
            && let Expression::CallExpression(call) = &waiting.argument
            && matches!(&call.callee, Expression::Identifier(callee) if callee.name == "__vite_ssr_import__")
        {
            let argument = waiting.argument.take_in(&builder);
            *init = Expression::new_yield_expression(waiting.span, false, Some(argument), &builder);
        }
    }
}

/// `import()` in CommonJS files. `ModuleRunnerTransform` does the same in modules.
struct LaterImports<'a>(AstBuilder<'a>);

impl<'a> VisitMut<'a> for LaterImports<'a> {
    fn visit_expression(&mut self, it: &mut Expression<'a>) {
        walk_mut::walk_expression(self, it);
        if let Expression::ImportExpression(import) = it {
            let options = import.options.take().map(Argument::from);
            let arguments = std::iter::once(Argument::from(import.source.take_in(&self.0))).chain(options);
            let arguments = ArenaVec::from_iter_in(arguments, &self.0);
            let callee = Expression::new_identifier(import.span, "__vite_ssr_dynamic_import__", &self.0);
            *it = Expression::new_call_expression(import.span, callee, None, arguments, false, &self.0);
        }
    }
}

/// Errors quote the compiled code, which counts imports instead of naming them.
fn import_names(program: &Program) -> Vec<BTreeMap<String, String>> {
    let names = |import: &ImportDeclaration| {
        let specifiers = import.specifiers.iter().flatten().map(|specifier| match specifier {
            ImportDeclarationSpecifier::ImportSpecifier(it) => (it.imported.name().to_string(), it.local.name.to_string()),
            ImportDeclarationSpecifier::ImportDefaultSpecifier(it) => ("default".to_string(), it.local.name.to_string()),
            ImportDeclarationSpecifier::ImportNamespaceSpecifier(it) => ("*".to_string(), it.local.name.to_string()),
        });
        specifiers.filter(|(imported, local)| imported != local).collect()
    };
    program
        .body
        .iter()
        .filter_map(|statement| match statement {
            Statement::ImportDeclaration(import) => Some(names(import)),
            Statement::ExportAllDeclaration(_) | Statement::ExportFromDeclaration(_) => Some(BTreeMap::new()),
            _ => None,
        })
        .collect()
}

#[derive(Default)]
struct Scan {
    imports: BTreeSet<String>,
    globals: BTreeSet<String>,
    /// How many functions the current place is in.
    depth: usize,
    waits: bool,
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
    fn visit_function(&mut self, it: &Function<'a>, flags: ScopeFlags) {
        self.depth += 1;
        walk::walk_function(self, it, flags);
        self.depth -= 1;
    }

    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        self.depth += 1;
        walk::walk_arrow_function_expression(self, it);
        self.depth -= 1;
    }

    fn visit_await_expression(&mut self, it: &AwaitExpression<'a>) {
        self.waits |= self.depth == 0;
        walk::walk_await_expression(self, it);
    }

    fn visit_for_of_statement(&mut self, it: &ForOfStatement<'a>) {
        self.waits |= self.depth == 0 && it.r#await;
        walk::walk_for_of_statement(self, it);
    }

    fn visit_variable_declaration(&mut self, it: &VariableDeclaration<'a>) {
        self.waits |= self.depth == 0 && it.kind == VariableDeclarationKind::AwaitUsing;
        walk::walk_variable_declaration(self, it);
    }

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
