// xdg-desktop-portal RemoteDesktop + ScreenCast 后端：坐标/全局输入注入与抓屏。
//
// 与 a11y（AT-SPI，元素级动作，零授权）互补：本模块负责「按屏幕坐标点击 / 滚动 /
// 键盘 / 文本输入 / 截图」。首次需要一次授权（restore_token 持久化 + KDE mega-auth 免弹）。
//
// 线程模型：portal 会话绑定在创建它的 tokio runtime 上，因此起一个专用线程持有自己的
// 多线程 runtime，用 mpsc 命令串行驱动所有 portal 操作；各连接线程通过 oneshot 等待结果。
// 安全不变量：
//   1) 每个命令执行前以及 ensure（可能等待授权）完成后，都检查 oneshot 接收端是否已关闭，
//      调用方超时/断开后绝不执行迟到的键鼠动作；
//   2) 键盘/鼠标按键序列中途失败时保底抬起本次已按下的键/按钮，绝不残留修饰键卡键；
//   3) hold_key 按 session_key 隔离取消标志，互不干扰。

use std::collections::HashMap;
use std::fs::DirBuilder;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use ashpd::desktop::remote_desktop::{Axis, DeviceType, KeyState, RemoteDesktop, SelectDevicesOptions};
use ashpd::desktop::screencast::{
    CursorMode, OpenPipeWireRemoteOptions, Screencast, SelectSourcesOptions, SourceType,
};
use ashpd::desktop::PersistMode;
use tokio::sync::{mpsc, oneshot};

use crate::takeover::{mono_now_ms, Permit};

/// Linux evdev 指针按键码（portal NotifyPointerButton 使用 evdev code）。
pub const BTN_LEFT: i32 = 0x110;
pub const BTN_RIGHT: i32 = 0x111;
pub const BTN_MIDDLE: i32 = 0x112;

const CTRL_L_KEYSYM: i32 = 0xFFE3;
const V_KEYSYM: i32 = 0x0076;

pub(crate) struct PortalSession {
    desktop: RemoteDesktop,
    session: ashpd::desktop::Session<RemoteDesktop>,
    stream_id: Option<u32>,
    /// ScreenCast 的 PipeWire fd（用于抓帧），保留在会话里以维持流存活。
    pipewire_fd: Option<std::os::fd::OwnedFd>,
    logical_size: Option<(f64, f64)>,
    frame_stream: Option<Arc<FrameStream>>,
}

impl Drop for PortalSession {
    fn drop(&mut self) {
        if let Some(fs) = &self.frame_stream {
            fs.stop.store(true, Ordering::SeqCst);
            let guard = fs.child_pid.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(pid) = *guard {
                unsafe { libc::kill(pid as i32, 9); }
            }
            fs.cv.notify_all();
        }
    }
}

// ---------------- 常驻 PipeWire 帧流缓存（Skydive 持续画面在客户端侧的落地） ----------------

struct StreamState {
    latest_png: Vec<u8>,
    seq: u64,
    frame_mono_ms: u64,
    last_action_seq: u64,
    last_action_mono_ms: u64,
}

pub(crate) struct FrameStream {
    state: Mutex<StreamState>,
    cv: std::sync::Condvar,
    stop: AtomicBool,
    child_pid: Mutex<Option<u32>>,
}

impl FrameStream {
    fn new(raw_pipewire_fd: i32, node_id: u32) -> Arc<Self> {
        let fs = Arc::new(Self {
            state: Mutex::new(StreamState {
                latest_png: Vec::new(),
                seq: 0,
                frame_mono_ms: 0,
                last_action_seq: 0,
                last_action_mono_ms: 0,
            }),
            cv: std::sync::Condvar::new(),
            stop: AtomicBool::new(false),
            child_pid: Mutex::new(None),
        });
        let weak = Arc::downgrade(&fs);
        std::thread::Builder::new()
            .name("cua-frame-stream".into())
            .spawn(move || {
                loop {
                    let Some(fs_ref) = weak.upgrade() else { break };
                    if fs_ref.stop.load(Ordering::SeqCst) {
                        break;
                    }
                    run_one_stream_session(&fs_ref, raw_pipewire_fd, node_id);
                    drop(fs_ref);
                    for _ in 0..5 {
                        if weak.upgrade().map(|f| f.stop.load(Ordering::SeqCst)).unwrap_or(true) {
                            return;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(100));
                    }
                }
            })
            .ok();
        fs
    }

    fn note_action_done(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.last_action_seq = st.seq;
        st.last_action_mono_ms = mono_now_ms();
    }

    fn publish_frame(&self, png: Vec<u8>) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.seq += 1;
        st.latest_png = png;
        st.frame_mono_ms = mono_now_ms();
        drop(st);
        self.cv.notify_all();
    }

    fn get_fresh_png(&self) -> Result<Vec<u8>, String> {
        let start = std::time::Instant::now();
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            let now = mono_now_ms();
            let want_after_action = st.last_action_mono_ms > 0 && now.saturating_sub(st.last_action_mono_ms) < 3000;
            let min_seq = if want_after_action { st.last_action_seq + 1 } else { 1 };
            if st.seq >= min_seq && !st.latest_png.is_empty() {
                return Ok(st.latest_png.clone());
            }
            let remaining_ms = if st.seq == 0 && !want_after_action {
                2500u64.saturating_sub(start.elapsed().as_millis() as u64)
            } else {
                st.last_action_mono_ms
                    .saturating_add(600)
                    .saturating_sub(now)
            };
            if remaining_ms == 0 || start.elapsed() > std::time::Duration::from_millis(2500) {
                if !st.latest_png.is_empty() {
                    return Ok(st.latest_png.clone());
                }
                return Err("timed out waiting for frame from PipeWire stream".into());
            }
            let dur = std::time::Duration::from_millis(remaining_ms.min(600));
            let (next_st, _) = self
                .cv
                .wait_timeout(st, dur)
                .unwrap_or_else(|e| e.into_inner());
            st = next_st;
        }
    }
}

