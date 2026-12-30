// Snapshot 三态协议（full / delta / no_change）——对齐官方 AxSnapshotCache / diffAxSnapshots。
//
// 借鉴 Skydive 省视觉上下文的核心经验：模型动作后复观察时，不需要每次都重读几百行全树。
// 客户端（node-repl-host）收到 `delta` / `no_change` 且 `changes` 完整覆盖（added=0、removed=0、
// updated_count == updated.length）时，会自动把树文本压缩为增量摘要 `formatAxChangeSummary`；
// 我们始终保留 `elements` 全表，使客户端的指纹比对与 `mapRawCaptureAppResult` 正常工作。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};

const MAX_CACHED_WINDOWS: usize = 64;
const DELTA_NODE_RATIO: f64 = 0.4;

struct CachedWindow {
    state_id: String,
    title: String,
    bounds: Vec<f64>,
    elements: Vec<Value>,
}

pub(crate) struct SnapshotCache {
    inner: Mutex<CacheInner>,
    counter: AtomicU64,
}

#[derive(Default)]
struct CacheInner {
    by_key: HashMap<String, CachedWindow>,
    order: Vec<String>, // 插入顺序，用于 LRU 淘汰最老键
}

impl Default for SnapshotCache {
    fn default() -> Self {
        Self {
            inner: Mutex::new(CacheInner {
                by_key: HashMap::new(),
                order: Vec::new(),
            }),
            counter: AtomicU64::new(0),
        }
    }
}

fn global_cache() -> &'static SnapshotCache {
    static CACHE: OnceLock<SnapshotCache> = OnceLock::new();
    CACHE.get_or_init(SnapshotCache::default)
}

fn window_cache_key(pid: i64, bounds: &[f64], title: &str) -> String {
    format!("{pid}|{}|{}", fmt_bounds(bounds), title)
}

fn fmt_bounds(b: &[f64]) -> String {
    if b.len() < 4 {
        return "unknown".to_string();
    }
    format!("{},{},{},{}", b[0], b[1], b[2], b[3])
}

fn num_arr(v: &Value) -> Vec<f64> {
    v.as_array()
        .map(|a| a.iter().filter_map(|x| x.as_f64()).collect())
        .unwrap_or_default()
}

fn str_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str()).filter(|s| !s.is_empty())
}

fn material_field_diff(old: &Value, new: &Value) -> Value {
    let mut map = serde_json::Map::new();
    let ov = old.get("value").and_then(|x| x.as_str()).unwrap_or("");
    let nv = new.get("value").and_then(|x| x.as_str()).unwrap_or("");
    if ov != nv {
        map.insert("value".into(), json!(nv));
    }
    let ol = str_field(old, "title")
        .or_else(|| str_field(old, "description"))
        .unwrap_or("");
    let nl = str_field(new, "title")
        .or_else(|| str_field(new, "description"))
        .unwrap_or("");
    if ol != nl {
        map.insert("label".into(), json!(nl));
    }
    let of = old.get("focused").and_then(|x| x.as_bool()).unwrap_or(false);
    let nf = new.get("focused").and_then(|x| x.as_bool()).unwrap_or(false);
    if of != nf {
        map.insert("focused".into(), json!(nf));
    }
    let oe = old.get("enabled").and_then(|x| x.as_bool()).unwrap_or(true);
    let ne = new.get("enabled").and_then(|x| x.as_bool()).unwrap_or(true);
    if oe != ne {
        map.insert("enabled".into(), json!(ne));
    }
    let oed = old.get("editable").and_then(|x| x.as_bool()).unwrap_or(false);
    let ned = new.get("editable").and_then(|x| x.as_bool()).unwrap_or(false);
    if oed != ned {
        map.insert("editable".into(), json!(ned));
    }
    if num_arr(old.get("bounds").unwrap_or(&Value::Null))
        != num_arr(new.get("bounds").unwrap_or(&Value::Null))
    {
        map.insert("bounds".into(), new.get("bounds").cloned().unwrap_or(json!([])));
    }
    let join_actions = |v: &Value| -> String {
        v.get("actions")
            .and_then(|a| a.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str())
                    .collect::<Vec<_>>()
                    .join(",")
            })
            .unwrap_or_default()
    };
    if join_actions(old) != join_actions(new) {
        map.insert(
            "actions".into(),
            new.get("actions").cloned().unwrap_or(json!([])),
        );
    }
    Value::Object(map)
}

fn stable_node_id(el: &Value, window_title: &str) -> String {
    let role = str_field(el, "role").unwrap_or("").to_lowercase();
    let title = str_field(el, "title").unwrap_or("").to_lowercase();
    format!("{}\u{0}{role}\u{0}{title}", window_title.to_lowercase())
}

