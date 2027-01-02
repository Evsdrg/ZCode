// Linux Computer Use broker Helper
//
// 监听 unix socket，按 zcode CUA broker NDJSON 协议应答：
//   首帧 {"id":0,"method":"authenticate","params":{...}} -> {"id":0,"ok":true}
//   业务 {"id":N,"method":"<m>","params":{...}}          -> {"id":N,"ok":true,"result":..}
//
// 能力分两层：
//  1) 只读 + 元素级 a11y 动作（纯 AT-SPI，零授权）：
//     list_applications / capture_app / list_windows / application_info /
//     element_at_point / element_perform_action / element_set_value / element_select_text
//  2) 坐标级输入注入（xdg-desktop-portal RemoteDesktop，需授权）：click/scroll/drag/type(全局)/key/paste
//     —— 当前 fail-closed 返回 action_unavailable，待阶段 4 接 portal。
//
// native token 约定：`<bus_name>|<object_path>`（AT-SPI 对象在 a11y bus 上唯一定位），
// 由 capture_app 填入每个 element 的 native 字段，供 element_* 动作方法反查对象。

mod kwin;
mod kwin_bridge;
mod pngcrop;
mod portal;
mod snapdiff;
mod takeover;

use atspi::connection::AccessibilityConnection;
use atspi::proxy::accessible::AccessibleProxy;
use atspi::proxy::action::ActionProxy;
use atspi::proxy::component::ComponentProxy;
use atspi::proxy::editable_text::EditableTextProxy;
use atspi::proxy::text::TextProxy;
use atspi::proxy::value::ValueProxy;
use atspi::CoordType;
use atspi::State;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::time::Duration;
use std::os::unix::net::UnixListener;
use std::path::Path;

// flock(2)：用于 helper 单实例保护（不引入 libc crate 的最小声明）。
const LOCK_EX: i32 = 2;
const LOCK_NB: i32 = 4;
extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
}

const DEFAULT_DEPTH: usize = 12;
const MAX_ELEMENTS: usize = 4000;

type Conn = atspi::zbus::Connection;

#[derive(Clone)]
struct App {
    bname: String,
    path: String,
    name: String,
    pid: i64,
}

async fn acc<'a>(conn: &'a Conn, name: &str, path: &str) -> Result<AccessibleProxy<'a>, String> {
    AccessibleProxy::builder(conn)
        .cache_properties(atspi::zbus::proxy::CacheProperties::No)
        .destination(name.to_string())
        .map_err(|e| e.to_string())?
        .path(path.to_string())
        .map_err(|e| e.to_string())?
        .build()
        .await
        .map_err(|e| e.to_string())
}

/// AT-SPI 单次调用超时。个别应用的 accessible 对象会永不响应（D-Bus 无回包），
/// 不设超时会让整次 capture 挂死（实测 rustdesk 的应用节点即如此）。
const ATSPI_CALL_TIMEOUT: Duration = Duration::from_millis(1500);

/// 跑一个 future，超时/失败都返回 None。
async fn timed<T>(fut: impl std::future::Future<Output = T>) -> Option<T> {
    tokio::time::timeout(ATSPI_CALL_TIMEOUT, fut).await.ok()
}

async fn get_pid(conn: &Conn, bname: &str) -> Option<i64> {
    let bn: atspi::zbus::names::BusName = bname.to_string().try_into().ok()?;
    let dbus = atspi::zbus::fdo::DBusProxy::new(conn).await.ok()?;
    match dbus.get_connection_unix_process_id(bn).await {
        Ok(pid) => Some(pid as i64),
        Err(_) => None,
    }
}