fn run_one_stream_session(fs: &Arc<FrameStream>, raw_pipewire_fd: i32, node_id: u32) {
    use std::process::{Command, Stdio};
    let dup_fd = unsafe { libc::dup(raw_pipewire_fd) };
    if dup_fd < 0 {
        std::thread::sleep(std::time::Duration::from_millis(500));
        return;
    }
    unsafe { libc::fcntl(dup_fd, libc::F_SETFD, 0); }
    let mut child = match Command::new("gst-launch-1.0")
        .args([
            "-q",
            "pipewiresrc",
            &format!("fd={dup_fd}"),
            &format!("path={node_id}"),
            "!",
            "videoconvert",
            "!",
            "pngenc",
            "!",
            "fdsink",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => {
            unsafe { libc::close(dup_fd); }
            std::thread::sleep(std::time::Duration::from_millis(1000));
            return;
        }
    };
    unsafe { libc::close(dup_fd); }
    *fs.child_pid.lock().unwrap_or_else(|e| e.into_inner()) = Some(child.id());
    if fs.stop.load(Ordering::SeqCst) {
        let _ = child.kill();
        let _ = child.wait();
        *fs.child_pid.lock().unwrap_or_else(|e| e.into_inner()) = None;
        return;
    }

    // KWin ScreenCast 流建立后的前几帧可能是空白/未渲染帧，跳过前 5 帧再发布。
    let mut skip_frames: u32 = 5;
    let mut pending: Vec<u8> = Vec::with_capacity(1024 * 1024);
    let mut chunk = [0u8; 65536];
    if let Some(mut out) = child.stdout.take() {
        use std::io::Read;
        loop {
            if fs.stop.load(Ordering::SeqCst) {
                break;
            }
            match out.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&chunk[..n]);
                    if pending.len() > 32 * 1024 * 1024 {
                        pending.clear();
                        continue;
                    }
                    for frame in extract_png_frames(&mut pending) {
                        if skip_frames > 0 {
                            skip_frames -= 1;
                            continue;
                        }
                        fs.publish_frame(frame);
                    }
                }
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    *fs.child_pid.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

pub(crate) fn extract_png_frames(buf: &mut Vec<u8>) -> Vec<Vec<u8>> {
    const SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    const IEND: [u8; 12] = [0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60, 0x82];
    let mut out = Vec::new();
    loop {
        let sig_pos = buf.windows(8).position(|w| w == SIG);
        match sig_pos {
            None => {
                if buf.len() > 16 {
                    let keep = buf.len().saturating_sub(7);
                    buf.drain(..keep);
                }
                break;
            }
            Some(p) => {
                if p > 0 {
                    buf.drain(..p);
                }
            }
        }
        let iend_pos = buf[8..].windows(12).position(|w| w == IEND);
        match iend_pos {
            Some(k) => {
                let end = 8 + k + 12;
                let frame: Vec<u8> = buf.drain(..end).collect();
                if frame.len() >= 32 {
                    out.push(frame);
                }
            }
            None => break,
        }
    }
    out
}

enum Cmd {
    Ensure(oneshot::Sender<Result<(), String>>),
    Click {
        x: f64,
        y: f64,
        button: i32,
        clicks: u32,
        modifiers: Vec<i32>,
        permit: Permit,
        resp: oneshot::Sender<Result<(), String>>,
    },
    Move {
        x: f64,
        y: f64,
        permit: Permit,
        resp: oneshot::Sender<Result<(), String>>,
    },
    ScrollDiscrete {
        axis: Axis,
        steps: i32,
        permit: Permit,
        resp: oneshot::Sender<Result<(), String>>,
    },
    Keyseq {
        events: Vec<(i32, bool)>,
        permit: Permit,
        resp: oneshot::Sender<Result<(), String>>,
    },
    ClipboardPaste {
        text: String,
        permit: Permit,
        resp: oneshot::Sender<Result<(), String>>,
    },
    Drag {
        start: (f64, f64),
        end: (f64, f64),
        modifiers: Vec<i32>,
        permit: Permit,
        resp: oneshot::Sender<Result<(), String>>,
    },
    HoldKey {
        keysym: i32,
        duration_ms: u64,
        session_key: String,
        permit: Permit,
        resp: oneshot::Sender<Result<(), String>>,
    },
    Status(oneshot::Sender<bool>),
    ScreenInfo(oneshot::Sender<Result<(f64, f64), String>>),
    Capture(oneshot::Sender<Result<Vec<u8>, String>>),
    Reset(oneshot::Sender<()>),
}

impl Cmd {
    /// 调用方（客户端连接或 TS 包装层）是否已断开/超时。
    fn resp_closed(&self) -> bool {
        match self {
            Cmd::Ensure(r) => r.is_closed(),
            Cmd::Status(r) => r.is_closed(),
            Cmd::ScreenInfo(r) => r.is_closed(),
            Cmd::Capture(r) => r.is_closed(),
            Cmd::Reset(r) => r.is_closed(),
            Cmd::Click { resp, .. } => resp.is_closed(),
            Cmd::Move { resp, .. } => resp.is_closed(),
            Cmd::ScrollDiscrete { resp, .. } => resp.is_closed(),
            Cmd::Keyseq { resp, .. } => resp.is_closed(),
            Cmd::ClipboardPaste { resp, .. } => resp.is_closed(),
            Cmd::Drag { resp, .. } => resp.is_closed(),
            Cmd::HoldKey { resp, .. } => resp.is_closed(),
        }
    }
}

static TX: OnceLock<mpsc::UnboundedSender<Cmd>> = OnceLock::new();

/// 每次抓帧取多少个缓冲区后 EOS（前若干帧可能空白，15 帧约 0.5 秒）。
const FRAME_BURST: u32 = 15;

/// hold 注册表：key 为 session_key，value 为每个在跑 hold 的取消标志列表。
/// 替代旧的全局 HOLDING/HOLD_CANCEL 布尔，避免跨会话误取消。
static HOLD_REGISTRY: OnceLock<Mutex<HashMap<String, Vec<Arc<AtomicBool>>>>> = OnceLock::new();

fn hold_registry() -> &'static Mutex<HashMap<String, Vec<Arc<AtomicBool>>>> {
    HOLD_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn register_hold(session_key: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    let mut map = hold_registry().lock().unwrap_or_else(|e| e.into_inner());
    map.entry(session_key.to_string())
        .or_default()
        .push(Arc::clone(&flag));
    flag
}

fn unregister_hold(session_key: &str, flag: &Arc<AtomicBool>) {
    let mut map = hold_registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(list) = map.get_mut(session_key) {
        list.retain(|f| !Arc::ptr_eq(f, flag));
        if list.is_empty() {
            map.remove(session_key);
        }
    }
}

fn request_cancel_holds(session_key: Option<&str>) -> bool {
    let mut map = hold_registry().lock().unwrap_or_else(|e| e.into_inner());
    let mut any = false;
    for (key, list) in map.iter_mut() {
        if let Some(sk) = session_key.filter(|s| !s.trim().is_empty()) {
            if key != sk {
                continue;
            }
        }
        for flag in list.iter() {
            flag.store(true, Ordering::SeqCst);
            any = true;
        }
    }
    any
}

fn uid_num() -> u32 {
    std::fs::metadata("/proc/self")
        .map(|m| {
            use std::os::unix::fs::MetadataExt;
            m.uid()
        })
        .unwrap_or(0)
}

/// 新 token 路径：用户私有配置目录（持久磁盘，非 tmpfs）。
fn token_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| format!("/home/user{}", uid_num()));
    PathBuf::from(home)
        .join(".zcode")
        .join("v2")
        .join("cua")
        .join("portal-restore-token")
}

/// 旧 token 路径（tmpfs /tmp，仅用于一次性读取迁移）。
fn legacy_token_path() -> PathBuf {
    PathBuf::from(format!("/tmp/zcode-cua-portal-{}.token", uid_num()))
}

fn save_token(token: &str) -> Result<(), String> {
    let path = token_path();
    save_token_to(&path, token)
}

