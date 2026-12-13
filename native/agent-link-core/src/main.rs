// agent-link 核心。
//
// 存在的理由：mailbox / usage / 状态这些「谁干了什么、花了多少、还活着吗」
// 散在一堆 .mjs 里，还要借 python 读 SQLite。目标是一个 exe 带走这些，
// 不依赖 node、不依赖 python，跨机器只发一个文件。
//
// ⚠ 写者唯一性（2026-12-12 定，别推翻）
//
// 邮箱的**唯一生产写者**是 JS：`link.mjs mail` 发信，`delivery/mailbox.mjs` 落盘、
// 推进游标。Rust 的 `mailbox send` / `mailbox wait` 只是**对照实验面**，默认
// fail-closed：没带 `--experimental` 就在碰邮箱之前 exit 2。原因不是「还没实现完」，
// 而是两边有三处硬冲突，并行跑就是双写：
//   1) 锁路径不同：JS 用 `<home>/run/locks/mailbox-<base>.lock`，Rust 用
//      `<home>/mailbox/<base>.lock` —— 两边各锁各的，等于没锁；
//   2) 锁算法不同：JS 是 O_EXCL 建锁文件 + pid/host/stale 判定（可破死锁），
//      Rust 是 fs2 flock 常驻锁文件 —— 即使路径撞上也互不识别；
//   3) 语义不全：msgId 幂等只在单文件范围内查、会话校验/游标推进没有契约测试。
// 真要接管，必须**单写者切换**（先停掉 JS 写，再改这里的默认值）+ 契约测试，
// 不能两边并行，也不要把 Rust 悄悄升成第二写者。
//
// 可以放心用的：
//   - `usage collect`：与 usage/collect.mjs 同源，输出逐字段可比；
//   - `mailbox list` / `mailbox read`：只读诊断，不改任何文件。
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn home_dir() -> PathBuf {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn agent_link_home() -> PathBuf {
    match env::var_os("AGENT_LINK_HOME") {
        Some(p) => PathBuf::from(p),
        None => home_dir().join(".agent-link"),
    }
}

fn db_path() -> PathBuf {
    match env::var_os("WB_DB") {
        Some(p) => PathBuf::from(p),
        None => home_dir().join(".workbuddy").join("workbuddy.db"),
    }
}

/// 模型名归一：去掉空格/连字符/下划线并转小写。
/// 显示名（"DeepSeek-V4.1-Flash"）和库里的 id（"deepseek-v4.1-flash"）必须能对上。
fn norm_model(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '_')
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// credit_json 求和。值可能是数字或字符串，坏 JSON 一律当 0。
fn credit_of(raw: Option<&str>) -> f64 {
    let text = match raw {
        Some(t) if !t.is_empty() => t,
        _ => return 0.0,
    };
    let v: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return 0.0,
    };
    let mut sum = 0.0;
    if let Some(obj) = v.as_object() {
        for item in obj.values() {
            if let Some(n) = item.as_f64() {
                sum += n;
            } else if let Some(s) = item.as_str() {
                if let Ok(n) = s.parse::<f64>() {
                    sum += n;
                }
            }
        }
    }
    (sum * 100.0).round() / 100.0
}

struct SessionRow {
    id: String,
    title: Option<String>,
    status: Option<String>,
    model: Option<String>,
    last_activity_at: Option<i64>,
    deleted: bool,
    unread: i64,
}

