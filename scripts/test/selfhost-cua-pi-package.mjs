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
fs.copyFileSync(path.join(repoRoot, "scripts/cua/pi-package/extensions/fast-runtime.mjs"), path.join(tmpDir, "fast-runtime.mjs"));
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

  // 场景 C：网格纯函数 + 默认直连快路径 + 官方 runtime 回退路径契约
  {
    const req = createRequire("/opt/ZCode/resources/glm/packages/node-repl-host/package.json");
    const sharp = req("sharp");
    const rawPng = await sharp({ create: { width: 400, height: 300, channels: 4, background: { r: 30, g: 80, b: 150, alpha: 1 } } }).png().toBuffer();
    const gridMod = await import(pathToFileURL(path.join(repoRoot, "scripts/cua/pi-package/extensions/image-grid.mjs")).href);

    const g = await gridMod.drawGridOnImage({ type: "image", data: rawPng.toString("base64"), mimeType: "image/png" });
    assert.equal(g.gridApplied, true, "sharp should apply grid");
    assert.equal(g.width, 400);
    assert.equal(g.height, 300);
    const sConverted = gridMod.screenToImagePoint(500, 500, [100, 200, 800, 600], 400, 300);
    assert(sConverted && sConverted.x >= 198 && sConverted.x <= 201 && sConverted.y >= 148 && sConverted.y <= 151);
    assert.equal(gridMod.screenToImagePoint(10, 10, [100, 200, 800, 600], 400, 300), null);
    assert.equal(gridMod.screenToImagePoint(0, 0, [364, 246, 1248, 648], 1248, 648), null);
    assert(gridMod.screenToImagePoint(100, 200, [100, 200, 800, 600], 400, 300) !== null);

    // 假官方 runtime（供 CUA_PI_OFFICIAL_RUNTIME=1 回退对照）
    const fakeServerPath = path.join(tmpDir, "fake-server.mjs");
    const fakePngB64 = JSON.stringify(rawPng.toString("base64"));
    fs.writeFileSync(fakeServerPath, `
      export function captureComputerUseRuntimeFromEnvironment() {
        globalThis.__fakeCuaCalls = globalThis.__fakeCuaCalls || [];
        return {
          async execute({ toolName, arguments: args }) {
            globalThis.__fakeCuaCalls.push({ toolName, args: JSON.parse(JSON.stringify(args)) });
            if (toolName === "get_app_state") {
              return {
                content: [{ type: "image", data: ${fakePngB64}, mimeType: "image/png" }, { type: "text", text: "frame Fake VM Window" }],
                structuredContent: {
                  snapshot_mode: "full", state_id: "fake-s1",
                  app: { pid: 4242, name: "FakeVM" },
                  window: { title: "Fake VM Window", bounds: [100, 200, 800, 600] },
                  elements: [{ index: 0, role: "push button", title: "OK", bounds: [200, 260, 80, 30], enabled: true, editable: false, pressable: true, focused: false }]
                }
              };
            }
            if (toolName === "list_apps") {
              return { content: [{ type: "text", text: JSON.stringify([{ pid: 4242, name: "FakeVM" }]) }] };
            }
            return { content: [{ type: "text", text: JSON.stringify({ action_sent: true, dispatch_status: "accepted", strategy_used: "event" }) }] };
          },
          async dispose() {}
        };
      }
    `);

    // 假 helper socket（供默认直连快路径测试）
    globalThis.__fakeWireCalls = [];
    let wireId = 100;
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
          if (msg.id === 0 && msg.method === "authenticate") {
            sock.write(JSON.stringify({ id: 0, ok: true }) + "\n");
            continue;
          }
          globalThis.__fakeWireCalls.push({ method: msg.method, params: JSON.parse(JSON.stringify(msg.params || {})) });
          if (msg.method === "list_applications") {
            sock.write(JSON.stringify({ id: msg.id, ok: true, result: [
              { pid: 4242, name: "FakeTrayApp", has_visible_window: false, window_title: null, active: false }
            ] }) + "\n");
          } else if (msg.method === "capture_app") {
            const wantShot = !!msg.params?.include_screenshot;
            sock.write(JSON.stringify({ id: msg.id, ok: true, result: {
              snapshot_mode: "full", state_id: "w-" + (++wireId),
              app: { pid: 4242, name: "FakeVM" },
              window: { title: "Fake VM Window", bounds: [100, 200, 800, 600], window_id: 12345 },
              pointer: wantShot ? { x: 100, y: 200, width: 800, height: 600, unit: "point" } : null,
              screenshot: wantShot ? { data: fakePngB64, format: "png" } : null,
              elements: [{ role: "push button", title: "OK", bounds: [200, 260, 80, 30], native: ":1.5|/btn", pressable: true, enabled: true }],
              content: "App: FakeVM (pid 4242)\n  frame Fake VM Window\n   push button OK\n"
            } }) + "\n");
          } else if (msg.method === "element_perform_action" || msg.method === "click") {
            sock.write(JSON.stringify({ id: msg.id, ok: true, result: { action_sent: true, dispatch_status: "accepted", strategy_used: msg.method === "click" ? "event" : "a11y" } }) + "\n");
          } else {
            sock.write(JSON.stringify({ id: msg.id, ok: true, result: { action_sent: true } }) + "\n");
          }
        }
      });
    });
    await new Promise((resolve) => fakeSockServer.listen(fakeHelperSock, resolve));

    const prevSrv = process.env.ZCODE_NODE_REPL_SERVER_JS;
    const prevBridgeSockEnv = process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET;
    const prevOfficial = process.env.CUA_PI_OFFICIAL_RUNTIME;
    process.env.ZCODE_NODE_REPL_SERVER_JS = fakeServerPath;
    process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET = fakeHelperSock;
    delete process.env.CUA_PI_OFFICIAL_RUNTIME;

    try {
      // C1. 默认直连快路径
      const modFast = await import(pathToFileURL(localTs).href + `?t=${Date.now()}-fast`);
      const mf = makePiMock();
      await modFast.default(mf.pi);

      // 未观察前 coordinate / 无缓存 screen_coordinate 拒绝
      const st0 = await mf.tools.get("cua__get_app_state").execute("f0", { app_ref: { pid: 4242 }, overlay_grid: true }, undefined, undefined, { cwd: tmpDir });
      const st0sc = st0.structuredContent;
      assert.equal(st0sc.ok, true);
      assert.equal(st0sc.imageWidth, 400);
      assert.equal(st0sc.imageHeight, 300);
      assert.deepEqual(st0sc.windowBounds, [100, 200, 800, 600]);
      assert.equal(st0sc.elementCount, 1);

      // coordinate 图片像素 (200, 150) -> 屏幕逻辑 = 100 + 200.5*(800/400) = 501, 200 + 150.5*(600/300) = 501
      const cCoord = await mf.tools.get("cua__left_click").execute("fc1", { app_ref: { pid: 4242 }, target: { type: "coordinate", x: 200, y: 150 } }, undefined, undefined, { cwd: tmpDir });
      assert.equal(cCoord.structuredContent.ok, true);
      assert.equal(cCoord.structuredContent.actionSent, true);
      const clickCalls = globalThis.__fakeWireCalls.filter((c) => c.method === "click");
      assert(clickCalls.length >= 1, "fast path must dispatch helper click wire method");
      const lastClick = clickCalls[clickCalls.length - 1];
      assert(Math.abs(lastClick.params.point.x - 501) < 1.2 && Math.abs(lastClick.params.point.y - 501) < 1.2,
        `fast coordinate projection mismatch: ${JSON.stringify(lastClick.params.point)}`);
      assert.equal(lastClick.params.strategy, "event");
      assert.equal(lastClick.params.expected_pid, 4242);

      // element 索引点击优先走 native element_perform_action
      const beforeNativeCount = globalThis.__fakeWireCalls.filter((c) => c.method === "element_perform_action").length;
      const cElem = await mf.tools.get("cua__left_click").execute("fe1", { target: { type: "element", index: 0 }, app_ref: { pid: 4242 }, return_state: "none" }, undefined, undefined, { cwd: tmpDir });
      assert.equal(cElem.structuredContent.ok, true);
      const nativeCalls = globalThis.__fakeWireCalls.filter((c) => c.method === "element_perform_action");
      assert.equal(nativeCalls.length, beforeNativeCount + 1, "element click should call element_perform_action");
      assert.equal(nativeCalls[nativeCalls.length - 1].params.native, ":1.5|/btn");

      // 越界 screen_coordinate fail-closed 不发 click
      const clickCountBefore = globalThis.__fakeWireCalls.filter((c) => c.method === "click").length;
      const oob = await mf.tools.get("cua__left_click").execute("foob", { app_ref: { pid: 4242 }, target: { type: "screen_coordinate", x: 0, y: 0 } }, undefined, undefined, { cwd: tmpDir });
      assert.equal(oob.structuredContent.ok, false);
      assert.equal(oob.structuredContent.actionSent, false);
      const clickCountAfter = globalThis.__fakeWireCalls.filter((c) => c.method === "click").length;
      assert.equal(clickCountAfter, clickCountBefore, "out-of-bounds click must not dispatch");

      // list_apps 合并 hasVisibleWindow
      const la = await mf.tools.get("cua__list_apps").execute("fla", {}, undefined, undefined, { cwd: tmpDir });
      assert(la.structuredContent.apps[0].hasVisibleWindow === false, "list_apps fast merge hasVisibleWindow=false");
      await mf.handlers.get("session_shutdown")();

      // C2. CUA_PI_OFFICIAL_RUNTIME=1 回退到官方 runtime
      process.env.CUA_PI_OFFICIAL_RUNTIME = "1";
      const modOff = await import(pathToFileURL(localTs).href + `?t=${Date.now()}-off`);
      const mo = makePiMock();
      await modOff.default(mo.pi);
      const callsBefore = (globalThis.__fakeCuaCalls || []).length;
      const stOff = await mo.tools.get("cua__get_app_state").execute("o1", { app_ref: { pid: 4242 }, overlay_grid: true }, undefined, undefined, { cwd: tmpDir });
      assert.equal(stOff.structuredContent.ok, true);
      assert.equal(stOff.structuredContent.imageWidth, 400);
      const officialCalls = globalThis.__fakeCuaCalls.slice(callsBefore);
      const gCall = officialCalls.find((c) => c.toolName === "get_app_state");
      assert(gCall && !("overlay_grid" in gCall.args), "official fallback must call runOfficial and strip overlay_grid, got " + JSON.stringify({ officialCalls, allCalls: globalThis.__fakeCuaCalls }));
      await mo.handlers.get("session_shutdown")();
    } finally {
      fakeSockServer.close();
      if (prevSrv === undefined) delete process.env.ZCODE_NODE_REPL_SERVER_JS; else process.env.ZCODE_NODE_REPL_SERVER_JS = prevSrv;
      if (prevBridgeSockEnv === undefined) delete process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET; else process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET = prevBridgeSockEnv;
      if (prevOfficial === undefined) delete process.env.CUA_PI_OFFICIAL_RUNTIME; else process.env.CUA_PI_OFFICIAL_RUNTIME = prevOfficial;
      delete globalThis.__fakeCuaCalls;
      delete globalThis.__fakeWireCalls;
    }
  }

  console.log("PASS: CUA pi-package offline contract (schemas, codemode auto-activation toggle, preflight non-throw, error isolation, overlay_grid & screen_coordinate, shutdown)");
} finally {
  if (prevServerJs === undefined) delete process.env.ZCODE_NODE_REPL_SERVER_JS; else process.env.ZCODE_NODE_REPL_SERVER_JS = prevServerJs;
  if (prevSocket === undefined) delete process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET; else process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET = prevSocket;
  delete process.env.CUA_PI_NO_AUTO_ACTIVATE_CODEMODE;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