fn save_token_to(path: &std::path::Path, token: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .map_err(|e| format!("create token dir {}: {e}", parent.display()))?;
        let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
    }
    // 先写同目录临时文件（创建即 0600），再 rename 原子替换，避免 0644 窗口与半截内容。
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("open token tmp {}: {e}", tmp.display()))?;
    f.write_all(token.as_bytes())
        .map_err(|e| format!("write token: {e}"))?;
    f.sync_all().ok();
    drop(f);
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)).ok();
    std::fs::rename(&tmp, path).map_err(|e| format!("rename token: {e}"))?;
    Ok(())
}

fn read_token_file(path: &std::path::Path) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn load_token() -> Option<String> {
    if let Some(t) = read_token_file(&token_path()) {
        return Some(t);
    }
    // 迁移旧 /tmp 中的 token：写入 0600 新位置后尽力删除旧文件。
    if let Some(t) = read_token_file(&legacy_token_path()) {
        if save_token(&t).is_ok() {
            let _ = std::fs::remove_file(legacy_token_path());
        }
        return Some(t);
    }
    None
}

fn clear_tokens() {
    let _ = std::fs::remove_file(token_path());
    let _ = std::fs::remove_file(legacy_token_path());
}

fn ensure_worker() -> &'static mpsc::UnboundedSender<Cmd> {
    TX.get_or_init(|| {
        let (tx, mut rx) = mpsc::unbounded_channel::<Cmd>();
        std::thread::spawn(move || {
            let rt = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .worker_threads(1)
                .build()
            {
                Ok(r) => r,
                Err(e) => {
                    eprintln!("[portal] runtime build failed: {e}");
                    return;
                }
            };
            rt.block_on(async move {
                let mut state: Option<PortalSession> = None;
                while let Some(cmd) = rx.recv().await {
                    // 入口第一道闸门：调用方已断开/超时的命令直接丢弃。
                    if cmd.resp_closed() {
                        continue;
                    }
                    handle(cmd, &mut state).await;
                }
            });
        });
        tx
    })
}

async fn build_session() -> Result<PortalSession, String> {
    eprintln!("[portal] build_session: register_host_app({APP_ID})");
    register_app_identity().await?;
    eprintln!("[portal] build_session: RemoteDesktop::new");
    let desktop = RemoteDesktop::new().await.map_err(|e| format!("RemoteDesktop::new: {e}"))?;
    eprintln!("[portal] build_session: create_session");
    let session = desktop
        .create_session(Default::default())
        .await
        .map_err(|e| format!("create_session: {e}"))?;
    let restore = load_token();
    eprintln!("[portal] build_session: select_devices (restore_token={})", restore.is_some());
    let mut opts = SelectDevicesOptions::default()
        .set_devices(DeviceType::Keyboard | DeviceType::Pointer)
        .set_persist_mode(PersistMode::ExplicitlyRevoked);
    if let Some(tok) = restore.as_deref() {
        opts = opts.set_restore_token(tok);
    }
    desktop
        .select_devices(&session, opts)
        .await
        .map_err(|e| format!("select_devices: {e}"))?
        .response()
        .map_err(|e| format!("select_devices response: {e}"))?;
    eprintln!("[portal] build_session: select_sources (Monitor)");
    let screencast = Screencast::with_connection(desktop.connection().clone())
        .await
        .map_err(|e| format!("Screencast::with_connection: {e}"))?;
    screencast
        .select_sources(
            &session,
            SelectSourcesOptions::default()
                .set_sources(Some(SourceType::Monitor.into()))
                .set_cursor_mode(CursorMode::Embedded)
                .set_multiple(false),
        )
        .await
        .map_err(|e| format!("select_sources: {e}"))?
        .response()
        .map_err(|e| format!("select_sources response: {e}"))?;
    eprintln!("[portal] build_session: start");
    // 等待上限 100s（小于 TS requestAccess 的 120s 上限），避免无人处理时永久阻塞 worker；
    // 超时后尽力关闭会话让 portal 弹窗回收。
    let started = tokio::time::timeout(
        std::time::Duration::from_secs(100),
        desktop.start(&session, None, Default::default()),
    )
    .await;
    let started_handle = match started {
        Ok(Ok(h)) => h,
        Ok(Err(e)) => {
            let _ = session.close().await;
            return Err(format!("start: {e}"));
        }
        Err(_) => {
            let _ = session.close().await;
            return Err("start timeout waiting for portal authorization (100s)".to_string());
        }
    };
    let selected = match started_handle.response() {
        Ok(s) => s,
        Err(e) => {
            let _ = session.close().await;
            return Err(format!("start response: {e}"));
        }
    };
    eprintln!("[portal] build_session: ok, devices={:?}", selected.devices());
    let stream_id = selected.streams().first().map(|s| {
        s.id()
            .and_then(|id| id.parse::<u32>().ok())
            .unwrap_or_else(|| s.pipe_wire_node_id())
    });
    eprintln!("[portal] build_session: stream_id={stream_id:?}");
    let logical_size = selected
        .streams()
        .first()
        .and_then(|s| s.size())
        .map(|(w, h)| (w as f64, h as f64));
    if let Some(t) = selected.restore_token() {
        save_token(t).ok();
    }
    let pipewire_fd = match screencast
        .open_pipe_wire_remote(&session, OpenPipeWireRemoteOptions::default())
        .await
    {
        Ok(fd) => Some(fd),
        Err(e) => {
            eprintln!("[portal] build_session: open_pipe_wire_remote failed: {e}");
            None
        }
    };
    Ok(PortalSession {
        desktop,
        session,
        stream_id,
        pipewire_fd,
        logical_size,
        frame_stream: None,
    })
}

async fn ensure(state: &mut Option<PortalSession>) -> Result<(), String> {
    if state.is_some() {
        return Ok(());
    }
    let s = build_session().await?;
    *state = Some(s);
    Ok(())
}

/// 保底抬起一批已按下的 keysym（逆序，忽略单步错误尽力释放）。
async fn release_keysyms(desktop: &RemoteDesktop, session: &ashpd::desktop::Session<RemoteDesktop>, keys: &[i32]) {
    for ks in keys.iter().rev() {
        let _ = desktop
            .notify_keyboard_keysym(session, *ks, KeyState::Released, Default::default())
            .await;
    }
}

async fn release_buttons(desktop: &RemoteDesktop, session: &ashpd::desktop::Session<RemoteDesktop>, buttons: &[i32]) {
    for b in buttons.iter().rev() {
        let _ = desktop
            .notify_pointer_button(session, *b, KeyState::Released, Default::default())
            .await;
    }
}

/// 带保底释放的 keysym 序列执行器。纯函数 `apply_key_event` 负责维护按下栈（便于单测）。
fn apply_key_event(held: &mut Vec<i32>, keysym: i32, pressed: bool) {
    if pressed {
        held.push(keysym);
    } else if let Some(pos) = held.iter().rposition(|k| *k == keysym) {
        held.remove(pos);
    }
}

async fn run_keyseq(
    s: &PortalSession,
    events: &[(i32, bool)],
) -> Result<(), String> {
    let mut held: Vec<i32> = Vec::new();
    for (keysym, pressed) in events {
        let ks = if *pressed { KeyState::Pressed } else { KeyState::Released };
        let r = s
            .desktop
            .notify_keyboard_keysym(&s.session, *keysym, ks, Default::default())
            .await;
        match r {
            Ok(_) => apply_key_event(&mut held, *keysym, *pressed),
            Err(e) => {
                // 失败时把包含当前键在内的所有仍按下键全部抬起，杜绝修饰键卡死。
                apply_key_event(&mut held, *keysym, true);
                release_keysyms(&s.desktop, &s.session, &held).await;
                return Err(format!("keysym {keysym}: {e}"));
            }
        }
    }
    Ok(())
}