fn group_by_stable_id(elements: &[Value], window_title: &str) -> (Vec<String>, HashMap<String, Vec<usize>>) {
    let mut order = Vec::new();
    let mut map: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, el) in elements.iter().enumerate() {
        let sid = stable_node_id(el, window_title);
        if let Some(list) = map.get_mut(&sid) {
            list.push(i);
        } else {
            order.push(sid.clone());
            map.insert(sid, vec![i]);
        }
    }
    (order, map)
}

fn focused_title(elements: &[Value]) -> Value {
    for el in elements {
        if el.get("focused").and_then(|x| x.as_bool()).unwrap_or(false) {
            if let Some(t) = str_field(el, "title") {
                return json!(t);
            }
            if let Some(v) = str_field(el, "value") {
                return json!(v);
            }
            return Value::Null;
        }
    }
    Value::Null
}

/// 与官方 diffAxSnapshots 语义对齐（输入为扁平 elements 数组）。
pub(crate) fn diff_ax_snapshots(
    old_elements: &[Value],
    old_win: &str,
    new_elements: &[Value],
    new_win: &str,
) -> Value {
    let mut added: Vec<Value> = Vec::new();
    let mut updated: Vec<Value> = Vec::new();
    let mut removed: Vec<Value> = Vec::new();

    let (new_order, new_map) = group_by_stable_id(new_elements, new_win);
    let (old_order, old_map) = group_by_stable_id(old_elements, old_win);

    for sid in &new_order {
        let new_list = &new_map[sid];
        let old_list: &[usize] = old_map.get(sid).map(|v| v.as_slice()).unwrap_or(&[]);
        if old_list.is_empty() {
            for &i in new_list {
                added.push(json!({
                    "index": i,
                    "role": new_elements[i].get("role").cloned().unwrap_or(Value::Null),
                    "title": new_elements[i].get("title").cloned().unwrap_or(Value::Null),
                }));
            }
        } else if old_list.len() == new_list.len() {
            for (k, &ni) in new_list.iter().enumerate() {
                let changes = material_field_diff(&old_elements[old_list[k]], &new_elements[ni]);
                if changes.as_object().map(|m| !m.is_empty()).unwrap_or(false) {
                    updated.push(json!({
                        "index": ni,
                        "role": new_elements[ni].get("role").cloned().unwrap_or(Value::Null),
                        "title": new_elements[ni].get("title").cloned().unwrap_or(Value::Null),
                        "changes": changes,
                    }));
                }
            }
        } else if new_list.len() > old_list.len() {
            for &ni in &new_list[old_list.len()..] {
                added.push(json!({
                    "index": ni,
                    "role": new_elements[ni].get("role").cloned().unwrap_or(Value::Null),
                    "title": new_elements[ni].get("title").cloned().unwrap_or(Value::Null),
                }));
            }
        } else {
            for &oi in &old_list[new_list.len()..] {
                removed.push(json!({
                    "role": old_elements[oi].get("role").cloned().unwrap_or(Value::Null),
                    "title": old_elements[oi].get("title").cloned().unwrap_or(Value::Null),
                }));
            }
        }
    }
    for sid in &old_order {
        if !new_map.contains_key(sid) {
            for &oi in &old_map[sid] {
                removed.push(json!({
                    "role": old_elements[oi].get("role").cloned().unwrap_or(Value::Null),
                    "title": old_elements[oi].get("title").cloned().unwrap_or(Value::Null),
                }));
            }
        }
    }

    let added_count = added.len();
    let updated_count = updated.len();
    let removed_count = removed.len();
    let old_f = focused_title(old_elements);
    let new_f = focused_title(new_elements);
    added.truncate(50);
    updated.truncate(50);
    removed.truncate(50);

    json!({
        "added": added,
        "updated": updated,
        "removed": removed,
        "added_count": added_count,
        "updated_count": updated_count,
        "removed_count": removed_count,
        "focus_changed": old_f != new_f,
        "focused_title": new_f,
    })
}