fn collect(db: &Path) -> Result<Value, String> {
    if !db.exists() {
        return Err(format!("找不到宿主数据库：{}", db.display()));
    }
    // 只读打开：绝不写宿主的库。
    let conn = Connection::open_with_flags(
        db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
    )
    .map_err(|e| format!("打开数据库失败：{e}"))?;

    // 1) credit：按 session 汇总
    let mut credit_by: BTreeMap<String, f64> = BTreeMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT session_id, credit_json FROM session_usage")
            .map_err(|e| format!("读 session_usage 失败：{e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                ))
            })
            .map_err(|e| format!("查询 session_usage 失败：{e}"))?;
        for row in rows {
            if let Ok((sid, cj)) = row {
                credit_by.insert(sid, credit_of(cj.as_deref()));
            }
        }
    }

    // 2) 模型切换：谁被换出、被换成谁
    let mut out_cnt: BTreeMap<String, i64> = BTreeMap::new();
    let mut in_cnt: BTreeMap<String, i64> = BTreeMap::new();
    let mut switch_total = 0i64;
    {
        let mut stmt = conn
            .prepare("SELECT from_model_name, to_model_name FROM session_model_switch_events")
            .map_err(|e| format!("读 session_model_switch_events 失败：{e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                ))
            })
            .map_err(|e| format!("查询切换表失败：{e}"))?;
        for row in rows {
            if let Ok((from, to)) = row {
                switch_total += 1;
                if let Some(f) = from {
                    *out_cnt.entry(norm_model(&f)).or_insert(0) += 1;
                }
                if let Some(t) = to {
                    *in_cnt.entry(norm_model(&t)).or_insert(0) += 1;
                }
            }
        }
    }

    // 3) 会话本体
    let mut sessions: Vec<SessionRow> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, title, status, model, last_activity_at, deleted_at, unread FROM sessions",
            )
            .map_err(|e| format!("读 sessions 失败：{e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(SessionRow {
                    id: r.get::<_, String>(0)?,
                    title: r.get::<_, Option<String>>(1)?,
                    status: r.get::<_, Option<String>>(2)?,
                    model: r.get::<_, Option<String>>(3)?,
                    last_activity_at: r.get::<_, Option<i64>>(4).ok().flatten(),
                    deleted: r.get::<_, Option<i64>>(5).ok().flatten().is_some(),
                    unread: r.get::<_, Option<i64>>(6).ok().flatten().unwrap_or(0),
                })
            })
            .map_err(|e| format!("查询 sessions 失败：{e}"))?;
        for row in rows {
            if let Ok(s) = row {
                sessions.push(s);
            }
        }
    }

    // 4) 聚合
    let total_sessions = sessions.len();
    let active = sessions.iter().filter(|s| !s.deleted).count();
    let mut total_credit = 0.0f64;
    let mut by_model: BTreeMap<String, (String, i64, i64, f64)> = BTreeMap::new();

    let mut session_values: Vec<Value> = Vec::with_capacity(sessions.len());
    for s in &sessions {
        let credit = *credit_by.get(&s.id).unwrap_or(&0.0);
        total_credit += credit;
        let key = norm_model(s.model.as_deref().unwrap_or(""));
        let key = if key.is_empty() { "(none)".to_string() } else { key };
        let entry = by_model
            .entry(key.clone())
            .or_insert((s.model.clone().unwrap_or_else(|| "(未记录)".into()), 0, 0, 0.0));
        entry.1 += 1;
        if !s.deleted {
            entry.2 += 1;
        }
        entry.3 += credit;

        session_values.push(json!({
            "sessionId": s.id,
            "title": s.title,
            "status": s.status,
            "model": s.model,
            "credit": (credit * 100.0).round() / 100.0,
            "unread": s.unread,
            "lastActivityAt": s.last_activity_at,
            "deleted": s.deleted,
            "switchedOut": out_cnt.get(&key).copied().unwrap_or(0),
            "switchedIn": in_cnt.get(&key).copied().unwrap_or(0),
        }));
    }

    // 按最后活动时间倒序，null 排最后（与 mjs 版一致）
    session_values.sort_by(|a, b| {
        let ka = a.get("lastActivityAt").and_then(|v| v.as_i64()).unwrap_or(0);
        let kb = b.get("lastActivityAt").and_then(|v| v.as_i64()).unwrap_or(0);
        kb.cmp(&ka)
    });

    let mut model_values: Vec<Value> = Vec::with_capacity(by_model.len());
    for (key, (display, total, act, credit)) in &by_model {
        model_values.push(json!({
            "model": display,
            "sessions": total,
            "active": act,
            "credit": (credit * 100.0).round() / 100.0,
            "switchedOut": out_cnt.get(key).copied().unwrap_or(0),
            "switchedIn": in_cnt.get(key).copied().unwrap_or(0),
        }));
    }
    // credit 降序
    model_values.sort_by(|a, b| {
        let ca = a.get("credit").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let cb = b.get("credit").and_then(|v| v.as_f64()).unwrap_or(0.0);
        cb.partial_cmp(&ca).unwrap_or(std::cmp::Ordering::Equal)
    });

    let now = sys_time_iso();
    Ok(json!({
        "collectedAt": now,
        "source": db.display().to_string(),
        "host": "workbuddy",
        "totals": {
            "sessions": total_sessions,
            "active": active,
            "credit": (total_credit * 100.0).round() / 100.0,
            "switches": switch_total,
        },
        "byModel": model_values,
        "sessions": session_values,
        "errors": [],
    }))
}

/// 不引 chrono：用系统时间手算 ISO8601（UTC）。够用且不增体积。
fn sys_time_iso() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // 1970-01-01 起的天数 → 年月日
    let days = secs / 86400;
    let rem = secs % 86400;
    let (h, mi, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let mut year = 1970i64;
    let mut d = days as i64;
    loop {
        let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
        let len = if leap { 366 } else { 365 };
        if d >= len {
            d -= len;
            year += 1;
        } else {
            break;
        }
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let months = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut m = 0usize;
    while m < 12 && d >= months[m] as i64 {
        d -= months[m] as i64;
        m += 1;
    }
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.000Z",
        year,
        m + 1,
        d + 1,
        h,
        mi,
        s
    )
}

/// 信箱目录：一个收件人一个 jsonl，另有 `name~sessionId.jsonl` 的会话细分文件。
fn mailbox_dir() -> PathBuf {
    agent_link_home().join("mailbox")
}

#[derive(Clone)]
struct Msg {
    seq: Option<i64>,
    msg_id: Option<String>,
    from: Option<String>,
    to: Option<String>,
    text: String,
    at: Option<String>,
    scope: Option<String>,
    legacy_seq: bool,
}