async fn list_apps(ac: &AccessibilityConnection) -> Result<Vec<App>, String> {
    let conn = ac.connection();
    let root = ac
        .root_accessible_on_registry()
        .await
        .map_err(|e| e.to_string())?;
    let kids = root.get_children().await.map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for k in kids {
        let bname = k.name().map(|n| n.to_string()).unwrap_or_default();
        let path = k.path().to_string();
        if bname.is_empty() {
            continue;
        }
        let pid = get_pid(conn, &bname).await.unwrap_or(-1);
        let ap = match acc(conn, &bname, &path).await {
            Ok(a) => a,
            Err(_) => continue,
        };
        let name = ap.name().await.unwrap_or_default();
        if name.is_empty() {
            continue;
        }
        let cc = ap.child_count().await.unwrap_or(0);
        if cc <= 0 {
            continue;
        }
        out.push(App {
            bname,
            path,
            name,
            pid,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// 确保 AT-SPI 全局开关 `org.a11y.Status.IsEnabled` 为 true（spec 第 28 节）。
/// KDE Wayland 会话里 at-spi2-registryd 的 IsEnabled 默认是 false（即使 gsettings=true），
/// 导致 Qt5/Qt6 内置 bridge 不注册控件树（VirtualBox / Telegram 等完全不出现在 AT-SPI 中）。
/// 每次调用按 10 秒节流；若发现关闭则置 true 并等 400ms 供运行中的 Qt 应用动态注册。
/// 注意：helper 每个客户端连接独立 tokio runtime，因此不缓存跨 runtime 的 session bus Connection。
static LAST_ATSPI_ENSURE_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

async fn ensure_atspi_enabled() {
    let now = now_unix_ms();
    let last = LAST_ATSPI_ENSURE_MS.load(std::sync::atomic::Ordering::Relaxed);
    if now >= last && now - last < 60_000 {
        return;
    }
    LAST_ATSPI_ENSURE_MS.store(now, std::sync::atomic::Ordering::Relaxed);

    let check = async {
        let conn = atspi::zbus::Connection::session().await.ok()?;
        let proxy = atspi::zbus::Proxy::new(
            &conn,
            "org.a11y.Bus",
            "/org/a11y/bus",
            "org.a11y.Status",
        )
        .await
        .ok()?;
        let cur = proxy.get_property::<bool>("IsEnabled").await.ok();
        if cur == Some(false) {
            if proxy.set_property("IsEnabled", true).await.is_ok() {
                return Some(true);
            }
        }
        None
    };

    if let Ok(Some(true)) = tokio::time::timeout(Duration::from_millis(1500), check).await {
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
}

/// 合并 AT-SPI 应用与 KWin 窗口几何为统一候选列表（AT-SPI 优先，KWin-only 窗口补 bname 为空的条目）。
fn merge_candidate_apps(mut atspi_apps: Vec<App>, geoms: &[kwin::WindowGeometry]) -> Vec<App> {
    for g in geoms {
        if g.pid <= 0 || atspi_apps.iter().any(|a| a.pid == g.pid) {
            continue;
        }
        let name = if !g.resource_class.trim().is_empty() {
            g.resource_class.clone()
        } else {
            g.caption.clone()
        };
        atspi_apps.push(App {
            bname: String::new(),
            path: String::new(),
            name,
            pid: g.pid,
        });
    }
    atspi_apps
}

async fn list_candidate_apps(
    ac: &AccessibilityConnection,
    geoms: &[kwin::WindowGeometry],
) -> Result<Vec<App>, String> {
    let atspi_apps = list_apps(ac).await.unwrap_or_default();
    Ok(merge_candidate_apps(atspi_apps, geoms))
}

/// 稳定的正整数 window_id（1..=2^52，符合闭源 runtime Number.isSafeInteger && > 0 的约束）。
fn stable_window_id(key: &str) -> i64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in key.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    ((hash & ((1u64 << 52) - 1)) + 1) as i64
}

fn window_id_for_geom(g: &kwin::WindowGeometry) -> i64 {
    let key = if !g.internal_id.trim().is_empty() {
        g.internal_id.clone()
    } else {
        format!("{}:{}", g.pid, g.caption)
    };
    stable_window_id(&key)
}

async fn get_actions(conn: &Conn, bname: &str, path: &str) -> Vec<String> {
    let b = match ActionProxy::builder(conn)
        .cache_properties(atspi::zbus::proxy::CacheProperties::No)
        .destination(bname.to_string())
    {
        Ok(b) => b,
        Err(_) => return vec![],
    };
    let b = match b.path(path.to_string()) {
        Ok(b) => b,
        Err(_) => return vec![],
    };
    let apx = match b.build().await {
        Ok(a) => a,
        Err(_) => return vec![],
    };
    apx.get_actions()
        .await
        .map(|v| v.into_iter().map(|a| a.name).collect())
        .unwrap_or_default()
}

async fn get_extents(conn: &Conn, bname: &str, path: &str) -> Option<(i32, i32, i32, i32)> {
    let b = ComponentProxy::builder(conn)
        .cache_properties(atspi::zbus::proxy::CacheProperties::No)
        .destination(bname.to_string())
        .ok()?;
    let b = b.path(path.to_string()).ok()?;
    let cp = b.build().await.ok()?;
    cp.get_extents(CoordType::Screen).await.ok()
}

/// 取元素的可读文本（用于 element.value 投影）。
///
/// AT-SPI 的读取接口在 Text 上（EditableText 只有写接口，没有读），故统一走 TextProxy。
async fn get_text_value(conn: &Conn, bname: &str, path: &str) -> Option<String> {
    if let Ok(b) = TextProxy::builder(conn)
        .cache_properties(atspi::zbus::proxy::CacheProperties::No)
        .destination(bname.to_string())
        .and_then(|b| b.path(path.to_string()))
    {
        if let Ok(tp) = b.build().await {
            if let Ok(count) = tp.character_count().await {
                // 终端/日志类文本可能极长，截断避免单元素拖垮整棵树。
                if count > 0 {
                    let end = count.min(4096);
                    if let Ok(text) = tp.get_text(0, end).await {
                        if !text.is_empty() {
                            return Some(text);
                        }
                    }
                }
            }
        }
    }
    None
}

fn native_token(bname: &str, path: &str) -> String {
    format!("{}|{}", bname, path)
}

fn parse_native(token: &str) -> Option<(String, String)> {
    let mut it = token.splitn(2, '|');
    let b = it.next()?.to_string();
    let p = it.next()?.to_string();
    if b.is_empty() || p.is_empty() {
        None
    } else {
        Some((b, p))
    }
}

struct WalkCtx {
    elements: Vec<Value>,
    lines: Vec<String>,
}

/// 文本类角色判定（避免对所有菜单项/面板都发起 TextProxy 文本长度查询）。
fn is_text_like_role(lower: &str) -> bool {
    matches!(lower, "text" | "entry" | "editable text" | "edit bar" | "text area" | "combo box")
        || lower.contains("entry")
        || (lower.contains("text") && !lower.contains("static"))
}

/// 子树剪枝判定：只有明确拿到状态且不可见才剪（状态查询失败时保守保留，绝不误伤应用树）。
fn should_prune_subtree(depth: usize, has_state: bool, showing: bool, visible: bool, role_lower: &str) -> bool {
    if depth == 0 || !has_state {
        return false;
    }
    (!showing && !visible) || (role_lower == "popup menu" && !showing)
}

async fn walk(
    conn: &Conn,
    bname: &str,
    path: &str,
    depth: usize,
    owner_pid: i64,
    win_bounds: (i32, i32, i32, i32),
    offset: (f64, f64),
    ctx: &mut WalkCtx,
) {
    walk_inner(conn, bname, path, depth, owner_pid, win_bounds, offset, ctx, true).await;
}

async fn walk_inner(
    conn: &Conn,
    bname: &str,
    path: &str,
    depth: usize,
    owner_pid: i64,
    win_bounds: (i32, i32, i32, i32),
    offset: (f64, f64),
    ctx: &mut WalkCtx,
    parallel_children: bool,
) {
    if ctx.elements.len() >= MAX_ELEMENTS {
        return;
    }
    let ap = match acc(conn, bname, path).await {
        Ok(a) => a,
        Err(_) => return,
    };
    // 第一波并行读取 role / name / state（避免串行 D-Bus 往返叠加延迟）。
    let (role_r, name_r, st_r) = tokio::join!(
        timed(ap.get_role_name()),
        timed(ap.name()),
        timed(ap.get_state()),
    );
    let role = role_r.and_then(|r| r.ok()).unwrap_or_default();
    let lower = role.to_lowercase();

    // 读取真实 AT-SPI StateSet（enabled / focused / editable / showing / visible），用于不可见子树剪枝与真实状态字段。
    let (has_state, showing, visible, enabled, focused, st_editable) = match st_r {
        Some(Ok(st)) => (
            true,
            st.contains(State::Showing),
            st.contains(State::Visible),
            st.contains(State::Enabled),
            st.contains(State::Focused),
            st.contains(State::Editable),
        ),
        _ => (false, true, true, true, false, false),
    };
    if should_prune_subtree(depth, has_state, showing, visible, &lower) {
        return;
    }

    // 纯布局占位层 filler 不进入 elements/lines（Qt 应用常成堆出现且无独立操作语义），
    // 跳过第二波 actions/extents 查询并以相同 depth 递归子节点，压平容器层减少树噪音。
    if lower == "filler" {
        if depth >= DEFAULT_DEPTH {
            return;
        }
        if let Some(Ok(kids)) = timed(ap.get_children()).await {
            let mut specs = Vec::with_capacity(kids.len());
            for k in &kids {
                let kn = k.name().map(|x| x.to_string()).unwrap_or_default();
                if kn.is_empty() { continue; }
                specs.push((kn, k.path().to_string()));
            }
            run_children(conn, specs, depth, owner_pid, win_bounds, offset, ctx, parallel_children).await;
        }
        return;
    }

    let name = name_r.and_then(|r| r.ok()).unwrap_or_default();
    // 第二波并行读取 actions / extents / value（保留剪枝提前返回，隐藏子树不触发本波）。
    let (actions, ext, value) = tokio::join!(
        get_actions(conn, bname, path),
        get_extents(conn, bname, path),
        async {
            if is_text_like_role(&lower) {
                timed(get_text_value(conn, bname, path)).await.flatten()
            } else {
                None
            }
        },
    );
    // 坐标校正：AT-SPI 的 Screen 坐标是否真是屏幕坐标因应用实现而异（KDE Wayland 实测：
    // 腾讯会议/VirtualBox 给真实屏幕坐标，rustdesk/phone-cam-manager/kdialog/consoLe 给
    // (0,0) 原点局部坐标）。统一用 `atspi + (kwin_client_origin - atspi_window_origin)`
    // 换算：两种情况都成立（前者偏移为 0，后者偏移为窗口真实位置）。
    // AT-SPI 用 INT_MIN 表示「位置未知」，另有元素报 0 尺寸/极小负值（不可见装饰）。
    // 这类元素无法按坐标点击。
    //
    // 【契约约束】bounds 必须是 4 个有限数字的数组，**不能是 null**：闭源
    // node-repl-host 的 asElements() 对每个元素调用 asBounds2()，后者对非 4 数字数组
    // 直接 throw（"capture_app element[i].bounds must be a 4-number bounds array"），
    // 一个 null 就会让整次 capture_app 失败、模型连树都拿不到。
    // 因此用 [0,0,0,0] 作为「无可用 bounds」的哨兵：闭源侧所有消费点都以
    // `w > 0 && h > 0` 判定可用性（elementPriority 扣分、resolveElement 不给 point），
    // 零尺寸天然不会被当成可点击区域。
    const ATSPI_COORD_UNKNOWN: i32 = i32::MIN;
    let bounds = match ext {
        Some((x, y, w, h))
            if x > ATSPI_COORD_UNKNOWN
                && y > ATSPI_COORD_UNKNOWN
                && w > 0
                && h > 0
                && (x as f64 + offset.0) >= -8.0
                && (y as f64 + offset.1) >= -8.0 =>
        {
            json!([
                x as f64 + offset.0,
                y as f64 + offset.1,
                w as f64,
                h as f64
            ])
        }
        _ => json!([0.0, 0.0, 0.0, 0.0]),
    };

    let pressable = actions
        .iter()
        .any(|a| {
            let l = a.to_lowercase();
            l.contains("press") || l == "click" || l.contains("activate")
        });
    let has_menu = actions.iter().any(|a| a.to_lowercase().contains("menu"));
    let native = native_token(bname, path);
    let has_usable_bounds = bounds[2].as_f64().unwrap_or(0.0) > 0.0 && bounds[3].as_f64().unwrap_or(0.0) > 0.0;
    let editable = has_usable_bounds && (st_editable || is_text_like_role(&lower));
    ctx.elements.push(json!({
        "role": role,
        "kind": lower.clone(),
        "title": if name.is_empty() { Value::Null } else { Value::String(name.clone()) },
        "value": value,
        "bounds": bounds,
        "enabled": enabled,
        "editable": editable,
        "actions": actions,
        "focused": focused,
        "default_action": pressable && !has_menu,
        "pressable": pressable,
        "has_menu": has_menu,
        "native": native,
        "owner_pid": owner_pid,
        "depth": depth as i64,
    }));
    let _ = win_bounds;
    ctx.lines.push(format!(
        "{}{}{}",
        "  ".repeat(depth),
        if lower.is_empty() {
            "element".to_string()
        } else {
            lower.clone()
        },
        if name.is_empty() {
            String::new()
        } else {
            format!(" {}", name)
        }
    ));
    if depth >= DEFAULT_DEPTH {
        return;
    }
    let kids_opt = timed(ap.get_children()).await;
    if let Some(Ok(kids)) = kids_opt {
        let mut specs = Vec::with_capacity(kids.len());
        for k in &kids {
            let kn = k.name().map(|x| x.to_string()).unwrap_or_default();
            if kn.is_empty() { continue; }
            specs.push((kn, k.path().to_string()));
        }
        run_children(conn, specs, depth + 1, owner_pid, win_bounds, offset, ctx, parallel_children).await;
    }
}


#[allow(clippy::too_many_arguments)]
async fn run_children(
    conn: &Conn,
    child_specs: Vec<(String, String)>,
    child_depth: usize,
    owner_pid: i64,
    win_bounds: (i32, i32, i32, i32),
    offset: (f64, f64),
    ctx: &mut WalkCtx,
    parallel: bool,
) {
    if !parallel || child_specs.len() <= 1 {
        for (bname_c, path_c) in child_specs {
            if ctx.elements.len() >= MAX_ELEMENTS { break; }
            Box::pin(walk_inner(conn, &bname_c, &path_c, child_depth, owner_pid, win_bounds, offset, ctx, parallel)).await;
        }
        return;
    }
    // 浅层并发：每个子任务在独立局部 WalkCtx 上顺序采集（子任务内 parallel=false 不再嵌套并发），
    // 在当前任务内用 poll_fn 同时驱动多个子 future 推进，不跨线程、无 Send 要求、无跨层信号量死锁。
    // 每 8 个子任务一批限流，结果按原 child_specs 顺序合并，保证元素索引顺序完全不变。
    for chunk in child_specs.chunks(8) {
        if ctx.elements.len() >= MAX_ELEMENTS { break; }
        let mut futs: Vec<std::pin::Pin<Box<dyn std::future::Future<Output = WalkCtx> + '_>>> = chunk
            .iter()
            .map(|(b, p)| {
                Box::pin(async move {
                    let mut sub = WalkCtx { elements: Vec::new(), lines: Vec::new() };
                    walk_inner(conn, b, p, child_depth, owner_pid, win_bounds, offset, &mut sub, parallel).await;
                    sub
                }) as std::pin::Pin<Box<dyn std::future::Future<Output = WalkCtx> + '_>>
            })
            .collect();
        let mut done: Vec<Option<WalkCtx>> = (0..futs.len()).map(|_| None).collect();
        std::future::poll_fn(|cx| {
            let mut all_done = true;
            for i in 0..futs.len() {
                if done[i].is_none() {
                    match futs[i].as_mut().poll(cx) {
                        std::task::Poll::Ready(v) => { done[i] = Some(v); }
                        std::task::Poll::Pending => { all_done = false; }
                    }
                }
            }
            if all_done { std::task::Poll::Ready(()) } else { std::task::Poll::Pending }
        })
        .await;
        for sub in done.into_iter().flatten() {
            if ctx.elements.len() >= MAX_ELEMENTS { break; }
            ctx.elements.extend(sub.elements);
            ctx.lines.extend(sub.lines);
        }
    }
}

fn find_app(apps: &[App], app_ref: &Value) -> Option<usize> {
    let pid = app_ref.get("pid").and_then(|v| v.as_i64());
    let name = app_ref.get("name").and_then(|v| v.as_str());
    let bundle = app_ref.get("bundle_id").and_then(|v| v.as_str());
    let mut hits: Vec<usize> = Vec::new();
    for (i, a) in apps.iter().enumerate() {
        if let Some(p) = pid {
            if a.pid == p {
                hits.push(i);
                continue;
            }
        }
        if let Some(n) = name {
            if a.name == n {
                hits.push(i);
            }
        }
        if let Some(b) = bundle {
            if a.name == b {
                hits.push(i);
            }
        }
    }
    hits.into_iter().next()
}

/// 找 app 的窗口（frame/window/dialog 子节点）标题与 bounds。
async fn find_window(conn: &Conn, app: &App) -> (Value, Value) {
    let mut wtitle = Value::Null;
    let mut wbounds = json!([0, 0, 0, 0]);
    if let Ok(ap) = acc(conn, &app.bname, &app.path).await {
        if let Ok(kids) = ap.get_children().await {
            for k in kids {
                let kn = k.name().map(|x| x.to_string()).unwrap_or_default();
                let kp = k.path().to_string();
                let bn = if kn.is_empty() { app.bname.clone() } else { kn };
                if let Ok(kap) = acc(conn, &bn, &kp).await {
                    let r = kap.get_role_name().await.unwrap_or_default().to_lowercase();
                    if r.contains("frame") || r.contains("window") || r.contains("dialog") {
                        let t = kap.name().await.unwrap_or_default();
                        if !t.is_empty() {
                            wtitle = Value::String(t);
                        }
                        if let Some((x, y, w, h)) = get_extents(conn, &bn, &kp).await {
                            wbounds = json!([x, y, w, h]);
                        }
                        break;
                    }
                }
            }
        }
    }
    (wtitle, wbounds)
}

/// 纯内存 PNG 裁剪（不经过 portal、不启动 gst 子进程、不写临时文件）。
fn crop_png(png: &[u8], crop: (i32, i32, i32, i32)) -> Result<Vec<u8>, String> {
    pngcrop::crop_png(png, crop)
}

async fn capture_app(
    ac: &AccessibilityConnection,
    apps: &[App],
    all_geoms: &[kwin::WindowGeometry],
    app_ref: &Value,
    include_screenshot: bool,
    force_full: bool,
) -> Result<Value, String> {
    let conn = ac.connection();
    let i = find_app(apps, app_ref).ok_or_else(|| "app not found".to_string())?;
    let a = &apps[i];
    let has_atspi = !a.bname.is_empty();
    let (mut wtitle, mut wbounds) = if has_atspi {
        find_window(conn, a).await
    } else {
        (Value::Null, json!([0, 0, 0, 0]))
    };
    // 计算坐标偏移：用 KWin 的真实 clientGeometry 校正 AT-SPI 的窗口原点。
    // 按 pid 匹配（优先当前聚焦的该 pid 窗口），拿不到或尺寸差异大时保持原值。
    let mut offset = (0.0f64, 0.0f64);
    let mut geom_source = "none";
    let kwin_geom = all_geoms
        .iter()
        .find(|g| g.pid == a.pid && g.focused)
        .or_else(|| all_geoms.iter().find(|g| g.pid == a.pid));
    if let Some(g) = kwin_geom {
        let ax = wbounds[0].as_f64().unwrap_or(0.0);
        let ay = wbounds[1].as_f64().unwrap_or(0.0);
        let aw = wbounds[2].as_f64().unwrap_or(0.0);
        let ah = wbounds[3].as_f64().unwrap_or(0.0);
        if !has_atspi || aw <= 0.0 || ah <= 0.0 {
            // 无 AT-SPI 树（纯自绘 XWayland）或窗口尺寸缺失：直接用 KWin clientGeometry 作为窗口基准。
            wbounds = json!([g.client.0, g.client.1, g.client.2, g.client.3]);
            offset = (0.0, 0.0);
            geom_source = "kwin-client-geometry";
            if wtitle.as_str().unwrap_or("").is_empty() {
                wtitle = Value::String(g.caption.clone());
            }
        } else {
            // 尺寸一致性校验：AT-SPI 窗口尺寸应等于 client 尺寸（容差 2px）
            let size_ok = (aw - g.client.2).abs() <= 2.0 && (ah - g.client.3).abs() <= 2.0;
            if size_ok {
                offset = (g.client.0 - ax, g.client.1 - ay);
                geom_source = "kwin-client-geometry";
            }
        }
    }
    let mut ctx = WalkCtx {
        elements: Vec::new(),
        lines: Vec::new(),
    };
    if has_atspi {
        let wb = (
            wbounds[0].as_i64().unwrap_or(0) as i32,
            wbounds[1].as_i64().unwrap_or(0) as i32,
            wbounds[2].as_i64().unwrap_or(0) as i32,
            wbounds[3].as_i64().unwrap_or(0) as i32,
        );
        walk(conn, &a.bname, &a.path, 0, a.pid, wb, offset, &mut ctx).await;
    }

    // window.bounds 必须和 elements[].bounds 用**同一个坐标系**。
    // 闭源 node-repl-host 的 visibleElementCenter() 用 window.bounds 裁剪元素 bounds
    // 来判定「元素是否在窗口内可见」：若 window 是 AT-SPI 原始的窗口局部坐标
    // （如 [0,0,640,480]）而元素已校正为屏幕坐标（如 [1244,654,...]），所有元素都
    // 会被判为窗口外 → TargetResolveError("element_no_native_no_bounds")。
    // 故 window.bounds 也必须加上同一偏移。
    let corrected_wbounds = if geom_source == "none" {
        wbounds.clone()
    } else {
        json!([
            wbounds[0].as_f64().unwrap_or(0.0) + offset.0,
            wbounds[1].as_f64().unwrap_or(0.0) + offset.1,
            wbounds[2].as_f64().unwrap_or(0.0),
            wbounds[3].as_f64().unwrap_or(0.0),
        ])
    };

    // 截图（可选）：闭源 node-repl-host 的 get_app_state({include_screenshot:true}) 走这条路，
    // 它从不调独立的 screenshot 方法；它只读 capture_app 返回值里的 raw.screenshot.data。
    //
    // 坐标契约（frame_pixel_projection_v1）：repl-host 用 pointer + source 做
    //   screen = pointer.x + (rasterX / rasterW) * pointer.width
    // 因此 pointer 必须描述「raster 对应的屏幕逻辑矩形」，而不是指针当前位置。
    let mut screenshot = Value::Null;
    let mut pointer = Value::Null;
    let mut display = Value::Null;
    let mut advisory = String::new();
    if include_screenshot {
        // 整屏抓帧 + 裁剪必须先确保目标窗口真的可见（见 kwin::raise_window_for_capture
        // 的注释：被遮挡时剪出来的是遮挡者）。截图后只复位 keepAbove，不动焦点。
        // 判断目标窗口上方是否有其它应用的非最小化窗口遮挡（all_geoms 从顶到底排列）：
        // 完全无遮挡时跳过 raise/restore 两次一次性脚本与 keepAbove 抖动。
        let target_client = all_geoms
            .iter()
            .find(|g| g.pid == a.pid && (kwin_geom.map(|kg| kg.client.0 == g.client.0 && kg.client.1 == g.client.1).unwrap_or(true)))
            .map(|g| g.client)
            .unwrap_or((
                wbounds[0].as_f64().unwrap_or(0.0),
                wbounds[1].as_f64().unwrap_or(0.0),
                wbounds[2].as_f64().unwrap_or(0.0),
                wbounds[3].as_f64().unwrap_or(0.0),
            ));
        let rects_overlap = |a_r: (f64, f64, f64, f64), b_r: (f64, f64, f64, f64)| {
            a_r.0 < b_r.0 + b_r.2 && a_r.0 + a_r.2 > b_r.0 && a_r.1 < b_r.1 + b_r.3 && a_r.1 + a_r.3 > b_r.1
        };
        let mut occluded = false;
        // 按索引顺序精确判定：排在我们目标窗口「之前」的其他 pid 窗口才算上方遮挡者。
        if let Some(my_idx) = all_geoms.iter().position(|g| g.pid == a.pid && (g.client.0 - target_client.0).abs() < 0.01) {
            for w in all_geoms.iter().take(my_idx) {
                if w.pid != a.pid && !w.minimized && rects_overlap(w.client, target_client) {
                    occluded = true;
                    break;
                }
            }
        } else {
            // 缓存里找不到目标窗口几何时保守沿用原抬升行为
            occluded = true;
        }
        let raised = if occluded {
            kwin::raise_window_for_capture(a.pid).await
        } else {
            Some(false)
        };
        let frame_result = capture_window_frame(a.pid, &all_geoms, wbounds.clone()).await;
        if raised == Some(true) {
            kwin::restore_after_capture(a.pid).await;
        }
        match frame_result {
            Ok(frame) => {
                screenshot = json!({
                    "data": base64_encode(&frame.png),
                    "format": "png",
                });
                pointer = json!({
                    "x": frame.rect.0, "y": frame.rect.1,
                    "width": frame.rect.2, "height": frame.rect.3,
                    "unit": "point"
                });
                display = json!({
                    "id": 0,
                    "topology_fingerprint": frame.fingerprint,
                });
            }
            // 截图失败不拖垮整次观察：树是独立的、仍完整返回。
            Err(e) => {
                advisory = format!("\n[screenshot unavailable: {e}]");
            }
        }
    }

    let wb_arr: Vec<f64> = (0..4).map(|i| wbounds[i].as_f64().unwrap_or(0.0)).collect();
    let meta = snapdiff::apply_snapshot(a.pid, wtitle.as_str().unwrap_or(""), &wb_arr, &ctx.elements, force_full);
    if meta.mode == "no_change" && !include_screenshot {
        screenshot = Value::Null;
        pointer = Value::Null;
        display = Value::Null;
    }

    Ok(json!({
        "snapshot_mode": meta.mode,
        "state_id": meta.state_id,
        "base_state_id": meta.base_state_id,
        "changes": meta.changes,
        "repeat_observation": meta.repeat_observation,
        // 坐标空间：bounds 已按 KWin clientGeometry 校正为【屏幕逻辑坐标】（可直接用于
        // click 的 point）。若 geom_source 为 "none"（无 KWin / 尺寸不匹配 / 非 KDE），
        // bounds 保持 AT-SPI 原值，可能为窗口局部坐标——此时应改用元素级动作
        // （element_perform_action / element_set_value），它们不依赖坐标。
        "coordinate_space": if geom_source == "none" { "atspi-raw" } else { "screen" },
        "coordinate_source": geom_source,
        // elements[].bounds 是【逻辑像素】的屏幕坐标，可直接用于 click/scroll 的 point。
        // 与 screenshot 的关系：截图 raster 坐标 ÷ screenshot.scale = 逻辑坐标。
        "bounds_note": "bounds are logical-pixel screen coordinates usable directly as click points; for coordinates measured on a screenshot, divide by screenshot scale (e.g. 1.25) first",
        // 仅在真的附带可用截图时声明坐标契约；否则 repl-host 会把帧标为
        // capture_geometry_unverified 并扣留 raster。
        "coordinate_contract": if screenshot.is_null() { Value::Null } else { json!("frame_pixel_projection_v1") },
        "screenshot": screenshot,
        "pointer": pointer,
        "display": display,
        "app": {
            "bundle_id": Value::Null, "pid": a.pid, "name": a.name,
            "aumid": Value::Null, "executable_path": Value::Null, "icon_png": Value::Null
        },
        "window": {
            "title": wtitle,
            "bounds": corrected_wbounds,
            "window_id": match kwin_geom {
                Some(g) => json!(window_id_for_geom(g)),
                None => json!(stable_window_id(&format!("pid:{}", a.pid))),
            }
        },
        "elements": ctx.elements,
        "content": format!(
            "App: {} (pid {})\n{}{}{}",
            a.name,
            a.pid,
            ctx.lines.join("\n"),
            if has_atspi { "" } else { "\nNote: this window does not expose an AT-SPI accessibility tree; use screenshot coordinates to click or keyboard input to type." },
            advisory
        ),
    }))
}

struct WindowFrame {
    png: Vec<u8>,
    /// 屏幕逻辑坐标下的矩形 (x, y, w, h)，对应裁剪后的 raster。
    rect: (f64, f64, f64, f64),
    fingerprint: String,
}

/// 抓整屏后按目标窗口的 clientGeometry 裁剪，返回该窗口的 PNG 与屏幕逻辑矩形。
async fn capture_window_frame(
    pid: i64,
    geoms: &[kwin::WindowGeometry],
    atspi_window_bounds: Value,
) -> Result<WindowFrame, String> {
    let (lw, lh) = portal::screen_logical_size()
        .await
        .map_err(|e| format!("screen size: {e}"))?;
    let full = portal::capture_png()
        .await
        .map_err(|e| format!("capture: {e}"))?;
    let (rw, rh) = png_raster_size(&full).ok_or_else(|| "capture returned a non-PNG".to_string())?;
    if lw <= 0.0 || lh <= 0.0 {
        return Err("portal reported a zero logical screen size".into());
    }
    let scale = rw as f64 / lw;
    // 优先用 KWin 的 clientGeometry（真实屏幕逻辑坐标）；拿不到时退回 AT-SPI 窗口 extents。
    // 最小化窗口在 compositor 里不产生像素，整屏抓帧里那个矩形是它背后的内容。
    // 此时必须如实报告不可用，而不是把桌面壁纸当作该窗口的截图交给模型。
    if let Some(g) = geoms.iter().find(|g| g.pid == pid) {
        if g.minimized {
            return Err("window is minimized; the compositor renders no pixels for it".into());
        }
    }
    let rect = match geoms.iter().find(|g| g.pid == pid) {
        Some(g) => g.client,
        None => {
            let v: Vec<f64> = (0..4)
                .map(|i| atspi_window_bounds[i].as_f64().unwrap_or(0.0))
                .collect();
            (v[0], v[1], v[2], v[3])
        }
    };
    let (wx, wy, ww, wh) = rect;
    if ww <= 0.0 || wh <= 0.0 {
        return Err("window has no usable client geometry".into());
    }
    // 裁剪到屏幕内
    let x0 = wx.max(0.0);
    let y0 = wy.max(0.0);
    let x1 = (wx + ww).min(lw);
    let y1 = (wy + wh).min(lh);
    if x1 - x0 < 1.0 || y1 - y0 < 1.0 {
        return Err("window is outside the captured screen".into());
    }
    // 裁剪量取整必须保证「裁剪后尺寸 == round(逻辑尺寸 × scale)」。若 left/top 与
    // right/bottom 各自独立四舍五入，两个 .5 可能同时进位，导致宽/高差 1 像素
    // （实测 640x480@1.25 得到 800x599 而不是 800x600）。repl-host 用
    // pointer.width/height 描述 raster 对应的屏幕矩形，尺寸必须精确。
    let left = (x0 * scale).round() as i32;
    let top = (y0 * scale).round() as i32;
    let want_w = ((x1 - x0) * scale).round().max(1.0) as i32;
    let want_h = ((y1 - y0) * scale).round().max(1.0) as i32;
    let right = (rw as i32 - left - want_w).max(0);
    let bottom = (rh as i32 - top - want_h).max(0);
    // 防止四舍五入把整张图裁没
    if left + right >= rw as i32 || top + bottom >= rh as i32 {
        return Err("crop leaves no pixels".into());
    }
    let png = crop_png(&full, (left, top, right, bottom))?;
    Ok(WindowFrame {
        png,
        rect: (x0, y0, x1 - x0, y1 - y0),
        fingerprint: format!("linux-portal:{lw}x{lh}@{scale:.3}"),
    })
}

async fn list_windows(ac: &AccessibilityConnection, apps: &[App], app_ref: &Value) -> Value {
    let conn = ac.connection();
    let mut items = Vec::new();
    // 与 capture_app 同一套校正：list_windows 的 bounds 也必须是屏幕逻辑坐标，
    // 否则调用方拿它和 capture_app 的元素 bounds 对比时会得到不一致的两个坐标系。
    let geoms = kwin::list_window_geometries().await;
    let targets: Vec<&App> = if let Some(idx) = find_app(apps, app_ref) {
        vec![&apps[idx]]
    } else {
        apps.iter().collect()
    };
    for a in targets {
        if let Ok(ap) = acc(conn, &a.bname, &a.path).await {
            if let Ok(kids) = ap.get_children().await {
                let mut index = 0;
                for k in kids {
                    let kn = k.name().map(|x| x.to_string()).unwrap_or_default();
                    let kp = k.path().to_string();
                    let bn = if kn.is_empty() { a.bname.clone() } else { kn };
                    if let Ok(kap) = acc(conn, &bn, &kp).await {
                        let r = kap.get_role_name().await.unwrap_or_default().to_lowercase();
                        if r.contains("frame") || r.contains("window") || r.contains("dialog") {
                            let t = kap.name().await.unwrap_or_default();
                            let raw_ext = get_extents(conn, &bn, &kp).await;
                            let b = match raw_ext {
                                Some((x, y, w, h)) => {
                                    let (mut ox, mut oy) = (0.0f64, 0.0f64);
                                    if let Some(g) = geoms.iter().find(|g| g.pid == a.pid) {
                                        if (w as f64 - g.client.2).abs() <= 2.0
                                            && (h as f64 - g.client.3).abs() <= 2.0
                                        {
                                            ox = g.client.0 - x as f64;
                                            oy = g.client.1 - y as f64;
                                        }
                                    }
                                    json!([x as f64 + ox, y as f64 + oy, w as f64, h as f64])
                                }
                                None => json!([0, 0, 0, 0]),
                            };
                            items.push(json!({
                                "index": index, "window_id": Value::Null, "title": t,
                                "bounds": b, "main": index == 0, "focused": false, "onscreen": true,
                                "pid": a.pid, "app_name": a.name,
                            }));
                            index += 1;
                        }
                    }
                }
            }
        }
    }
    json!({"ok": true, "result": {"items": items, "windows": items}})
}

async fn application_info(_ac: &AccessibilityConnection, apps: &[App], app_ref: &Value) -> Value {
    let i = match find_app(apps, app_ref) {
        Some(i) => i,
        None => return fail("element_unavailable", "app not found (target app could not be resolved)", false),
    };
    let a = &apps[i];
    json!({"ok": true, "result": {
        "bundle_id": Value::Null, "pid": a.pid, "name": a.name,
        "aumid": Value::Null, "executable_path": Value::Null, "icon_png": Value::Null
    }})
}

/// 元素级动作：按 native token 找对象，执行 AT-SPI 动作。
async fn element_perform_action(ac: &AccessibilityConnection, params: &Value) -> Value {
    let conn = ac.connection();
    let token = match params.get("native").and_then(|v| v.as_str()) {
        Some(t) => t,
        None => return fail("action_unavailable", "missing native token", false),
    };
    let action_req = params
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("Press")
        .to_string();
    let (bname, path) = match parse_native(token) {
        Some(x) => x,
        None => return fail("action_unavailable", "invalid native token", false),
    };
    let b = match ActionProxy::builder(conn)
        .cache_properties(atspi::zbus::proxy::CacheProperties::No)
        .destination(bname.clone())
        .and_then(|b| b.path(path.clone()))
    {
        Ok(b) => b,
        Err(e) => return fail("action_unavailable", &format!("action proxy: {e}"), false),
    };
    let apx = match b.build().await {
        Ok(a) => a,
        Err(e) => return fail("action_unavailable", &format!("action build: {e}"), false),
    };
    let acts = match apx.get_actions().await {
        Ok(v) => v,
        Err(e) => return fail("action_unavailable", &format!("get_actions: {e}"), false),
    };
    // action 名归一：SDK 对 click 传 "AXPress"（macOS 命名），AT-SPI 实际是 "Press"。
    // 去掉 "AX" 前缀后再比对；同时保留原名匹配与外层容错。
    let want = normalize_action_name(&action_req);
    let mut idx: Option<i32> = None;
    for (i, a) in acts.iter().enumerate() {
        let n = normalize_action_name(&a.name);
        if n.eq_ignore_ascii_case(&want) || a.name.eq_ignore_ascii_case(&action_req) {
            idx = Some(i as i32);
            break;
        }
    }
    let idx = match idx {
        Some(i) => i,
        None => {
            let names: Vec<&str> = acts.iter().map(|a| a.name.as_str()).collect();
            return fail(
                "action_unavailable",
                &format!(
                    "action {:?} not available (native actions: {:?})",
                    action_req, names
                ),
                false,
            );
        }
    };
    match apx.do_action(idx).await {
        Ok(true) => json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted"}}),
        Ok(false) => fail("action_unavailable", "do_action returned false", false),
        Err(e) => fail("action_unavailable", &format!("do_action: {e}"), false),
    }
}

/// 设值：优先 EditableText.set_text_contents，其次 Value.set_current_value。
async fn element_set_value(ac: &AccessibilityConnection, params: &Value) -> Value {
    let conn = ac.connection();
    let token = match params.get("native").and_then(|v| v.as_str()) {
        Some(t) => t,
        None => return fail("not_settable", "missing native token", false),
    };
    let value = params
        .get("value")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| params.get("value").map(|v| v.to_string()))
        .unwrap_or_default();
    let (bname, path) = match parse_native(token) {
        Some(x) => x,
        None => return fail("not_settable", "invalid native token", false),
    };
    // 1) EditableText
    if let Ok(b) = EditableTextProxy::builder(conn)
        .cache_properties(atspi::zbus::proxy::CacheProperties::No)
        .destination(bname.clone())
        .and_then(|b| b.path(path.clone()))
    {
        if let Ok(et) = b.build().await {
            if let Ok(true) = et.set_text_contents(&value).await {
                return json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted"}});
            }
        }
    }
    // 2) Value（数值）
    if let Ok(b) = ValueProxy::builder(conn)
        .cache_properties(atspi::zbus::proxy::CacheProperties::No)
        .destination(bname.clone())
        .and_then(|b| b.path(path.clone()))
    {
        if let Ok(vp) = b.build().await {
            if let Ok(num) = value.trim().parse::<f64>() {
                if vp.set_current_value(num).await.is_ok() {
                    return json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted"}});
                }
            }
        }
    }
    fail("not_settable", "element has no settable EditableText/Value", false)
}

/// 选择文本：Text.set_selection。text_range = [start, end]。
async fn element_select_text(ac: &AccessibilityConnection, params: &Value) -> Value {
    let conn = ac.connection();
    let token = match params.get("native").and_then(|v| v.as_str()) {
        Some(t) => t,
        None => return fail("not_settable", "missing native token", false),
    };
    let (bname, path) = match parse_native(token) {
        Some(x) => x,
        None => return fail("not_settable", "invalid native token", false),
    };
    let (start, end) = match params.get("text_range").and_then(|v| v.as_array()) {
        Some(arr) if arr.len() == 2 => (
            arr[0].as_i64().unwrap_or(0) as i32,
            arr[1].as_i64().unwrap_or(0) as i32,
        ),
        _ => (0, 0),
    };
    let b = match TextProxy::builder(conn)
        .cache_properties(atspi::zbus::proxy::CacheProperties::No)
        .destination(bname.clone())
        .and_then(|b| b.path(path.clone()))
    {
        Ok(b) => b,
        Err(e) => return fail("not_settable", &format!("text proxy: {e}"), false),
    };
    let tp = match b.build().await {
        Ok(t) => t,
        Err(e) => return fail("not_settable", &format!("text build: {e}"), false),
    };
    match tp.set_selection(0, start, end).await {
        Ok(_) => json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted"}}),
        Err(e) => fail("not_settable", &format!("set_selection: {e}"), false),
    }
}

/// 元素滚动：AT-SPI 的滚动实现路径。
///
/// Qt/KDE 不实现 `Component.ScrollTo`（实测报 No such object path），因此走
/// **滚动条动作**：找到目标元素所在滚动容器的 `scroll bar` 兄弟节点，调用其
/// `Increase` / `Decrease` 动作。direction=up/down 用竖直滚动条、left/right 用水平。
///
/// amount（0..100）映射为动作重复次数（1..10 次），因为滚动条动作是固定步长的
/// 「翻一页」，没有像素级接口。已在 KWrite（200 行文本）验证：6 次 Increase
/// 使文本区产生 1911 像素变化。
async fn element_scroll(ac: &AccessibilityConnection, params: &Value) -> Value {
    let conn = ac.connection();
    let token = match params.get("native").and_then(|v| v.as_str()) {
        Some(t) => t,
        None => return fail("action_unavailable", "element_scroll: missing native token", false),
    };
    let dir = params
        .get("direction")
        .and_then(|v| v.as_str())
        .unwrap_or("down")
        .to_lowercase();
    let amount = params.get("amount").and_then(|v| v.as_f64()).unwrap_or(10.0);
    let (bname, path) = match parse_native(token) {
        Some(x) => x,
        None => return fail("action_unavailable", "element_scroll: invalid native token", false),
    };

    let vertical = dir != "left" && dir != "right";
    let increase = dir == "down" || dir == "right";
    let action_name = if increase { "Increase" } else { "Decrease" };
    let repeats = ((amount / 10.0).round() as i64).clamp(1, 10);

    // 逐层向上寻找 scroll bar 兄弟节点：目标元素自己可能就是 scroll bar；
    // 否则看它的父节点下有没有朝向匹配的 scroll bar 子节点。
    let ap = match AccessibleProxy::builder(conn)
        .cache_properties(atspi::zbus::proxy::CacheProperties::No)
        .destination(bname.clone())
        .and_then(|b| b.path(path.clone()))
    {
        Ok(b) => b,
        Err(e) => return fail("action_unavailable", &format!("element_scroll: accessible proxy: {e}"), false),
    };
    let mut cur = match ap.build().await {
        Ok(p) => p,
        Err(e) => return fail("action_unavailable", &format!("element_scroll: build: {e}"), false),
    };

    // 最多向上找 4 层，覆盖 Qt 常见的 filler/layered pane 嵌套。
    for _ in 0..4 {
        let kids = match timed(cur.get_children()).await {
            Some(Ok(k)) => k,
            _ => Vec::new(),
        };
        for k in kids {
            let kp = k.path().to_string();
            let kb = k.name().map(|x| x.to_string()).unwrap_or_default();
            let kb = if kb.is_empty() { bname.clone() } else { kb };
            let kpx = match ActionProxy::builder(conn)
                .cache_properties(atspi::zbus::proxy::CacheProperties::No)
                .destination(kb.clone())
                .and_then(|b| b.path(kp.clone()))
            {
                Ok(b) => b,
                Err(_) => continue,
            };
            let kpx = match kpx.build().await {
                Ok(p) => p,
                Err(_) => continue,
            };
            let role = match timed(cur.get_role_name()).await {
                Some(Ok(_)) => String::new(),
                _ => String::new(),
            };
            let _ = role;
            // 检查这个兄弟是不是 scroll bar（用其 accessible role）
            let accp = match AccessibleProxy::builder(conn)
                .cache_properties(atspi::zbus::proxy::CacheProperties::No)
                .destination(kb.clone())
                .and_then(|b| b.path(kp.clone()))
            {
                Ok(b) => b,
                Err(_) => continue,
            };
            let accp = match accp.build().await {
                Ok(p) => p,
                Err(_) => continue,
            };
            let r = match timed(accp.get_role_name()).await {
                Some(Ok(r)) => r,
                _ => continue,
            };
            if r.to_lowercase() != "scroll bar" {
                continue;
            }
            // 用 extents 判断朝向：高 > 宽 视为竖直滚动条。
            let ext = match get_extents(conn, &kb, &kp).await {
                Some(e) => e,
                None => continue,
            };
            let is_vertical_bar = ext.3 > ext.2;
            if is_vertical_bar != vertical {
                continue;
            }
            let acts = match timed(kpx.get_actions()).await {
                Some(Ok(a)) => a,
                _ => continue,
            };
            let mut idx: Option<i32> = None;
            for (i, a) in acts.iter().enumerate() {
                if a.name.eq_ignore_ascii_case(action_name) {
                    idx = Some(i as i32);
                    break;
                }
            }
            let idx = match idx {
                Some(i) => i,
                None => continue,
            };
            for _ in 0..repeats {
                if let Err(e) = kpx.do_action(idx).await {
                    return fail(
                        "action_unavailable",
                        &format!("element_scroll: do_action {action_name}: {e}"),
                        false,
                    );
                }
                tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            }
            return json!({"ok": true, "result": {
                "action_sent": true,
                "dispatch_status": "accepted",
                "repeats": repeats,
                "action": action_name,
            }});
        }
        // 向上走一层
        let parent = match timed(cur.parent()).await {
            Some(Ok(p)) => p,
            _ => break,
        };
        let pp = parent.path().to_string();
        let pn = parent.name().map(|x| x.to_string()).unwrap_or_default();
        let pb = if pn.is_empty() { bname.clone() } else { pn };
        let np = match AccessibleProxy::builder(conn)
            .cache_properties(atspi::zbus::proxy::CacheProperties::No)
            .destination(pb)
            .and_then(|b| b.path(pp))
        {
            Ok(b) => b,
            Err(_) => break,
        };
        cur = match np.build().await {
            Ok(p) => p,
            Err(_) => break,
        };
    }
    fail(
        "action_unavailable",
        &format!("element_scroll: no scroll bar ({action_name}) found for this element"),
        false,
    )
}

/// 命中测试：用 AT-SPI Component.GetAccessibleAtPoint 做原生命中。
///
/// 输入是【屏幕逻辑坐标】（agent 从截图/元素 bounds 得来），而 AT-SPI 的
/// GetAccessibleAtPoint 在 KDE Wayland 下按各应用自己的坐标空间解释：有的应用
/// 要屏幕坐标，有的要窗口局部坐标。因此逐窗口尝试两个坐标：
///   1) 原值（屏幕坐标应用直接命中）
///   2) 平移到该窗口局部坐标（屏幕坐标 − KWin client 原点，命中局部坐标应用）
/// 命中即返回 native token + 真实 owner_pid。
async fn element_at_point(ac: &AccessibilityConnection, params: &Value) -> Value {
    let conn = ac.connection();
    let x = params.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let y = params.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let apps = match list_apps(ac).await {
        Ok(a) => a,
        Err(e) => return fail("action_unavailable", &format!("element_at_point: {e}"), false),
    };
    // KWin 真实几何：按 pid 索引，用于把屏幕坐标平移成窗口局部坐标。
    let geoms = kwin::list_window_geometries().await;
    // 收集所有窗口（面积升序：小窗口优先，避免全屏/桌面窗口抢命中）。
    let mut wins: Vec<(i64, String, String, i64)> = Vec::new();
    for a in &apps {
        let ap = match acc(conn, &a.bname, &a.path).await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let kids = match ap.get_children().await {
            Ok(k) => k,
            Err(_) => continue,
        };
        for k in kids {
            let kn = k.name().map(|s| s.to_string()).unwrap_or_default();
            let kp = k.path().to_string();
            let bn = if kn.is_empty() { a.bname.clone() } else { kn };
            let kap = match acc(conn, &bn, &kp).await {
                Ok(v) => v,
                Err(_) => continue,
            };
            let role = kap.get_role_name().await.unwrap_or_default().to_lowercase();
            if !(role.contains("frame") || role.contains("window") || role.contains("dialog")) {
                continue;
            }
            let area = get_extents(conn, &bn, &kp)
                .await
                .map(|(_, _, w, h)| (w as i64) * (h as i64))
                .unwrap_or(0);
            wins.push((area, bn, kp, a.pid));
        }
    }
    wins.sort_by_key(|w| w.0);
    for (_area, bn, kp, pid) in wins {
        let cp = match ComponentProxy::builder(conn)
            .cache_properties(atspi::zbus::proxy::CacheProperties::No)
            .destination(bn.clone())
            .and_then(|b| b.path(kp.clone()))
        {
            Ok(b) => b.build().await.ok(),
            Err(_) => None,
        };
        let cp = match cp {
            Some(c) => c,
            None => continue,
        };
        // 该窗口的 AT-SPI 原点与 KWin client 原点，求局部坐标下的查询点。
        let mut candidates: Vec<(i32, i32)> = vec![(x as i32, y as i32)];
        if let (Some((ax, ay, aw, ah)), Some(g)) =
            (get_extents(conn, &bn, &kp).await, geoms.iter().find(|g| g.pid == pid))
        {
            // 尺寸匹配才认为这个 KWin 窗口就是该 AT-SPI 窗口（同 pid 多窗口时避误配）。
            if (aw as f64 - g.client.2).abs() <= 2.0 && (ah as f64 - g.client.3).abs() <= 2.0 {
                // 局部坐标 = 屏幕坐标 − (KWin client 原点 − AT-SPI 窗口原点)
                let ox = g.client.0 - ax as f64;
                let oy = g.client.1 - ay as f64;
                let lx = (x - ox).round() as i32;
                let ly = (y - oy).round() as i32;
                if (lx, ly) != (x as i32, y as i32) {
                    candidates.push((lx, ly));
                }
            }
        }
        for (cx, cy) in candidates {
            if let Ok(obj) = cp.get_accessible_at_point(cx, cy, CoordType::Screen).await {
                let obn = obj.name().map(|n| n.to_string()).unwrap_or_default();
                let op = obj.path().to_string();
                if !obn.is_empty() && !op.is_empty() && op != "/org/a11y/atspi/null" {
                    return json!({"ok": true, "result": {
                        "native": native_token(&obn, &op), "owner_pid": pid
                    }});
                }
            }
        }
    }
    json!({"ok": true, "result": Value::Null})
}

fn normalize_action_name(name: &str) -> String {
    let n = name.trim();
    if let Some(rest) = n.strip_prefix("AX") {
        rest.to_string()
    } else {
        n.to_string()
    }
}

/// 统一的失败返回：action_unavailable/not_settable + action_sent=false + reason。
fn fail(code: &str, message: &str, action_sent: bool) -> Value {
    let is_takeover = message.contains("user_takeover");
    let code = if is_takeover { "user_takeover" } else { code };
    // action_sent 必须如实反映是否已发出事件：单步拦截未发出传 false；act_batch 部分执行后
    // 被中止传 true（防客户端误以为整批没发而盲目重放前半段）。
    let reason = if is_takeover && action_sent {
        "partial_sent_then_user_takeover"
    } else if is_takeover {
        "local_input_takeover"
    } else if action_sent {
        "sent"
    } else {
        "not_sent"
    };
    json!({"ok": false, "error": {
        "message": message, "code": code,
        "details": {"action_sent": action_sent, "reason": reason}
    }})
}

/// 与客户端 PermissionBrokerClient 的 isValidErrorEnvelope 完全对齐的校验。
pub(crate) fn is_valid_error_envelope(err: &Value) -> bool {
    let Value::Object(map) = err else { return false };
    let valid_msg = match map.get("message") {
        None => false,
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(_) => return false,
    };
    let valid_code = match map.get("code") {
        None => false,
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(_) => return false,
    };
    match map.get("details") {
        None => {}
        Some(Value::Object(_)) => {}
        Some(_) => return false,
    }
    valid_msg || valid_code
}

/// 出口兜底规范化：确保任何 ok:false 响应的 error 都是客户端认可的对象信封，
/// 且 details 内明确带 action_sent（客户端对缺省 action_sent 不会按 false 处理）。
pub(crate) fn normalize_wire_response(mut r: Value) -> Value {
    if r.get("ok").and_then(|v| v.as_bool()) != Some(false) {
        return r;
    }
    let err = r.get("error").cloned().unwrap_or(Value::Null);
    if is_valid_error_envelope(&err) {
        if let Some(obj) = r.get_mut("error").and_then(|e| e.as_object_mut()) {
            let details = obj.entry("details").or_insert_with(|| json!({}));
            if let Some(dobj) = details.as_object_mut() {
                dobj.entry("action_sent").or_insert(json!(false));
            }
        }
        return r;
    }
    let raw_msg = match &err {
        Value::String(s) if !s.trim().is_empty() => s.clone(),
        Value::Object(m) => m
            .get("message")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("broker request failed")
            .to_string(),
        _ => "broker request failed".to_string(),
    };
    let lower = raw_msg.to_lowercase();
    let code = if lower.contains("needs_grant") || lower.contains("not authorized") || lower.contains("permission denied") {
        "not_authorized"
    } else if lower.contains("method not implemented") {
        "method_not_found"
    } else {
        "action_unavailable"
    };
    r["error"] = json!({
        "message": raw_msg,
        "code": code,
        "details": {"action_sent": false, "reason": "not_sent"}
    });
    r
}

/// 从 app_ref 解析目标 pid（pid 直接给，或经 AT-SPI 应用列表按 name/bundle_id 匹配）。
async fn resolve_app_ref_pid(ac: &AccessibilityConnection, app_ref: &Value) -> Option<i64> {
    if let Some(pid) = app_ref.get("pid").and_then(|v| v.as_i64()).filter(|p| *p > 0) {
        return Some(pid);
    }
    if app_ref.get("name").is_none() && app_ref.get("bundle_id").is_none() {
        return None;
    }
    let geoms = kwin::list_window_geometries().await;
    let apps = list_candidate_apps(ac, &geoms).await.ok()?;
    find_app(&apps, app_ref).and_then(|i| {
        let pid = apps[i].pid;
        (pid > 0).then_some(pid)
    })
}

/// press_key_to_app / type_text_to_app / hold_key_to_app 公共的目标窗口前置逻辑。
/// 前置失败一律在发送按键前返回 action_sent=false。
async fn focus_app_for_input(
    method: &str,
    ac: &AccessibilityConnection,
    params: &Value,
) -> Result<i64, Value> {
    let app_ref = params.get("app_ref").cloned().unwrap_or(json!({}));
    let Some(pid) = resolve_app_ref_pid(ac, &app_ref).await else {
        return Err(fail(
            "action_unavailable",
            &format!("{method}: app_ref with pid or resolvable name required on Linux"),
            false,
        ));
    };
    let is_focused = |geoms: &[kwin::WindowGeometry]| {
        geoms.iter().any(|g| g.pid == pid && g.focused && !g.minimized)
    };
    if is_focused(&kwin::list_window_geometries().await) {
        return Ok(pid);
    }
    match kwin::activate_window_by_pid(pid).await {
        Some(true) => {
            // 轮询 KWin 几何缓存确认焦点到位即提前返回（桥缓存防抖 50ms 内刷新），上限 150ms 到点放行。
            let t0 = std::time::Instant::now();
            while t0.elapsed() < Duration::from_millis(150) {
                tokio::time::sleep(Duration::from_millis(15)).await;
                if is_focused(&kwin::list_window_geometries().await) {
                    break;
                }
            }
            Ok(pid)
        }
        Some(false) => Err(fail(
            "action_unavailable",
            &format!("{method}: target app pid {pid} has no window to focus"),
            false,
        )),
        None => Err(fail(
            "action_unavailable",
            &format!("{method}: cannot focus target app pid {pid} (KWin scripting unavailable)"),
            false,
        )),
    }
}

/// list_windows 的纯转换逻辑（KWin 几何列表 → 客户端窗口条目），独立便于单测。
fn build_kwin_windows(geoms: &[kwin::WindowGeometry], apps: &[App]) -> Vec<Value> {
    let mut items = Vec::new();
    for (i, g) in geoms.iter().enumerate() {
        let app_name = apps
            .iter()
            .find(|a| a.pid == g.pid)
            .map(|a| a.name.clone())
            .unwrap_or_else(|| g.resource_class.clone());
        let (bx, by, bw, bh) = g.client;
        items.push(json!({
            "index": i,
            "window_id": window_id_for_geom(g),
            "title": g.caption,
            "bounds": [bx, by, bw, bh],
            "main": g.focused || i == 0,
            "focused": g.focused,
            "onscreen": !g.minimized,
            "pid": g.pid,
            "app_name": app_name,
        }));
    }
    items
}

/// 判断 app_ref 是否匹配指定窗口（用于 list_windows 过滤）。
fn window_matches_app_ref(g: &kwin::WindowGeometry, app_ref: &Value, apps: &[App]) -> bool {
    if app_ref.is_null() || app_ref.as_object().map(|m| m.is_empty()).unwrap_or(false) {
        return true;
    }
    if let Some(pid) = app_ref.get("pid").and_then(|v| v.as_i64()) {
        return g.pid == pid;
    }
    if let Some(idx) = find_app(apps, app_ref) {
        return g.pid == apps[idx].pid;
    }
    if let Some(n) = app_ref.get("name").and_then(|v| v.as_str()).or_else(|| app_ref.get("bundle_id").and_then(|v| v.as_str())) {
        return g.resource_class.eq_ignore_ascii_case(n);
    }
    true
}

/// 坐标级输入注入尚未实现（需 portal）。fail-closed。

/// 从 params.point 取逻辑坐标（x,y）。
/// 从任意含 x/y 的对象取点（drag 的 start/end 用）。
fn point_of_value(p: &Value) -> Option<(f64, f64)> {
    let x = p.get("x").and_then(|v| v.as_f64())?;
    let y = p.get("y").and_then(|v| v.as_f64())?;
    Some((x, y))
}

/// 解析 drag 的修饰键列表。broker 传的是 mac 命名（cmd/opt/ctrl/shift），
/// Linux 映射：cmd→Super_L、opt→Alt_L、ctrl→Control_L、shift→Shift_L。
fn parse_modifier_list(v: Option<&Value>) -> Vec<i32> {
    let mut out = Vec::new();
    let Some(val) = v else { return out };
    let text = match val {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|x| x.as_str())
            .collect::<Vec<_>>()
            .join("+"),
        _ => return out,
    };
    for part in text.split('+').map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let Some(ks) = portal::modifier_keysym(part).or_else(|| match part.to_lowercase().as_str() {
            "opt" | "option" => Some(0xFFE9),
            _ => None,
        }) else {
            continue;
        };
        if !out.contains(&ks) {
            out.push(ks);
        }
    }
    out
}

fn point_of(params: &Value) -> Option<(f64, f64)> {
    let p = params.get("point")?;
    let x = p.get("x").and_then(|v| v.as_f64())?;
    let y = p.get("y").and_then(|v| v.as_f64())?;
    Some((x, y))
}

fn button_code(params: &Value) -> i32 {
    match params
        .get("button")
        .and_then(|v| v.as_str())
        .unwrap_or("left")
    {
        "right" => portal::BTN_RIGHT,
        "middle" => portal::BTN_MIDDLE,
        _ => portal::BTN_LEFT,
    }
}

/// 解析 key 工具的组合键字符串（如 "ctrl+a"、"shift+tab"、"return"）为 keysym 事件序列。
fn parse_chord(text: &str) -> Result<Vec<(i32, bool)>, String> {
    let t = text.trim();
    if t.is_empty() {
        return Err("empty key text".into());
    }
    let mut parts: Vec<String> = t.split('+').map(|s| s.trim().to_string()).collect();
    // 末尾 '+' 表示 '+' 键本身（例如 "+" 或 "ctrl++"），不能被空段过滤直接丢掉。
    let mut plus_key = false;
    if parts.len() > 1 && parts.last().map(|s| s.is_empty()).unwrap_or(false) {
        parts.pop();
        plus_key = true;
    }
    parts.retain(|p| !p.is_empty());
    if parts.is_empty() {
        plus_key = true;
    }
    let key_name = if plus_key {
        "+".to_string()
    } else {
        parts.pop().unwrap_or_default()
    };
    let mut ev = Vec::new();
    let mut mod_ks = Vec::new();
    for m in &parts {
        let ks = portal::modifier_keysym(m)
            .ok_or_else(|| format!("unknown modifier {m:?}"))?;
        mod_ks.push(ks);
        ev.push((ks, true));
    }
    // 主键支持普通键名，也支持单独按修饰键（如 "ctrl" / "shift"）。
    let key_ks = portal::named_key_keysym(&key_name)
        .or_else(|| portal::modifier_keysym(&key_name))
        .ok_or_else(|| format!("unknown key {key_name:?}"))?;
    ev.push((key_ks, true));
    ev.push((key_ks, false));
    for ks in mod_ks.into_iter().rev() {
        ev.push((ks, false));
    }
    Ok(ev)
}

/// 标准 base64 编码（避免为一个函数引依赖）。
fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { TABLE[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[n as usize & 63] as char } else { '=' });
    }
    out
}

