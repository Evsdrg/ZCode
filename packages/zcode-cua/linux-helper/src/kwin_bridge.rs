// KWin D-Bus bridge：常驻几何缓存与一次性脚本回传通道。
//
// 解决的问题（spec 第 30 节）：
// 旧实现每次查窗口几何或激活窗口都新起一个 `journalctl --user -f` 并等它连接就绪，
// 实测 journalctl 冷启动就绪耗时 322~500ms，而 3 次 gdbus D-Bus 调用合计仅约 24ms，
// 导致 application_info 耗时贴着官方 runtime 500ms 超时悬崖。
//
// 架构：
// - 独立后台线程 + 独立 current_thread tokio runtime 持有 zbus session bus 服务，
//   与 main.rs「每连接一个独立 current_thread runtime 线程」的架构完全解耦；
// - 常驻 KWin 脚本在窗口增删/几何/标题/最小化/激活信号变化时置 dirty，由全局 50ms QTimer
//   防抖推送到 SetGeometries；并带 1s 心跳兜底。缓存由所有连接线程共享读取（微秒级）；
// - 一次性 KWin 脚本通过 IIFE 局部 print 收集器 + ReportResult 回传结果，不再走 journalctl；
// - bridge 未启用、未就绪或超时时，调用方回退到原有 journalctl 路径（双保险不回归）。

use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock, RwLock,
};
use std::time::{Duration, Instant};

use crate::kwin::WindowGeometry;

const OBJECT_PATH: &str = "/org/zcode/CuaKwinBridge";
const INTERFACE_NAME: &str = "org.zcode.CuaKwinBridge";
const DEFAULT_BUS: &str = "org.zcode.CuaKwinBridge";
const CACHE_FRESH: Duration = Duration::from_secs(3);
const RELOAD_MIN_INTERVAL: Duration = Duration::from_secs(10);

struct BridgeShared {
    geometries: RwLock<Option<(Instant, Vec<WindowGeometry>)>>,
    results: Mutex<HashMap<String, Vec<String>>>,
}

fn shared() -> &'static Arc<BridgeShared> {
    static SHARED: OnceLock<Arc<BridgeShared>> = OnceLock::new();
    SHARED.get_or_init(|| {
        Arc::new(BridgeShared {
            geometries: RwLock::new(None),
            results: Mutex::new(HashMap::new()),
        })
    })
}

static BRIDGE_READY: AtomicBool = AtomicBool::new(false);
static THREAD_STARTED: OnceLock<()> = OnceLock::new();
static LAST_RELOAD: Mutex<Option<Instant>> = Mutex::new(None);
static SCRIPT_PATH: OnceLock<String> = OnceLock::new();

fn enabled() -> bool {
    std::env::var("ZCODE_CUA_KWIN_BRIDGE_DISABLE")
        .map(|v| v != "1")
        .unwrap_or(true)
}

fn bus_name() -> String {
    std::env::var("ZCODE_CUA_KWIN_BRIDGE_BUS")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_BUS.to_string())
}

fn plugin_name_for_bus(bus: &str) -> String {
    if bus == DEFAULT_BUS {
        return "zcode_cua_kwin_bridge".to_string();
    }
    let suffix: String = bus
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    format!("zcode_cua_kwin_bridge_{suffix}")
}

