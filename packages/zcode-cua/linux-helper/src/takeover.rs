// 用户物理输入抢占（Takeover）与到达时间票据（Permit）——借鉴 Skydive 的「人优先于 agent」原则。
//
// 核心事实（已在本机实测验证）：KWin 的 portal `Notify*` 键鼠注入不经过内核 evdev 输入设备，
// 因此通过 `/dev/input/event*` 只读捕获到的键鼠事件 100% 来自外部用户（物理键盘鼠标或
// RustDesk `libvirtualhid` 远程键鼠），不会因 agent 自己的点击而自触发。
//
// 安全边界：
// - 只用 O_RDONLY | O_NONBLOCK 打开设备，绝不调用 EVIOCGRAB 独占（绝不阻塞用户输入）。
// - Permit 在请求到达时捕获 epoch 与单调时间；portal worker 真正注入前检查：
//   (1) epoch 未变化（期间无用户输入）；
//   (2) 距离最近一次用户输入已过去 TAKEOVER_GRACE_MS 静默宽限期（用户正在连续打字/移动鼠标时不抢）。
//   任一不满足都返回错误且不发出任何键鼠事件（fail-closed）。

use std::fs::{self, File, OpenOptions};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::io::AsRawFd;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

const O_NONBLOCK: i32 = 0x800;

const EV_KEY: u16 = 0x01;
const EV_REL: u16 = 0x02;
const EV_ABS: u16 = 0x03;

static EPOCH: AtomicU64 = AtomicU64::new(1);
static LAST_INPUT_MONO_MS: AtomicU64 = AtomicU64::new(0);
static LAST_EPOCH_BUMP_MONO_MS: AtomicU64 = AtomicU64::new(0);
static MONITOR_STARTED: AtomicBool = AtomicBool::new(false);

static MONOTONIC_START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();

pub(crate) fn mono_now_ms() -> u64 {
    MONOTONIC_START
        .get_or_init(Instant::now)
        .elapsed()
        .as_millis() as u64
}

fn takeover_enabled() -> bool {
    std::env::var("ZCODE_CUA_DISABLE_INPUT_TAKEOVER")
        .map(|v| v != "1" && v.to_lowercase() != "true")
        .unwrap_or(true)
}