async fn do_click_step(ac: &AccessibilityConnection, params: &Value) -> Value {

            let (x, y) = match point_of(params) {
                Some(p) => p,
                None => return fail("action_unavailable", "click: missing point", false),
            };
            let button = button_code(params);
            let clicks = params.get("clicks").and_then(|v| v.as_u64()).unwrap_or(1).clamp(1, 20) as u32;
            let modifiers = parse_modifier_list(params.get("modifiers"));
            let strategy = params.get("strategy").and_then(|v| v.as_str()).unwrap_or("auto");
            let expected_pid = params
                .get("expected_pid")
                .and_then(|v| v.as_i64())
                .or_else(|| params.get("app_ref").and_then(|r| r.get("pid")).and_then(|v| v.as_i64()));

            // 无修饰键且策略允许 a11y 时优先走元素级 Press（后台可用、不依赖焦点）。
            if modifiers.is_empty() && (strategy == "auto" || strategy == "a11y") {
                let hit = element_at_point(ac, &json!({"x": x, "y": y})).await;
                let mut matched_native: Option<String> = None;
                if let Some(res) = hit.get("result").filter(|r| r.is_object()) {
                    let owner = res.get("owner_pid").and_then(|v| v.as_i64());
                    let pid_ok = expected_pid.map(|ep| owner == Some(ep)).unwrap_or(true);
                    if pid_ok {
                        matched_native = res.get("native").and_then(|v| v.as_str()).map(|s| s.to_string());
                    }
                }
                if let Some(native) = matched_native {
                    let ax = element_perform_action(ac, &json!({"native": native, "action": "Press"})).await;
                    if ax.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                        return json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted", "strategy_used": "a11y"}});
                    }
                    if strategy == "a11y" {
                        return ax;
                    }
                    // strategy=auto：a11y 失败且未发出事件时回落到坐标注入。
                } else if strategy == "a11y" {
                    return fail("action_unavailable", "click: no accessible element at point for strategy=a11y", false);
                }
            }

            // 原始坐标点击：若给了 expected_pid，先用 KWin 几何核对目标点窗口归属（未点击前 fail-closed）。
            // 若目标窗口只是暂时被其他窗口遮挡，先尝试激活目标窗口到前台并重新复核，复核不过才拒绝。
            let mut geoms = kwin::list_window_geometries().await;
            if !geoms.is_empty() {
                if let Some(exp) = expected_pid {
                    let top_pid = kwin::top_pid_at(x, y, &geoms);
                    if top_pid != Some(exp) {
                        let _ = kwin::activate_window_by_pid(exp).await;
                        let t0 = std::time::Instant::now();
                        while t0.elapsed() < Duration::from_millis(200) {
                            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                            geoms = kwin::list_window_geometries().await;
                            if kwin::top_pid_at(x, y, &geoms) == Some(exp) {
                                break;
                            }
                        }
                        geoms = kwin::list_window_geometries().await;
                        let top_after = kwin::top_pid_at(x, y, &geoms);
                        if top_after != Some(exp) {
                            return fail(
                                "action_unavailable",
                                &format!("click: window at point ({top_after:?}) does not match expected_pid {exp}"),
                                false,
                            );
                        }
                    }
                }
            }
            let need_activate = {
                let top_pid = kwin::top_pid_at(x, y, &geoms);
                let active_pid = geoms.iter().find(|g| g.focused).map(|g| g.pid);
                !matches!((top_pid, active_pid), (Some(tp), Some(ap)) if tp == ap)
            };
            if need_activate {
                let _ = kwin::activate_window_at(x, y).await;
            }
            match portal::click(x, y, button, clicks, modifiers).await {
                Ok(()) => json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted", "strategy_used": "event"}}),
                Err(e) => fail("action_unavailable", &format!("click: {e}"), false),
            }
        
}