fn runtime_dir() -> std::path::PathBuf {
    std::env::var("XDG_RUNTIME_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

pub(crate) fn plugin_name() -> String {
    plugin_name_for_bus(&bus_name())
}

fn parse_geometries_json(json: &str) -> Vec<WindowGeometry> {
    let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(json) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(row) = item.as_array() else { continue };
        if row.len() < 14 {
            continue;
        }
        let cls = row[0].as_str().unwrap_or("").to_string();
        let caption = row[1].as_str().unwrap_or("").to_string();
        if cls.to_ascii_lowercase() == "cua-ink-overlay" || caption.trim() == "cua-ink-overlay" {
            continue;
        }
        let num = |i: usize| row[i].as_f64().unwrap_or(0.0);
        let pid = row[2].as_i64().unwrap_or_else(|| num(2) as i64);
        out.push(WindowGeometry {
            resource_class: cls,
            caption,
            pid,
            frame: (num(3), num(4), num(5), num(6)),
            client: (num(7), num(8), num(9), num(10)),
            minimized: row[11].as_i64().unwrap_or(0) != 0,
            focused: row[12].as_i64().unwrap_or(0) != 0,
            internal_id: row[13].as_str().unwrap_or("").to_string(),
        });
    }
    out
}

struct BridgeServer {
    shared: Arc<BridgeShared>,
}

#[zbus::interface(name = "org.zcode.CuaKwinBridge")]
impl BridgeServer {
    async fn set_geometries(&self, json: String) {
        let geoms = parse_geometries_json(&json);
        let mut guard = self
            .shared
            .geometries
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some((Instant::now(), geoms));
    }

    async fn report_result(&self, marker: String, lines_json: String) {
        if let Ok(lines) = serde_json::from_str::<Vec<String>>(&lines_json) {
            let mut map = self.shared.results.lock().unwrap_or_else(|e| e.into_inner());
            if map.len() > 128 {
                map.clear();
            }
            map.insert(marker, lines);
        }
    }

    async fn ping(&self) -> String {
        "pong".to_string()
    }
}

fn gdbus_call(method_args: &[&str]) -> bool {
    let mut args = vec![
        "call", "--session", "--dest", "org.kde.KWin", "--object-path", "/Scripting", "--method",
    ];
    for a in method_args {
        args.push(a);
    }
    std::process::Command::new("gdbus")
        .args(&args)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn build_persistent_script(bus: &str) -> String {
    let bus_lit = serde_json::to_string(bus).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r#"// ZCode CUA 常驻窗口几何桥接脚本（由 helper 自动管理，退出自动卸载）
var __zbus = {bus_lit};
var __zpath = "{OBJECT_PATH}";
var __ziface = "{INTERFACE_NAME}";
var __dirty = true;
var __lastPush = 0;

function __collect() {{
    var rows = [];
    var ws = workspace.stackingOrder;
    // KWin stackingOrder 从底到顶，倒序遍历得到「从顶到底」
    for (var i = ws.length - 1; i >= 0; i--) {{
        var w = ws[i];
        if (!w || !w.normalWindow) continue;
        var f = w.frameGeometry;
        var c = w.clientGeometry;
        if (!f || !c) continue;
        rows.push([
            String(w.resourceClass || ""), String(w.caption || ""), Number(w.pid || 0),
            Number(f.x), Number(f.y), Number(f.width), Number(f.height),
            Number(c.x), Number(c.y), Number(c.width), Number(c.height),
            w.minimized ? 1 : 0, w.active ? 1 : 0,
            w.internalId ? String(w.internalId) : ""
        ]);
    }}
    return rows;
}}

function __push() {{
    __dirty = false;
    __lastPush = Date.now();
    try {{
        callDBus(__zbus, __zpath, __ziface, "SetGeometries", JSON.stringify(__collect()));
    }} catch (e) {{}}
}}

function __watchWin(w) {{
    try {{
        if (!w) return;
        if (w.frameGeometryChanged) w.frameGeometryChanged.connect(function() {{ __dirty = true; }});
        if (w.clientGeometryChanged) w.clientGeometryChanged.connect(function() {{ __dirty = true; }});
        if (w.captionChanged) w.captionChanged.connect(function() {{ __dirty = true; }});
        if (w.minimizedChanged) w.minimizedChanged.connect(function() {{ __dirty = true; }});
        if (w.activeChanged) w.activeChanged.connect(function() {{ __dirty = true; }});
    }} catch (e) {{}}
}}

try {{
    if (workspace.windowAdded) workspace.windowAdded.connect(function(w) {{ __watchWin(w); __dirty = true; }});
    if (workspace.windowRemoved) workspace.windowRemoved.connect(function() {{ __dirty = true; }});
    if (workspace.windowActivated) workspace.windowActivated.connect(function() {{ __dirty = true; }});
    if (workspace.currentDesktopChanged) workspace.currentDesktopChanged.connect(function() {{ __dirty = true; }});
    if (workspace.screensChanged) workspace.screensChanged.connect(function() {{ __dirty = true; }});
    var __init = workspace.windowList();
    for (var j = 0; j < __init.length; j++) __watchWin(__init[j]);
    __push();
}} catch (e) {{}}

// 全局作用域持引用，防止 QJSEngine GC 回收无父定时器。
var __zbridgeTimer = new QTimer();
__zbridgeTimer.interval = 50;
__zbridgeTimer.timeout.connect(function() {{
    var now = Date.now();
    if (__dirty || now - __lastPush >= 1000) __push();
}});
__zbridgeTimer.start();
"#
    )
}

fn load_persistent_script_sync() -> bool {
    let p = plugin_name();
    let path = runtime_dir().join(format!("{p}.js"));
    let path_str = path.to_string_lossy().to_string();
    let _ = SCRIPT_PATH.set(path_str.clone());
    // 先卸载同名旧脚本（若有），保证脚本代码与当前 helper 一致
    let _ = gdbus_call(&["org.kde.kwin.Scripting.unloadScript", &p]);
    let content = build_persistent_script(&bus_name());
    if std::fs::write(&path, content).is_err() {
        return false;
    }
    if !gdbus_call(&["org.kde.kwin.Scripting.loadScript", &path_str, &p]) {
        return false;
    }
    gdbus_call(&["org.kde.kwin.Scripting.start"])
}

/// 启动常驻 bridge 后台线程（幂等）。
pub(crate) fn init() {
    if !enabled() {
        return;
    }
    THREAD_STARTED.get_or_init(|| {
        std::thread::Builder::new()
            .name("cua-kwin-bridge".to_string())
            .spawn(|| {
                let rt = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(r) => r,
                    Err(e) => {
                        eprintln!("[kwin-bridge] runtime build failed: {e}");
                        return;
                    }
                };
                rt.block_on(async move {
                    let srv = BridgeServer {
                        shared: shared().clone(),
                    };
                    let builder = match zbus::connection::Builder::session() {
                        Ok(b) => b,
                        Err(e) => {
                            eprintln!("[kwin-bridge] session bus unavailable: {e}");
                            return;
                        }
                    };
                    let conn = match builder
                        .name(bus_name().as_str())
                        .and_then(|b| b.serve_at(OBJECT_PATH, srv))
                    {
                        Ok(b) => b.build().await,
                        Err(e) => Err(e),
                    };
                    let conn = match conn {
                        Ok(c) => c,
                        Err(e) => {
                            eprintln!("[kwin-bridge] zbus serve failed: {e}");
                            return;
                        }
                    };
                    BRIDGE_READY.store(true, Ordering::SeqCst);
                    let _ = tokio::task::spawn_blocking(load_persistent_script_sync).await;
                    // 持有 conn 并驱动当前 runtime 上 zbus 的内部任务。
                    let _keep = conn;
                    loop {
                        tokio::time::sleep(Duration::from_secs(3600)).await;
                    }
                });
            })
            .ok();
    });
}

