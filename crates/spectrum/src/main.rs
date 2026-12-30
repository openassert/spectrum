mod compile;
mod config;
mod cucumber;
mod discover;
mod global;
mod hosts;
mod protocol;
mod report;
mod reporters;
mod run;
mod scheduler;

use clap::Parser;

fn main() {
    let cli = config::Cli::parse();
    let code = run::run(&cli).unwrap_or_else(|error| {
        eprintln!("{}", report::printable(&format!("Error: {error:#}"), report::on_ci()));
        2
    });
    std::process::exit(code);
}
