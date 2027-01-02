#!/usr/bin/env node
/**
 * Linux CUA Rust Helper 与闭源 PermissionBrokerClient 的真实进程线协议契约测试。
 *
 * 安全边界：
 * - 拉起独立 Rust helper 进程，监听独占临时 unix socket（不触碰生产 socket）；
 * - 子进程使用独立临时 HOME（token 读写全部隔离到临时目录）；
 * - 所有探针参数保证「在调用 portal 动作前就会返回（或参数明确无操作）」，绝不向桌面发送任何键鼠事件、
 *   绝不触发授权弹窗、绝不修改真实剪贴板。
 *
 * 用法：node scripts/test/selfhost-linux-cua-contract.mjs [helper-binary-path]
 * 默认 binary：packages/zcode-cua/linux-helper/target/release/cua-linux-helper
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const binary =
  process.argv[2] ||
  process.env.CUA_HELPER_BIN ||
  path.join(repoRoot, "packages/zcode-cua/linux-helper/target/release/cua-linux-helper");

const assert = (cond, msg) => {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
};

/** 与客户端 PermissionBrokerClient.isValidErrorEnvelope 逐行一致的判定。 */
function isValidErrorEnvelope(error) {
  if (error === null || typeof error !== "object" || Array.isArray(error)) return false;
  const { message, code, details } = error;
  if (message !== undefined && (typeof message !== "string" || message.trim().length === 0)) return false;
  if (code !== undefined && (typeof code !== "string" || code.trim().length === 0)) return false;
  if (details !== undefined && (details === null || typeof details !== "object" || Array.isArray(details))) return false;
  return (typeof message === "string" && message.trim().length > 0) ||
    (typeof code === "string" && code.trim().length > 0);
}

