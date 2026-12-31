//! Finds spec files and other files by pattern.

use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
};

use anyhow::Result;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;

use crate::config::{Config, Position};

pub fn glob_set(patterns: &[String]) -> Result<GlobSet> {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        builder.add(GlobBuilder::new(pattern).literal_separator(true).build()?);
    }
    Ok(builder.build()?)
}

/// What the command line asks for: a file, or a part of paths, and maybe lines in it.
pub struct Filter {
    /// As it was given.
    pub source: String,
    text: String,
    /// The file, if the text names one. Others may contain the same text in their path.
    file: Option<PathBuf>,
    /// As in `a.feature:12:30`. In spec files, the second number is a column.
    pub numbers: Vec<u32>,
}

impl Filter {
    pub fn parse(root: &Path, text: &str) -> Self {
        let mut path = text;
        let mut numbers = vec![];
        while let Some((rest, number)) = path.rsplit_once(':') {
            let Ok(number) = number.parse() else { break };
            numbers.insert(0, number);
            path = rest;
        }
        let file = dunce::canonicalize(root.join(path)).ok().filter(|file| file.is_file());
        Self { source: text.to_string(), text: slashes(Path::new(path)).trim_start_matches("./").to_string(), file, numbers }
    }

    pub fn fits(&self, path: &Path) -> bool {
        match &self.file {
            Some(file) => file == path,
            None => slashes(path).contains(&self.text),
        }
    }
}

fn slashes(path: &Path) -> String {
    let path = path.to_string_lossy();
    if cfg!(windows) { path.replace('\\', "/") } else { path.into_owned() }
}

/// Finds spec files, and notes the lines of those that are not wanted as a whole.
pub fn spec_files(config: &Config, filters: &[Filter], lines: &mut BTreeMap<PathBuf, Vec<Position>>) -> Result<Vec<PathBuf>> {
    let mut files = find(&config.test_dir, &config.test_match)?;
    files.retain(|path| {
        let fitting: Vec<&Filter> = filters.iter().filter(|filter| filter.fits(path)).collect();
        if !fitting.is_empty() && fitting.iter().all(|filter| !filter.numbers.is_empty()) {
            let positions = fitting.iter().map(|filter| Position { line: filter.numbers[0], column: filter.numbers.get(1).copied() });
            lines.insert(path.clone(), positions.collect());
        }
        filters.is_empty() || !fitting.is_empty()
    });
    Ok(files)
}

/// Files below a directory whose relative path matches one of the patterns, sorted.
pub fn find(directory: &Path, patterns: &[String]) -> Result<Vec<PathBuf>> {
    let mut files = in_order(directory, patterns)?;
    files.sort();
    Ok(files)
}

/// Like `find`, but what an earlier pattern matches comes first. Patterns may lead out of the directory.
pub fn in_order(directory: &Path, patterns: &[String]) -> Result<Vec<PathBuf>> {
    search(directory, patterns, None)
}

/// Like `in_order`, but a folder that a pattern matches stands for the files in it that match `inside`.
pub fn with_folders(directory: &Path, patterns: &[String], inside: &str) -> Result<Vec<PathBuf>> {
    search(directory, patterns, Some(inside))
}

fn search(directory: &Path, patterns: &[String], inside: Option<&str>) -> Result<Vec<PathBuf>> {
    let mut files: Vec<PathBuf> = vec![];
    let mut seen: HashSet<PathBuf> = HashSet::new();
    for pattern in patterns {
        let pattern = pattern.trim_start_matches("./").trim_end_matches('/');
        if let Some(inside) = inside.filter(|_| matches!(pattern, "" | ".")) {
            files.extend(find(directory, &[inside.into()])?.into_iter().filter(|path| seen.insert(path.clone())));
            continue;
        }
        // Only look where the pattern can match, since projects may have large folders elsewhere.
        let parts: Vec<&str> = pattern.split('/').collect();
        let fixed = parts[..parts.len() - 1].iter().take_while(|part| !part.contains(['*', '?', '[', '{', '\\'])).count();
        let Ok(base) = dunce::canonicalize(directory.join(parts[..fixed].join("/"))) else { continue };
        let matcher = glob_set(&[parts[fixed..].join("/")])?;
        let deep = pattern.contains("**");
        let entries = WalkBuilder::new(&base)
            .standard_filters(false)
            .max_depth((!deep).then_some(parts.len() - fixed))
            .filter_entry(|entry| entry.depth() == 0 || (entry.file_name() != "node_modules" && entry.file_name() != ".git"))
            .build()
            .filter_map(Result::ok)
            .filter(|entry| entry.path().strip_prefix(&base).is_ok_and(|path| matcher.is_match(path)));
        let mut found: Vec<PathBuf> = vec![];
        for entry in entries {
            match (entry.file_type(), inside) {
                (Some(kind), _) if kind.is_file() => found.push(entry.into_path()),
                (Some(kind), Some(inside)) if kind.is_dir() => found.append(&mut in_order(entry.path(), &[inside.into()])?),
                _ => {}
            }
        }
        found.retain(|path| seen.insert(path.clone()));
        found.sort();
        files.append(&mut found);
    }
    Ok(files)
}