/// 与官方 decideSnapshotMode 完全一致。
pub(crate) fn decide_snapshot_mode(
    diff: Option<&Value>,
    prev_title: Option<&str>,
    new_title: &str,
    prev_bounds: Option<&[f64]>,
    new_bounds: &[f64],
    total_elements: usize,
) -> &'static str {
    let Some(diff) = diff else {
        return "full";
    };
    if prev_title != Some(new_title) {
        return "full";
    }
    if prev_bounds != Some(new_bounds) {
        return "full";
    }
    let added_c = diff.get("added_count").and_then(|v| v.as_u64()).unwrap_or(0);
    let removed_c = diff.get("removed_count").and_then(|v| v.as_u64()).unwrap_or(0);
    let updated_c = diff.get("updated_count").and_then(|v| v.as_u64()).unwrap_or(0);
    let focus_changed = diff
        .get("focus_changed")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let changed = added_c + removed_c + updated_c;
    if changed == 0 && !focus_changed {
        return "no_change";
    }
    if total_elements > 0 && (changed as f64) / (total_elements as f64) > DELTA_NODE_RATIO {
        return "full";
    }
    "delta"
}

pub(crate) struct SnapshotMeta {
    pub mode: String,
    pub state_id: String,
    pub base_state_id: Value,
    pub changes: Option<Value>,
    pub repeat_observation: bool,
}

/// 计算并更新全局缓存，返回本次 capture_app 应使用的三态元数据。
pub(crate) fn apply_snapshot(
    pid: i64,
    title: &str,
    bounds: &[f64],
    elements: &[Value],
    force_full: bool,
) -> SnapshotMeta {
    apply_to_cache(global_cache(), pid, title, bounds, elements, force_full)
}

fn apply_to_cache(
    cache: &SnapshotCache,
    pid: i64,
    title: &str,
    bounds: &[f64],
    elements: &[Value],
    force_full: bool,
) -> SnapshotMeta {
    let key = window_cache_key(pid, bounds, title);
    let state_id = format!("s-{}", cache.counter.fetch_add(1, Ordering::SeqCst) + 1);
    let mut inner = cache.inner.lock().unwrap_or_else(|e| e.into_inner());
    let prev = inner.by_key.get(&key);

    let diff_owned: Option<Value> = if !force_full {
        prev.map(|p| diff_ax_snapshots(&p.elements, &p.title, elements, title))
    } else {
        None
    };
    let diff_ref = diff_owned.as_ref();
    let mode = if force_full {
        "full"
    } else {
        decide_snapshot_mode(
            diff_ref,
            prev.map(|p| p.title.as_str()),
            title,
            prev.map(|p| p.bounds.as_slice()),
            bounds,
            elements.len(),
        )
    };

    let meta = match mode {
        "delta" => SnapshotMeta {
            mode: "delta".into(),
            state_id: state_id.clone(),
            base_state_id: prev.map(|p| json!(p.state_id)).unwrap_or(Value::Null),
            changes: diff_ref.cloned(),
            repeat_observation: false,
        },
        "no_change" => SnapshotMeta {
            mode: "no_change".into(),
            state_id: state_id.clone(),
            base_state_id: prev.map(|p| json!(p.state_id)).unwrap_or(Value::Null),
            changes: None,
            repeat_observation: true,
        },
        _ => SnapshotMeta {
            mode: "full".into(),
            state_id: state_id.clone(),
            base_state_id: Value::Null,
            changes: None,
            repeat_observation: false,
        },
    };

    // 更新缓存
    if !inner.by_key.contains_key(&key) {
        inner.order.push(key.clone());
    }
    inner.by_key.insert(
        key,
        CachedWindow {
            state_id,
            title: title.to_string(),
            bounds: bounds.to_vec(),
            elements: elements.to_vec(),
        },
    );
    while inner.order.len() > MAX_CACHED_WINDOWS {
        let oldest = inner.order.remove(0);
        inner.by_key.remove(&oldest);
    }

    meta
}

#[cfg(test)]
mod tests {
    use super::*;

    fn el(role: &str, title: &str, value: &str, x: f64) -> Value {
        json!({
            "role": role, "title": title, "value": value,
            "bounds": [x, 10, 100, 20], "enabled": true, "editable": true,
            "focused": false, "actions": ["Press"]
        })
    }

    #[test]
    fn first_capture_is_full_then_unchanged_is_no_change() {
        let cache = SnapshotCache::default();
        let els = vec![el("text", "body", "hello", 10.0), el("button", "Ok", "", 10.0)];
        let s1 = apply_to_cache(&cache, 10, "Doc", &[10.0, 20.0, 400.0, 300.0], &els, false);
        assert_eq!(s1.mode, "full");
        assert_eq!(s1.base_state_id, Value::Null);
        assert!(!s1.state_id.is_empty());

        let s2 = apply_to_cache(&cache, 10, "Doc", &[10.0, 20.0, 400.0, 300.0], &els, false);
        assert_eq!(s2.mode, "no_change");
        assert_eq!(s2.base_state_id, json!(s1.state_id));
        assert!(s2.repeat_observation);
    }

