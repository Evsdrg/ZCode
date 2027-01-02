// KWin（KDE Wayland）窗口激活与几何读取辅助。
//
// 背景：Wayland 下 portal 的输入注入只送到 seat 焦点窗口，不送到坐标命中的窗口。
// 坐标点击一个非焦点窗口会把事件打到别的应用上。桌面 Host 无此问题（mac/win 有
// 进程级注入路由），Linux 必须先把目标窗口提到焦点再注入。
//
// 实现：KWin 的 /Scripting D-Bus 接口加载一次性 JS 脚本读取窗口信息或激活窗口。
// 脚本 print() 输出经单个 `journalctl -f` 跟随流实时读回（以 __DONE__ 结束标记收尾），
// 替代原先最多 8 次轮询 journalctl 的做法，避免每次窗口查询耗时数秒并刷历史日志。
// 只覆盖 KWin；其它合成器（GNOME/Mutter 等）返回空集合/None，调用方按降级策略处理。

use std::time::{Duration, Instant};

/// 一个 KWin 顶层窗口的真实屏幕几何（逻辑坐标）。
#[derive(Debug, Clone)]
pub struct WindowGeometry {
    /// 窗口类（如 "org.kde.kcalc"），用于列表展示与资源类标识。
    pub resource_class: String,
    /// 窗口标题（caption）。
    pub caption: String,
    pub pid: i64,
    /// frameGeometry：含装饰（标题栏/边框）的外框。
    #[allow(dead_code)]
    pub frame: (f64, f64, f64, f64),
    /// clientGeometry：客户区（不含装饰）。AT-SPI 的 extents 与之同尺寸。
    pub client: (f64, f64, f64, f64),
    /// 窗口是否被最小化。
    pub minimized: bool,
    /// 是否为当前 KWin 活跃窗口（`w.active`）。
    pub focused: bool,
    /// KWin internalId（QUuid 字符串），用于生成跨标题变化稳定的数字 window_id。
    pub internal_id: String,
}