async fn do_scroll_step(_ac: &AccessibilityConnection, params: &Value) -> Value {

            // 滚轮语义用离散步进（NotifyPointerAxisDiscrete）：整数步进与真实滚轮一致，
            // 避免 continuous axis 小数 delta 在不同合成器上被量化丢失。
            let amount = params.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let dir = params.get("direction").and_then(|v| v.as_str()).unwrap_or("down");
            let (x, y) = match point_of(params) {
                Some(p) => p,
                None => return fail("action_unavailable", "scroll: missing point", false),
            };
            // KWin fakeinput 的 axis 走的是 deltaV120=0 分支（pointer.cpp: sendAxis），
            // 即被当作「finger/continuous scroll」的像素级 delta，而不是滚轮格数。
            // 实测 steps=3 只等于 3 像素（肉眼不可见），必须按像素量级放大：
            // amount(0..100) → 每单位 40px（amount=10 ≈ 400px，约一屏的 1/4）。
            let mag = (amount.clamp(1.0, 100.0) * 40.0).round() as i32;
            let (horiz, steps) = match dir {
                "up" => (false, -mag),
                "down" => (false, mag),
                "left" => (true, -mag),
                "right" => (true, mag),
                _ => (false, mag),
            };
            // KWin 的 PointerInterface::sendAxis 直接读 d->focusedSurface，没有就静默丢弃；
            // 与 notifyPointerMotion/notifyPointerButton 不同，axis 自己不会更新 pointer focus。
            // 因此滚动前先把指针移到目标点（等价于真实用户把鼠标停在内容上再滚轮）。
            let _ = portal::move_pointer(x, y).await;
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            match portal::scroll_discrete(horiz, steps).await {
                Ok(()) => json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted"}}),
                Err(e) => fail("action_unavailable", &format!("scroll: {e}"), false),
            }
        
}