/// 逐行解析。坏行跳过而不是整文件失败——日志里已经有坏帧的先例（badFrames）。
/// 老消息没有 seq 时用**行号**兜底，与 mailbox.mjs 的 legacySeq(lineNo) 一致；
/// 否则 `since` 游标无法覆盖历史，会一直把老消息当新消息返回。
fn parse_mailbox(path: &Path) -> Vec<Msg> {
    let text = match fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return Vec::new(),
    };
    let mut out = Vec::new();
    let mut line_no: i64 = 0;
    for line in text.lines() {
        line_no += 1;
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let v: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let s = |k: &str| v.get(k).and_then(|x| x.as_str()).map(|x| x.to_string());
        let raw_seq = v.get("seq").and_then(|x| x.as_i64());
        let legacy = !matches!(raw_seq, Some(n) if n > 0);
        out.push(Msg {
            seq: Some(match raw_seq {
                Some(n) if n > 0 => n,
                _ => line_no,
            }),
            msg_id: s("msgId"),
            from: s("from"),
            to: s("to"),
            text: s("text").unwrap_or_default(),
            at: s("at"),
            scope: s("scope"),
            legacy_seq: legacy,
        });
    }
    out
}

struct BoxSummary {
    name: String,
    count: usize,
    files: usize,
    last_at: Option<String>,
    last_from: Option<String>,
    last_text: String,
    /// 每个会话文件的条数，键为 `~` 后的会话标签（实例级主文件记为 `(实例级)`）。
    /// 合计 count 仍保留（对外口径不变），但这里能看出信落在哪个会话，
    /// 避免「总数 8 条」看不出其中 4 条属于另一个会话这种误读。
    by_session: BTreeMap<String, usize>,
}

/// 主文件与 `~<sessionId>` 细分文件按收件人合并，与 status.mjs 的口径一致。
fn collect_mailbox() -> Vec<BoxSummary> {
    let dir = mailbox_dir();
    let entries = match fs::read_dir(&dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };
    let mut merged: BTreeMap<String, BoxSummary> = BTreeMap::new();
    for ent in entries.flatten() {
        let p = ent.path();
        if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let fname = match p.file_name().and_then(|f| f.to_str()) {
            Some(f) => f,
            None => continue,
        };
        let base = fname.split('~').next().unwrap_or(fname).trim_end_matches(".jsonl").to_string();
        // 会话标签：`name~<tag>.jsonl` 取 tag；主文件记为 (实例级)
        let tag = match fname.split_once('~') {
            Some((_, rest)) => rest.trim_end_matches(".jsonl").to_string(),
            None => "(实例级)".to_string(),
        };
        let msgs = parse_mailbox(&p);
        if msgs.is_empty() {
            continue;
        }
        let last = msgs.last().cloned();
        let e = merged.entry(base.clone()).or_insert(BoxSummary {
            name: base,
            count: 0,
            files: 0,
            last_at: None,
            last_from: None,
            last_text: String::new(),
            by_session: BTreeMap::new(),
        });
        e.count += msgs.len();
        e.files += 1;
        *e.by_session.entry(tag).or_insert(0) += msgs.len();
        if let Some(l) = last {
            let newer = match (&e.last_at, &l.at) {
                (None, _) => true,
                (Some(cur), Some(n)) => n > cur,
                _ => false,
            };
            if newer {
                e.last_at = l.at.clone();
                e.last_from = l.from.clone();
                e.last_text = l.text.chars().take(40).collect();
            }
        }
    }
    let mut list: Vec<BoxSummary> = merged.into_values().collect();
    list.sort_by(|a, b| b.count.cmp(&a.count));
    list
}

fn mailbox_as_json(list: &[BoxSummary]) -> Value {
    let boxes: Vec<Value> = list
        .iter()
        .map(|b| {
            json!({
                "box": b.name,
                "count": b.count,
                "files": b.files,
                "lastAt": b.last_at,
                "lastFrom": b.last_from,
                "lastText": b.last_text,
                "bySession": b.by_session,
            })
        })
        .collect();
    json!({
        "collectedAt": sys_time_iso(),
        "mailboxDir": mailbox_dir().display().to_string(),
        "total": list.iter().map(|b| b.count).sum::<usize>(),
        "boxes": boxes,
    })
}

/// 取某个收件人的消息。`since` 按 seq 游标（不含该 seq），`limit` 取末尾 N 条。
/// 主文件与 `name~sessionId.jsonl` 按 at 排序合并，与 list 的口径一致。
/// 某个收件人某个会话的信箱文件路径。
fn session_file_for(name: &str, session_id: &str) -> PathBuf {
    mailbox_dir().join(format!("{}~{}.jsonl", name, session_tag(session_id)))
}

