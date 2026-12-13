use std::collections::hash_map::DefaultHasher;
use std::env;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DEFAULT_INTERVAL_MS: u64 = 60_000;

enum WatchTarget {
    None,
    File(PathBuf),
    Dir(PathBuf),
}

struct Options {
    interval_ms: u64,
    max_events: u64,
    watch: WatchTarget,
}

#[derive(Clone, PartialEq, Eq)]
struct Fingerprint {
    exists: bool,
    bytes: u64,
    mtime_ms: u128,
    files: u64,
    hash: u64,
}

fn usage() -> &'static str {
    "agent-link-timer --interval-ms <ms> [--max-ticks <n>] [--once]\n\
     agent-link-timer --watch-dir <dir> [--interval-ms <ms>] [--max-ticks <n>] [--once]\n\
     agent-link-timer --watch-file <file> [--interval-ms <ms>] [--max-ticks <n>] [--once]\n\
     Tick mode emits one JSON tick per interval. Watch mode emits a baseline state and then\n\
     only metadata changes. It never reads file contents, never calls a model, and writes no files."
}

fn parse_u64(name: &str, raw: &str) -> u64 {
    match raw.parse::<u64>() {
        Ok(value) => value,
        _ => {
            eprintln!("invalid {name}: {raw}");
            process::exit(2);
        }
    }
}

fn parse_args() -> Options {
    let mut interval_ms = DEFAULT_INTERVAL_MS;
    let mut max_events = 0;
    let mut watch = WatchTarget::None;
    let args: Vec<String> = env::args().skip(1).collect();
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--interval-ms" => {
                index += 1;
                let raw = args.get(index).unwrap_or_else(|| {
                    eprintln!("--interval-ms requires a value");
                    process::exit(2);
                });
                interval_ms = parse_u64("interval-ms", raw).max(10);
            }
            "--max-ticks" => {
                index += 1;
                let raw = args.get(index).unwrap_or_else(|| {
                    eprintln!("--max-ticks requires a value");
                    process::exit(2);
                });
                max_events = parse_u64("max-ticks", raw);
            }
            "--once" => max_events = 1,
            "--watch-file" => {
                index += 1;
                let raw = args.get(index).unwrap_or_else(|| {
                    eprintln!("--watch-file requires a path");
                    process::exit(2);
                });
                watch = WatchTarget::File(PathBuf::from(raw));
            }
            "--watch-dir" => {
                index += 1;
                let raw = args.get(index).unwrap_or_else(|| {
                    eprintln!("--watch-dir requires a path");
                    process::exit(2);
                });
                watch = WatchTarget::Dir(PathBuf::from(raw));
            }
            "--help" | "-h" => {
                println!("{}", usage());
                process::exit(0);
            }
            other => {
                eprintln!("unknown argument: {other}");
                process::exit(2);
            }
        }
        index += 1;
    }
    Options { interval_ms, max_events, watch }
}

fn epoch_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn mtime_ms(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

fn fingerprint(path: &Path, is_dir: bool) -> Fingerprint {
    if is_dir {
        let mut rows: Vec<(String, u64, u128)> = Vec::new();
        let mut bytes = 0u64;
        if let Ok(entries) = fs::read_dir(path) {
            for entry in entries.flatten() {
                let Ok(meta) = entry.metadata() else { continue };
                if !meta.is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                let len = meta.len();
                let mtime = mtime_ms(&meta);
                bytes = bytes.saturating_add(len);
                rows.push((name, len, mtime));
            }
        }
        if rows.is_empty() && !path.exists() {
            return Fingerprint { exists: false, bytes: 0, mtime_ms: 0, files: 0, hash: 0 };
        }
        rows.sort();
        let mut hasher = DefaultHasher::new();
        for (name, len, mtime) in &rows {
            name.hash(&mut hasher);
            len.hash(&mut hasher);
            mtime.hash(&mut hasher);
        }
        Fingerprint {
            exists: true,
            bytes,
            mtime_ms: 0,
            files: rows.len() as u64,
            hash: hasher.finish(),
        }
    } else {
        match fs::metadata(path) {
            Ok(meta) => Fingerprint {
                exists: true,
                bytes: meta.len(),
                mtime_ms: mtime_ms(&meta),
                files: 1,
                hash: 0,
            },
            Err(_) => Fingerprint { exists: false, bytes: 0, mtime_ms: 0, files: 0, hash: 0 },
        }
    }
}

fn json_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn emit(output: &mut impl Write, line: &str) -> bool {
    output.write_all(line.as_bytes()).is_ok() && output.flush().is_ok()
}

fn main() {
    let options = parse_args();
    let stdout = io::stdout();
    let mut output = stdout.lock();
    let mut seq: u64 = 0;

    match &options.watch {
        WatchTarget::None => loop {
            seq += 1;
            let line = format!(
                "{{\"type\":\"tick\",\"seq\":{},\"epochMs\":{},\"intervalMs\":{}}}\n",
                seq,
                epoch_ms(),
                options.interval_ms
            );
            if !emit(&mut output, &line) {
                break;
            }
            if options.max_events > 0 && seq >= options.max_events {
                break;
            }
            thread::sleep(Duration::from_millis(options.interval_ms));
        },
        WatchTarget::File(path) | WatchTarget::Dir(path) => {
            let is_dir = matches!(options.watch, WatchTarget::Dir(_));
            let mut last: Option<Fingerprint> = None;
            loop {
                let current = fingerprint(path, is_dir);
                let should_emit = match &last {
                    None => true,
                    Some(previous) => previous != &current,
                };
                if should_emit {
                    seq += 1;
                    let event = if last.is_none() { "state" } else { "change" };
                    let line = format!(
                        "{{\"type\":\"{}\",\"seq\":{},\"epochMs\":{},\"intervalMs\":{},\"path\":\"{}\",\"exists\":{},\"bytes\":{},\"mtimeMs\":{},\"files\":{},\"fingerprint\":\"{:016x}\"}}\n",
                        event,
                        seq,
                        epoch_ms(),
                        options.interval_ms,
                        json_escape(&path.to_string_lossy()),
                        current.exists,
                        current.bytes,
                        current.mtime_ms,
                        current.files,
                        current.hash
                    );
                    if !emit(&mut output, &line) {
                        break;
                    }
                    last = Some(current);
                    if options.max_events > 0 && seq >= options.max_events {
                        break;
                    }
                }
                thread::sleep(Duration::from_millis(options.interval_ms));
            }
        }
    }
}