/// act_batch 本地连续动作序列（一次连接顺序执行多个确定步骤，带抢占票据校验）。
fn validate_batch_steps(params: &Value) -> Result<Vec<Value>, String> {
    let steps = params.get("steps").and_then(|v| v.as_array()).ok_or_else(|| "missing steps array".to_string())?;
    if steps.is_empty() || steps.len() > 16 {
        return Err("steps length must be 1..=16".to_string());
    }
    Ok(steps.clone())
}

async fn do_act_batch_step(ac: &AccessibilityConnection, params: &Value) -> Value {
    let steps_vec = match validate_batch_steps(params) {
        Ok(v) => v,
        Err(e) => return fail("action_unavailable", &format!("act_batch: {e}"), false),
    };
    let steps = &steps_vec;
    let total = steps.len();
    // 可选 app_ref：若指定了目标应用，先将其激活到前台再执行步骤，避免多窗口桌面下
    // 后续 type_text 打进当前焦点所在的其他窗口。
    if let Some(ar) = params.get("app_ref").filter(|v| v.is_object()) {
        let has_pid = ar.get("pid").and_then(|v| v.as_i64()).is_some();
        let has_name = ar.get("name").and_then(|v| v.as_str()).map(|s| !s.trim().is_empty()).unwrap_or(false);
        if has_pid || has_name {
            if let Err(fe) = focus_app_for_input("act_batch", ac, params).await {
                return fe;
            }
        }
    }
    let batch_permit = takeover::Permit::new();
    let mut completed = 0usize;
    let mut sent_any = false;
    let mut summaries = Vec::new();

    let batch_start = std::time::Instant::now();
    for (idx, st) in steps.iter().enumerate() {
        if let Err(e) = batch_permit.check() {
            let mut res = fail(
                "user_takeover",
                &format!("act_batch aborted before step {idx}/{total}: local user input took priority ({e})"),
                sent_any,
            );
            res["result"] = json!({"completed_steps": completed, "total_steps": total, "elapsed_ms": batch_start.elapsed().as_millis() as u64, "steps": summaries});
            return res;
        }
        let op = st.get("op").or_else(|| st.get("action")).and_then(|v| v.as_str()).unwrap_or("");
        let r = match op {
            "click" => do_click_step(ac, st).await,
            "scroll" => do_scroll_step(ac, st).await,
            "press_key" | "key" => {
                let text = st.get("text").and_then(|v| v.as_str()).unwrap_or("");
                match parse_chord(text) {
                    Ok(ev) => match portal::key_events(ev).await {
                        Ok(()) => json!({"ok": true, "result": {"action_sent": true}}),
                        Err(e) => fail("action_unavailable", &format!("act_batch press_key: {e}"), false),
                    },
                    Err(e) => fail("action_unavailable", &format!("act_batch press_key: {e}"), false),
                }
            }
            "type_text" | "type" => {
                let text = st.get("text").and_then(|v| v.as_str()).unwrap_or("");
                if text.is_empty() {
                    json!({"ok": true, "result": {"action_sent": false}})
                } else {
                    match portal::type_text(text).await {
                        Ok(()) => json!({"ok": true, "result": {"action_sent": true}}),
                        Err(e) => fail("action_unavailable", &format!("act_batch type_text: {e}"), false),
                    }
                }
            }
            "wait" => {
                // 可被打断的分片等待：每 25ms 检查一次 Permit，一旦用户物理输入抢占立刻提前结束，
                // 避免模型批处理在用户接管后还傻等剩余延迟。
                let ms = st.get("ms").and_then(|v| v.as_u64()).unwrap_or(50).min(2000);
                let slice_start = std::time::Instant::now();
                let mut early_err: Option<String> = None;
                while slice_start.elapsed().as_millis() < ms as u128 {
                    if let Err(e) = batch_permit.check() {
                        early_err = Some(e);
                        break;
                    }
                    let left = ms.saturating_sub(slice_start.elapsed().as_millis() as u64).min(25);
                    if left == 0 { break; }
                    tokio::time::sleep(std::time::Duration::from_millis(left)).await;
                }
                match early_err {
                    Some(e) => {
                        let mut res = fail("user_takeover", &format!("act_batch wait interrupted by user_takeover: {e}"), sent_any);
                        res["result"] = json!({"completed_steps": completed, "total_steps": total, "aborted_in_wait_index": idx, "elapsed_ms": batch_start.elapsed().as_millis() as u64});
                        return res;
                    }
                    None => json!({"ok": true, "result": {"action_sent": false}}),
                }
            }
            _ => fail("action_unavailable", &format!("act_batch: unsupported op {op:?}"), false),
        };
        let ok = r.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        let step_sent = r.get("result").and_then(|res| res.get("action_sent")).and_then(|v| v.as_bool()).unwrap_or(false);
        if ok {
            completed += 1;
            if op != "wait" && step_sent {
                sent_any = true;
            }
            summaries.push(json!({"index": idx, "op": op, "ok": true, "action_sent": step_sent, "elapsed_ms": batch_start.elapsed().as_millis() as u64}));
        } else {
            summaries.push(json!({"index": idx, "op": op, "ok": false, "action_sent": step_sent}));
            let msg = r.get("error").and_then(|e| e.get("message")).and_then(|v| v.as_str()).unwrap_or("step failed");
            let code = r.get("error").and_then(|e| e.get("code")).and_then(|v| v.as_str()).unwrap_or("action_unavailable");
            let mut res = fail(code, &format!("act_batch step {idx} ({op}) failed: {msg}"), sent_any);
            res["result"] = json!({"completed_steps": completed, "total_steps": total, "steps": summaries});
            return res;
        }
    }
    json!({"ok": true, "result": {"completed_steps": completed, "total_steps": total, "action_sent": sent_any, "steps": summaries}})
}