async fn do_click(
    s: &PortalSession,
    x: f64,
    y: f64,
    button: i32,
    clicks: u32,
    modifiers: &[i32],
) -> Result<(), String> {
    let stream = s
        .stream_id
        .ok_or_else(|| "no ScreenCast stream id; absolute pointer motion unavailable".to_string())?;
    let mut mods_held: Vec<i32> = Vec::new();
    for ks in modifiers {
        match s
            .desktop
            .notify_keyboard_keysym(&s.session, *ks, KeyState::Pressed, Default::default())
            .await
        {
            Ok(_) => mods_held.push(*ks),
            Err(e) => {
                release_keysyms(&s.desktop, &s.session, &mods_held).await;
                return Err(format!("click modifier down {ks}: {e}"));
            }
        }
    }
    let r = async {
        s.desktop
            .notify_pointer_motion_absolute(&s.session, stream, x, y, Default::default())
            .await
            .map_err(|e| format!("motion_absolute: {e}"))?;
        for _ in 0..clicks.max(1) {
            s.desktop
                .notify_pointer_button(&s.session, button, KeyState::Pressed, Default::default())
                .await
                .map_err(|e| format!("button down: {e}"))?;
            let up = s
                .desktop
                .notify_pointer_button(&s.session, button, KeyState::Released, Default::default())
                .await;
            if let Err(e) = up {
                // 抬起失败时立即重试一次抬起，防止左键卡死拖拽桌面。
                let _ = s
                    .desktop
                    .notify_pointer_button(&s.session, button, KeyState::Released, Default::default())
                    .await;
                return Err(format!("button up: {e}"));
            }
        }
        Ok(())
    }
    .await;
    release_keysyms(&s.desktop, &s.session, &mods_held).await;
    r
}

async fn run_drag(
    s: &PortalSession,
    start: (f64, f64),
    end: (f64, f64),
    modifiers: &[i32],
) -> Result<(), String> {
    let stream = s
        .stream_id
        .ok_or_else(|| "no ScreenCast stream id; absolute pointer motion unavailable".to_string())?;
    let mut held: Vec<i32> = Vec::new();
    let mut btn_down = false;
    let body = async {
        for ks in modifiers {
            s.desktop
                .notify_keyboard_keysym(&s.session, *ks, KeyState::Pressed, Default::default())
                .await
                .map_err(|e| format!("modifier down {ks}: {e}"))?;
            held.push(*ks);
        }
        s.desktop
            .notify_pointer_motion_absolute(&s.session, stream, start.0, start.1, Default::default())
            .await
            .map_err(|e| format!("drag move start: {e}"))?;
        s.desktop
            .notify_pointer_button(&s.session, BTN_LEFT, KeyState::Pressed, Default::default())
            .await
            .map_err(|e| format!("drag button down: {e}"))?;
        btn_down = true;
        const STEPS: u32 = 12;
        for i in 1..=STEPS {
            let t = i as f64 / STEPS as f64;
            let x = start.0 + (end.0 - start.0) * t;
            let y = start.1 + (end.1 - start.1) * t;
            s.desktop
                .notify_pointer_motion_absolute(&s.session, stream, x, y, Default::default())
                .await
                .map_err(|e| format!("drag move step {i}: {e}"))?;
            tokio::time::sleep(std::time::Duration::from_millis(16)).await;
        }
        s.desktop
            .notify_pointer_button(&s.session, BTN_LEFT, KeyState::Released, Default::default())
            .await
            .map_err(|e| format!("drag button up: {e}"))?;
        btn_down = false;
        release_keysyms(&s.desktop, &s.session, &held).await;
        held.clear();
        Ok(())
    };
    let r = body.await;
    if r.is_err() {
        if btn_down {
            release_buttons(&s.desktop, &s.session, &[BTN_LEFT]).await;
        }
        release_keysyms(&s.desktop, &s.session, &held).await;
    }
    r
}

/// Klipper 剪贴板读写（经 atspi 已携带的 zbus 直接走 D-Bus，无需外部 wl-copy 命令）。
async fn klipper_proxy(conn: &atspi::zbus::Connection) -> Result<atspi::zbus::Proxy<'_>, String> {
    atspi::zbus::Proxy::new(
        conn,
        "org.kde.klipper",
        "/klipper",
        "org.kde.klipper.klipper",
    )
    .await
    .map_err(|e| format!("klipper proxy: {e}"))
}

async fn read_clipboard_text() -> Option<String> {
    let conn = atspi::zbus::Connection::session().await.ok()?;
    let proxy = klipper_proxy(&conn).await.ok()?;
    let s: String = proxy.call("getClipboardContents", &()).await.ok()?;
    Some(s)
}

async fn write_clipboard_text(text: &str) -> Result<(), String> {
    let conn = atspi::zbus::Connection::session()
        .await
        .map_err(|e| format!("session dbus connect: {e}"))?;
    let proxy = klipper_proxy(&conn).await?;
    let _: () = proxy
        .call("setClipboardContents", &(text.to_string(),))
        .await
        .map_err(|e| format!("klipper setClipboardContents: {e}"))?;
    Ok(())
}

/// 剪贴板粘贴（在 portal worker 内串行执行）：保存旧文本 → 写目标文本 → Ctrl+V → 延时还原。
/// 写剪贴板失败发生在 Ctrl+V 之前，直接返回错误且未发送任何按键。
async fn clipboard_paste_inner(s: &PortalSession, text: &str) -> Result<(), String> {
    let old_clip = read_clipboard_text().await;
    write_clipboard_text(text).await?;
    let ev = [
        (CTRL_L_KEYSYM, true),
        (V_KEYSYM, true),
        (V_KEYSYM, false),
        (CTRL_L_KEYSYM, false),
    ];
    let r = run_keyseq(s, &ev).await;
    // 给目标应用留出读取剪贴板数据的时间后再恢复，避免目标读到的是恢复后的内容。
    tokio::time::sleep(std::time::Duration::from_millis(350)).await;
    if let Some(prev) = old_clip {
        if let Err(e) = write_clipboard_text(&prev).await {
            eprintln!("[portal] restore clipboard failed: {e}");
        }
    } else {
        let _ = write_clipboard_text("").await;
    }
    r
}

/// 判定一段文本是否可用纯 ASCII keysym 序列输入。
pub(crate) fn is_ascii_key_sequence(text: &str) -> bool {
    text.chars()
        .all(|c| matches!(c, '\n' | '\r' | '\t' | ' '..='~'))
}

