//! Finds spec files and other files by pattern.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use anyhow::Result;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;

use crate::config::Config;

pub fn glob_set(patterns: &[String]) -> Result<GlobSet> {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        builder.add(GlobBuilder::new(pattern).literal_separator(true).build()?);
    }
    Ok(builder.build()?)
}

pub fn spec_files(config: &Config, filters: &[String]) -> Result<Vec<PathBuf>> {
    let mut files = find(&config.test_dir, &config.test_match)?;
    files.retain(|path| {
        let path = path.to_string_lossy();
        filters.is_empty() || filters.iter().any(|filter| path.contains(filter.as_str()))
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
    let mut files: Vec<PathBuf> = vec![];
    let mut seen: HashSet<PathBuf> = HashSet::new();
    for pattern in patterns {
        // Only look where the pattern can match, since projects may have large folders elsewhere.
        let parts: Vec<&str> = pattern.trim_start_matches("./").split('/').collect();
        let fixed = parts[..parts.len() - 1].iter().take_while(|part| !part.contains(['*', '?', '[', '{', '\\'])).count();
        let Ok(base) = dunce::canonicalize(directory.join(parts[..fixed].join("/"))) else { continue };
        let matcher = glob_set(&[parts[fixed..].join("/")])?;
        let mut found: Vec<PathBuf> = WalkBuilder::new(&base)
            .standard_filters(false)
            .filter_entry(|entry| entry.depth() == 0 || (entry.file_name() != "node_modules" && entry.file_name() != ".git"))
            .build()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_some_and(|kind| kind.is_file()))
            .map(ignore::DirEntry::into_path)
            .filter(|path| path.strip_prefix(&base).is_ok_and(|path| matcher.is_match(path)))
            .collect();
        found.retain(|path| seen.insert(path.clone()));
        found.sort();
        files.append(&mut found);
    }
    Ok(files)
}
