#!/usr/bin/env node
/**
 * pi-cua 桥接脚本（scripts/cua/pi-cua.mjs）纯函数单测：
 * - 默认 return_state=compact 注入规则（带 app_ref 且未显式指定时）
 * - allow_quit 剥离与退出快捷键安全门
 * - 带换行文本输入警告
 */
import assert from "node:assert/strict";
import { isQuitChord, preflightStep } from "../cua/pi-cua.mjs";

let passed = 0;
function t(name, fn) {
  fn();
  passed++;
  console.log(`PASS ${passed}: ${name}`);
}

t("quit hotkeys refused by default without sending anything", () => {
  for (const chord of ["ctrl+q", "Ctrl+Q", "ctrl+shift+q", "alt+F4", "meta+q"]) {
    assert.equal(isQuitChord(chord), true);
    const r = preflightStep("key", { text: chord, app_ref: { pid: 123 } });
    assert(r.refused && r.refused.isError === true, `${chord} must be refused`);
  }
});

t("allow_quit=true overrides guard and is stripped from strict schema args", () => {
  const r = preflightStep("key", { text: "ctrl+q", app_ref: { pid: 123 }, allow_quit: true });
  assert(!r.refused);
  assert.equal(r.args.allow_quit, undefined);
  assert.equal(r.args.return_state, "compact");
  assert.equal(r.args.text, "ctrl+q");
});

t("non-quit key gets default compact return_state when app_ref present", () => {
  const r = preflightStep("key", { text: "return", app_ref: { pid: 99 } });
  assert.equal(r.args.return_state, "compact");
  assert.equal(r.args.text, "return");
});

t("explicit return_state is preserved and absent app_ref leaves default none", () => {
  const a = preflightStep("left_click", { target: { type: "element", index: 2 }, app_ref: { pid: 99 }, return_state: "none" });
  assert.equal(a.args.return_state, "none");
  const b = preflightStep("left_click", { target: { type: "element", index: 2 } });
  assert.equal(b.args.return_state, undefined);
});

t("newline in type text produces safety warning without mutating text", () => {
  const r = preflightStep("type", { text: "hello\n", app_ref: { pid: 5 } });
  assert(typeof r.warn === "string" && r.warn.includes("换行"));
  assert.equal(r.args.text, "hello\n");
});

console.log(`ALL ${passed} PI-CUA BRIDGE PREFLIGHT CHECKS PASSED`);