async fn handle(cmd: Cmd, state: &mut Option<PortalSession>) {
    // 入口已统一检查 resp_closed；对需要 ensure 的命令，在 ensure 完成后、发动作前再查一次，
    // 防止「等待授权期间客户端超时，授权完成后才执行迟到点击/按键」。
    match cmd {
        Cmd::Ensure(resp) => {
            if state.is_some() {
                let _ = resp.send(Ok(()));
                return;
            }
            match build_session().await {
                Ok(s) => {
                    *state = Some(s);
                    let _ = resp.send(Ok(()));
                }
                Err(e) => {
                    let _ = resp.send(Err(e));
                }
            }
        }
        Cmd::Status(resp) => {
            let _ = resp.send(state.is_some());
        }
        Cmd::ScreenInfo(resp) => {
            if let Err(e) = ensure(state).await {
                let _ = resp.send(Err(format!("needs_grant: {e}")));
                return;
            }
            let r = state
                .as_ref()
                .and_then(|s| s.logical_size)
                .ok_or_else(|| "no screencast stream size".to_string());
            let _ = resp.send(r);
        }
        Cmd::Capture(resp) => {
            if let Err(e) = ensure(state).await {
                let _ = resp.send(Err(format!("needs_grant: {e}")));
                return;
            }
            if resp.is_closed() {
                return;
            }
            let mut served_by_stream = false;
            let mut stream_png: Option<Result<Vec<u8>, String>> = None;
            if let Some(s) = state.as_mut() {
                if let (Some(fd), Some(node_id)) = (s.pipewire_fd.as_ref(), s.stream_id) {
                    if s.frame_stream.is_none() {
                        s.frame_stream = Some(FrameStream::new(fd.as_raw_fd(), node_id));
                    }
                    if let Some(fstream) = s.frame_stream.as_ref() {
                        stream_png = Some(fstream.get_fresh_png());
                        served_by_stream = true;
                    }
                }
            }
            if served_by_stream {
                let _ = resp.send(stream_png.unwrap_or_else(|| Err("no frame stream".into())));
            } else {
                let r = capture_frame(state);
                let _ = resp.send(r);
            }
        }
        Cmd::Reset(resp) => {
            // 显式关闭底层 D-Bus portal 会话，释放旧 RemoteDesktop/ScreenCast 与 PipeWire fd。
            if let Some(s) = state.take() {
                let _ = s.session.close().await;
            }
            clear_tokens();
            let _ = resp.send(());
        }
        Cmd::Click {
            x,
            y,
            button,
            clicks,
            modifiers,
            permit,
            resp,
        } => {
            if let Err(e) = ensure(state).await {
                let _ = resp.send(Err(format!("needs_grant: {e}")));
                return;
            }
            if resp.is_closed() {
                return;
            }
            if let Err(e) = permit.check() {
                let _ = resp.send(Err(format!("user_takeover: {e}")));
                return;
            }
            if let Some(s) = state.as_ref() {
                let r = do_click(s, x, y, button, clicks, &modifiers).await;
                if r.is_ok() {
                    if let Some(fs) = s.frame_stream.as_ref() { fs.note_action_done(); }
                }
                let _ = resp.send(r);
            }
        }
        Cmd::Move { x, y, permit, resp } => {
            if let Err(e) = ensure(state).await {
                let _ = resp.send(Err(format!("needs_grant: {e}")));
                return;
            }
            if resp.is_closed() {
                return;
            }
            if let Err(e) = permit.check() {
                let _ = resp.send(Err(format!("user_takeover: {e}")));
                return;
            }
            if let Some(s) = state.as_ref() {
                let r = match s.stream_id {
                    Some(stream) => s
                        .desktop
                        .notify_pointer_motion_absolute(&s.session, stream, x, y, Default::default())
                        .await
                        .map_err(|e| format!("motion_absolute: {e}")),
                    None => Err("no ScreenCast stream id".to_string()),
                };
                let _ = resp.send(r);
            }
        }
        Cmd::ScrollDiscrete { axis, steps, permit, resp } => {
            if let Err(e) = ensure(state).await {
                let _ = resp.send(Err(format!("needs_grant: {e}")));
                return;
            }
            if resp.is_closed() {
                return;
            }
            if let Err(e) = permit.check() {
                let _ = resp.send(Err(format!("user_takeover: {e}")));
                return;
            }
            if let Some(s) = state.as_ref() {
                let r = s
                    .desktop
                    .notify_pointer_axis_discrete(&s.session, axis, steps, Default::default())
                    .await
                    .map_err(|e| format!("axis_discrete: {e}"));
                if r.is_ok() {
                    if let Some(fs) = s.frame_stream.as_ref() { fs.note_action_done(); }
                }
                let _ = resp.send(r);
            }
        }
        Cmd::Keyseq { events, permit, resp } => {
            if let Err(e) = ensure(state).await {
                let _ = resp.send(Err(format!("needs_grant: {e}")));
                return;
            }
            if resp.is_closed() {
                return;
            }
            if let Err(e) = permit.check() {
                let _ = resp.send(Err(format!("user_takeover: {e}")));
                return;
            }
            if let Some(s) = state.as_ref() {
                let r = run_keyseq(s, &events).await;
                if r.is_ok() {
                    if let Some(fs) = s.frame_stream.as_ref() { fs.note_action_done(); }
                }
                let _ = resp.send(r);
            }
        }
        Cmd::ClipboardPaste { text, permit, resp } => {
            if let Err(e) = ensure(state).await {
                let _ = resp.send(Err(format!("needs_grant: {e}")));
                return;
            }
            if resp.is_closed() {
                return;
            }
            if let Err(e) = permit.check() {
                let _ = resp.send(Err(format!("user_takeover: {e}")));
                return;
            }
            if let Some(s) = state.as_ref() {
                let r = clipboard_paste_inner(s, &text).await;
                if r.is_ok() {
                    if let Some(fs) = s.frame_stream.as_ref() { fs.note_action_done(); }
                }
                let _ = resp.send(r);
            }
        }
        Cmd::Drag {
            start,
            end,
            modifiers,
            permit,
            resp,
        } => {
            if let Err(e) = ensure(state).await {
                let _ = resp.send(Err(format!("needs_grant: {e}")));
                return;
            }
            if resp.is_closed() {
                return;
            }
            if let Err(e) = permit.check() {
                let _ = resp.send(Err(format!("user_takeover: {e}")));
                return;
            }
            if let Some(s) = state.as_ref() {
                let r = run_drag(s, start, end, &modifiers).await;
                if r.is_ok() {
                    if let Some(fs) = s.frame_stream.as_ref() { fs.note_action_done(); }
                }
                let _ = resp.send(r);
            }
        }
        Cmd::HoldKey {
            keysym,
            duration_ms,
            session_key,
            permit,
            resp,
        } => {
            if let Err(e) = ensure(state).await {
                let _ = resp.send(Err(format!("needs_grant: {e}")));
                return;
            }
            if resp.is_closed() {
                return;
            }
            if let Err(e) = permit.check() {
                let _ = resp.send(Err(format!("user_takeover: {e}")));
                return;
            }
            let s = match state.as_ref() {
                Some(s) => s,
                None => {
                    let _ = resp.send(Err("needs_grant".into()));
                    return;
                }
            };
            let flag = register_hold(&session_key);
            let r = async {
                s.desktop
                    .notify_keyboard_keysym(&s.session, keysym, KeyState::Pressed, Default::default())
                    .await
                    .map_err(|e| format!("hold down {keysym}: {e}"))?;
                let mut left = duration_ms;
                let mut cancelled = false;
                while left > 0 {
                    if flag.load(Ordering::SeqCst) || resp.is_closed() {
                        cancelled = true;
                        break;
                    }
                    let step = left.min(50);
                    tokio::time::sleep(std::time::Duration::from_millis(step)).await;
                    left -= step;
                }
                // 无论如何都先确保按键抬起；抬起失败重试一次。
                let up1 = s
                    .desktop
                    .notify_keyboard_keysym(&s.session, keysym, KeyState::Released, Default::default())
                    .await;
                if up1.is_err() {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    let _ = s
                        .desktop
                        .notify_keyboard_keysym(&s.session, keysym, KeyState::Released, Default::default())
                        .await;
                }
                if cancelled {
                    if resp.is_closed() {
                        Err("client_disconnected".to_string())
                    } else {
                        Err("cancelled".to_string())
                    }
                } else {
                    up1.map_err(|e| format!("hold up {keysym}: {e}")).map(|_| ())
                }
            }
            .await;
            unregister_hold(&session_key, &flag);
            let _ = resp.send(r);
        }
    }
}