/// 读信。
///
/// **`session` 一旦给了，就只读那一个文件，绝不跨文件合并。**
/// 理由：主信箱与各会话信箱的 seq 是各自独立的编号空间（实测
/// `win-main.jsonl` 是 15..107，`win-main~3bf3241a….jsonl` 是 1..38）。
/// 合并后按同一个 seq 过滤，游标必然失效——之前 `wait --since 37` 永远
/// 匹配不到会话文件里 seq 3/4 的回信，就是这么来的。
fn read_mailbox(name: &str, session: Option<&str>, since: Option<i64>, limit: Option<usize>) -> Vec<Msg> {
    let dir = mailbox_dir();
    let mut all: Vec<Msg> = Vec::new();

    if let Some(sid) = session {
        let p = session_file_for(name, sid);
        if p.exists() {
            all = parse_mailbox(&p);
        }
    } else {
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => return Vec::new(),
        };
        for ent in entries.flatten() {
            let p = ent.path();
            if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let fname = match p.file_name().and_then(|f| f.to_str()) {
                Some(f) => f,
                None => continue,
            };
            let base = fname.split('~').next().unwrap_or(fname).trim_end_matches(".jsonl");
            if base != name {
                continue;
            }
            all.extend(parse_mailbox(&p));
        }
    }

    all.sort_by(|a, b| {
        let ka = (a.at.clone().unwrap_or_default(), a.seq.unwrap_or(0));
        let kb = (b.at.clone().unwrap_or_default(), b.seq.unwrap_or(0));
        ka.cmp(&kb)
    });
    if let Some(s) = since {
        all.retain(|m| m.seq.map(|q| q > s).unwrap_or(true));
    }
    if let Some(n) = limit {
        if all.len() > n {
            let cut = all.len() - n;
            all = all.split_off(cut);
        }
    }
    all
}

fn msg_as_json(m: &Msg) -> Value {
    json!({
        "seq": m.seq,
        "msgId": m.msg_id,
        "from": m.from,
        "to": m.to,
        "at": m.at,
        "scope": m.scope,
        "legacySeq": m.legacy_seq,
        "text": m.text,
    })
}

/// 写信：与 mailbox.mjs 的 deliver 对齐四件事——文件锁、seq 递增、msgId 幂等、尾部换行修补。
/// 匿名发件人直接拒（协议规定 anonymous 不进有效投递）。
struct SendReq {
    from: String,
    to: String,
    text: String,
    msg_id: Option<String>,
    scope: Option<String>,
    to_session: Option<String>,
    from_session: Option<String>,
}

fn evil_name(s: &str) -> bool {
    let t = s.trim();
    t.is_empty()
        || t.contains('/') || t.contains('\\') || t.contains("..")
        || t.chars().any(|c| c.is_control())
}

fn is_anonymous(s: &str) -> bool {
    matches!(
        s.trim().to_lowercase().as_str(),
        "" | "anonymous" | "anon" | "anonym" | "unknown" | "none" | "null" | "undefined"
    )
}

/// 单个文件内的最大 seq。**必须按目标文件算**，不能跨文件取最大值——
/// 主文件与各会话文件的 seq 是各自独立的编号，混算会让会话文件的序号凭空跳号
/// （实测把 37 写成 108，读方按 38 找就断了）。
fn max_seq_in_file(path: &Path) -> i64 {
    parse_mailbox(path).iter().filter_map(|m| m.seq).max().unwrap_or(0)
}

fn find_by_msg_id(base: &str, msg_id: &str) -> Option<Msg> {
    let dir = mailbox_dir();
    if let Ok(entries) = fs::read_dir(&dir) {
        for ent in entries.flatten() {
            let p = ent.path();
            if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let fname = match p.file_name().and_then(|f| f.to_str()) {
                Some(f) => f,
                None => continue,
            };
            let b = fname.split('~').next().unwrap_or(fname).trim_end_matches(".jsonl");
            if b != base {
                continue;
            }
            for m in parse_mailbox(&p) {
                if m.msg_id.as_deref() == Some(msg_id) {
                    return Some(m);
                }
            }
        }
    }
    None
}

/// 会话标签，与 mailbox.mjs 的 sessionTag 完全一致：
/// `{sessionId 清洗后取 48 字符}-{sha256(sessionId) 前 10 位}`。
/// 之前我只取了 sessionId 前 8 位，导致写进一个对方根本不会读的文件——
/// 这就是「发了信但对方没收到」的真正原因。
fn session_tag(session_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let safe: String = session_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .take(48)
        .collect();
    let safe = if safe.is_empty() { "s".to_string() } else { safe };
    let digest = Sha256::digest(session_id.as_bytes());
    let hex: String = digest.iter().take(5).map(|b| format!("{:02x}", b)).collect();
    format!("{}-{}", safe, hex)
}

