#!/usr/bin/env node
/**
 * 轻量 CUA MCP server（面向 pi codemode / 任意 MCP 客户端，零外部 npm 依赖）。
 *
 * 为什么不用官方 node-repl-host 自带 MCP：官方入口只暴露单个 `js` 工具，每次调用都起一个
 * 全新的 Node worker 内核执行字符串代码（需每次重新 bootstrap skill API，且 QuickJS codemode
 * 里还要嵌套一层 JS 源码字符串）。本 server 直接暴露离散的 CUA 工具，并在 server 进程内常驻
 * 同一个官方 `createComputerUseRuntime` 与同一个 `sessionId`：
 * - 官方 `AccessibilitySession` 跨多次 MCP 工具调用保持：元素索引、坐标帧绑定、三态增量基线均可复用；
 * - 动作默认自动回传紧凑状态（`return_state: "compact"`）与 `action_receipt`（可用 return_state 覆盖）；
 * - `structuredContent.elements` 提供精简结构化元素数组，codemode 脚本可直接用 JS filter/find 选元素；
 * - 图片以标准 MCP `image` block 返回（`{type:"image", data, mimeType}`），codemode 直接 `image(block)`；
 * - `structuredContent` 不携带冗余大字段，失败统一返回 `isError: true` 而不断开 MCP 连接。
 *
 * pi 接入（mcp.json）：exposure 设为 "codemode"（pi 的 MCP 默认即为 codemode，且 autoEnableCodemode
 * 默认为 true，连接后会自动激活 codemode 工具，无需把 CUA 工具声明塞进主模型工具表）。
 */
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVER_JS = process.env.ZCODE_NODE_REPL_SERVER_JS ||
  "/opt/ZCode/resources/glm/packages/node-repl-host/dist/mcp/server.js";
const HELPER_SOCKET = process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET ||
  `/tmp/zcode-cua-linux-helper-${process.getuid()}.sock`;
const CUA_BRIDGE_MODULE = process.env.CUA_PI_BRIDGE_MODULE ||
  fileURLToPath(new URL("./pi-cua.mjs", import.meta.url));
const INK_BIN = process.env.CUA_INK_BIN || path.join(os.homedir(), ".local/bin/cua-ink");

const { preflightStep } = await import(CUA_BRIDGE_MODULE);

const mod = await import(SERVER_JS);
const runtime = mod.captureComputerUseRuntimeFromEnvironment({
  ...process.env,
  ZCODE_CUA_PERMISSION_BROKER_SOCKET: HELPER_SOCKET,
});
if (!runtime) {
  process.stderr.write("cua-mcp-server: failed to init CUA runtime\n");
  process.exit(1);
}

// 整个 server 生命周期固定 sessionId，使官方 createComputerUseRuntime 内的 sessions Map
// 始终命中同一个 AccessibilitySession。
const FIXED_SESSION_ID = `pi-mcp-cua-${process.pid}`;
const baseContext = () => ({
  sessionId: FIXED_SESSION_ID,
  workspacePath: process.cwd(),
  turnId: `turn-${Date.now()}`,
  clientMode: "desktop-continuous",
});

const str = (t) => ({ type: "text", text: String(t) });

function isImageRefText(t) {
  try {
    const o = JSON.parse(t);
    return o && typeof o === "object" && o.image_ref && Object.keys(o).length <= 2;
  } catch {
    return false;
  }
}

function toMcpResult(res, { maxTreeChars = 14000 } = {}) {
  const content = [];
  for (const b of res?.content ?? []) {
    if (!b) continue;
    if (b.type === "image" && typeof b.data === "string") {
      content.push({ type: "image", data: b.data, mimeType: b.mimeType || "image/jpeg" });
    } else if (b.type === "text" && typeof b.text === "string") {
      if (isImageRefText(b.text)) continue;
      content.push(str(b.text.length > maxTreeChars ? `${b.text.slice(0, maxTreeChars)}\n...(tree text truncated)` : b.text));
    }
  }
  const sc = res?.structuredContent && typeof res.structuredContent === "object"
    ? { ...res.structuredContent }
    : undefined;
  if (sc && Array.isArray(sc.elements)) {
    sc.element_count = sc.elements.length;
    sc.elements = sc.elements.map((e) => ({
      index: e.index,
      role: e.role,
      title: e.title ?? null,
      value: typeof e.value === "string" ? e.value.slice(0, 80).replace(/\n/g, "\\n") : (e.value ?? null),
      bounds: e.bounds,
      enabled: e.enabled !== false,
      editable: Boolean(e.editable),
      pressable: Boolean(e.pressable),
      focused: Boolean(e.focused),
    }));
  }
  const out = { content: content.length ? content : [str("(empty result)")], isError: Boolean(res?.isError) };
  if (sc) out.structuredContent = sc;
  return out;
}

