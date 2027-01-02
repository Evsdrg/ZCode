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

import { createRequire } from "node:module";
import net from "node:net";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cua-pi-pkg-test-"));
fs.copyFileSync(path.join(repoRoot, "scripts/cua/pi-package/extensions/image-grid.mjs"), path.join(tmpDir, "image-grid.mjs"));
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

  // 场景 C：网格纯函数与 screen_coordinate / overlay_grid 契约（使用假官方 runtime 记录入参）
  {
    const req = createRequire("/opt/ZCode/resources/glm/packages/node-repl-host/package.json");
    const sharp = req("sharp");
    const rawPng = await sharp({ create: { width: 400, height: 300, channels: 4, background: { r: 30, g: 80, b: 150, alpha: 1 } } }).png().toBuffer();
    const gridMod = await import(pathToFileURL(path.join(repoRoot, "scripts/cua/pi-package/extensions/image-grid.mjs")).href);

    // 1. 网格叠加后尺寸严格不变
    const g = await gridMod.drawGridOnImage({ type: "image", data: rawPng.toString("base64"), mimeType: "image/png" });
    assert.equal(g.gridApplied, true, "sharp should apply grid");
    assert.equal(g.width, 400);
    assert.equal(g.height, 300);
    const gMeta = await sharp(Buffer.from(g.image.data, "base64")).metadata();
    assert.equal(gMeta.width, 400);
    assert.equal(gMeta.height, 300);
    const sConverted = gridMod.screenToImagePoint(500, 500, [100, 200, 800, 600], 400, 300);
    assert(sConverted && sConverted.x >= 198 && sConverted.x <= 201 && sConverted.y >= 148 && sConverted.y <= 151);
    // 窗口外坐标 fail-closed 返回 null（不得静默 clamp 到边缘）
    assert.equal(gridMod.screenToImagePoint(10, 10, [100, 200, 800, 600], 400, 300), null);
    assert.equal(gridMod.screenToImagePoint(0, 0, [364, 246, 1248, 648], 1248, 648), null);
    assert(gridMod.screenToImagePoint(100, 200, [100, 200, 800, 600], 400, 300) !== null);

    // 2. 假官方 runtime：记录 get_app_state / left_click 实际入参
    const fakeServerPath = path.join(tmpDir, "fake-server.mjs");
    const fakePngB64 = JSON.stringify(rawPng.toString("base64"));
    fs.writeFileSync(fakeServerPath, `
      export function captureComputerUseRuntimeFromEnvironment() {
        globalThis.__fakeCuaCalls = [];
        return {
          async execute({ toolName, arguments: args }) {
            globalThis.__fakeCuaCalls.push({ toolName, args: JSON.parse(JSON.stringify(args)) });
            if (toolName === "list_apps") {
              return {
                content: [{ type: "text", text: JSON.stringify([{ pid: 4242, name: "FakeTrayApp" }, { pid: 4343, name: "UnknownVisApp" }]) }]
              };
            }
            if (toolName === "get_app_state") {
              return {
                content: [
                  { type: "text", text: "app: pid=4242 window" },
                  { type: "image", data: ${fakePngB64}, mimeType: "image/png" }
                ],
                structuredContent: {
                  snapshot_mode: "full", state_id: "fake-s1",
                  app: { pid: 4242, name: "FakeVM" },
                  window: { title: "Fake VM Window", bounds: [100, 200, 800, 600] },
                  elements: [{ index: 0, role: "frame", title: "Fake VM Window", bounds: [100, 200, 800, 600], enabled: true, editable: false, pressable: false, focused: true }]
                }
              };
            }
            return {
              content: [{ type: "text", text: JSON.stringify({ action_sent: true, dispatch_status: "accepted", strategy_used: "event" }) }]
            };
          },
          async dispose() {}
        };
      }
    `);
    const prevSrv = process.env.ZCODE_NODE_REPL_SERVER_JS;
    process.env.ZCODE_NODE_REPL_SERVER_JS = fakeServerPath;
    // 假 helper socket：list_applications 返回 pid=4242 has_visible_window=false
    const fakeHelperSock = path.join(tmpDir, "fake-helper.sock");
    const fakeSockServer = net.createServer((sock) => {
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.id === 0) {
            sock.write(JSON.stringify({ id: 0, ok: true, result: {} }) + "\n");
          } else if (msg.id === 1) {
            sock.end(JSON.stringify({ id: 1, ok: true, result: [
              { pid: 4242, name: "FakeTrayApp", has_visible_window: false, window_title: null, active: false }
            ] }) + "\n");
          }
        }
      });
    });
    await new Promise((resolve) => fakeSockServer.listen(fakeHelperSock, resolve));

    const prevBridgeSockEnv = process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET;
    process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET = fakeHelperSock;
    try {
      const mod2 = await import(pathToFileURL(localTs).href + `?t=${Date.now()}-c`);
      const m3 = makePiMock();
      await mod2.default(m3.pi);

      // 3a. 无缓存帧时 screen_coordinate 不调用官方 runtime，直接返回 ok:false
      const beforeCalls = (globalThis.__fakeCuaCalls || []).length;
      const noCache = await m3.tools.get("cua__left_click").execute("c0", { app_ref: { pid: 4242 }, target: { type: "screen_coordinate", x: 500, y: 500 } }, undefined, undefined, { cwd: tmpDir });
      assert.equal(noCache.structuredContent.ok, false);
      assert.equal((globalThis.__fakeCuaCalls || []).length, beforeCalls, "screen_coordinate without frame must not dispatch click");

      // 3b. overlay_grid:true 不透传给官方 get_app_state，且返回窗口矩形与图片尺寸
      const st = await m3.tools.get("cua__get_app_state").execute("c1", { app_ref: { pid: 4242 }, overlay_grid: true }, undefined, undefined, { cwd: tmpDir });
      const stCall = globalThis.__fakeCuaCalls.find((c) => c.toolName === "get_app_state");
      assert(stCall && !("overlay_grid" in stCall.args), `overlay_grid must not leak to official args: ${JSON.stringify(stCall)}`);
      assert.deepEqual(st.structuredContent.windowBounds, [100, 200, 800, 600]);
      assert.equal(st.structuredContent.imageWidth, 400);
      assert.equal(st.structuredContent.imageHeight, 300);
      assert.equal(st.structuredContent.image.mimeType, "image/png");
      assert(st.structuredContent.treeText.includes("[overlay_grid]"));

      // 3c. screen_coordinate 换算为 coordinate 并默认 strategy='event'
      const clickR = await m3.tools.get("cua__left_click").execute("c2", { app_ref: { pid: 4242 }, target: { type: "screen_coordinate", x: 500, y: 500 } }, undefined, undefined, { cwd: tmpDir });
      assert.equal(clickR.structuredContent.ok, true);
      const lcCall = [...globalThis.__fakeCuaCalls].reverse().find((c) => c.toolName === "left_click");
      assert.equal(lcCall.args.target.type, "coordinate");
      assert.deepEqual(lcCall.args.target, { type: "coordinate", x: sConverted.x, y: sConverted.y });
      assert.equal(lcCall.args.strategy, "event");

      // 3d. 越界 screen_coordinate（窗口外 (10,10)，bounds=[100,200,800,600]）拒绝且不派发官方 left_click
      const lcCountBefore = globalThis.__fakeCuaCalls.filter((c) => c.toolName === "left_click").length;
      const outBoundsClick = await m3.tools.get("cua__left_click").execute("c3", { app_ref: { pid: 4242 }, target: { type: "screen_coordinate", x: 10, y: 10 } }, undefined, undefined, { cwd: tmpDir });
      assert.equal(outBoundsClick.structuredContent.ok, false);
      assert.equal(outBoundsClick.structuredContent.actionSent, false);
      assert(outBoundsClick.structuredContent.message.includes("拒绝点击"), `expected clear rejection message: ${outBoundsClick.structuredContent.message}`);
      const lcCountAfter = globalThis.__fakeCuaCalls.filter((c) => c.toolName === "left_click").length;
      assert.equal(lcCountAfter, lcCountBefore, "out-of-bounds screen_coordinate must not dispatch official left_click");

      // 3e. list_apps 合并 helper 直连的 hasVisibleWindow / windowTitle 字段（未知 pid 降级默认 true）
      const la = await m3.tools.get("cua__list_apps").execute("l1", {}, undefined, undefined, { cwd: tmpDir });
      const trayApp = la.structuredContent.apps.find((a) => a.pid === 4242);
      const unkApp = la.structuredContent.apps.find((a) => a.pid === 4343);
      assert(trayApp && trayApp.hasVisibleWindow === false, `tray app should have hasVisibleWindow=false: ${JSON.stringify(la.structuredContent)}`);
      assert(unkApp && unkApp.hasVisibleWindow === true, `unknown app should fallback hasVisibleWindow=true: ${JSON.stringify(unkApp)}`);

      await m3.handlers.get("session_shutdown")();
    } finally {
      fakeSockServer.close();
      if (prevBridgeSockEnv === undefined) delete process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET; else process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET = prevBridgeSockEnv;
      if (prevSrv === undefined) delete process.env.ZCODE_NODE_REPL_SERVER_JS; else process.env.ZCODE_NODE_REPL_SERVER_JS = prevSrv;
      delete globalThis.__fakeCuaCalls;
    }
  }

  console.log("PASS: CUA pi-package offline contract (schemas, codemode auto-activation toggle, preflight non-throw, error isolation, overlay_grid & screen_coordinate, shutdown)");
} finally {
  if (prevServerJs === undefined) delete process.env.ZCODE_NODE_REPL_SERVER_JS; else process.env.ZCODE_NODE_REPL_SERVER_JS = prevServerJs;
  if (prevSocket === undefined) delete process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET; else process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET = prevSocket;
  delete process.env.CUA_PI_NO_AUTO_ACTIVATE_CODEMODE;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