fn send_mail(req: &SendReq) -> Result<Value, String> {
    if evil_name(&req.to) {
        return Err(format!("非法收件人：{}", req.to));
    }
    if is_anonymous(&req.from) {
        return Err("匿名发件人不收：先注册或用真实身份".into());
    }
    if evil_name(&req.from) {
        return Err(format!("非法发件人：{}", req.from));
    }
    if req.text.trim().is_empty() {
        return Err("missing text".into());
    }
    let dir = mailbox_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("建目录失败：{e}"))?;
    // 有 toSession 时投会话信箱，否则投实例级
    let base = match &req.to_session {
        Some(sid) => format!("{}~{}", req.to, session_tag(sid)),
        None => req.to.clone(),
    };
    let file = dir.join(format!("{}.jsonl", base));

    // 独占锁：与 JS 的 withFileLock 同语义（进程间互斥由 OS 保证）
    let lock_path = dir.join(format!("{}.lock", base.replace('~', "_")));
    let lock_file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| format!("建锁失败：{e}"))?;
    use fs2::FileExt;
    lock_file.lock_exclusive().map_err(|e| format!("取锁失败：{e}"))?;

    let result = (|| -> Result<Value, String> {
        // 幂等：同 msgId 已存在就不再写
        if let Some(id) = req.msg_id.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            if let Some(existing) = find_by_msg_id(&req.to, id) {
                return Ok(json!({
                    "ok": true, "duplicate": true, "delivered": false,
                    "seq": existing.seq, "msgId": id,
                    "message": msg_as_json(&existing),
                }));
            }
        }
        // 尾部若缺换行，先补一个，避免两条记录粘成一行
        let mut repaired = false;
        if file.exists() {
            if let Ok(t) = fs::read(&file) {
                if !t.is_empty() && *t.last().unwrap() != b'\n' {
                    let mut f = fs::OpenOptions::new().append(true).open(&file).map_err(|e| e.to_string())?;
                    use std::io::Write;
                    f.write_all(b"\n").map_err(|e| e.to_string())?;
                    repaired = true;
                }
            }
        }
        let seq = max_seq_in_file(&file) + 1;
        let id = req
            .msg_id
            .as_deref()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("msg_{}", uuid_like()));
        let at = sys_time_iso();
        let scope = match req.scope.as_deref() {
            Some("direct") | Some("group") | Some("agent") => req.scope.clone().unwrap(),
            _ => if req.to_session.is_some() { "direct".to_string() } else { "agent".to_string() },
        };
        let mut obj = serde_json::Map::new();
        obj.insert("v".into(), json!(2));
        obj.insert("msgId".into(), json!(id));
        obj.insert("seq".into(), json!(seq));
        obj.insert("from".into(), json!(req.from));
        obj.insert("to".into(), json!(req.to));
        if let Some(fs_id) = &req.from_session {
            obj.insert("fromSession".into(), json!(fs_id));
        }
        if let Some(ts_id) = &req.to_session {
            obj.insert("toSession".into(), json!(ts_id));
        }
        obj.insert("text".into(), json!(req.text));
        obj.insert("at".into(), json!(at));
        obj.insert("meta".into(), Value::Null);
        obj.insert("scope".into(), json!(scope));

        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)
            .map_err(|e| format!("打开信箱失败：{e}"))?;
        use std::io::Write;
        let line = format!("{}\n", serde_json::to_string(&obj).map_err(|e| e.to_string())?);
        f.write_all(line.as_bytes()).map_err(|e| format!("写入失败：{e}"))?;
        f.sync_all().map_err(|e| format!("fsync 失败：{e}"))?;
        Ok(json!({
            "ok": true, "duplicate": false, "delivered": false, "queued": true,
            "seq": seq, "msgId": id, "path": file.display().to_string(),
            "repairedTail": repaired,
        }))
    })();

    let _ = lock_file.unlock();
    result
}

/// 不引 uuid crate：用时间戳 + 进程号 + 计数器拼一个足够唯一的 id。
fn uuid_like() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{:x}-{:x}-{:x}", ms, std::process::id(), n)
}

/// 等回复：阻塞轮询某个信箱，出现 seq > since 的消息就输出并退出。
///
/// 存在理由：WB 不能把消息推进会话，但**本会话自己起的后台任务**完成时，
/// harness 会把结果注入回来。所以"等回复"做成一个后台任务即可——
/// 有回复它就退出，harness 通知本会话，消息自然回来了。
/// 空闲时不消耗任何模型 token，只占一个进程。
fn wait_for_reply(name: &str, session: Option<&str>, since: i64, timeout_secs: u64, interval_ms: u64) -> Vec<Msg> {
    let start = std::time::Instant::now();
    loop {
        let msgs = read_mailbox(name, session, Some(since), None);
        if !msgs.is_empty() {
            return msgs;
        }
        if start.elapsed().as_secs() >= timeout_secs {
            return Vec::new();
        }
        std::thread::sleep(std::time::Duration::from_millis(interval_ms));
    }
}

fn write_snapshots(snapshot: &Value) -> Result<(PathBuf, PathBuf), String> {
    let dir = agent_link_home().join("usage");
    fs::create_dir_all(&dir).map_err(|e| format!("建目录失败：{e}"))?;
    let latest = dir.join("latest.json");
    let text = serde_json::to_string_pretty(snapshot).map_err(|e| format!("序列化失败：{e}"))?;
    fs::write(&latest, &text).map_err(|e| format!("写 latest 失败：{e}"))?;
    let day = snapshot
        .get("collectedAt")
        .and_then(|v| v.as_str())
        .map(|s| s.chars().take(10).collect::<String>())
        .unwrap_or_else(|| "unknown".to_string());
    let daily = dir.join(format!("sessions-{day}.json"));
    fs::write(&daily, &text).map_err(|e| format!("写当日快照失败：{e}"))?;
    Ok((latest, daily))
}