    #[test]
    fn value_edit_produces_compact_delta_with_aligned_indices() {
        let cache = SnapshotCache::default();
        let b = [10.0, 20.0, 400.0, 300.0];
        // 用 10 个元素改 1 个（10% <= 40% 阈值）以触发 delta
        let els1: Vec<Value> = (0..10).map(|i| el("text", &format!("row{i}"), if i == 0 { "hello" } else { "x" }, i as f64 * 30.0)).collect();
        let _ = apply_to_cache(&cache, 11, "Doc", &b, &els1, false);
        let els2: Vec<Value> = (0..10).map(|i| el("text", &format!("row{i}"), if i == 0 { "hello world" } else { "x" }, i as f64 * 30.0)).collect();
        let s2 = apply_to_cache(&cache, 11, "Doc", &b, &els2, false);
        assert_eq!(s2.mode, "delta");
        let ch = s2.changes.unwrap();
        assert_eq!(ch["added_count"], 0);
        assert_eq!(ch["removed_count"], 0);
        assert_eq!(ch["updated_count"], 1);
        assert_eq!(ch["updated"].as_array().unwrap().len(), 1);
        assert_eq!(ch["updated"][0]["index"], 0);
        assert_eq!(ch["updated"][0]["changes"]["value"], "hello world");
    }

    #[test]
    fn structural_title_or_large_ratio_change_falls_back_to_full() {
        let cache = SnapshotCache::default();
        let b = [0.0, 0.0, 400.0, 300.0];
        let els1 = vec![el("button", "A", "", 0.0), el("button", "B", "", 60.0)];
        let _ = apply_to_cache(&cache, 12, "Win", &b, &els1, false);
        // 窗口标题变化 -> full
        let s_title = apply_to_cache(&cache, 12, "Win*", &b, &els1, false);
        assert_eq!(s_title.mode, "full");
        // 元素个数变化：decideSnapshotMode 可返回 delta（变化占比 1/3 <= 0.4），
        // 但 changes 里 added_count=1，客户端 axIndexAlignmentProven 会据此拒绝摘要并回退全树！
        let els_more = vec![el("button", "A", "", 0.0), el("button", "B", "", 60.0), el("button", "C", "", 120.0)];
        let sm = apply_to_cache(&cache, 12, "Win*", &b, &els_more, false);
        if sm.mode == "delta" {
            let ch = sm.changes.unwrap();
            assert_eq!(ch["added_count"], 1);
            assert_eq!(ch["added"][0]["title"], "C");
        } else {
            assert_eq!(sm.mode, "full");
        }
        // force_full 强制 full
        assert_eq!(apply_to_cache(&cache, 12, "Win*", &b, &els1, true).mode, "full");
        // 窗口 bounds 变化 -> full
        assert_eq!(
            apply_to_cache(&cache, 12, "Win*", &[5.0, 0.0, 400.0, 300.0], &els1, false).mode,
            "full"
        );
    }

    #[test]
    fn truncated_list_still_reports_untruncated_updated_count() {
        // 构造 total=200，其中 55 个元素变化（55/200 = 27.5% < 40% -> delta）
        let cache = SnapshotCache::default();
        let b = [0.0, 0.0, 800.0, 600.0];
        let els1: Vec<Value> = (0..200)
            .map(|i| el("text", &format!("row{i}"), "a", i as f64))
            .collect();
        let _ = apply_to_cache(&cache, 14, "Big2", &b, &els1, false);
        let els2: Vec<Value> = (0..200)
            .map(|i| el("text", &format!("row{i}"), if i < 55 { "b" } else { "a" }, i as f64))
            .collect();
        let s2 = apply_to_cache(&cache, 14, "Big2", &b, &els2, false);
        assert_eq!(s2.mode, "delta");
        let ch = s2.changes.unwrap();
        assert_eq!(ch["updated_count"], 55);
        assert_eq!(ch["updated"].as_array().unwrap().len(), 50);
        // 客户端 changeSummaryIsComplete 检查 55 == 50 -> false，自动回退全树，绝不漏报变化
    }

    #[test]
    fn over_40_percent_updates_returns_full() {
        let cache = SnapshotCache::default();
        let b = [0.0, 0.0, 800.0, 600.0];
        let els1: Vec<Value> = (0..10).map(|i| el("text", &format!("r{i}"), "a", i as f64)).collect();
        let _ = apply_to_cache(&cache, 15, "R", &b, &els1, false);
        let els2: Vec<Value> = (0..10).map(|i| el("text", &format!("r{i}"), if i < 5 { "b" } else { "a" }, i as f64)).collect();
        assert_eq!(apply_to_cache(&cache, 15, "R", &b, &els2, false).mode, "full");
    }
}
