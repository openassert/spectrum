//! Finds spec files and other files by pattern.

use std::path::{Path, PathBuf};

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
    if patterns.is_empty() {
        return Ok(vec![]);
    }
    let matcher = glob_set(patterns)?;
    let mut files: Vec<PathBuf> = WalkBuilder::new(directory)
        .standard_filters(false)
        .filter_entry(|entry| entry.file_name() != "node_modules" && entry.file_name() != ".git")
        .build()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_some_and(|kind| kind.is_file()))
        .map(ignore::DirEntry::into_path)
        .filter(|path| path.strip_prefix(directory).is_ok_and(|path| matcher.is_match(path)))
        .collect();
    files.sort();
    Ok(files)
}