async function main() {
  if (!fs.existsSync(binary)) {
    throw new Error(`helper binary not found: ${binary}（请先 cargo build --release）`);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zc-cua-contract-"));
  const homeDir = path.join(tmpDir, "home");
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const socketPath = path.join(tmpDir, "broker.sock");

  // 独立测试 D-Bus bridge 名与 pluginName，绝不与生产常驻 KWin 几何桥冲突
  const bridgeBus = `org.zcode.CuaKwinBridge.test${process.pid}`;
  const bridgeBusSuffix = bridgeBus.replace(/[^a-zA-Z0-9]/g, "_");
  const bridgePluginName = `zcode_cua_kwin_bridge_${bridgeBusSuffix}`;
  const cleanupBridgeScript = () => {
    try {
      spawnSync("gdbus", ["call", "--session", "--dest", "org.kde.KWin", "--object-path", "/Scripting",
        "--method", "org.kde.kwin.Scripting.unloadScript", bridgePluginName], { stdio: "ignore", timeout: 5000 });
      fs.rmSync(path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`, `${bridgePluginName}.js`), { force: true });
    } catch {}
  };
  const child = spawn(binary, ["--socket", socketPath], {
    env: {
      ...process.env,
      ZCODE_CUA_KWIN_BRIDGE_BUS: bridgeBus,
      HOME: homeDir,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`,
      DBUS_SESSION_BUS_ADDRESS:
        process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=/run/user/${process.getuid?.() ?? 1000}/bus`,
      // 显式禁止依赖外部字符串参数的环境因素干扰隔离测试
      ZCODE_CUA_LINUX_HELPER_SOCKET: socketPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", (buf) => {
    // 保留诊断输出供失败排查
    if (process.env.VERBOSE_CUA_TEST === "1") process.stderr.write(buf);
  });

  const cleanup = () => {
    cleanupBridgeScript();
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try { child.kill("SIGKILL"); } catch {}
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  };
  process.on("exit", cleanup);

  try {
    // 等待 socket 出现（最多 5s）
    let ready = false;
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(socketPath)) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(ready, `helper socket did not appear: ${socketPath}`);

    /** 打开一条连接，按顺序收发若干帧，返回 [{sent, reply}]；可选期望 socket 在末帧后被关闭。 */
    function runSession(frames, { timeoutMs = 15000, expectClose = false } = {}) {
      return new Promise((resolve, reject) => {
        const sock = net.createConnection(socketPath);
        const out = [];
        let buf = "";
        let idx = 0;
        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sock.destroy();
          if (err) reject(err);
          else resolve(out);
        };
        const timer = setTimeout(() => finish(new Error(`session timeout at frame ${idx}`)), timeoutMs);
        const sendNext = () => {
          if (idx >= frames.length) {
            if (!expectClose) finish();
            return;
          }
          const f = frames[idx++];
          sock.write(JSON.stringify({ id: f.id, method: f.method, params: f.params ?? {} }) + "\n");
        };
        sock.on("connect", sendNext);
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            let msg;
            try { msg = JSON.parse(line); } catch (e) {
              return finish(new Error(`non-JSON line from helper: ${line}`));
            }
            const expectedId = frames[idx - 1]?.id;
            if (msg.id !== expectedId) {
              return finish(new Error(`reply id mismatch: expected ${expectedId}, got ${msg.id} (${JSON.stringify(msg).slice(0, 200)})`));
            }
            out.push({ sent: frames[idx - 1], reply: msg });
            if (idx < frames.length) {
              sendNext();
            } else if (!expectClose) {
              finish();
            }
          }
        });
        sock.on("close", () => {
          if (expectClose && out.length === frames.length) {
            finish();
          } else if (!settled) {
            finish(new Error(`socket closed unexpectedly at frame ${idx} (replies=${out.length})`));
          }
        });
        sock.on("error", (err) => finish(err));
      });
    }

    // 1. 未认证 ping / broker_info 允许（与 TS probeHelperSocket 和客户端 claim() 一致）
    const preAuth = await runSession([
      { id: 0, method: "ping" },
      { id: 1, method: "broker_info" },
    ]);
    for (const { reply } of preAuth) {
      assert(reply.ok === true, `pre-auth ping/broker_info must succeed: ${JSON.stringify(reply)}`);
    }
    console.log("PASS 1: 未认证 ping/broker_info 探活正常");

    // 2. 未认证调业务方法 → not_authorized + 关闭连接
    const unauth = await runSession([
      { id: 0, method: "list_applications" },
    ], { expectClose: true });
    assert(unauth[0].reply.ok === false, "unauthenticated business call must fail");
    assert(isValidErrorEnvelope(unauth[0].reply.error), `unauth error envelope invalid: ${JSON.stringify(unauth[0].reply)}`);
    assert(unauth[0].reply.error.code === "not_authorized", `expected code not_authorized, got ${unauth[0].reply.error.code}`);
    assert(unauth[0].reply.error.details?.action_sent === false, "unauth failure must have action_sent=false");
    console.log("PASS 2: 未认证业务调用拒绝为规范 not_authorized 信封并关闭连接");

    // 3. clientApiVersion > 3 → version_mismatch 并关闭连接
    const verMismatch = await runSession([
      { id: 0, method: "authenticate", params: { clientApiVersion: 99 } },
    ], { expectClose: true });
    assert(verMismatch[0].reply.ok === false && verMismatch[0].reply.error?.code === "version_mismatch",
      `expected version_mismatch, got ${JSON.stringify(verMismatch[0].reply)}`);
    console.log("PASS 3: clientApiVersion 超限返回 version_mismatch 并关闭连接");

    // 4. 认证 + 全部只读方法与「参数安全探针」方法契约校验
    const probes = [
      { id: 0, method: "authenticate", params: { clientApiVersion: 3 } },
      { id: 1, method: "broker_info" },
      { id: 2, method: "permission_status" },
      { id: 3, method: "list_applications" },
      { id: 4, method: "list_windows" },
      // 以下探针在 helper 内部于调用 portal 之前或解析阶段直接返回，不会发送任何桌面动作：
      { id: 5, method: "press_key", params: { text: "definitely_not_a_key_zz99" } },
      { id: 6, method: "key", params: { text: "definitely_not_a_key_zz99" } },
      { id: 7, method: "type_text", params: { text: "" } },
      { id: 8, method: "press_key_to_app", params: { text: "return", app_ref: {} } },
      { id: 9, method: "type_text_to_app", params: { text: "abc", app_ref: {} } },
      { id: 10, method: "click", params: { strategy: "a11y" } }, // 缺 point → 直接 fail
      { id: 11, method: "click", params: { point: { x: -50000, y: -50000 }, strategy: "a11y" } }, // 屏幕外点，a11y 无命中 → 不发送事件
      { id: 12, method: "hold_key", params: { text: "shift", duration: 0 } }, // duration=0 → no-op
      { id: 13, method: "hold_key_to_app", params: { text: "shift", duration: 1, app_ref: {} } }, // app_ref 缺 pid → 前置前 fail
      { id: 14, method: "element_perform_action", params: {} }, // 缺 native → fail
      { id: 15, method: "element_set_value", params: {} },
      { id: 16, method: "element_select_text", params: {} },
      { id: 17, method: "element_at_point", params: { x: -50000, y: -50000 } },
      { id: 18, method: "capture_app", params: { app_ref: { pid: 999999999 }, include_screenshot: false } },
      { id: 19, method: "nonexistent_method_xyz" },
      { id: 20, method: "act_batch", params: {} },
      { id: 21, method: "act_batch", params: { steps: [] } },
      { id: 22, method: "act_batch", params: { steps: Array.from({ length: 17 }, () => ({ op: "wait", ms: 1 })) } },
      // 纯 wait 批（不发送任何桌面事件）验证 act_batch 正常返回结构
      { id: 23, method: "act_batch", params: { steps: [{ op: "wait", ms: 10 }, { op: "wait", ms: 5 }] } },
      { id: 24, method: "cancel_input_holds", params: {} },
    ];
    const results = await runSession(probes, { timeoutMs: 25000 });
    assert(results.length === probes.length, "all probes must receive replies");

    // 4a. 所有 ok:false 响应一律满足客户端 isValidErrorEnvelope，且 details.action_sent 明确存在
    for (const { sent, reply } of results) {
      assert(typeof reply.ok === "boolean", `${sent.method}: missing boolean ok field`);
      if (reply.ok === false) {
        assert(isValidErrorEnvelope(reply.error), `${sent.method}: invalid error envelope: ${JSON.stringify(reply)}`);
        assert(reply.error.details && reply.error.details.action_sent === false,
          `${sent.method}: expected explicit details.action_sent=false for un-sent probe, got ${JSON.stringify(reply.error.details)}`);
      }
    }

    const byId = Object.fromEntries(results.map((r) => [r.sent.id, r.reply]));
    // 4b. 新 wire 方法名不得是 method_not_found
    for (const id of [5, 6, 7, 8, 9, 12, 13]) {
      const rep = byId[id];
      const code = rep.error?.code;
      assert(code !== "method_not_found" && code !== "method not implemented",
        `method id=${id} (${probes.find((p) => p.id === id).method}) is still unimplemented! reply=${JSON.stringify(rep)}`);
    }
    assert(byId[5].ok === false && byId[5].error.code === "action_unavailable",
      `press_key invalid key should return action_unavailable, got ${JSON.stringify(byId[5])}`);
    assert(byId[7].ok === true && byId[7].result.action_sent === false,
      `type_text empty string should be ok:true action_sent:false, got ${JSON.stringify(byId[7])}`);
    assert(byId[12].ok === true && byId[12].result.action_sent === false,
      `hold_key duration=0 should be ok:true action_sent:false, got ${JSON.stringify(byId[12])}`);

    // act_batch 参数校验与纯 wait 零副作用执行契约
    for (const id of [20, 21, 22]) {
      assert(byId[id].ok === false && byId[id].error.code === "action_unavailable",
        `act_batch invalid params id=${id} should fail action_unavailable, got ${JSON.stringify(byId[id])}`);
      assert(byId[id].error.details?.action_sent === false, `act_batch invalid params must be action_sent:false`);
    }
    assert(byId[23].ok === true && byId[23].result.completed_steps === 2
      && byId[23].result.total_steps === 2 && byId[23].result.action_sent === false,
      `act_batch pure wait steps should succeed with action_sent:false, got ${JSON.stringify(byId[23])}`);
    assert(byId[24].ok === true, `cancel_input_holds should succeed, got ${JSON.stringify(byId[24])}`);

    // 4c. 只读列表结构契约
    assert(Array.isArray(byId[3].result), `list_applications result must be array`);
    assert(byId[3].result.every((a) => typeof a.has_visible_window === "boolean"),
      `list_applications items must carry boolean has_visible_window, got ${JSON.stringify(byId[3].result).slice(0, 300)}`);
    assert(byId[4].result && Array.isArray(byId[4].result.items) && Array.isArray(byId[4].result.windows),
      `list_windows result must contain items/windows arrays`);
    assert(byId[2].result && typeof byId[2].result.screen_recording === "string",
      `permission_status missing screen_recording state`);
    // capture_app 找不到 pid 返回规范错误信封（客户端 isValidErrorEnvelope 通过即可）
    assert(byId[18].ok === false && byId[18].error.code === "element_unavailable",
      `capture_app nonexistent pid must fail element_unavailable, got ${JSON.stringify(byId[18])}`);

    // 4d. 列表与目标解析一致性契约（spec 第 28 节：list_applications 列出的存活 pid，application_info 必须能解析，不得出现 KWin 合并导致的假 not found）
    assert(Array.isArray(byId[4].result.items) && byId[4].result.items.every((w) => Number.isSafeInteger(w.window_id) && w.window_id > 0),
      `list_windows items must carry positive integer window_id, got ${JSON.stringify(byId[4].result.items).slice(0, 400)}`);
    const liveItems = byId[3].result.filter((a) => Number.isSafeInteger(a.pid) && a.pid > 0).slice(0, 12);
    if (liveItems.length > 0) {
      const aiResults = await runSession([
        { id: 0, method: "authenticate", params: { clientApiVersion: 3 } },
        ...liveItems.map((a, i) => ({ id: i + 1, method: "application_info", params: { app_ref: { pid: a.pid } } })),
      ], { timeoutMs: 15000 });
      liveItems.forEach((a, i) => {
        const rep = aiResults[i + 1].reply;
        let alive = false;
        try { process.kill(a.pid, 0); alive = true; } catch { alive = false; }
        if (alive) {
          assert(rep.ok === true && rep.result?.pid === a.pid,
            `application_info failed for listed live pid=${a.pid} (${a.name}): ${JSON.stringify(rep)}`);
        }
      });
    }
    // 4e. KWin 常驻几何缓存性能与一致性契约（连续热查询不得再走 journalctl 冷启动）
    {
      const t0 = Date.now();
      const warm = await runSession([
        { id: 0, method: "authenticate", params: { clientApiVersion: 3 } },
        { id: 1, method: "list_windows", params: {} },
        { id: 2, method: "list_windows", params: {} },
        { id: 3, method: "application_info", params: { app_ref: { pid: process.pid } } },
      ], { timeoutMs: 5000 });
      const warmMs = Date.now() - t0;
      assert(warm[1].reply.ok === true && warm[2].reply.ok === true,
        `warm list_windows failed: ${JSON.stringify(warm.map((w) => w.reply.ok))}`);
      assert(warmMs < 300, `warm KWin cache queries took ${warmMs}ms (expected <300ms for whole batch, cache hit should be ~ms)`);
      // 两次连续 list_windows 窗口集合一致（来自同一缓存/实时心跳，无空列表抖动）
      const count1 = warm[1].reply.result.items.length;
      const count2 = warm[2].reply.result.items.length;
      assert(count1 === count2, `warm list_windows count jitter: ${count1} vs ${count2}`);
      console.log(`PASS 4e: KWin bridge warm list_windows x2 + application_info batch ${warmMs}ms, window count=${count2}`);
    }
    console.log("PASS 4: 全部客户端 wire 方法与 act_batch 契约验证通过（press_key/type_text/*_to_app/act_batch 均已实现且参数错误零事件发出）");
    console.log("ALL CONTRACT CHECKS PASSED");
  } finally {
    cleanup();
  }
}

main().catch((e) => {
  console.error("CONTRACT TEST FAILED:", e?.stack || e);
  process.exit(1);
});