async fn send_cmd<T>(make: impl FnOnce(oneshot::Sender<T>) -> Cmd) -> Result<T, String> {
    let tx = ensure_worker();
    let (otx, orx) = oneshot::channel();
    tx.send(make(otx)).map_err(|_| "portal worker gone".to_string())?;
    orx.await.map_err(|_| "portal worker dropped".to_string())
}

pub async fn ensure_session() -> Result<(), String> {
    send_cmd(|otx| Cmd::Ensure(otx)).await?
}

pub async fn has_session() -> bool {
    send_cmd(|otx| Cmd::Status(otx)).await.unwrap_or(false)
}

/// 非交互判断是否已具备 portal 授权（或可通过持久凭据免弹窗建立）：
/// 内存活会话 || 持久 restore_token || PermissionStore kde-authorized=yes（mega-auth）。
pub async fn has_granted_access() -> bool {
    if has_session().await {
        return true;
    }
    if load_token().is_some() {
        return true;
    }
    has_mega_authorization().await
}

async fn has_mega_authorization() -> bool {
    let Ok(conn) = atspi::zbus::Connection::session().await else {
        return false;
    };
    let Ok(proxy) = atspi::zbus::Proxy::new(
        &conn,
        "org.freedesktop.impl.portal.PermissionStore",
        "/org/freedesktop/impl/portal/PermissionStore",
        "org.freedesktop.impl.portal.PermissionStore",
    )
    .await
    else {
        return false;
    };
    let res: Result<Vec<String>, _> = proxy
        .call(
            "GetPermission",
            &("kde-authorized", "remote-desktop", APP_ID),
        )
        .await;
    match res {
        Ok(perms) => perms.iter().any(|p| p == "yes"),
        Err(_) => false,
    }
}

pub async fn reset_session() {
    let _ = send_cmd(|otx| Cmd::Reset(otx)).await;
}

pub async fn click(
    x: f64,
    y: f64,
    button: i32,
    clicks: u32,
    modifiers: Vec<i32>,
) -> Result<(), String> {
    let permit = Permit::new();
    send_cmd(|resp| Cmd::Click {
        x,
        y,
        button,
        clicks,
        modifiers,
        permit,
        resp,
    })
    .await?
}

pub async fn move_pointer(x: f64, y: f64) -> Result<(), String> {
    let permit = Permit::new();
    send_cmd(|resp| Cmd::Move { x, y, permit, resp }).await?
}

pub async fn scroll_discrete(axis_is_horizontal: bool, steps: i32) -> Result<(), String> {
    let axis = if axis_is_horizontal { Axis::Horizontal } else { Axis::Vertical };
    let permit = Permit::new();
    send_cmd(|resp| Cmd::ScrollDiscrete { axis, steps, permit, resp }).await?
}

pub async fn key_events(events: Vec<(i32, bool)>) -> Result<(), String> {
    let permit = Permit::new();
    send_cmd(|resp| Cmd::Keyseq { events, permit, resp }).await?
}

/// 文本输入：纯 ASCII 走快速 keysym 序列；含中文等非 ASCII 自动走剪贴板粘贴（绝不静默丢字）。
pub async fn type_text(text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    if is_ascii_key_sequence(text) {
        let events = text_to_key_events(text);
        return key_events(events).await;
    }
    let permit = Permit::new();
    send_cmd(|resp| Cmd::ClipboardPaste {
        text: text.to_string(),
        permit,
        resp,
    })
    .await?
}

/// 原生粘贴语义：始终走「保存剪贴板 → 写入 → Ctrl+V → 还原」，支持 Unicode/中文。
pub async fn paste(text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    let permit = Permit::new();
    send_cmd(|resp| Cmd::ClipboardPaste {
        text: text.to_string(),
        permit,
        resp,
    })
    .await?
}

pub async fn drag(start: (f64, f64), end: (f64, f64), modifiers: Vec<i32>) -> Result<(), String> {
    let permit = Permit::new();
    send_cmd(|resp| Cmd::Drag {
        start,
        end,
        modifiers,
        permit,
        resp,
    })
    .await?
}

pub async fn hold_key(keysym: i32, duration_ms: u64, session_key: &str) -> Result<(), String> {
    let permit = Permit::new();
    send_cmd(|resp| Cmd::HoldKey {
        keysym,
        duration_ms,
        session_key: session_key.to_string(),
        permit,
        resp,
    })
    .await?
}

/// 取消进行中的 hold：给定非空 session_key 时只取消该会话的 hold，否则取消全部。
pub fn cancel_hold(session_key: Option<&str>) -> bool {
    request_cancel_holds(session_key)
}

pub async fn capture_png() -> Result<Vec<u8>, String> {
    send_cmd(|resp| Cmd::Capture(resp)).await?
}

pub async fn screen_logical_size() -> Result<(f64, f64), String> {
    send_cmd(|resp| Cmd::ScreenInfo(resp)).await?
}

pub fn text_to_key_events(text: &str) -> Vec<(i32, bool)> {
    let mut ev = Vec::new();
    for ch in text.chars() {
        if let Some(ks) = char_to_keysym(ch) {
            ev.push((ks, true));
            ev.push((ks, false));
        }
    }
    ev
}

pub fn char_to_keysym(ch: char) -> Option<i32> {
    match ch {
        '\n' | '\r' => Some(0xFF0D),
        '\t' => Some(0xFF09),
        '\u{1b}' => Some(0xFF1B),
        ' '..='~' => Some(ch as i32),
        _ => None,
    }
}