/// 进程收到 SIGTERM/SIGINT 时卸载常驻 KWin 脚本（在普通线程上下文调用，安全）。
pub(crate) fn unload_bridge_now() {
    if !BRIDGE_READY.load(Ordering::SeqCst) {
        return;
    }
    let p = plugin_name();
    let _ = gdbus_call(&["org.kde.kwin.Scripting.unloadScript", &p]);
    if let Some(sp) = SCRIPT_PATH.get() {
        let _ = std::fs::remove_file(sp);
    }
}

fn cache_fresh() -> Option<Vec<WindowGeometry>> {
    let guard = shared().geometries.read().unwrap_or_else(|e| e.into_inner());
    if let Some((ts, geoms)) = guard.as_ref() {
        if ts.elapsed() < CACHE_FRESH {
            return Some(geoms.clone());
        }
    }
    None
}

async fn wait_fresh(max_wait: Duration) -> Option<Vec<WindowGeometry>> {
    let start = Instant::now();
    loop {
        if let Some(g) = cache_fresh() {
            return Some(g);
        }
        if start.elapsed() >= max_wait {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// 从常驻缓存读取窗口几何（已按「从顶到底」顺序排列）；失败/过期重载后仍失败返回 None，由调用方回退旧路径。
pub(crate) async fn list_geometries() -> Option<Vec<WindowGeometry>> {
    if !enabled() {
        return None;
    }
    init();
    if let Some(g) = cache_fresh() {
        return Some(g);
    }
    // 脚本刚启动时第一份推送可能在路上
    if let Some(g) = wait_fresh(Duration::from_millis(350)).await {
        return Some(g);
    }
    // 过期：可能是 KWin 重启或脚本被卸载，限流重载一次
    let should_reload = {
        let mut lr = LAST_RELOAD.lock().unwrap_or_else(|e| e.into_inner());
        match lr.as_ref() {
            Some(t) if t.elapsed() < RELOAD_MIN_INTERVAL => false,
            _ => {
                *lr = Some(Instant::now());
                true
            }
        }
    };
    if should_reload {
        let _ = tokio::task::spawn_blocking(load_persistent_script_sync).await;
    }
    wait_fresh(Duration::from_millis(400)).await
}

/// 通过 D-Bus ReportResult 回传执行一次性 KWin 脚本；成功返回剥离 marker 前缀后的行列表。
/// 失败或超时返回 None，由调用方回退到 journalctl 旧路径。
pub(crate) async fn run_once_script(script: &str, marker: &str) -> Option<Vec<String>> {
    if !enabled() || !BRIDGE_READY.load(Ordering::SeqCst) {
        return None;
    }
    init();
    let nonce = format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let p = format!("zcode_once_{}_{}", std::process::id(), &nonce[..nonce.len().min(19)]);
    let path = runtime_dir().join(format!("{p}.js"));
    let path_str = path.to_string_lossy().to_string();

    // IIFE 内的局部 print 函数词法遮蔽全局 print，捕获所有 print 行为字符串，经 D-Bus 一次性回传。
    let mut full = String::from(
        "(function() {\nvar __zlines = [];\nfunction print(s) { __zlines.push(String(s)); }\n",
    );
    full.push_str(script);
    full.push_str("\ncallDBus(");
    full.push_str(&serde_json::to_string(&bus_name()).unwrap_or_default());
    full.push_str(&format!(
        ", \"{OBJECT_PATH}\", \"{INTERFACE_NAME}\", \"ReportResult\", {}, JSON.stringify(__zlines));\n}})();\n",
        serde_json::to_string(marker).unwrap_or_else(|_| "\"\"".to_string())
    ));

    if std::fs::write(&path, &full).is_err() {
        return None;
    }
    {
        let mut map = shared().results.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(marker);
    }

    let p_for_load = p.clone();
    let path_for_load = path_str.clone();
    let loaded = tokio::task::spawn_blocking(move || {
        if !gdbus_call(&["org.kde.kwin.Scripting.loadScript", &path_for_load, &p_for_load]) {
            return false;
        }
        gdbus_call(&["org.kde.kwin.Scripting.start"])
    })
    .await
    .unwrap_or(false);

    let mut found: Option<Vec<String>> = None;
    if loaded {
        let start = Instant::now();
        while start.elapsed() < Duration::from_millis(500) {
            {
                let mut map = shared().results.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(lines) = map.remove(marker) {
                    found = Some(
                        lines
                            .into_iter()
                            .filter_map(|l| {
                                let pos = l.find(marker)?;
                                let payload = l[pos + marker.len()..].trim_end().to_string();
                                if payload.is_empty() || payload == "__DONE__" {
                                    None
                                } else {
                                    Some(payload)
                                }
                            })
                            .collect(),
                    );
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(8)).await;
        }
    }

    // 清理一次性 KWin 脚本（用 pluginName 卸载）与临时文件
    let _ = tokio::task::spawn_blocking(move || {
        let _ = gdbus_call(&["org.kde.kwin.Scripting.unloadScript", &p]);
        let _ = std::fs::remove_file(&path);
    })
    .await;

    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_geometries_json_preserves_order_and_filters_overlay() {
        let json = r#"[
          ["konsole", "term", 123, 10, 20, 800, 600, 12, 48, 780, 560, 0, 1, "id1"],
          ["cua-ink-overlay", "cua-ink-overlay", 999, 0, 0, 1920, 1080, 0, 0, 1920, 1080, 0, 0, "id2"],
          ["short"],
          ["kate", "doc", 456, 50, 60, 700, 500, 50, 80, 680, 480, 1, 0, "id3"]
        ]"#;
        let geoms = parse_geometries_json(json);
        assert_eq!(geoms.len(), 2);
        assert_eq!(geoms[0].resource_class, "konsole");
        assert_eq!(geoms[0].pid, 123);
        assert_eq!(geoms[0].client, (12.0, 48.0, 780.0, 560.0));
        assert!(!geoms[0].minimized && geoms[0].focused);
        assert_eq!(geoms[0].internal_id, "id1");
        assert_eq!(geoms[1].resource_class, "kate");
        assert!(geoms[1].minimized && !geoms[1].focused);
    }

    #[test]
    fn plugin_name_isolated_for_custom_bus() {
        assert_eq!(plugin_name_for_bus(DEFAULT_BUS), "zcode_cua_kwin_bridge");
        let p = plugin_name_for_bus("org.zcode.CuaKwinBridge.test.123");
        assert_eq!(p, "zcode_cua_kwin_bridge_org_zcode_CuaKwinBridge_test_123");
        assert!(!p.contains('.'));
    }

    #[test]
    fn persistent_script_embeds_bus_and_heartbeat() {
        let s = build_persistent_script("org.zcode.TestBus");
        assert!(s.contains("\"org.zcode.TestBus\""));
        assert!(s.contains("\"SetGeometries\""));
        assert!(s.contains("__zbridgeTimer"));
        assert!(s.contains("workspace.stackingOrder"));
    }
}
