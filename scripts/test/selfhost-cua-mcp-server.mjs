#!/usr/bin/env node
/**
 * scripts/cua/cua-mcp-server.mjs 协议与安全契约测试（无需显示器/真实 CUA socket，绝不发送键鼠事件）：
 * - MCP initialize / notifications/initialized / tools/list 正常响应
 * - 暴露的 7 个离散 CUA 工具 schema 完整（含 act_batch 可选 app_ref、get_app_state 结构化 elements 说明）
 * - 退出快捷键安全门在 MCP 层生效（ctrl+q / alt+f4 返回 isError:true 且不触碰 helper socket）
 * - handler 异常（如连接不存在的 helper socket 执行 act_batch）以 isError:true 正常返回且 server 不崩溃
 * - stdin 结束后 server 干净退出
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const serverPath = path.join(repoRoot, "scripts/cua/cua-mcp-server.mjs");

const srv = spawn(process.execPath, [serverPath], {
  cwd: repoRoot,
  env: {
    ...process.env,
    ZCODE_CUA_PERMISSION_BROKER_SOCKET: `/tmp/nonexistent-cua-mcp-test-${process.pid}.sock`,
  },
  stdio: ["pipe", "pipe", "pipe"],
});

let stderr = "";
srv.stderr.on("data", (d) => { stderr += d.toString(); });

const pending = new Map();
const rl = readline.createInterface({ input: srv.stdout });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
});

let seq = 0;
function rpc(method, params, timeoutMs = 10000) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout on ${method}: stderr=${stderr}`)), timeoutMs);
    pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

try {
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "selfhost-cua-mcp-test", version: "1" },
  });
  assert.equal(init.result.serverInfo.name, "cua-local");
  srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const list = await rpc("tools/list", {});
  const tools = list.result.tools;
  assert.equal(tools.length, 7);
  assert.deepEqual(tools.map((t) => t.name), ["list_apps", "get_app_state", "left_click", "type_text", "press_key", "act_batch", "ink"]);
  const batchTool = tools.find((t) => t.name === "act_batch");
  assert(batchTool.inputSchema.properties.app_ref, "act_batch must declare optional app_ref");
  const stateTool = tools.find((t) => t.name === "get_app_state");
  assert(stateTool.description.includes("structuredContent.elements"));

  for (const chord of ["ctrl+q", "alt+f4", "ctrl+shift+q"]) {
    const r = await rpc("tools/call", { name: "press_key", arguments: { text: chord, app_ref: { pid: 999999 } } });
    assert.equal(r.result.isError, true, `${chord} must be refused`);
    assert(r.result.content.some((b) => (b.text || "").includes("quit_hotkey_guard")), `quit guard message expected for ${chord}`);
  }

  // act_batch 连接不存在的 socket 会 reject，必须转为 isError:true 结果且 server 继续存活
  const badBatch = await rpc("tools/call", { name: "act_batch", arguments: { steps: [{ op: "wait", ms: 1 }] } });
  assert.equal(badBatch.result.isError, true);

  const pong = await rpc("ping", {});
  assert(pong.result && typeof pong.result === "object", "server must still respond after handler failure");

  srv.stdin.end();
  const rc = await new Promise((resolve) => {
    const t = setTimeout(() => resolve("timeout"), 5000);
    srv.on("exit", (code) => { clearTimeout(t); resolve(code); });
  });
  assert.equal(rc, 0, `server exit code expected 0, got ${rc}; stderr=${stderr}`);
  console.log("PASS: CUA MCP server initialize/tools-list/quit-guard/error-isolation/shutdown all verified");
} catch (e) {
  srv.kill("SIGKILL");
  console.error("FAIL:", e, stderr);
  process.exit(1);
}