pub(crate) fn max_queue_age_ms() -> u64 {
    std::env::var("ZCODE_CUA_MAX_QUEUE_AGE_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(10_000)
}

pub(crate) fn grace_ms() -> u64 {
    std::env::var("ZCODE_CUA_TAKEOVER_GRACE_MS")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map(|v| v.min(5000))
        .unwrap_or(350)
}

/// 纯逻辑 Permit 判定（抽出便于单元测试覆盖所有边界）。
pub(crate) fn permit_allowed(
    permit_epoch: u64,
    current_epoch: u64,
    now_mono_ms: u64,
    last_input_mono_ms: u64,
    grace_ms: u64,
    max_age_ms: u64,
    received_mono_ms: u64,
) -> Result<(), String> {
    if permit_epoch != current_epoch {
        return Err("epoch_changed_by_local_input".into());
    }
    if max_age_ms > 0 && now_mono_ms.saturating_sub(received_mono_ms) > max_age_ms {
        return Err("command_expired_in_queue".into());
    }
    if last_input_mono_ms > 0 && now_mono_ms < last_input_mono_ms.saturating_add(grace_ms) {
        return Err("user_input_active_within_grace".into());
    }
    Ok(())
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Permit {
    pub epoch: u64,
    pub received_mono_ms: u64,
}

impl Permit {
    pub fn new() -> Self {
        Self {
            epoch: EPOCH.load(Ordering::SeqCst),
            received_mono_ms: mono_now_ms(),
        }
    }

    pub fn check(&self) -> Result<(), String> {
        if !takeover_enabled() {
            return Ok(());
        }
        permit_allowed(
            self.epoch,
            EPOCH.load(Ordering::SeqCst),
            mono_now_ms(),
            LAST_INPUT_MONO_MS.load(Ordering::SeqCst),
            grace_ms(),
            max_queue_age_ms(),
            self.received_mono_ms,
        )
    }
}

/// 外部物理/远程键鼠事件到达：更新最近输入时刻，并按去抖间隔递增 epoch。
fn note_physical_input() {
    let now = mono_now_ms();
    LAST_INPUT_MONO_MS.store(now, Ordering::SeqCst);
    let last_bump = LAST_EPOCH_BUMP_MONO_MS.load(Ordering::SeqCst);
    if now.saturating_sub(last_bump) > 25 {
        LAST_EPOCH_BUMP_MONO_MS.store(now, Ordering::SeqCst);
        EPOCH.fetch_add(1, Ordering::SeqCst);
    }
    // 打断一切正在进行的 hold_key 长按，立刻松开按键。
    crate::portal::cancel_hold(None);
}

/// 主动打断（例如 cancel_input_holds 被调用）：递增 epoch 作废在途旧命令，但不额外引入宽限延迟。
pub(crate) fn bump_epoch_manual() {
    EPOCH.fetch_add(1, Ordering::SeqCst);
}

/// 判定一个 evdev 原始事件是否属于用户的键鼠动作（纯函数）。
pub(crate) fn is_user_input_event(ev_type: u16, code: u16, _value: i32) -> bool {
    match ev_type {
        EV_KEY => code < 0x120, // KEY_* (1..0x1ff 低位) 与 BTN_* (0x110 起，鼠标按键在 0x110..0x117 内)
        EV_REL => matches!(code, 0 | 1 | 6 | 8), // REL_X, REL_Y, REL_HWHEEL, REL_WHEEL
        EV_ABS => matches!(code, 0 | 1),         // ABS_X, ABS_Y（触屏/绝对指针移动）
        _ => false,
    }
}

fn should_ignore_device(name: &str) -> bool {
    ["Power Button", "Speaker", "Audio Generic", "HDMI"]
        .iter()
        .any(|kw| name.contains(kw))
}

// evdev ioctl 请求号构造：Linux _IOC(dir=2 (READ), type='E', nr, size)
fn ioc_read(nr: u8, size: usize) -> u64 {
    (2u64 << 30) | ((b'E' as u64) << 8) | (nr as u64) | ((size as u64) << 16)
}

extern "C" {
    fn ioctl(fd: i32, request: u64, ...) -> i32;
    fn poll(fds: *mut PollFdRaw, nfds: u64, timeout: i32) -> i32;
}

#[repr(C)]
struct PollFdRaw {
    fd: i32,
    events: i16,
    revents: i16,
}

fn read_device_name(fd: i32) -> String {
    let mut buf = [0u8; 256];
    let r = unsafe { ioctl(fd, ioc_read(0x06, buf.len()), buf.as_mut_ptr()) };
    if r <= 0 {
        return String::new();
    }
    let n = (r as usize).min(buf.len());
    let bytes = &buf[..n];
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    String::from_utf8_lossy(&bytes[..end]).to_string()
}

fn has_key_or_rel_cap(fd: i32) -> bool {
    let mut bits = [0u8; 16]; // 128 bits 足够覆盖 EV_MAX (0x1f)
    let r = unsafe { ioctl(fd, ioc_read(0x20, bits.len()), bits.as_mut_ptr()) };
    if r <= 0 {
        return false;
    }
    // bit 1 = EV_KEY, bit 2 = EV_REL
    (bits[0] & 0b110) != 0
}

fn open_input_devices() -> Vec<File> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir("/dev/input") else {
        return out;
    };
    let mut paths: Vec<_> = rd
        .filter_map(|e| e.ok().map(|x| x.path()))
        .filter(|p| p.file_name().map(|n| n.to_string_lossy().starts_with("event")).unwrap_or(false))
        .collect();
    paths.sort();
    for p in paths {
        let Ok(f) = OpenOptions::new()
            .read(true)
            .custom_flags(O_NONBLOCK)
            .open(&p)
        else {
            continue;
        };
        let fd = f.as_raw_fd();
        let name = read_device_name(fd);
        if should_ignore_device(&name) || !has_key_or_rel_cap(fd) {
            continue;
        }
        out.push(f);
    }
    out
}

fn drain_fd_events(f: &File) -> (bool, u64) {
    let mut buf = [0u8; 24 * 64];
    let mut found_input = false;
    let mut count = 0u64;
    loop {
        // std File::read 通过 &File（内部 fd 非阻塞）
        use std::io::Read;
        let mut fref: &File = f;
        match fref.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let whole = (n / 24) * 24;
                for off in (0..whole).step_by(24) {
                    // struct input_event (64-bit): timeval(16B) + type(2B) + code(2B) + value(4B) = 24B
                    let ev_type = u16::from_ne_bytes([buf[off + 16], buf[off + 17]]);
                    let code = u16::from_ne_bytes([buf[off + 18], buf[off + 19]]);
                    let value = i32::from_ne_bytes([
                        buf[off + 20],
                        buf[off + 21],
                        buf[off + 22],
                        buf[off + 23],
                    ]);
                    count += 1;
                    if is_user_input_event(ev_type, code, value) {
                        found_input = true;
                    }
                }
                if n < buf.len() {
                    break;
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    (found_input, count)
}

pub(crate) fn start_evdev_monitor() {
    if !takeover_enabled() || MONITOR_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::Builder::new()
        .name("cua-evdev-takeover".into())
        .spawn(|| {
            let mut files: Vec<File> = Vec::new();
            let mut last_scan = Instant::now() - Duration::from_secs(60);
            loop {
                if last_scan.elapsed() >= Duration::from_secs(30) {
                    files = open_input_devices();
                    last_scan = Instant::now();
                    // 初次扫描时也排空一次积压的旧事件，避免启动时把历史缓存事件当新输入。
                    for f in &files {
                        let _ = drain_fd_events(f);
                    }
                }
                let mut pfds: Vec<PollFdRaw> = files
                    .iter()
                    .map(|f| PollFdRaw {
                        fd: f.as_raw_fd(),
                        events: 1, // POLLIN
                        revents: 0,
                    })
                    .collect();
                if pfds.is_empty() {
                    std::thread::sleep(Duration::from_millis(500));
                    continue;
                }
                let r = unsafe { poll(pfds.as_mut_ptr(), pfds.len() as u64, 500) };
                if r <= 0 {
                    continue;
                }
                let mut any_user = false;
                for (i, pfd) in pfds.iter().enumerate() {
                    if pfd.revents & 1 != 0 {
                        if let Some(f) = files.get(i) {
                            let (u, _) = drain_fd_events(f);
                            if u {
                                any_user = true;
                            }
                        }
                    }
                }
                if any_user {
                    note_physical_input();
                }
            }
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permit_rejects_epoch_change_and_active_grace_window() {
        // 同 epoch 且已过宽限期 -> 允许
        assert!(permit_allowed(5, 5, 2000, 1000, 350, 10_000, 1990).is_ok());
        // epoch 变化（请求在途期间用户敲了键盘） -> 拒绝
        assert!(permit_allowed(5, 6, 2000, 1000, 350, 10_000, 1990).is_err());
        // epoch 未变但用户刚输入完还在 350ms 宽限期内 -> 拒绝
        assert!(permit_allowed(5, 5, 1200, 1000, 350, 10_000, 1100).is_err());
        // 恰好越过宽限期边界 -> 允许
        assert!(permit_allowed(5, 5, 1350, 1000, 350, 10_000, 1200).is_ok());
        // 从未有输入记录 -> 允许
        assert!(permit_allowed(5, 5, 10, 0, 350, 10_000, 9).is_ok()
            && permit_allowed(5, 5, 15_000, 0, 350, 10_000, 100).is_err());
    }

    #[test]
    fn user_input_event_classifier_distinguishes_input_from_sync() {
        assert!(is_user_input_event(EV_KEY, 30, 1)); // 'A' key down
        assert!(is_user_input_event(EV_KEY, 0x110, 1)); // BTN_LEFT
        assert!(is_user_input_event(EV_REL, 0, 5)); // REL_X
        assert!(is_user_input_event(EV_REL, 8, -3)); // REL_WHEEL
        assert!(is_user_input_event(EV_ABS, 0, 120)); // ABS_X
        assert!(!is_user_input_event(0, 0, 0)); // EV_SYN 同步帧不是用户输入
        assert!(!is_user_input_event(EV_ABS, 24, 1)); // ABS_PRESSURE 不算
    }

    #[test]
    fn power_and_audio_devices_ignored() {
        assert!(should_ignore_device("Power Button"));
        assert!(should_ignore_device("HD-Audio Generic Rear Mic"));
        assert!(!should_ignore_device("libvirtualhid Keyboard"));
        assert!(!should_ignore_device("libvirtualhid Mouse"));
    }
}
