#!/usr/bin/env node
/**
 * scripts/cua/pi-package/extensions/cua.ts 离线契约测试：
 * - 7 个工具均按 `exposure: "codemode"`、`namespace: cua`、`executionMode: "sequential"`、`outputSchema` 注册
 * - 编排指引不重复刷屏（最多挂在 2 个入口工具上，而非全部 7 个）
 * - `session_start` 自动激活内置 codemode 工具，且尊重 CUA_PI_NO_AUTO_ACTIVATE_CODEMODE=1
 * - 退出快捷键安全门在扩展加载完成即可用（无需先初始化官方 runtime），返回带 structuredContent 的 ok:false 而不抛异常
 * - handler 底层 socket 失败返回 structuredContent 而非抛出，session_shutdown 干净完成
 *
 * 全程不触碰真实 helper socket 与桌面：测试里故意把 ZCODE_NODE_REPL_SERVER_JS 指向不存在的路径，
 * 若任何被测分支意外调用了 getRuntime() 会立即抛错暴露。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const srcTs = path.join(repoRoot, "scripts/cua/pi-package/extensions/cua.ts");
const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "scripts/cua/pi-package/package.json"), "utf8"));

// 1. package.json pi-package 元数据与 skill 文件存在性
assert.deepEqual(pkgJson.pi.extensions, ["./extensions/cua.ts"]);
assert(pkgJson.pi.skills?.includes("./skills"));
assert(fs.existsSync(path.join(repoRoot, "scripts/cua/pi-package/skills/cua/SKILL.md")));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cua-pi-pkg-test-"));
const stubPath = path.join(tmpDir, "typebox-stub.mjs");
fs.writeFileSync(stubPath, `
export const Type = {
  Object: (props, opts) => ({ type: "object", properties: props, ...(opts || {}) }),
  String: (opts) => ({ type: "string", ...(opts || {}) }),
  Boolean: (opts) => ({ type: "boolean", ...(opts || {}) }),
  Number: (opts) => ({ type: "number", ...(opts || {}) }),
  Array: (items, opts) => ({ type: "array", items, ...(opts || {}) }),
  Union: (items, opts) => ({ anyOf: items, ...(opts || {}) }),
  Literal: (v) => ({ const: v }),
  Null: () => ({ type: "null" }),
  Optional: (s) => ({ ...s, optional: true }),
  Any: () => ({ anyOf: [] }),
};
export default { Type };
`);

const tsText = fs.readFileSync(srcTs, "utf8").replace('from "typebox"', `from ${JSON.stringify(pathToFileURL(stubPath).href)}`);
const localTs = path.join(tmpDir, "cua.ts");
fs.writeFileSync(localTs, tsText);

const prevServerJs = process.env.ZCODE_NODE_REPL_SERVER_JS;
const prevSocket = process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET;
process.env.ZCODE_NODE_REPL_SERVER_JS = path.join(tmpDir, "nonexistent-node-repl-server.js");
process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET = path.join(tmpDir, "nonexistent-cua.sock");
delete process.env.CUA_PI_NO_AUTO_ACTIVATE_CODEMODE;

function makePiMock() {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  let active = ["bash", "read"]; // 初始不含 codemode
  return {
    tools, commands, handlers,
    get active() { return active; },
    pi: {
      registerTool(d) { tools.set(d.name, d); },
      registerCommand(n, d) { commands.set(n, d); },
      on(ev, h) { handlers.set(ev, h); },
      getActiveTools() { return [...active]; },
      setActiveTools(list) { active = [...list]; },
    },
  };
}

try {
  const mod = await import(pathToFileURL(localTs).href + `?t=${Date.now()}`);

  // 场景 A：自动激活 codemode
  const m1 = makePiMock();
  await mod.default(m1.pi);
  assert.equal(m1.tools.size, 7, "expected exactly 7 CUA tools");
  const names = [...m1.tools.keys()].sort();
  assert.deepEqual(names, ["cua__act_batch", "cua__get_app_state", "cua__ink", "cua__left_click", "cua__list_apps", "cua__press_key", "cua__type_text"]);

  for (const d of m1.tools.values()) {
    assert.equal(d.exposure, "codemode", `${d.name} exposure`);
    assert.equal(d.namespace?.name, "cua", `${d.name} namespace`);
    assert.equal(d.executionMode, "sequential", `${d.name} sequential`);
    assert(d.outputSchema && typeof d.outputSchema === "object", `${d.name} outputSchema`);
  }

  const withGuidelines = [...m1.tools.values()].filter((d) => (d.promptGuidelines || []).length > 0);
  assert(withGuidelines.length >= 1 && withGuidelines.length <= 2, `guideline duplication too broad: ${withGuidelines.length}`);

  assert(m1.handlers.has("session_start") && m1.handlers.has("session_shutdown"));
  m1.handlers.get("session_start")();
  assert(m1.active.includes("codemode"), "session_start must activate codemode");
  assert(m1.commands.has("cua-status"));

  // 退出快捷键安全门：返回 ok:false structuredContent，且不会触发官方 runtime 加载
  {
    const t0 = Date.now();
    const r = await m1.tools.get("cua__press_key").execute("t1", { text: "ctrl+q" }, undefined, undefined, { cwd: tmpDir });
    assert(Date.now() - t0 < 2000);
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.ok, false);
    assert.equal(r.structuredContent.actionSent, false);
    assert(r.structuredContent.message.includes("quit_hotkey_guard"));
  }

  // act_batch 在 socket 不存在时返回 structuredContent 而不抛异常。
  const badBatch = await m1.tools.get("cua__act_batch").execute("t2", { steps: [{ op: "wait", ms: 1 }] });
  assert.equal(badBatch.isError, true);
  assert.equal(badBatch.structuredContent.ok, false);

  await m1.handlers.get("session_shutdown")();

  // 场景 B：CUA_PI_NO_AUTO_ACTIVATE_CODEMODE=1 时不自动激活
  process.env.CUA_PI_NO_AUTO_ACTIVATE_CODEMODE = "1";
  const m2 = makePiMock();
  await mod.default(m2.pi);
  m2.handlers.get("session_start")();
  assert(!m2.active.includes("codemode"));

  console.log("PASS: CUA pi-package offline contract (schemas, codemode auto-activation toggle, preflight non-throw, error isolation, shutdown)");
} finally {
  if (prevServerJs === undefined) delete process.env.ZCODE_NODE_REPL_SERVER_JS; else process.env.ZCODE_NODE_REPL_SERVER_JS = prevServerJs;
  if (prevSocket === undefined) delete process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET; else process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET = prevSocket;
  delete process.env.CUA_PI_NO_AUTO_ACTIVATE_CODEMODE;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
