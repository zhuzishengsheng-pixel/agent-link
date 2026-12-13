#![cfg_attr(windows, windows_subsystem = "windows")]

// agent-link-ensure：幂等自愈。由 Windows 计划任务每 5 分钟调用一次，
// 只把「该在跑却没在跑」的守护补起来；进程探测与启动全部沿用 service.mjs，
// 自己只做三件事：读 status --tsv、按服务计每日上限、写 append-only 审计。
// 不新增常驻进程，不碰 client，不改 pidfile/启动方式。
use std::collections::BTreeMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

const TASK_NAME: &str = "AgentLinkEnsure";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DEFAULT_DAILY_MAX: u32 = 5;
const NO_TOUCH: [&str; 1] = ["client"];

fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

#[derive(Clone, PartialEq, Eq)]
struct Row {
    name: String,
    state: String,
    pid: Option<u32>,
}

#[derive(Default)]
struct Opts {
    dry_run: bool,
    quiet: bool,
    daily_max: Option<u32>,
    node: Option<String>,
    install_task: bool,
    uninstall_task: bool,
}

fn usage() -> &'static str {
    "agent-link-ensure [--dry-run] [--quiet] [--daily-max N] [--node PATH]\n\
     agent-link-ensure --install-task | --uninstall-task\n\
     Idempotent self-heal for Agent Link daemons: reads `service.mjs status --tsv`,\n\
     restarts only dead daemons via `service.mjs start --only`, caps attempts per\n\
     service per local day, appends audit lines. Never touches client."
}

fn parse_args() -> Opts {
    let mut o = Opts::default();
    let mut it = env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--dry-run" => o.dry_run = true,
            "--quiet" => o.quiet = true,
            "--install-task" => o.install_task = true,
            "--uninstall-task" => o.uninstall_task = true,
            "--daily-max" => {
                o.daily_max = it.next().and_then(|v| v.parse().ok());
                if o.daily_max.is_none() {
                    eprintln!("--daily-max 需要正整数");
                    std::process::exit(2);
                }
            }
            "--node" => o.node = it.next(),
            "-h" | "--help" => {
                println!("{}", usage());
                std::process::exit(0);
            }
            other => {
                eprintln!("未知参数: {other}\n\n{}", usage());
                std::process::exit(2);
            }
        }
    }
    o
}

fn exe_path() -> PathBuf {
    env::current_exe().unwrap_or_else(|_| PathBuf::from("agent-link-ensure.exe"))
}

// 二进制固定在 <repo>/bin/；从 cargo target 直接跑时也能向上找到 service.mjs。
fn repo_root(exe: &Path) -> PathBuf {
    if let Ok(v) = env::var("AGENT_LINK_REPO") {
        return PathBuf::from(v);
    }
    let mut cur = exe.parent().unwrap_or(Path::new(".")).to_path_buf();
    for _ in 0..4 {
        if cur.join("service.mjs").is_file() {
            return cur;
        }
        match cur.parent() {
            Some(p) => cur = p.to_path_buf(),
            None => break,
        }
    }
    exe.parent().and_then(|p| p.parent()).unwrap_or(Path::new(".")).to_path_buf()
}

fn home_dir() -> PathBuf {
    if let Ok(v) = env::var("AGENT_LINK_HOME") {
        if !v.trim().is_empty() {
            return PathBuf::from(v);
        }
    }
    let base = env::var("USERPROFILE").or_else(|_| env::var("HOME")).unwrap_or_default();
    PathBuf::from(base).join(".agent-link")
}

// pidfile 里 service.mjs 写的是 execPath；任务环境的 PATH 不一定有 node，用它兜底。
fn node_from_pidfile(home: &Path) -> Option<String> {
    for n in ["hub", "panel", "mail-waker"] {
        let p = home.join("run").join(format!("{n}.pid"));
        let Ok(s) = fs::read_to_string(p) else { continue };
        if let Some(i) = s.find("\"execPath\"") {
            let rest = &s[i + 10..];
            if let Some(q) = rest.find('"') {
                let tail = &rest[q + 1..];
                if let Some(e) = tail.find('"') {
                    let v = &tail[..e];
                    if !v.is_empty() {
                        return Some(v.to_string());
                    }
                }
            }
        }
    }
    None
}

fn resolve_node(opts: &Opts, home: &Path) -> String {
    if let Some(v) = &opts.node {
        return v.clone();
    }
    if let Ok(v) = env::var("AGENT_LINK_NODE") {
        if !v.trim().is_empty() {
            return v;
        }
    }
    node_from_pidfile(home).unwrap_or_else(|| "node".to_string())
}