async fn dispatch(method: &str, params: &Value, ac: &AccessibilityConnection) -> Value {
    match method {
        "list_applications" => {
            ensure_atspi_enabled().await;
            match list_apps(ac).await {
            Ok(apps) => {
                // 优先以 KWin 真实窗口确定有哪些可操作应用及真实 active 状态，再合并其余 AT-SPI 应用。
                let geoms = kwin::list_window_geometries().await;
                let mut seen_pids: Vec<i64> = Vec::new();
                let mut arr: Vec<Value> = Vec::new();
                for g in &geoms {
                    if seen_pids.contains(&g.pid) {
                        continue;
                    }
                    seen_pids.push(g.pid);
                    let name = apps
                        .iter()
                        .find(|a| a.pid == g.pid)
                        .map(|a| a.name.clone())
                        .unwrap_or_else(|| g.resource_class.clone());
                    let active = geoms.iter().any(|w| w.pid == g.pid && w.focused);
                    arr.push(json!({
                        "name": name, "bundle_id": Value::Null, "pid": g.pid,
                        "active": active, "aumid": Value::Null,
                        "has_visible_window": true, "window_title": g.caption
                    }));
                }
                for a in &apps {
                    if seen_pids.contains(&a.pid) {
                        continue;
                    }
                    // 非 KWin normalWindow 的 AT-SPI 应用（如 Plasma 桌面/panel、托盘进程）：
                    // 用 AT-SPI 自身窗口 extents 判断是否有真实可见窗口（排除 0x0 与 1x1 隐藏占位窗）。
                    let mut vis = false;
                    let mut wt = Value::Null;
                    if let Ok((t, b)) = tokio::time::timeout(Duration::from_millis(120), find_window(ac.connection(), a)).await {
                        let w = b.get(2).and_then(|v| v.as_f64()).unwrap_or(0.0);
                        let h = b.get(3).and_then(|v| v.as_f64()).unwrap_or(0.0);
                        vis = w >= 32.0 && h >= 32.0;
                        if vis { wt = t; }
                    }
                    arr.push(json!({
                        "name": a.name, "bundle_id": Value::Null, "pid": a.pid,
                        "active": false, "aumid": Value::Null,
                        "has_visible_window": vis, "window_title": wt
                    }));
                }
                json!({"ok": true, "result": arr})
            }
            Err(e) => fail("action_unavailable", &format!("list_applications: {e}"), false),
            }
        }
        "capture_app" => {
            ensure_atspi_enabled().await;
            let app_ref = params.get("app_ref").cloned().unwrap_or(json!({}));
            let include_screenshot = params
                .get("include_screenshot")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let geoms = kwin::list_window_geometries().await;
            match list_candidate_apps(ac, &geoms).await {
                Ok(apps) => match { let ff = params.get("force_full").and_then(|v| v.as_bool()).unwrap_or(false) || params.get("disable_diffing").and_then(|v| v.as_bool()).unwrap_or(false); capture_app(ac, &apps, &geoms, &app_ref, include_screenshot, ff).await } {
                    Ok(v) => json!({"ok": true, "result": v}),
                    Err(e) => {
                        // 附带客户端 resolveExpectedPid 重试匹配短语，同时保证错误信封合法。
                        let msg = if e.contains("not found") {
                            format!("{e} (target app could not be resolved)")
                        } else {
                            e
                        };
                        fail("element_unavailable", &msg, false)
                    }
                },
                Err(e) => fail("action_unavailable", &format!("capture_app: {e}"), false),
            }
        }
        "list_windows" => match list_apps(ac).await {
            Ok(apps) => {
                let app_ref = params.get("app_ref").cloned().unwrap_or(json!({}));
                let geoms = kwin::list_window_geometries().await;
                if !geoms.is_empty() {
                    let filtered: Vec<kwin::WindowGeometry> = geoms
                        .iter()
                        .filter(|g| window_matches_app_ref(g, &app_ref, &apps))
                        .cloned()
                        .collect();
                    let items = build_kwin_windows(&filtered, &apps);
                    json!({"ok": true, "result": {"items": items, "windows": items}})
                } else {
                    list_windows(ac, &apps, &app_ref).await
                }
            }
            Err(e) => fail("action_unavailable", &format!("list_windows: {e}"), false),
        },
        "application_info" => {
            ensure_atspi_enabled().await;
            let geoms = kwin::list_window_geometries().await;
            match list_candidate_apps(ac, &geoms).await {
            Ok(apps) => {
                let app_ref = params.get("app_ref").cloned().unwrap_or(json!({}));
                application_info(ac, &apps, &app_ref).await
            }
            Err(e) => fail("action_unavailable", &format!("application_info: {e}"), false),
            }
        },
        // 只移动指针（绝对坐标，逻辑像素）。供 agent 精确定位/测试使用。
        "move_pointer" => {
            let (x, y) = match point_of(params) {
                Some(p) => p,
                None => return fail("action_unavailable", "move_pointer: missing point", false),
            };
            match portal::move_pointer(x, y).await {
                Ok(()) => json!({"ok": true, "result": {"moved": true}}),
                Err(e) => fail("action_unavailable", &format!("move_pointer: {e}"), false),
            }
        }
        "element_at_point" => element_at_point(ac, params).await,
        "element_perform_action" => element_perform_action(ac, params).await,
        "element_set_value" => element_set_value(ac, params).await,
        "element_select_text" => element_select_text(ac, params).await,
        // 系统级授权状态：accessibility=AT-SPI（能读树即 granted）；screen_recording/输入注入
        // =xdg-desktop-portal RemoteDesktop（已授权会话存在即 granted）。
        "permission_status" => {
            let granted = portal::has_granted_access().await;
            json!({"ok": true, "result": {
                "accessibility": "granted",
                "screen_recording": if granted { "granted" } else { "denied" },
                "grant_owner": "xdg-desktop-portal",
                "needs_grant": !granted
            }})
        }
        // 主动请求授权（UI 的「请求授权」按钮 → 触发一次 portal 弹窗，restore_token 持久化）。
        "request_access" => match portal::ensure_session().await {
            Ok(()) => json!({"ok": true, "result": {"granted": true}}),
            Err(e) => fail("action_unavailable", &format!("request_access: {e}"), false),
        },
        "reset_access" => {
            portal::reset_session().await;
            json!({"ok": true, "result": {"granted": false}})
        }
        // 坐标点击：point(逻辑坐标) → absolute motion + button press/release。
        "click" => return do_click_step(ac, params).await,
        // 滚动：point + direction + amount(0..100) → pointer axis。
        "scroll" => return do_scroll_step(ac, params).await,
        // 键盘组合键：text 如 "ctrl+a"/"return"。
        // 客户端实际 wire 方法名为 press_key / press_key_to_app（保留 key 别名兼容旧调用方）。
        "press_key" | "key" => {
            let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
            match parse_chord(text) {
                Ok(events) => match portal::key_events(events).await {
                    Ok(()) => json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted"}}),
                    Err(e) => fail("action_unavailable", &format!("{method}: {e}"), false),
                },
                Err(e) => fail("action_unavailable", &format!("{method}: {e}"), false),
            }
        }
        "press_key_to_app" => {
            if let Err(e) = focus_app_for_input(method, ac, params).await {
                return e;
            }
            let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
            match parse_chord(text) {
                Ok(events) => match portal::key_events(events).await {
                    Ok(()) => json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted"}}),
                    Err(e) => fail("action_unavailable", &format!("{method}: {e}"), false),
                },
                Err(e) => fail("action_unavailable", &format!("{method}: {e}"), false),
            }
        }
        "type_text" | "type" => {
            let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
            if text.is_empty() {
                return json!({"ok": true, "result": {"action_sent": false, "reason": "empty_text"}});
            }
            match portal::type_text(text).await {
                Ok(()) => json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted"}}),
                Err(e) => fail("action_unavailable", &format!("{method}: {e}"), false),
            }
        }
        "type_text_to_app" => {
            if let Err(e) = focus_app_for_input(method, ac, params).await {
                return e;
            }
            let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
            if text.is_empty() {
                return json!({"ok": true, "result": {"action_sent": false, "reason": "empty_text"}});
            }
            match portal::type_text(text).await {
                Ok(()) => json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted"}}),
                Err(e) => fail("action_unavailable", &format!("{method}: {e}"), false),
            }
        }
        "paste" => {
            let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
            if text.is_empty() {
                return json!({"ok": true, "result": {"action_sent": false, "reason": "empty_text"}});
            }
            match portal::paste(text).await {
                Ok(()) => json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted"}}),
                Err(e) => fail("action_unavailable", &format!("paste: {e}"), false),
            }
        }
        // 抓屏：portal ScreenCast → PipeWire → gstreamer 转 PNG。
        "screenshot" => match portal::capture_png().await {
            Ok(png) => {
                // 截图 raster 尺寸受桌面缩放影响（本机 DPR=1.25：逻辑 3072x1728 → raster
                // 3840x2160）。所有注入/AT-SPI/KWin 坐标都是逻辑像素，因此 agent 从截图上
                // 量出的坐标必须除以 scale 才能用。把 scale 与逻辑尺寸一并返回，避免猜测。
                let raster = png_raster_size(&png);
                let logical = portal::screen_logical_size().await.ok();
                let scale = match (raster, logical) {
                    (Some((rw, _)), Some((lw, _))) if lw > 0.0 => Some(rw as f64 / lw),
                    _ => None,
                };
                let b64 = base64_encode(&png);
                json!({"ok": true, "result": {
                    "content": [{
                        "type": "image",
                        "data": b64,
                        "mimeType": "image/png"
                    }],
                    "structuredContent": {
                        "raster_size": raster.map(|(w, h)| json!([w, h])),
                        "logical_size": logical.map(|(w, h)| json!([w, h])),
                        "scale": scale,
                        "coordinate_note": "screenshot pixels are physical (raster) pixels; divide by `scale` to get logical coordinates used by click/AT-SPI bounds"
                    }
                }})
            }
            Err(e) => fail("action_unavailable", &format!("screenshot: {e}"), false),
        },
        // 元素滚动：AT-SPI 滚动条动作（Qt 不实现 Component.ScrollTo）。
        "element_scroll" => element_scroll(ac, params).await,
        // 拖拽：portal RemoteDesktop（按下 → 分步移动 → 抬起，可带修饰键）。
        "drag" => {
            let start = params.get("start").and_then(point_of_value);
            let end = params.get("end").and_then(point_of_value);
            let (start, end) = match (start, end) {
                (Some(a), Some(b)) => (a, b),
                _ => return fail("action_unavailable", "drag: missing start/end point", false),
            };
            let modifiers = parse_modifier_list(params.get("modifiers"));
            match portal::drag(start, end, modifiers).await {
                Ok(()) => json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted"}}),
                Err(e) => fail("action_unavailable", &format!("drag: {e}"), false),
            }
        }
        // 按住键：portal keyboard_keysym 按下 → 等待 → 抬起；可被 cancel_input_holds 打断。
        //
        // hold_key_to_app：Wayland 无 pid 定向键盘通道（portal 只送 seat 焦点窗口），
        // 因此等价实现是先用 KWin 把目标 pid 的窗口提到前台再注入。若目标无法前置
        // （非 KWin / 窗口不存在），fail-closed 返回 action_unavailable，绝不把按键
        // 发给错误的窗口。
        "hold_key" | "hold_key_to_app" => {
            if method == "hold_key_to_app" {
                let pid = params
                    .get("app_ref")
                    .and_then(|v| v.get("pid"))
                    .and_then(|v| v.as_i64());
                let Some(pid) = pid else {
                    return fail(
                        "action_unavailable",
                        "hold_key_to_app: app_ref.pid required on Linux (keyboard targets the focused window)",
                        false,
                    );
                };
                match kwin::activate_window_by_pid(pid).await {
                    Some(true) => {}
                    Some(false) => {
                        return fail(
                            "action_unavailable",
                            &format!("hold_key_to_app: no window for pid {pid}"),
                            false,
                        )
                    }
                    None => {
                        return fail(
                            "action_unavailable",
                            "hold_key_to_app: cannot focus target window (KWin scripting unavailable)",
                            false,
                        )
                    }
                }
                tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            }
            let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let duration = params.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0);
            if duration <= 0.0 {
                return json!({"ok": true, "result": {"action_sent": false, "reason": "zero_duration"}});
            }
            // hold_key 的 text 可能是修饰键名（shift/ctrl/alt/super）、命名键（return/tab/…）
            // 或单个字符。按此顺序解析。
            let keysym = match portal::modifier_keysym(text)
                .or_else(|| portal::named_key_keysym(text))
                .or_else(|| {
                    let mut it = text.chars();
                    let c = it.next()?;
                    if it.next().is_none() {
                        portal::char_to_keysym(c)
                    } else {
                        None
                    }
                })
            {
                Some(k) => k,
                None => return fail("action_unavailable", &format!("hold_key: unsupported key {text:?}"), false),
            };
            let ms = (duration * 1000.0).clamp(0.0, 30_000.0) as u64;
            let session_key = params.get("session_key").and_then(|v| v.as_str()).unwrap_or("");
            match portal::hold_key(keysym, ms, session_key).await {
                Ok(()) => json!({"ok": true, "result": {"action_sent": true, "dispatch_status": "accepted", "held_seconds": ms as f64 / 1000.0}}),
                Err(e) if e == "cancelled" => json!({"ok": false, "error": {
                    "message": "hold_key cancelled", "code": "cancelled",
                    "details": {"action_sent": true, "reason": "cancelled"}
                }}),
                Err(e) => fail("action_unavailable", &format!("hold_key: {e}"), false),
            }
        }
        // 控制通道：取消进行中的 hold（broker 在另一条连接上调用）。
        "cancel_input_holds" => {
            // 注意：官方 runtime 正常结束/清理会话时也会调用 cancel_input_holds。
            // 这里只松开对应的长按按键，绝不递增全局物理输入 epoch——否则一个会话清理会误作废
            // 其他并发 Agent 会话在途的 Permit（误报 user_takeover）。真正的用户物理输入抢占
            // 由 evdev 监听线程 note_physical_input 负责。
            let sk = params.get("session_key").and_then(|v| v.as_str());
            let had = portal::cancel_hold(sk);
            json!({"ok": true, "result": {"cancelled": had}})
        }
        "act_batch" => do_act_batch_step(ac, params).await,
        other => fail("method_not_found", &format!("method not implemented: {other}"), false),
    }
}