async function callHelperSocket(method, params, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(HELPER_SOCKET);
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    sock.on("connect", () => {
      sock.write(JSON.stringify({ id: 0, method: "authenticate", params: { clientApiVersion: 3 } }) + "\n");
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.id === 0) sock.write(JSON.stringify({ id: 1, method, params }) + "\n");
        else if (m.id === 1) {
          clearTimeout(timer);
          sock.end();
          resolve(m);
          return;
        }
      }
    });
    sock.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

async function runInk(payload) {
  return new Promise((resolve) => {
    const p = spawn(INK_BIN, [JSON.stringify(payload)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d.toString()));
    p.on("close", (code) => {
      try { resolve(JSON.parse(out.trim())); }
      catch { resolve({ ok: code === 0, raw: out.trim() }); }
    });
  });
}

const appRefProp = { type: "object", description: "目标应用标识，例如 {\"pid\": 12345}" };
const targetProp = { type: "object", description: "元素目标 {\"type\":\"element\",\"index\":N} 或屏幕逻辑坐标 {\"type\":\"coordinate\",\"x\":X,\"y\":Y}" };
const returnStateProp = { type: "string", enum: ["compact", "full", "none"] };

const TOOLS = [
  {
    name: "list_apps",
    description: "列出当前运行的应用（精简字段 pid/name/active）。操作应用前先调它找到目标 pid。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_app_state",
    description: "观察目标应用：返回可读元素树与 structuredContent.elements 结构化数组（[{index, role, title, value, bounds, enabled, editable, pressable, focused}]，脚本推荐直接 filter/find）。本 server 会话常驻，后续 left_click 的元素索引基于最近一次观察。编排建议：把一次任务的多步动作写在同一个 codemode 脚本里连续执行后再 return 摘要。",
    inputSchema: {
      type: "object",
      properties: {
        app_ref: appRefProp,
        include_screenshot: { type: "boolean", description: "是否附带窗口截图（默认 true）" },
        disable_diffing: { type: "boolean", description: "强制全量树（默认 false，无变化时返回紧凑摘要）" },
      },
      required: ["app_ref"],
      additionalProperties: false,
    },
  },
  {
    name: "left_click",
    description: "点击元素（按最近一次 get_app_state 的 index）或屏幕逻辑坐标。默认自动回传动作后的紧凑状态与动作回执（return_state 可覆盖）。",
    inputSchema: {
      type: "object",
      properties: {
        target: targetProp, app_ref: appRefProp, modifiers: { type: "string" },
        strategy: { type: "string", enum: ["auto", "a11y", "event"] }, return_state: returnStateProp,
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "type_text",
    description: "输入文本（支持中文，走剪贴板粘贴/键盘序列）。带 app_ref 时自动聚焦目标应用；若只传 target 元素索引请确保该应用已在前台。默认自动回传动作后紧凑状态。",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" }, app_ref: appRefProp, target: targetProp,
        strategy: { type: "string", enum: ["auto", "a11y", "event"] }, return_state: returnStateProp,
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "press_key",
    description: "按单个键或组合键（Return、Tab、ctrl+a、ctrl+s、Escape 等）。带 app_ref 自动聚焦目标应用。退出应用快捷键（ctrl+q/alt+f4 等）默认拒绝，需显式 allow_quit=true。默认回传动作后紧凑状态。",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" }, app_ref: appRefProp, return_state: returnStateProp, allow_quit: { type: "boolean" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "act_batch",
    description: "一次性在本机连续执行 1~16 个动作步骤（click/press_key/type_text/scroll/wait）。可选 app_ref 会先激活目标窗口到前台，再顺序执行（适合快速确定的操作串）。中途用户物理键鼠接管会立即停止并如实报告已执行步数。编排建议：把一次任务的多步动作尽量合并进一次调用或同一个脚本。",
    inputSchema: {
      type: "object",
      properties: {
        steps: { type: "array", minItems: 1, maxItems: 16, items: { type: "object" } },
        app_ref: appRefProp,
      },
      required: ["steps"],
      additionalProperties: false,
    },
  },
  {
    name: "ink",
    description: "在屏幕上层绘制本地 Overlay 标注（box 方框 / arrow 箭头 / label 文字 / clear 清除 / list 查看 / diag 自检）。鼠标完全穿透、不抢焦点。",
    inputSchema: { type: "object", additionalProperties: true },
  },
];

const HANDLERS = {
  async list_apps() {
    const raw = await runtime.execute({ toolName: "list_apps", arguments: {}, context: baseContext() });
    const txt = (raw?.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
    let compact = txt;
    try {
      const arr = JSON.parse(txt);
      if (Array.isArray(arr)) compact = JSON.stringify(arr.map((a) => ({ pid: a.pid, name: a.name, active: a.active })));
    } catch { /* 保留原文 */ }
    return { content: [str(compact)], isError: Boolean(raw?.isError) };
  },

  async get_app_state(args) {
    const a = { ...args };
    if (a.include_screenshot === undefined) a.include_screenshot = true;
    const res = await runtime.execute({ toolName: "get_app_state", arguments: a, context: baseContext() });
    return toMcpResult(res);
  },

  async left_click(args) {
    const pf = preflightStep("left_click", args);
    if (pf.refused) return { content: pf.refused.texts.map(str), isError: true };
    const res = await runtime.execute({ toolName: "left_click", arguments: pf.args, context: baseContext() });
    return toMcpResult(res);
  },

  async type_text(args) {
    const pf = preflightStep("type", args);
    if (pf.refused) return { content: pf.refused.texts.map(str), isError: true };
    const res = await runtime.execute({ toolName: "type", arguments: pf.args, context: baseContext() });
    return toMcpResult(res);
  },

  async press_key(args) {
    const pf = preflightStep("key", args);
    if (pf.refused) return { content: pf.refused.texts.map(str), isError: true };
    const res = await runtime.execute({ toolName: "key", arguments: pf.args, context: baseContext() });
    return toMcpResult(res);
  },

  async act_batch(args) {
    const r = await callHelperSocket("act_batch", args, 90000);
    const ok = r.ok === true;
    return { content: [str(JSON.stringify({ ok, result: r.result, error: r.error }))], isError: !ok };
  },

  async ink(args) {
    const r = await runInk(args);
    return { content: [str(JSON.stringify(r))], isError: !r.ok };
  },
};

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "cua-local", version: "1.0.0" },
      },
    });
    return;
  }
  if (id === undefined || id === null) return;
  if (method === "ping") { send({ jsonrpc: "2.0", id, result: {} }); return; }
  if (method === "tools/list") { send({ jsonrpc: "2.0", id, result: { tools: TOOLS } }); return; }
  if (method === "tools/call") {
    const name = params?.name;
    const handler = HANDLERS[name];
    if (!handler) {
      send({ jsonrpc: "2.0", id, result: { content: [str(`unknown tool ${name}`)], isError: true } });
      return;
    }
    try {
      const res = await handler(params.arguments || {});
      send({ jsonrpc: "2.0", id, result: res });
    } catch (e) {
      send({ jsonrpc: "2.0", id, result: { content: [str(e?.message || String(e))], isError: true } });
    }
    return;
  }
  if (method === "resources/list") { send({ jsonrpc: "2.0", id, result: { resources: [] } }); return; }
  if (method === "prompts/list") { send({ jsonrpc: "2.0", id, result: { prompts: [] } }); return; }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
}

let inbuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  inbuf += chunk;
  let idx;
  while ((idx = inbuf.indexOf("\n")) >= 0) {
    const line = inbuf.slice(0, idx).trim();
    inbuf = inbuf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    void handleRpc(msg).catch((e) => process.stderr.write(String(e) + "\n"));
  }
});

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  Promise.resolve(runtime.dispose())
    .catch(() => {})
    .finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