fn parse_status_tsv(out: &str) -> Vec<Row> {
    let mut rows = Vec::new();
    for line in out.lines() {
        let mut it = line.split('\t');
        let (Some(name), Some(state)) = (it.next(), it.next()) else { continue };
        if name.is_empty() {
            continue;
        }
        rows.push(Row {
            name: name.to_string(),
            state: state.to_string(),
            pid: it.next().and_then(|p| p.trim().parse().ok()),
        });
    }
    rows
}

fn dead_services(rows: &[Row]) -> Vec<&Row> {
    rows.iter()
        .filter(|r| r.state != "running" && r.state != "disabled")
        .filter(|r| !NO_TOUCH.contains(&r.name.as_str()))
        .collect()
}

fn run_status(node: &str, repo: &Path, home: &Path) -> Result<Vec<Row>, String> {
    let out = hidden_command(node)
        .arg(repo.join("service.mjs"))
        .args(["status", "--tsv"])
        .current_dir(repo)
        .env("AGENT_LINK_HOME", home)
        .output()
        .map_err(|e| format!("无法执行 service.mjs status：{e}"))?;
    if !out.status.success() {
        return Err(format!(
            "service.mjs status 退出码 {}：{}",
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stderr).trim().chars().take(200).collect::<String>()
        ));
    }
    Ok(parse_status_tsv(&String::from_utf8_lossy(&out.stdout)))
}

fn local_date(node: &str) -> String {
    let out = hidden_command(node)
        .args(["-e", "process.stdout.write(new Date().toLocaleDateString('en-CA'))"])
        .output();
    if let Ok(o) = out {
        if o.status.success() {
            let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if s.len() == 10 && s.as_bytes()[4] == b'-' {
                return s;
            }
        }
    }
    utc_date(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0))
}