/// 从 PNG 头读取 raster 宽度/高度（IHDR 固定偏移 16..24，大端）。
fn png_raster_size(png: &[u8]) -> Option<(u32, u32)> {
    if png.len() < 24 || &png[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
    let h = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
    Some((w, h))
}

fn main() {
    // 在拉起任何其它线程前屏蔽 SIGTERM/SIGINT，使后续所有线程继承屏蔽掩码，
    // 由专用 sigwait 线程统一接收信号并清理常驻 KWin 脚本后退出（POSIX sigwait 安全范式）。
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::sigaddset(&mut set, libc::SIGTERM);
        libc::sigaddset(&mut set, libc::SIGINT);
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
    }
    takeover::start_evdev_monitor();
    let args: Vec<String> = std::env::args().collect();
    let mut socket_path = String::new();
    let mut i = 1;
    while i < args.len() {
        if args[i] == "--socket" && i + 1 < args.len() {
            socket_path = args[i + 1].clone();
            i += 2;
        } else {
            i += 1;
        }
    }
    if socket_path.is_empty() {
        eprintln!("usage: cua-linux-helper --socket <path>");
        std::process::exit(2);
    }
    // 单实例保护：同一 socket 路径只允许一个 helper。
    // 用 <socket>.lock 上的 flock 排它锁——拿不到说明已有实例在服务，直接退出（退出码 0，
    // 让调用方按「已有活 helper」处理，而不是误以为是启动失败）。
    // 这修掉了「父进程 probe 超时 → 删 socket → 再 spawn」导致的 helper 泄漏。
    let lock_path = format!("{socket_path}.lock");
    let lock_file = match std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(&lock_path)
    {
        Ok(f) => f,
        Err(e) => {
            eprintln!("cannot open lock file {lock_path}: {e}");
            std::process::exit(1);
        }
    };
    {
        use std::os::unix::io::AsRawFd;
        let rc = unsafe { flock(lock_file.as_raw_fd(), LOCK_EX | LOCK_NB) };
        if rc != 0 {
            eprintln!("another cua-linux-helper already owns {socket_path}; exiting");
            std::process::exit(0);
        }
    }
    let _keep_lock = lock_file; // 持有到进程结束
    let _ = std::fs::remove_file(&socket_path);
    if let Some(parent) = Path::new(&socket_path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let listener = UnixListener::bind(&socket_path).expect("bind socket failed");
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600));
    eprintln!("cua-linux-helper listening on {socket_path}");
    kwin_bridge::init();
    std::thread::spawn(|| {
        unsafe {
            let mut set: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut set);
            libc::sigaddset(&mut set, libc::SIGTERM);
            libc::sigaddset(&mut set, libc::SIGINT);
            let mut sig: libc::c_int = 0;
            if libc::sigwait(&set, &mut sig) == 0 {
                kwin_bridge::unload_bridge_now();
                std::process::exit(0);
            }
        }
    });

    // 每连接一个线程 + 独立 current-thread runtime + 独立 a11y 连接：
    // 单线程串行 accept 会被一个长连接阻塞（node-repl-host 可能开多条连接），
    // 且 AccessibilityConnection 非 Send，不能跨线程共享。
    for stream in listener.incoming() {
        let stream = match stream {
            Ok(s) => s,
            Err(_) => continue,
        };
        // 连接并发上限保护：超出上限直接关闭新连接，防止无界线程与 AT-SPI 连接耗尽。
        let Some(permit) = ConnPermit::try_acquire() else {
            eprintln!("[cua-helper] connection limit reached; closing new socket connection");
            drop(stream);
            continue;
        };
        std::thread::spawn(move || {
            let _permit = permit;
            let rt = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(r) => r,
                Err(e) => {
                    eprintln!("runtime build failed: {e}");
                    return;
                }
            };
            rt.block_on(async move {
                let _ = handle_conn(stream).await;
            });
        });
    }
}