fn run_script_sync(script: &str, marker: &str) -> Vec<String> {
    use std::io::BufRead;
    use std::process::{Command, Stdio};

    let nonce = format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    // 优先放在当前用户私有的 runtime 目录（0700），避免共享 /tmp 中的脚本文件被窥视。
    let dir = std::env::var("XDG_RUNTIME_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    let script_path = dir.join(format!("zcode-cua-kwin-{nonce}.js"));
    let full_script = format!("{script}\nprint(\"{marker}__DONE__\");\n");
    if std::fs::write(&script_path, &full_script).is_err() {
        return Vec::new();
    }

    // 先启动 follow 流（-n 0 只看新日志），避免脚本先执行、follow 后启动导致漏行。
    let mut follower = match Command::new("journalctl")
        .args(["--user", "--no-pager", "-n", "0", "-f", "--output=cat"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => {
            let _ = std::fs::remove_file(&script_path);
            return Vec::new();
        }
    };
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    if let Some(out) = follower.stdout.take() {
        let marker_owned = marker.to_string();
        std::thread::spawn(move || {
            let reader = std::io::BufReader::new(out);
            for line in reader.lines() {
                match line {
                    Ok(l) => {
                        if l.contains(&marker_owned) && tx.send(l).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
    }
    // 给 follower 25ms 连上 journal socket，避免与脚本执行竞争。
    std::thread::sleep(Duration::from_millis(25));

    let mut script_id: Option<String> = None;
    if let Ok(o) = Command::new("gdbus")
        .args([
            "call",
            "--session",
            "--dest",
            "org.kde.KWin",
            "--object-path",
            "/Scripting",
            "--method",
            "org.kde.kwin.Scripting.loadScript",
            &script_path.to_string_lossy(),
        ])
        .output()
    {
        if o.status.success() {
            let out = String::from_utf8_lossy(&o.stdout);
            script_id = out
                .split(|c: char| !c.is_ascii_digit())
                .find(|s| !s.is_empty())
                .map(|s| s.to_string());
        }
    }
    if script_id.is_some() {
        let _ = Command::new("gdbus")
            .args([
                "call",
                "--session",
                "--dest",
                "org.kde.KWin",
                "--object-path",
                "/Scripting",
                "--method",
                "org.kde.kwin.Scripting.start",
            ])
            .output();
    }

    let deadline = Instant::now() + Duration::from_millis(1000);
    let mut lines = Vec::new();
    while script_id.is_some() {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        match rx.recv_timeout(deadline - now) {
            Ok(l) => {
                if let Some(pos) = l.find(marker) {
                    let payload = l[pos + marker.len()..].trim_end().to_string();
                    if payload == "__DONE__" {
                        break;
                    }
                    lines.push(payload);
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    // 统一收尾：所有路径只走这里一次，确保不残留 KWin 脚本、后台 journalctl 子进程或临时文件。
    if let Some(id) = &script_id {
        let _ = Command::new("gdbus")
            .args([
                "call",
                "--session",
                "--dest",
                "org.kde.KWin",
                "--object-path",
                "/Scripting",
                "--method",
                "org.kde.kwin.Scripting.unloadScript",
                id,
            ])
            .output();
    }
    let _ = follower.kill();
    let _ = follower.wait();
    let _ = std::fs::remove_file(&script_path);
    lines
}

async fn run_script_collect(script: &str, marker: &str) -> Vec<String> {
    // 优先走 D-Bus ReportResult 回传（约 20~40ms）；bridge 未启用或超时回退旧 journalctl 路径。
    if let Some(lines) = crate::kwin_bridge::run_once_script(script, marker).await {
        return lines;
    }
    let script = script.to_string();
    let marker = marker.to_string();
    tokio::task::spawn_blocking(move || run_script_sync(&script, &marker))
        .await
        .unwrap_or_default()
}

fn new_marker(tag: &str) -> String {
    let nonce = format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    format!("ZCODE{tag}{nonce}|")
}

/// 读取所有 KWin 顶层普通窗口的真实几何。非 KWin 环境返回空 Vec。
/// 返回顺序为【从顶到底】（注意 KWin workspace.stackingOrder 原生顺序是从底到顶，这里反转后再返回）。
pub async fn list_window_geometries() -> Vec<WindowGeometry> {
    if let Some(geoms) = crate::kwin_bridge::list_geometries().await {
        // bridge 脚本已按「从顶到底」顺序推送，直接返回。
        return geoms;
    }
    list_window_geometries_journalctl().await
}

async fn list_window_geometries_journalctl() -> Vec<WindowGeometry> {
    let marker = new_marker("GEOM");
    let script = format!(
        r#"var ws = workspace.stackingOrder;
for (var i = 0; i < ws.length; i++) {{
    var w = ws[i];
    if (!w.normalWindow) continue;
    var f = w.frameGeometry;
    var c = w.clientGeometry;
    if (!f || !c) continue;
    print("{marker}" + (w.resourceClass || "") + "\u0001" + (w.caption || "") + "\u0001" +
          w.pid + "\u0001" +
          f.x + "," + f.y + "," + f.width + "," + f.height + "\u0001" +
          c.x + "," + c.y + "," + c.width + "," + c.height + "\u0001" +
          (w.minimized ? "1" : "0") + "\u0001" + (w.active ? "1" : "0") + "\u0001" + (w.internalId ? w.internalId.toString() : ""));
}}"#
    );
    let lines = run_script_collect(&script, &marker).await;
    let mut geoms = parse_window_geometries(&lines);
    // KWin stackingOrder 是从底到顶；统一反转为从顶到底供 top_pid_at / list_windows 使用。
    geoms.reverse();
    geoms
}

pub(crate) fn parse_window_geometries(lines: &[String]) -> Vec<WindowGeometry> {
    let parse4 = |s: &str| -> Option<(f64, f64, f64, f64)> {
        let v: Vec<f64> = s
            .split(',')
            .filter_map(|x| x.trim().parse().ok())
            .collect();
        (v.len() == 4).then(|| (v[0], v[1], v[2], v[3]))
    };
    let mut out = Vec::new();
    for line in lines {
        let parts: Vec<&str> = line.split('\u{1}').collect();
        if parts.len() < 7 {
            continue;
        }
        // 排除本地 Overlay Ink 画屏层：它是全屏鼠标穿透的透明窗口，不应被视为遮挡者。
        let cls = parts[0].trim().to_ascii_lowercase();
        if cls == "cua-ink-overlay" || parts[1].trim() == "cua-ink-overlay" {
            continue;
        }
        if let (Some(frame), Some(client)) = (parse4(parts[3]), parse4(parts[4])) {
            out.push(WindowGeometry {
                resource_class: parts[0].to_string(),
                caption: parts[1].to_string(),
                pid: parts[2].parse().unwrap_or(-1),
                frame,
                client,
                minimized: parts[5].trim() == "1",
                focused: parts[6].trim() == "1",
                internal_id: parts.get(7).map(|s| s.trim().to_string()).unwrap_or_default(),
            });
        }
    }
    out
}

/// 从已获取的几何列表里找覆盖逻辑坐标 (x, y) 的最上层窗口 pid（列表顺序即顶层到底层）。
pub(crate) fn top_pid_at(x: f64, y: f64, geoms: &[WindowGeometry]) -> Option<i64> {
    for g in geoms {
        if g.minimized {
            continue;
        }
        let (gx, gy, gw, gh) = g.client;
        if x >= gx && x < gx + gw && y >= gy && y < gy + gh {
            return Some(g.pid);
        }
    }
    None
}

/// 激活覆盖逻辑坐标 (x, y) 的 KWin 顶层窗口。返回是否成功激活（None=非 KWin/未找到）。
pub async fn activate_window_at(x: f64, y: f64) -> Option<bool> {
    if !x.is_finite() || !y.is_finite() {
        return None;
    }
    let marker = new_marker("ACT");
    // 直接以 format! 数值插值生成 JS 数字字面量，不再做 .replace("x >=") 字符串替换（脆弱易漏）。
    let script = format!(
        r#"var target = null;
var ws = workspace.stackingOrder;
for (var i = ws.length - 1; i >= 0; i--) {{
    var w = ws[i];
    if (!w.normalWindow) continue;
    var g = w.frameGeometry;
    if (!g) continue;
    if ({x} >= g.x && {x} < g.x + g.width && {y} >= g.y && {y} < g.y + g.height) {{
        target = w;
        break;
    }}
}}
if (!target) {{
    print("{marker}NOTFOUND");
}} else if (target === workspace.activeWindow) {{
    print("{marker}WASACTIVE");
}} else {{
    workspace.raiseWindow(target);
    print("{marker}ACTIVATED");
}}"#
    );
    let lines = run_script_collect(&script, &marker).await;
    for line in lines {
        let v = line.trim();
        if v == "ACTIVATED" || v == "WASACTIVE" {
            return Some(true);
        }
        if v == "NOTFOUND" {
            return Some(false);
        }
    }
    None
}

/// 按 pid 激活该进程的顶层窗口（键盘/文本定向输入前确保焦点在目标应用）。
pub async fn activate_window_by_pid(pid: i64) -> Option<bool> {
    let marker = new_marker("PID");
    // KWin 6 下 workspace.activeWindow = target 赋值被防焦点窃取拦截（no-op），
    // 而 workspace.raiseWindow(target) 能可靠抬升层叠；XWayland 键盘焦点再由 xdotool 补足。
    let script = format!(
        r#"var target = null;
var ws = workspace.stackingOrder;
for (var i = 0; i < ws.length; i++) {{
    var w = ws[i];
    if (!w.normalWindow) continue;
    if (w.pid !== {pid}) continue;
    target = w;
    break;
}}
if (!target) {{
    print("{marker}NOTFOUND");
}} else {{
    if (target.minimized) target.minimized = false;
    workspace.raiseWindow(target);
    print("{marker}" + (target.active ? "ACTIVE" : "RAISED"));
}}"#
    );
    let lines = run_script_collect(&script, &marker).await;
    let mut found = false;
    let mut already_active = false;
    for line in lines {
        let v = line.trim();
        if v == "NOTFOUND" {
            return Some(false);
        } else if v == "ACTIVE" {
            found = true;
            already_active = true;
            break;
        } else if v == "RAISED" {
            found = true;
            break;
        }
    }
    if !found {
        return Some(false);
    }
    if !already_active && std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty()) {
        // 非阻塞 windowactivate（不加 --sync 避免 D-Bus 脚本环境偶发等待超时）；
        // 上层调用方（focus_app_for_input / click 前置）随后会等待 120~150ms 再复核或发键。
        if let Ok(out) = std::process::Command::new("xdotool")
            .args(["search", "--onlyvisible", "--pid", &pid.to_string()])
            .output()
        {
            let first_xid = String::from_utf8_lossy(&out.stdout)
                .lines()
                .map(|s| s.trim())
                .find(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
                .map(|s| s.to_string());
            if let Some(xid) = first_xid {
                let _ = std::process::Command::new("xdotool")
                    .args(["windowactivate", &xid])
                    .output();
            }
        }
    }
    Some(true)
}

/// 临时把指定 pid 的窗口抬到最前并激活，返回是否执行了抬升。
pub async fn raise_window_for_capture(pid: i64) -> Option<bool> {
    let marker = new_marker("RAISE");
    let script = format!(
        r#"var ws = workspace.stackingOrder;
var t = null;
for (var i = 0; i < ws.length; i++) {{
    if (ws[i].pid === {pid} && ws[i].normalWindow) {{ t = ws[i]; break; }}
}}
if (!t) {{
    print("{marker}NOTFOUND");
}} else {{
    var wasActive = t.active === true;
    t.keepAbove = true;
    if (!wasActive) workspace.activeWindow = t;
    print("{marker}OK");
}}"#
    );
    let lines = run_script_collect(&script, &marker).await;
    for line in lines {
        let v = line.trim();
        if v == "NOTFOUND" {
            return Some(false);
        }
        if v.starts_with("OK") {
            return Some(true);
        }
    }
    None
}

/// 截图结束后复位 keepAbove（不动焦点）。
pub async fn restore_after_capture(pid: i64) {
    let marker = new_marker("REST");
    let script = format!(
        r#"var ws = workspace.stackingOrder;
for (var i = 0; i < ws.length; i++) {{
    if (ws[i].pid === {pid} && ws[i].normalWindow) {{ ws[i].keepAbove = false; }}
}}
print("{marker}DONE");"#
    );
    let _ = run_script_collect(&script, &marker).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_geometries_reads_focused_and_minimized() {
        let lines = vec![
            "konsole\u{1}term\u{1}123\u{1}10,20,800,600\u{1}10,48,780,560\u{1}0\u{1}1".to_string(),
            "broken\u{1}line\u{1}only\u{1}three".to_string(),
            "kate\u{1}doc\u{1}456\u{1}0,0,640,480\u{1}0,30,640,450\u{1}1\u{1}0".to_string(),
        ];
        let geoms = parse_window_geometries(&lines);
        assert_eq!(geoms.len(), 2);
        assert_eq!(geoms[0].resource_class, "konsole");
        assert_eq!(geoms[0].caption, "term");
        assert!(geoms[0].focused);
        assert!(!geoms[0].minimized);
        assert_eq!(geoms[1].client, (0.0, 30.0, 640.0, 450.0));
        assert!(geoms[1].minimized);
        assert!(!geoms[1].focused);
        assert_eq!(geoms[0].internal_id, "");

        // 第 8 列 KWin internalId 存在时被解析（spec 第 28 节）
        let with_id = vec![
            format!("kwrite{sep}doc{sep}77{sep}0,0,100,100{sep}0,0,100,100{sep}0{sep}1{sep}{{uuid-123}}", sep = "\u{1}")
        ];
        let g2 = parse_window_geometries(&with_id);
        assert_eq!(g2.len(), 1);
        assert_eq!(g2[0].internal_id, "{uuid-123}");
    }

    #[test]
    fn overlay_ink_window_is_excluded_from_geometries() {
        let sep = "\u{1}";
        let l1 = format!("cua-ink-overlay{sep}{sep}999{sep}0,0,1920,1080{sep}0,0,1920,1080{sep}0{sep}0");
        let l2 = format!("kwrite{sep}Doc{sep}123{sep}100,100,600,400{sep}110,130,580,370{sep}0{sep}1");
        let geoms = parse_window_geometries(&[l1, l2]);
        assert_eq!(geoms.len(), 1);
        assert_eq!(geoms[0].pid, 123);
        assert_eq!(top_pid_at(200.0, 200.0, &geoms), Some(123));
    }

    #[test]
    fn top_pid_at_picks_topmost_non_minimized_window() {
        let lines = vec![
            "top\u{1}T\u{1}11\u{1}0,0,500,500\u{1}0,0,500,500\u{1}0\u{1}1".to_string(),
            "mid\u{1}M\u{1}22\u{1}0,0,800,800\u{1}0,0,800,800\u{1}0\u{1}0".to_string(),
            "min\u{1}m\u{1}33\u{1}0,0,900,900\u{1}0,0,900,900\u{1}1\u{1}0".to_string(),
        ];
        let geoms = parse_window_geometries(&lines);
        // 点在 (100,100) 同时被三个窗口覆盖：最小化窗口被排除，取最顶层的 pid=11。
        assert_eq!(top_pid_at(100.0, 100.0, &geoms), Some(11));
        assert_eq!(top_pid_at(700.0, 700.0, &geoms), Some(22));
        assert_eq!(top_pid_at(2000.0, 2000.0, &geoms), None);
    }
}