pub fn named_key_keysym(name: &str) -> Option<i32> {
    let n = name.trim().to_lowercase();
    if let Some(num) = n.strip_prefix('f').and_then(|s| s.parse::<u32>().ok()) {
        if (1..=24).contains(&num) {
            return Some(0xFFBE + (num as i32 - 1));
        }
    }
    // 常见标点符号的 X11 keysym 命名（模型常输出这些名字）。
    match n.as_str() {
        "return" | "enter" | "kp_enter" => return Some(0xFF0D),
        "tab" | "isotab" => return Some(0xFF09),
        "escape" | "esc" => return Some(0xFF1B),
        "space" => return Some(0x0020),
        "backspace" | "bksp" => return Some(0xFF08),
        "delete" | "del" => return Some(0xFFFF),
        "insert" | "ins" => return Some(0xFF63),
        "up" => return Some(0xFF52),
        "down" => return Some(0xFF54),
        "left" => return Some(0xFF51),
        "right" => return Some(0xFF53),
        "home" => return Some(0xFF50),
        "end" => return Some(0xFF57),
        "pageup" | "prior" => return Some(0xFF55),
        "pagedown" | "next" => return Some(0xFF56),
        "caps_lock" | "capslock" => return Some(0xFFE5),
        "numlock" | "num_lock" => return Some(0xFF7F),
        "printscreen" | "print" => return Some(0xFF61),
        "menu" | "contextmenu" => return Some(0xFF67),
        "pause" => return Some(0xFF13),
        "scrolllock" | "scroll_lock" => return Some(0xFF14),
        "comma" => return Some(0x002C),
        "period" | "dot" => return Some(0x002E),
        "slash" => return Some(0x002F),
        "backslash" => return Some(0x005C),
        "minus" | "dash" => return Some(0x002D),
        "equal" | "equals" => return Some(0x003D),
        "plus" => return Some(0x002B),
        "semicolon" => return Some(0x003B),
        "colon" => return Some(0x003A),
        "apostrophe" | "quote" => return Some(0x0027),
        "quotedbl" | "dquote" => return Some(0x0022),
        "less" => return Some(0x003C),
        "greater" => return Some(0x003E),
        "question" => return Some(0x003F),
        "exclam" => return Some(0x0021),
        "at" => return Some(0x0040),
        "numbersign" | "hash" => return Some(0x0023),
        "dollar" => return Some(0x0024),
        "percent" => return Some(0x0025),
        "caret" => return Some(0x005E),
        "ampersand" => return Some(0x0026),
        "asterisk" | "star" => return Some(0x002A),
        "parenleft" => return Some(0x0028),
        "parenright" => return Some(0x0029),
        "bracketleft" => return Some(0x005B),
        "bracketright" => return Some(0x005D),
        "braceleft" => return Some(0x007B),
        "braceright" => return Some(0x007D),
        "bar" | "pipe" => return Some(0x007C),
        "grave" | "graveaccent" => return Some(0x0060),
        "tilde" => return Some(0x007E),
        "underscore" => return Some(0x005F),
        _ => {}
    }
    let mut it = n.chars();
    let c = it.next()?;
    if it.next().is_some() {
        return None;
    }
    char_to_keysym(c)
}

pub fn modifier_keysym(name: &str) -> Option<i32> {
    Some(match name.trim().to_lowercase().as_str() {
        "ctrl" | "control" | "ctrl_l" | "control_l" => 0xFFE3,
        "ctrl_r" | "control_r" => 0xFFE4,
        "shift" | "shift_l" => 0xFFE1,
        "shift_r" => 0xFFE2,
        "alt" | "alt_l" => 0xFFE9,
        "alt_r" | "altgr" => 0xFE03,
        "super" | "meta" | "win" | "windows" | "cmd" | "command" | "super_l" => 0xFFEB,
        "super_r" | "meta_r" => 0xFFEC,
        _ => return None,
    })
}

pub const APP_ID: &str = "com.zcode.cua-linux-helper";

fn desktop_file_path() -> String {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    format!("{home}/.local/share/applications/{APP_ID}.desktop")
}

fn ensure_desktop_entry() -> Result<(), String> {
    let path = desktop_file_path();
    if std::path::Path::new(&path).exists() {
        return Ok(());
    }
    if let Some(parent) = std::path::Path::new(&path).parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let content = format!(
        "[Desktop Entry]\nType=Application\nName=ZCode Computer Use Helper\nComment=ZCode Computer Use permission broker helper\nExec=/usr/local/bin/cua-linux-helper\nIcon=applications-system\nTerminal=false\nNoDisplay=true\nCategories=Utility;\n"
    );
    std::fs::write(&path, content).map_err(|e| format!("write {path}: {e}"))?;
    Ok(())
}

/// 注册 host 应用身份（非沙箱程序必须显式注册，portal 才认得我们）。
///
/// portal 把「D-Bus 连接 ↔ app_id」绑定一次；同一连接上重复 Register 会报
/// "Connection already associated with an application ID"。这不是失败——说明已经注册过了，
/// 按成功处理，否则第二次请求授权会直接报错。
async fn register_app_identity() -> Result<(), String> {
    ensure_desktop_entry()?;
    let app_id = ashpd::AppID::try_from(APP_ID).map_err(|e| format!("AppID: {e}"))?;
    match ashpd::register_host_app(app_id).await {
        Ok(()) => Ok(()),
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("already associated") {
                eprintln!("[portal] register_host_app: already registered, continue");
                Ok(())
            } else {
                Err(format!("register_host_app: {msg}"))
            }
        }
    }
}