// 无外部 crate：把 epoch 秒折算成 UTC 日；仅作本地日期取不到时的稳定兜底。
fn utc_date(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn audit_line_hits(line: &str, date: &str, service: &str) -> bool {
    let d = format!("\"date\":\"{date}\"");
    let s = format!("\"service\":\"{service}\"");
    line.contains(&d)
        && line.contains(&s)
        && (line.contains("\"action\":\"ensure-start\"") || line.contains("\"action\":\"ensure-failed\""))
}

fn count_today(audit: &Path, date: &str, service: &str) -> u32 {
    let Ok(txt) = fs::read_to_string(audit) else { return 0 };
    txt.lines().filter(|l| audit_line_hits(l, date, service)).count() as u32
}

fn esc(s: &str) -> String {
    s.replace('\\', "/").replace('"', "'").chars().take(200).collect()
}

fn append_audit(audit: &Path, line: &str) {
    if let Some(dir) = audit.parent() {
        let _ = fs::create_dir_all(dir);
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(audit) {
        let _ = f.write_all(format!("{line}\n").as_bytes());
    }
}

fn now_iso() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let (y, m, d) = civil_from_days(days);
    let rem = secs % 86_400;
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn install_task(exe: &Path) -> Result<(), String> {
    let tr = format!("\"{}\" --quiet", exe.display());
    let st = hidden_command("schtasks")
        .args(["/Create", "/F", "/TN", TASK_NAME, "/SC", "MINUTE", "/MO", "5", "/TR", &tr])
        .status()
        .map_err(|e| format!("无法执行 schtasks：{e}"))?;
    if !st.success() {
        return Err(format!("schtasks 注册失败（退出码 {:?}）", st.code()));
    }
    Ok(())
}

fn uninstall_task() -> Result<(), String> {
    let st = hidden_command("schtasks")
        .args(["/Delete", "/F", "/TN", TASK_NAME])
        .status()
        .map_err(|e| format!("无法执行 schtasks：{e}"))?;
    if !st.success() {
        return Err(format!("schtasks 删除失败（退出码 {:?}）", st.code()));
    }
    Ok(())
}

fn run(opts: &Opts) -> Result<i32, String> {
    let exe = exe_path();
    if opts.install_task {
        install_task(&exe)?;
        println!("已注册计划任务 {TASK_NAME}：每 5 分钟运行一次 {exe:?}");
        return Ok(0);
    }
    if opts.uninstall_task {
        uninstall_task()?;
        println!("已删除计划任务 {TASK_NAME}");
        return Ok(0);
    }

    let repo = repo_root(&exe);
    let home = home_dir();
    let node = resolve_node(opts, &home);
    let max = opts.daily_max.unwrap_or(DEFAULT_DAILY_MAX);
    let audit = home.join("log").join("service-ensure-audit.jsonl");

    let rows = run_status(&node, &repo, &home)?;
    let dead = dead_services(&rows);
    if dead.is_empty() {
        if !opts.quiet {
            println!("ensure: {} 个服务都在跑，无事可做", rows.len());
        }
        return Ok(0);
    }

    let date = local_date(&node);
    let mut plan: BTreeMap<String, u32> = BTreeMap::new();
    let mut capped: Vec<(String, u32)> = Vec::new();
    for r in &dead {
        let n = count_today(&audit, &date, &r.name);
        if n >= max {
            capped.push((r.name.clone(), n));
        } else {
            plan.insert(r.name.clone(), n + 1);
        }
    }

    if opts.dry_run {
        for (name, _) in &capped {
            println!("would skip (cap {max}/day): {name}");
        }
        for (name, n) in &plan {
            println!("would start: {name} (attempt {n}/{max} today)");
        }
        if plan.is_empty() && capped.is_empty() {
            println!("ensure: 无可执行项");
        }
        return Ok(0);
    }

    for (name, n) in &capped {
        append_audit(
            &audit,
            &format!(
                "{{\"at\":\"{}\",\"date\":\"{}\",\"action\":\"ensure-skip-cap\",\"service\":\"{}\",\"count\":{},\"max\":{}}}",
                now_iso(),
                date,
                name,
                n,
                max
            ),
        );
        if !opts.quiet {
            println!("跳过（今日已达 {max} 次上限）：{name}");
        }
    }

    if plan.is_empty() {
        return Ok(0);
    }

    let names: Vec<String> = plan.keys().cloned().collect();
    let out = hidden_command(&node)
        .arg(repo.join("service.mjs"))
        .args(["start", "--only", &names.join(",")])
        .current_dir(&repo)
        .env("AGENT_LINK_HOME", &home)
        .output()
        .map_err(|e| format!("无法执行 service.mjs start：{e}"))?;
    let ok = out.status.success();
    let detail = if ok {
        String::new()
    } else {
        esc(String::from_utf8_lossy(&out.stderr).trim())
    };

    for (name, n) in &plan {
        append_audit(
            &audit,
            &format!(
                "{{\"at\":\"{}\",\"date\":\"{}\",\"action\":\"{}\",\"service\":\"{}\",\"count\":{},\"ok\":{}{}}}",
                now_iso(),
                date,
                if ok { "ensure-start" } else { "ensure-failed" },
                name,
                n,
                ok,
                if detail.is_empty() { String::new() } else { format!(",\"detail\":\"{detail}\"") }
            ),
        );
    }
    if !opts.quiet {
        println!(
            "{} {} 个服务：{}",
            if ok { "已拉起" } else { "拉起失败" },
            names.len(),
            names.join(",")
        );
    }
    Ok(if ok { 0 } else { 1 })
}

fn main() -> ExitCode {
    let opts = parse_args();
    match run(&opts) {
        Ok(code) => ExitCode::from(code as u8),
        Err(e) => {
            eprintln!("agent-link-ensure: {e}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tsv_with_missing_pid() {
        let rows = parse_status_tsv("hub\trunning\t100\npanel\tstopped\t\nbridge-watch\tdisabled\t\n");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].pid, Some(100));
        assert_eq!(rows[1].pid, None);
        assert_eq!(rows[2].state, "disabled");
    }

    #[test]
    fn dead_excludes_client_and_disabled() {
        let rows = vec![
            Row { name: "hub".into(), state: "stopped".into(), pid: None },
            Row { name: "client".into(), state: "stopped".into(), pid: None },
            Row { name: "wb-notify".into(), state: "disabled".into(), pid: None },
            Row { name: "panel".into(), state: "running".into(), pid: Some(1) },
        ];
        let dead = dead_services(&rows);
        assert_eq!(dead.len(), 1);
        assert_eq!(dead[0].name, "hub");
    }

    #[test]
    fn counts_only_matching_date_service_and_actions() {
        let line_ok = r#"{"at":"x","date":"2026-12-05","action":"ensure-start","service":"mail-waker","count":1}"#;
        let line_fail = r#"{"at":"x","date":"2026-12-05","action":"ensure-failed","service":"mail-waker","count":2}"#;
        let line_old = r#"{"at":"x","date":"2026-12-04","action":"ensure-start","service":"mail-waker","count":1}"#;
        let line_other = r#"{"at":"x","date":"2026-12-05","action":"ensure-skip-cap","service":"mail-waker"}"#;
        assert!(audit_line_hits(line_ok, "2026-12-05", "mail-waker"));
        assert!(audit_line_hits(line_fail, "2026-12-05", "mail-waker"));
        assert!(!audit_line_hits(line_old, "2026-12-05", "mail-waker"));
        assert!(!audit_line_hits(line_other, "2026-12-05", "mail-waker"));
        assert!(!audit_line_hits(line_ok, "2026-12-05", "wb-notify"));
    }

    #[test]
    fn utc_date_is_civil() {
        assert_eq!(utc_date(0), "1970-01-01");
        assert_eq!(utc_date(1_704_067_200), "2024-01-01");
    }
}