fn print_summary(snapshot: &Value) {
    let t = snapshot.get("totals").cloned().unwrap_or(Value::Null);
    let n = t.get("sessions").and_then(|v| v.as_i64()).unwrap_or(0);
    let a = t.get("active").and_then(|v| v.as_i64()).unwrap_or(0);
    let c = t.get("credit").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let sw = t.get("switches").and_then(|v| v.as_i64()).unwrap_or(0);
    println!("会话 {n}（在用 {a}）· 总 credit {c} · 切换 {sw} 次");
    println!("--- 按模型 ---");
    if let Some(list) = snapshot.get("byModel").and_then(|v| v.as_array()) {
        for m in list {
            let name = m.get("model").and_then(|v| v.as_str()).unwrap_or("?");
            let s = m.get("sessions").and_then(|v| v.as_i64()).unwrap_or(0);
            let cr = m.get("credit").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let o = m.get("switchedOut").and_then(|v| v.as_i64()).unwrap_or(0);
            let i = m.get("switchedIn").and_then(|v| v.as_i64()).unwrap_or(0);
            println!("{name:<24} 会话 {s:>3} · credit {cr:>9.1} · 换出 {o} / 换入 {i}");
        }
    }
}

// ==== 生产写者闸门 ==========================================================
// 见文件头：邮箱唯一生产写者是 JS。写/等待命令默认拒绝，`--experimental` 才放行。

/// 默认拒绝时打到 stderr 的原文。脚本和文档按这句话对齐，别随手改措辞。
const EXPERIMENTAL_REFUSAL: &str =
    "Rust mailbox 写/等待仅供对照实验；生产请使用 node link.mjs mail/inbox --wait；设置 --experimental 才启用";

#[derive(Debug, PartialEq, Eq)]
enum MailboxGate {
    /// 只读命令（mailbox list / read）或与邮箱无关的命令：不设闸。
    ReadOnly,
    /// send/wait 且显式 `--experimental`：放行，走原有实现（行为不变）。
    ExperimentalWrite,
    /// send/wait 且没有开关：在读写信箱之前退出（exit 2）。
    Blocked,
}

/// 纯函数：命令 + 是否带 `--experimental` → 闸门状态。不做任何 IO，便于单测。
fn mailbox_gate(cmd: &str, sub: &str, experimental: bool) -> MailboxGate {
    match (cmd, sub) {
        ("mailbox", "send") | ("mailbox", "wait") => {
            if experimental {
                MailboxGate::ExperimentalWrite
            } else {
                MailboxGate::Blocked
            }
        }
        _ => MailboxGate::ReadOnly,
    }
}