/// 抓一帧屏幕，返回 PNG 字节。
///
/// 走 gstreamer 子进程（`pipewiresrc fd=N path=<node_id> ! videoconvert ! pngenc ! filesink`）
/// 而不是在 Rust 里链接 libpipewire：前者零编译期依赖，用户机器只需有 gstreamer（KDE 桌面
/// 基本自带），后者要求 libpipewire 开发头文件。
///
/// path=<node_id> 是必需的：只传 fd 时 pipewiresrc 找不到目标 node，报
/// `stream error: target not found`（实测 KDE portal-kde）。node id 来自 ScreenCast
/// Start 返回的 Stream.pipewire_node_id。
///
/// 每次调用起一个短生命周期进程：pipewiresrc 收到首帧后 pngenc 写出文件，随即结束。
pub fn capture_frame(state: &Option<PortalSession>) -> Result<Vec<u8>, String> {
    let session = state
        .as_ref()
        .ok_or_else(|| "no portal session; screen capture unavailable".to_string())?;
    let fd = session
        .pipewire_fd
        .as_ref()
        .ok_or_else(|| "no PipeWire fd; screen capture unavailable".to_string())?;
    let node_id = session
        .stream_id
        .ok_or_else(|| "no ScreenCast node id; screen capture unavailable".to_string())?;
    let raw = fd.as_raw_fd();
    // 子进程要继承这个 fd：Rust 默认给 fd 设 CLOEXEC，必须清掉，否则 gst 看不到它。
    let flags = unsafe { libc::fcntl(raw, libc::F_GETFD) };
    if flags >= 0 {
        unsafe { libc::fcntl(raw, libc::F_SETFD, flags & !libc::FD_CLOEXEC) };
    }
    // multifilesink 写 zcode-cua-frame-<fd>-%03d.png；最后取编号最大的那个。
    let pattern = std::env::temp_dir().join(format!("zcode-cua-frame-{raw}-%03d.png"));
    let cleanup = || {
        for i in 0..=FRAME_BURST {
            let _ = std::fs::remove_file(std::env::temp_dir().join(format!("zcode-cua-frame-{raw}-{i:03}.png")));
        }
    };
    cleanup();
    let mut args: Vec<String> = vec![
        "-q".into(),
        "pipewiresrc".into(),
        format!("fd={raw}"),
        // 按官方文档核对过（gst-inspect 属性文档）：target-object 官方推荐但只接受
        // "source name/serial"，node id 传给它在本机 PipeWire 0.3 实测报
        // "target not found"；path 属性虽标 deprecated，其语义正是 node id 且实测
        // 可靠。故用 path。迁移路径：升级 PipeWire 1.x 后改用 serial 作 target-object。
        format!("path={node_id}"),
        // 必须限制缓冲区数：pipewiresrc 是**实时流**，不限制就会无限出帧，pngenc/filesink
        // 一直追写同一个文件——实测单个临时 PNG 涨到 197MB 直至 /tmp（11GB tmpfs）写满，
        // 之后所有截图都因 “Error while writing to file descriptor: 超出磁盘配额” 失败。
        //
        // 为什么不是 1：KWin ScreenCast 流建立后的**前几帧是空白/未渲染**的（实测
        // num-buffers=1 抓到纯白画面 + 鼠标指针）。取多帧、用最后一帧，才是稳定内容。
        format!("num-buffers={FRAME_BURST}"),
        "!".into(),
        "videoconvert".into(),
        "!".into(),
    ];
    args.extend(
        ["pngenc", "!", "multifilesink"]
            .iter()
            .map(|s| s.to_string()),
    );
    args.push(format!("location={}", pattern.display()));
    let mut child = std::process::Command::new("gst-launch-1.0")
        .args(&args)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::inherit())
        .spawn()
        .map_err(|e| format!("spawn gst-launch-1.0: {e}"))?;
    // 等 gst 因 num-buffers 到量而 EOS（在 EOS 分支里读取最后一帧并清理）。
    // 兜底超时 8 秒：即使 gst 卡死也不会让 RPC 无限挂起。
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            cleanup();
            return Err("timed out waiting for screen frame".into());
        }
        if let Ok(Some(status)) = child.try_wait() {
            // gst 已退出（num-buffers 到量 → EOS）。给文件系统一点时间落盘。
            std::thread::sleep(std::time::Duration::from_millis(150));
            let _ = child.wait();
            // 取编号最大的非空帧。
            let mut best: Option<Vec<u8>> = None;
            for i in (0..=FRAME_BURST).rev() {
                let f = std::env::temp_dir().join(format!("zcode-cua-frame-{raw}-{i:03}.png"));
                if let Ok(m) = std::fs::metadata(&f) {
                    if m.len() > 0 {
                        if let Ok(bytes) = std::fs::read(&f) {
                            best = Some(bytes);
                            break;
                        }
                    }
                }
            }
            cleanup();
            return match best {
                Some(b) => Ok(b),
                None => Err(format!(
                    "gst-launch-1.0 exited ({status}) without producing a frame"
                )),
            };
        }
        std::thread::sleep(std::time::Duration::from_millis(60));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ascii_plan_detection() {
        assert!(is_ascii_key_sequence("hello\nWorld! 123\t"));
        assert!(!is_ascii_key_sequence("hello世界"));
        assert!(!is_ascii_key_sequence("中文"));
        assert!(!is_ascii_key_sequence("emoji 🚀"));
    }

    #[test]
    fn key_release_stack_tracks_pressed_and_released() {
        let mut held = Vec::new();
        apply_key_event(&mut held, 0xFFE3, true); // ctrl down
        assert_eq!(held, vec![0xFFE3]);
        apply_key_event(&mut held, 0x61, true); // a down
        assert_eq!(held, vec![0xFFE3, 0x61]);
        // a down 失败但还没进 Ok 分支时调用方会按当前键也 push，再统一 release：
        apply_key_event(&mut held, 0x61, false); // a released successfully
        assert_eq!(held, vec![0xFFE3]);
        // 模拟释放栈逆序：剩余只有 ctrl 需要抬起
        assert_eq!(held.last().copied(), Some(0xFFE3));
    }

    #[test]
    fn named_keys_and_modifiers_cover_common_x11_names() {
        assert_eq!(named_key_keysym("comma"), Some(0x2C));
        assert_eq!(named_key_keysym("Period"), Some(0x2E));
        assert_eq!(named_key_keysym("minus"), Some(0x2D));
        assert_eq!(named_key_keysym("plus"), Some(0x2B));
        assert_eq!(named_key_keysym("F20"), Some(0xFFBE + 19));
        assert_eq!(modifier_keysym("control_l"), Some(0xFFE3));
        assert_eq!(modifier_keysym("altgr"), Some(0xFE03));
        assert_eq!(modifier_keysym("cmd"), Some(0xFFEB));
    }

    #[test]
    fn token_written_with_0600_permissions() {
        let dir = std::env::temp_dir().join(format!("zc-cua-token-test-{}", std::process::id()));
        let p = dir.join("nested").join("token");
        save_token_to(&p, "tok-abc\n").unwrap();
        let read = std::fs::read_to_string(&p).unwrap();
        assert_eq!(read, "tok-abc\n");
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let dmode = std::fs::metadata(p.parent().unwrap()).unwrap().permissions().mode() & 0o777;
        assert_eq!(dmode, 0o700);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn png_frame_extractor_splits_stream_and_keeps_partial_tail() {
        let sig = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        let iend = [0u8, 0, 0, 0, b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60, 0x82];
        let mut f1 = sig.to_vec();
        f1.extend_from_slice(&[1u8; 40]);
        f1.extend_from_slice(&iend);
        let mut f2 = sig.to_vec();
        f2.extend_from_slice(&[9u8; 40]);
        f2.extend_from_slice(&iend);
        let mut buf = b"garbage".to_vec();
        buf.extend_from_slice(&f1);
        buf.extend_from_slice(&f2[..20]);
        let out1 = extract_png_frames(&mut buf);
        assert_eq!(out1.len(), 1);
        assert_eq!(out1[0], f1);
        buf.extend_from_slice(&f2[20..]);
        let out2 = extract_png_frames(&mut buf);
        assert_eq!(out2.len(), 1);
        assert_eq!(out2[0], f2);
        assert!(buf.is_empty());
    }

    #[test]
    fn hold_cancel_is_isolated_per_session_key() {
        let _guard = hold_registry().lock().unwrap();
        // 本测试直接调用底层函数前注意锁不可重入，改为验证公开 cancel_hold 在空 registry 下返回 false。
        drop(_guard);
        assert!(!cancel_hold(Some("nonexistent-session-key-xyz")));
        let f1 = register_hold("sess-A");
        let f2 = register_hold("sess-B");
        assert!(cancel_hold(Some("sess-A")));
        assert!(f1.load(Ordering::SeqCst));
        assert!(!f2.load(Ordering::SeqCst));
        assert!(!cancel_hold(Some("sess-A-nonexistent")));
        assert!(cancel_hold(None));
        assert!(f2.load(Ordering::SeqCst));
        unregister_hold("sess-A", &f1);
        unregister_hold("sess-B", &f2);
    }
}