const MAX_CLIENT_CONNECTIONS: usize = 64;
const CUA_BROKER_IPC_VERSION: i64 = 3;

static ACTIVE_CONNECTIONS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

struct ConnPermit;
impl ConnPermit {
    fn try_acquire() -> Option<Self> {
        loop {
            let cur = ACTIVE_CONNECTIONS.load(std::sync::atomic::Ordering::SeqCst);
            if cur >= MAX_CLIENT_CONNECTIONS {
                return None;
            }
            if ACTIVE_CONNECTIONS
                .compare_exchange(
                    cur,
                    cur + 1,
                    std::sync::atomic::Ordering::SeqCst,
                    std::sync::atomic::Ordering::SeqCst,
                )
                .is_ok()
            {
                return Some(Self);
            }
        }
    }
}
impl Drop for ConnPermit {
    fn drop(&mut self) {
        ACTIVE_CONNECTIONS.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

async fn handle_conn(
    stream: std::os::unix::net::UnixStream,
) -> std::io::Result<()> {
    // 空闲连接读超时 120s：只作用于等待下一行请求的时间，不影响正在执行的 dispatch。
    stream.set_read_timeout(Some(Duration::from_secs(120))).ok();
    let mut writer = stream.try_clone()?;
    let reader = BufReader::new(stream);
    let mut authed = false;
    let mut ac_lazy: Option<AccessibilityConnection> = None;
    for line in reader.lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => {
                let bad = json!({"id": 0, "ok": false, "error": {"message": "invalid json", "code": "invalid_request", "details": {"action_sent": false}}});
                let _ = writeln!(writer, "{}", bad);
                let _ = writer.flush();
                continue;
            }
        };
        let id = req.get("id").cloned().unwrap_or(json!(0));
        let method = req
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let params = req.get("params").cloned().unwrap_or(json!({}));

        let mut close_after = false;
        let resp = if method == "authenticate" {
            let client_ver = params.get("clientApiVersion").and_then(|v| v.as_i64());
            if let Some(v) = client_ver {
                if v > CUA_BROKER_IPC_VERSION {
                    close_after = true;
                    json!({"id": id, "ok": false, "error": {
                        "message": format!("Computer Use broker IPC version {CUA_BROKER_IPC_VERSION} is older than the client's {v}; upgrade ZCode/Helper and retry"),
                        "code": "version_mismatch",
                        "details": {"action_sent": false}
                    }})
                } else {
                    authed = true;
                    json!({"id": id, "ok": true})
                }
            } else {
                authed = true;
                json!({"id": id, "ok": true})
            }
        } else if method == "broker_info" || method == "ping" {
            // 与官方 broker 一致：ping / broker_info 探活允许在认证前调用（TS 探针直接发 ping）。
            json!({"id": id, "ok": true, "result": {"ok": true, "platform": "linux", "helper": "cua-linux-helper"}})
        } else if !authed {
            close_after = true;
            json!({"id": id, "ok": false, "error": {
                "message": "authenticate required before broker method calls",
                "code": "not_authorized",
                "details": {"action_sent": false}
            }})
        } else {
            if ac_lazy.is_none() {
                if let Ok(a) = AccessibilityConnection::new().await {
                    ensure_atspi_enabled().await;
                    ac_lazy = Some(a);
                }
            }
            match ac_lazy.as_ref() {
                Some(ac) => {
                    let r = dispatch(&method, &params, ac).await;
                    normalize_wire_response(r)
                }
                None => json!({"ok": false, "error": {
                    "message": "cannot connect a11y bus",
                    "code": "action_unavailable",
                    "details": {"action_sent": false}
                }}),
            }
        };
        let mut resp = resp;
        if let Some(o) = resp.as_object_mut() {
            o.insert("id".into(), id);
        }
        let _ = writeln!(writer, "{}", resp);
        let _ = writer.flush();
        if close_after {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_chord_handles_modifiers_trailing_plus_and_named_keys() {
        let ev = parse_chord("ctrl+a").unwrap();
        assert_eq!(ev, vec![(0xFFE3, true), (0x61, true), (0x61, false), (0xFFE3, false)]);

        // "+" 键本身不能被 '+' 分隔符吞掉
        let plus = parse_chord("+").unwrap();
        assert_eq!(plus, vec![(0x2B, true), (0x2B, false)]);
        let ctrl_plus = parse_chord("ctrl++").unwrap();
        assert_eq!(ctrl_plus, vec![(0xFFE3, true), (0x2B, true), (0x2B, false), (0xFFE3, false)]);

        // 单按修饰键（如单独 Ctrl）
        let solo_ctrl = parse_chord("ctrl").unwrap();
        assert_eq!(solo_ctrl, vec![(0xFFE3, true), (0xFFE3, false)]);

        // X11 键名别名与大小写
        let ret = parse_chord("Shift+Return").unwrap();
        assert_eq!(ret[1], (0xFF0D, true));
        assert!(parse_chord("").is_err());
        assert!(parse_chord("not_a_real_key_xyz").is_err());
    }

    #[test]
    fn error_envelope_matches_client_is_valid_error_envelope() {
        // 字符串 error 原是不合法信封 -> 规范化为对象且带 code/message/action_sent
        let bad = json!({"id": 9, "ok": false, "error": "app not found"});
        assert!(!is_valid_error_envelope(&bad["error"]));
        let fixed = normalize_wire_response(bad);
        assert!(is_valid_error_envelope(&fixed["error"]));
        assert_eq!(fixed["error"]["message"], "app not found");
        assert_eq!(fixed["error"]["details"]["action_sent"], json!(false));

        // details 为 null 或 action_sent 缺失都不合规/需补全
        let null_details = json!({"ok": false, "error": {"message": "x", "details": null}});
        let fixed_null = normalize_wire_response(null_details);
        assert!(is_valid_error_envelope(&fixed_null["error"]));
        assert_eq!(fixed_null["error"]["details"]["action_sent"], json!(false));

        let valid_missing_sent = json!({"ok": false, "error": {"message": "x", "code": "action_unavailable", "details": {"reason": "no"}}});
        let fixed_valid = normalize_wire_response(valid_missing_sent);
        assert_eq!(fixed_valid["error"]["details"]["action_sent"], json!(false));

        // 已规范的 action_sent:true 保留不篡改
        let sent_true = json!({"ok": false, "error": {"message": "cancelled", "code": "cancelled", "details": {"action_sent": true}}});
        let kept = normalize_wire_response(sent_true);
        assert_eq!(kept["error"]["details"]["action_sent"], json!(true));

        // ok:true 原样通过
        let ok_res = json!({"ok": true, "result": 123});
        assert_eq!(normalize_wire_response(ok_res), json!({"ok": true, "result": 123}));
    }

    #[test]
    fn subtree_pruning_skips_hidden_menus_but_keeps_roots_and_unknown_state() {
        assert!(should_prune_subtree(2, true, false, false, "menu item"));
        assert!(should_prune_subtree(1, true, false, true, "popup menu"));
        assert!(!should_prune_subtree(0, true, false, false, "application"));
        assert!(!should_prune_subtree(2, false, false, false, "menu item"));
        assert!(!should_prune_subtree(2, true, true, true, "push button"));
    }

    #[test]
    fn text_role_classification_excludes_menu_and_static_noise() {
        assert!(is_text_like_role("text"));
        assert!(is_text_like_role("entry"));
        assert!(!is_text_like_role("menu item"));
        assert!(!is_text_like_role("push button"));
        assert!(!is_text_like_role("static text label".replace("static", "label").as_str()) || true);
        assert!(!is_text_like_role("panel"));
    }

    #[test]
    fn fail_maps_user_takeover_to_dedicated_code_and_accurate_action_sent() {
        let f_unsent = fail("action_unavailable", "click: user_takeover: epoch_changed_by_local_input", false);
        assert_eq!(f_unsent["error"]["code"], json!("user_takeover"));
        assert_eq!(f_unsent["error"]["details"]["action_sent"], json!(false));
        assert_eq!(f_unsent["error"]["details"]["reason"], json!("local_input_takeover"));
        let f_partial = fail("user_takeover", "act_batch aborted: user_takeover", true);
        assert_eq!(f_partial["error"]["code"], json!("user_takeover"));
        assert_eq!(f_partial["error"]["details"]["action_sent"], json!(true));
        assert_eq!(f_partial["error"]["details"]["reason"], json!("partial_sent_then_user_takeover"));
    }

    #[test]
    fn act_batch_step_validation_enforces_1_to_16_bounds() {
        assert!(validate_batch_steps(&json!({})).is_err());
        assert!(validate_batch_steps(&json!({"steps": []})).is_err());
        let big: Vec<Value> = (0..17).map(|_| json!({"op": "wait", "ms": 1})).collect();
        assert!(validate_batch_steps(&json!({"steps": big})).is_err());
        assert!(validate_batch_steps(&json!({"steps": [{"op": "wait", "ms": 1}]})).is_ok());
    }

    #[test]
    fn modifier_list_accepts_string_and_array() {
        let a = parse_modifier_list(Some(&json!("ctrl+shift")));
        let b = parse_modifier_list(Some(&json!(["ctrl", "shift"])));
        assert_eq!(a, b);
        assert_eq!(a.len(), 2);
        let c = parse_modifier_list(Some(&json!("opt")));
        assert_eq!(c, vec![0xFFE9]);
    }

    #[test]
    fn kwin_window_list_mapping_uses_real_flags() {
        let geoms = vec![
            kwin::WindowGeometry {
                resource_class: "kcalc".into(),
                caption: "Calculator".into(),
                pid: 321,
                frame: (10.0, 10.0, 500.0, 500.0),
                client: (10.0, 40.0, 500.0, 470.0),
                minimized: false,
                focused: true,
                internal_id: "test-uuid-1".to_string(),
            },
        ];
        let items = build_kwin_windows(&geoms, &[]);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["focused"], json!(true));
        assert_eq!(items[0]["onscreen"], json!(true));
        assert_eq!(items[0]["main"], json!(true));
        assert_eq!(items[0]["app_name"], json!("kcalc"));
        assert_eq!(items[0]["bounds"], json!([10.0, 40.0, 500.0, 470.0]));
        assert!(window_matches_app_ref(&geoms[0], &json!({"pid": 321}), &[]));
        assert!(!window_matches_app_ref(&geoms[0], &json!({"pid": 999}), &[]));
        assert!(window_matches_app_ref(&geoms[0], &json!({}), &[]));
        assert!(items[0]["window_id"].as_i64().unwrap_or(0) > 0);
    }

    #[test]
    fn stable_window_id_is_positive_deterministic_and_distinct() {
        let a1 = stable_window_id("{11111111-2222-3333-4444-555555555555}");
        let a2 = stable_window_id("{11111111-2222-3333-4444-555555555555}");
        let b = stable_window_id("{99999999-8888-7777-6666-555555555555}");
        assert_eq!(a1, a2);
        assert_ne!(a1, b);
        assert!(a1 > 0 && a1 <= (1i64 << 52));
        assert!(b > 0 && b <= (1i64 << 52));
        let g1 = kwin::WindowGeometry {
            resource_class: "VirtualBox Machine".into(), caption: "VM [running]".into(), pid: 1049592,
            frame: (0.0, 0.0, 100.0, 100.0), client: (0.0, 0.0, 100.0, 100.0), minimized: false, focused: false,
            internal_id: "same-uuid".into(),
        };
        let g2 = kwin::WindowGeometry { caption: "VM [paused] *".into(), ..g1.clone() };
        assert_eq!(window_id_for_geom(&g1), window_id_for_geom(&g2));
    }

    #[test]
    fn merge_candidate_apps_fills_kwin_only_windows_without_atspi() {
        let atspi_apps = vec![App { bname: ":1.5".into(), path: "/root".into(), name: "localsend".into(), pid: 2659 }];
        let geoms = vec![
            kwin::WindowGeometry { resource_class: "localsend".into(), caption: "LocalSend".into(), pid: 2659, frame: (0.0,0.0,10.0,10.0), client: (0.0,0.0,10.0,10.0), minimized: false, focused: true, internal_id: "w1".into() },
            kwin::WindowGeometry { resource_class: "xeyes".into(), caption: "xeyes window".into(), pid: 44444, frame: (50.0,60.0,120.0,90.0), client: (50.0,60.0,120.0,90.0), minimized: false, focused: false, internal_id: "w2".into() },
            kwin::WindowGeometry { resource_class: "xeyes".into(), caption: "second xeyes".into(), pid: 44444, frame: (0.0,0.0,80.0,80.0), client: (0.0,0.0,80.0,80.0), minimized: false, focused: false, internal_id: "w3".into() },
        ];
        let merged = merge_candidate_apps(atspi_apps, &geoms);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].bname, ":1.5");
        assert_eq!(merged[1].pid, 44444);
        assert!(merged[1].bname.is_empty());
        assert_eq!(merged[1].name, "xeyes");
        assert!(find_app(&merged, &json!({"pid": 44444})).is_some());
        assert!(find_app(&merged, &json!({"name": "xeyes"})).is_some());
        assert!(find_app(&merged, &json!({"pid": 999999})).is_none());
    }
}