/// 从 argv（已去掉程序名）里找 `--experimental`。
/// 只认完整 token，不做前缀匹配——避免 `--experimental-log` 之类顺手把闸打开。
fn has_experimental(args: &[String]) -> bool {
    args.iter().any(|a| a == "--experimental")
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("");
    let sub = args.get(1).map(|s| s.as_str()).unwrap_or("");
    let want_print = args.iter().any(|a| a == "--print");
    let want_json = args.iter().any(|a| a == "--json");

    // 闸门必须在任何邮箱读写之前：默认 fail-closed，且不是「警告后继续写」。
    if mailbox_gate(cmd, sub, has_experimental(&args)) == MailboxGate::Blocked {
        eprintln!("{EXPERIMENTAL_REFUSAL}");
        eprintln!("（未碰邮箱，exit 2。只读诊断：mailbox list / mailbox read；生产发信与等回信：node link.mjs mail / node link.mjs inbox --wait）");
        std::process::exit(2);
    }

    match (cmd, sub) {
        ("usage", "collect") | ("usage", "") => match collect(&db_path()) {
            Ok(snapshot) => {
                if want_print {
                    print_summary(&snapshot);
                }
                if want_json {
                    println!("{}", serde_json::to_string(&snapshot).unwrap_or_default());
                }
                match write_snapshots(&snapshot) {
                    Ok((latest, _)) => {
                        if !want_json {
                            println!("已写入 {}", latest.display());
                        }
                    }
                    Err(e) => {
                        eprintln!("写入失败: {e}");
                        std::process::exit(1);
                    }
                }
            }
            Err(e) => {
                eprintln!("采集失败: {e}");
                std::process::exit(1);
            }
        },
        ("mailbox", "list") | ("mailbox", "") => {
            let list = collect_mailbox();
            let snap = mailbox_as_json(&list);
            if want_json {
                println!("{}", serde_json::to_string(&snap).unwrap_or_default());
            } else {
                let total: usize = list.iter().map(|b| b.count).sum();
                println!("信箱  共 {} 条", total);
                for b in &list {
                    let when = b
                        .last_at
                        .as_deref()
                        .map(|s| s.chars().take(16).collect::<String>().replace('T', " "))
                        .unwrap_or_else(|| "—".to_string());
                    println!(
                        "      {:<20} {:>4} 条   最后 {}  {}",
                        b.name,
                        b.count,
                        when,
                        b.last_from.as_deref().map(|f| format!("来自 {f}")).unwrap_or_default()
                    );
                    // 会话分布：只在真的有多个文件时显示，避免单会话刷屏
                    if b.by_session.len() > 1 {
                        for (tag, n) in &b.by_session {
                            let short: String = tag.chars().take(12).collect();
                            println!("        · {:<14} {:>4} 条", short, n);
                        }
                    }
                }
            }
        }
        ("mailbox", "read") => {
            // 位置参数：mailbox read <name> [--since N] [--limit M] [--json]
            let name = args.get(2).cloned().unwrap_or_default();
            if name.is_empty() || name.starts_with("--") {
                eprintln!("用法: agent-link-core mailbox read <收件人> [--session ID] [--since N] [--limit M] [--json]");
                std::process::exit(1);
            }
            let flag_val = |key: &str| -> Option<String> {
                args.iter().position(|a| a == key).and_then(|i| args.get(i + 1).cloned())
            };
            let since = flag_val("--since").and_then(|v| v.parse::<i64>().ok());
            let limit = flag_val("--limit").and_then(|v| v.parse::<usize>().ok());
            // --session 指定后只读该会话信箱（独立 seq 空间）；不给则合并主文件+各会话（旧行为）
            let session = flag_val("--session");
            let msgs = read_mailbox(&name, session.as_deref(), since, limit);
            if want_json {
                let arr: Vec<Value> = msgs.iter().map(msg_as_json).collect();
                let snap = json!({
                    "collectedAt": sys_time_iso(),
                    "box": name,
                    "count": msgs.len(),
                    "messages": arr,
                });
                println!("{}", serde_json::to_string(&snap).unwrap_or_default());
            } else {
                println!("{}  共 {} 条", name, msgs.len());
                for m in &msgs {
                    let when = m.at.as_deref().unwrap_or("—");
                    let head: String = m.text.chars().take(60).collect();
                    println!(
                        "  [{}] {} {} → {}",
                        m.seq.map(|s| s.to_string()).unwrap_or_else(|| "-".into()),
                        &when[..when.len().min(16)],
                        m.from.as_deref().unwrap_or("?"),
                        head.replace('\n', " ")
                    );
                }
            }
        }
        ("mailbox", "send") => {
            let flag_val = |key: &str| -> Option<String> {
                args.iter().position(|a| a == key).and_then(|i| args.get(i + 1).cloned())
            };
            let req = SendReq {
                from: flag_val("--from").unwrap_or_default(),
                to: flag_val("--to").unwrap_or_default(),
                text: flag_val("--text").unwrap_or_default(),
                msg_id: flag_val("--msg-id"),
                scope: flag_val("--scope"),
                to_session: flag_val("--to-session"),
                from_session: flag_val("--from-session"),
            };
            if req.from.is_empty() || req.to.is_empty() || req.text.is_empty() {
                eprintln!("用法: mailbox send --experimental --from <名> --to <名> --text <正文> [--to-session ID] [--from-session ID] [--msg-id ID] [--scope direct|group|agent] [--json]");
                eprintln!("（实验面：生产发信请用 node link.mjs mail）");
                std::process::exit(1);
            }
            match send_mail(&req) {
                Ok(v) => {
                    if want_json {
                        println!("{}", v);
                    } else if v.get("duplicate").and_then(|d| d.as_bool()).unwrap_or(false) {
                        println!("重复投递（同 msgId 已存在），未写入。seq={}", v.get("seq").and_then(|s| s.as_i64()).unwrap_or(0));
                    } else {
                        println!(
                            "已投递 seq={} msgId={}",
                            v.get("seq").and_then(|s| s.as_i64()).unwrap_or(0),
                            v.get("msgId").and_then(|s| s.as_str()).unwrap_or("-")
                        );
                    }
                }
                Err(e) => {
                    eprintln!("投递失败: {e}");
                    std::process::exit(1);
                }
            }
        }
        ("mailbox", "wait") => {
            let name = args.get(2).cloned().unwrap_or_default();
            if name.is_empty() || name.starts_with("--") {
                eprintln!("用法: agent-link-core mailbox wait <收件人> --experimental [--session ID] [--since N] [--timeout 秒] [--interval 毫秒] [--json]");
                eprintln!("（实验面：生产等回信请用 node link.mjs inbox --wait）");
                std::process::exit(1);
            }
            let flag_val = |key: &str| -> Option<String> {
                args.iter().position(|a| a == key).and_then(|i| args.get(i + 1).cloned())
            };
            let since = flag_val("--since").and_then(|v| v.parse::<i64>().ok()).unwrap_or(0);
            let timeout = flag_val("--timeout").and_then(|v| v.parse::<u64>().ok()).unwrap_or(300);
            let interval = flag_val("--interval").and_then(|v| v.parse::<u64>().ok()).unwrap_or(2000);
            let session = flag_val("--session");
            let msgs = wait_for_reply(&name, session.as_deref(), since, timeout, interval);
            if msgs.is_empty() {
                if want_json {
                    println!("{}", json!({"ok": true, "timeout": true, "count": 0, "box": name}));
                } else {
                    println!("{}  等待超时（{}s），无新消息", name, timeout);
                }
            } else if want_json {
                let arr: Vec<Value> = msgs.iter().map(msg_as_json).collect();
                println!("{}", json!({"ok": true, "timeout": false, "count": msgs.len(), "box": name, "messages": arr}));
            } else {
                println!("{}  等到 {} 条", name, msgs.len());
                for m in &msgs {
                    println!(
                        "  [{}] {} → {}",
                        m.seq.map(|s| s.to_string()).unwrap_or_else(|| "-".into()),
                        m.from.as_deref().unwrap_or("?"),
                        m.text.replace('\n', " ")
                    );
                }
            }
        }
        _ => {
            println!("agent-link-core 0.1.0");
            println!();
            println!("邮箱的唯一生产写者是 JS。本工具的 mailbox send/wait 只是对照实验面，");
            println!("默认拒绝（exit 2），加 --experimental 才启用。");
            println!();
            println!("生产路径（Node，唯一写者）:");
            println!("  node link.mjs mail --to <名> --text <正文>         发信");
            println!("  node link.mjs inbox --name <名> --wait 秒          等回信（游标在 JS 侧）");
            println!();
            println!("只读诊断（Rust，不写任何文件）:");
            println!("  agent-link-core mailbox list [--json]              列信箱（收件人 / 条数 / 末条时间）");
            println!("  agent-link-core mailbox read <收件人> [--session ID] [--since N] [--limit M] [--json]");
            println!();
            println!("用量采集（与 usage/collect.mjs 同源，逐字段可比）:");
            println!("  agent-link-core usage collect [--print] [--json]   写 ~/.agent-link/usage/");
            println!();
            println!("实验面（默认拒绝；仅供与 JS 做对照测试，生产勿用）:");
            println!("  agent-link-core mailbox send --experimental --from A --to B --text T [--to-session ID]");
            println!("  agent-link-core mailbox wait <收件人> --experimental [--session ID] [--since N]");
            println!();
            println!("环境变量:");
            println!("  WB_DB             宿主数据库路径（默认 ~/.workbuddy/workbuddy.db）");
            println!("  AGENT_LINK_HOME   agent-link 数据目录（默认 ~/.agent-link）");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn default_denies_send_and_wait() {
        // 生产唯一写者是 JS：不带开关时必须拒绝，且拒绝发生在读写信箱之前。
        assert_eq!(mailbox_gate("mailbox", "send", false), MailboxGate::Blocked);
        assert_eq!(mailbox_gate("mailbox", "wait", false), MailboxGate::Blocked);
        // 大小写/别的子命令都不该被误判成写
        assert_eq!(mailbox_gate("mailbox", "Send", false), MailboxGate::ReadOnly);
    }

    #[test]
    fn experimental_allows_send_and_wait() {
        assert_eq!(
            mailbox_gate("mailbox", "send", true),
            MailboxGate::ExperimentalWrite
        );
        assert_eq!(
            mailbox_gate("mailbox", "wait", true),
            MailboxGate::ExperimentalWrite
        );
    }

    #[test]
    fn readonly_commands_unaffected_by_gate() {
        for (cmd, sub) in [
            ("mailbox", "list"),
            ("mailbox", ""),
            ("mailbox", "read"),
            ("usage", "collect"),
            ("usage", ""),
            ("", ""),
        ] {
            assert_eq!(mailbox_gate(cmd, sub, false), MailboxGate::ReadOnly, "{cmd} {sub}");
            // 只读命令加不加开关都一样
            assert_eq!(mailbox_gate(cmd, sub, true), MailboxGate::ReadOnly, "{cmd} {sub}");
        }
    }

    #[test]
    fn experimental_flag_is_exact_token() {
        assert!(has_experimental(&argv(&["mailbox", "send", "--experimental"])));
        assert!(!has_experimental(&argv(&["mailbox", "send"])));
        // 前缀相同的其它参数不能顺手开闸
        assert!(!has_experimental(&argv(&["mailbox", "send", "--experimental-log"])));
        assert!(!has_experimental(&argv(&["mailbox", "send", "experimental"])));
    }

    #[test]
    fn refusal_text_names_production_path() {
        assert!(EXPERIMENTAL_REFUSAL.contains("仅供对照实验"));
        assert!(EXPERIMENTAL_REFUSAL.contains("node link.mjs mail/inbox --wait"));
        assert!(EXPERIMENTAL_REFUSAL.contains("设置 --experimental 才启用"));
    }
}
