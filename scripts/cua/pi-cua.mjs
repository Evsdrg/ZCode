#!/usr/bin/env node
/**
 * pi 直接驱动本机 ZCode CUA 后端的桥接 CLI（调用生产同款官方 CUA runtime + 自研 Rust helper 增强接口）。
 *
 * 借鉴 Skydive 的本地体验增强（全部在本地完成，不使用任何外部账号或非官方服务）：
 * 1. 动作后状态直达：对带 app_ref 的动作工具默认注入 `return_state: "compact"`（可显式传 return_state 覆盖），
 *    让官方 postActionObserve 在动作完成后直接做一次紧凑复观察，模型在同一轮拿到「动作回执 + 增量/无变化树」，
 *    省去「再发一次 get_app_state」的一整轮大模型推理；配合 Rust helper 的三态 snapshot（full/delta/no_change），
 *    树文本以增量 diff 或 no_change 摘要呈现。
 * 2. 确定性批量复合动作：`act_batch` 子命令直连 Rust helper（一次 IPC 顺序执行 click/press_key/type_text/scroll/wait），
 *    每一步受 Permit/物理输入抢占保护，返回完成步数与已发事件标记。
 * 3. 本地画屏教学（Overlay Ink）：`ink` 子命令调用本地 `cua-ink` 守护进程，在屏幕上画方框/箭头/文字标签
 *    （鼠标穿透、不抢焦点、可设自动消失时间），复刻 Skydive Guide/画屏指引体验。
 *
 * 用法：
 *   node pi-cua.mjs <toolName> '<jsonArguments>'
 *     例：node pi-cua.mjs list_apps '{}'
 *         node pi-cua.mjs get_app_state '{"app_ref":{"pid":12345},"include_screenshot":true}'
 *         node pi-cua.mjs left_click '{"target":{"type":"element","index":10},"app_ref":{"pid":12345}}'
 *   node pi-cua.mjs --batch '[{"toolName":"get_app_state","arguments":{...}},{"toolName":"left_click","arguments":{...}}]'
 *   node pi-cua.mjs act_batch '{"steps":[{"op":"click","point":{"x":100,"y":200}},{"op":"wait","ms":80},{"op":"type_text","text":"你好"},{"op":"press_key","text":"ctrl+s"}]}'
 *   node pi-cua.mjs ink '{"cmd":"arrow","x1":200,"y1":100,"x2":300,"y2":150,"label":"点这里","color":"#00e5ff","ttl_ms":8000}'
 *   node pi-cua.mjs ink '{"cmd":"clear"}'
 *
 * 安全默认：
 * - 组合键含退出应用/强制关窗快捷键（ctrl+q / ctrl+shift+q / alt+f4 / meta+q）时默认拒绝执行，返回友好说明；
 *   确认需要关闭窗口时传 "allow_quit": true（该字段会在交给官方 strict schema 前剥离，不会触发 schema 报错）。
 * - 环境变量：
 *   ZCODE_CUA_PERMISSION_BROKER_SOCKET  默认 /tmp/zcode-cua-linux-helper-<uid>.sock
 *   ZCODE_NODE_REPL_SERVER_JS           默认 /opt/ZCode/resources/glm/packages/node-repl-host/dist/mcp/server.js
 *   CUA_INK_BIN                         默认 ~/.local/bin/cua-ink（不存在时回退仓库脚本）
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVER_JS = process.env.ZCODE_NODE_REPL_SERVER_JS ||
  "/opt/ZCode/resources/glm/packages/node-repl-host/dist/mcp/server.js";
const socketPath = process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET || `/tmp/zcode-cua-linux-helper-${process.getuid()}.sock`;
const outDir = process.env.CUA_SHOT_DIR || "/tmp/pi-cua-shots";

// 支持 return_state 参数的模型动作工具集合（来自官方 schema 核对）。
const ACTION_TOOLS_WITH_RETURN_STATE = new Set([
  "left_click", "left_click_drag", "scroll", "type", "set_value", "select_text", "key", "paste", "perform_action",
]);

const QUIT_CHORD_RE = /(^|[+\s])(ctrl\+shift\+q|ctrl\+q|alt\+f4|meta\+q|cmd\+q|command\+q)(?=$|[+\s])/i;

export function isQuitChord(text) {
  const t = String(text || "").toLowerCase().replace(/\s+/g, "");
  return /^(ctrl\+shift\+q|ctrl\+q|alt\+f4|meta\+q|cmd\+q|command\+q)$/.test(t);
}

async function callBrokerSocket(method, params, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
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
        const msg = JSON.parse(line);
        if (msg.id === 0) {
          sock.write(JSON.stringify({ id: 1, method, params }) + "\n");
        } else if (msg.id === 1) {
          clearTimeout(timer);
          sock.end();
          resolve(msg);
          return;
        }
      }
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function resolveInkBin() {
  if (process.env.CUA_INK_BIN) return process.env.CUA_INK_BIN;
  const local = path.join(os.homedir(), ".local/bin/cua-ink");
  if (fs.existsSync(local)) return local;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "cua-ink.py");
}

async function runInk(payload) {
  const bin = resolveInkBin();
  const isPy = bin.endsWith(".py");
  const cmd = isPy ? "/usr/bin/python3" : bin;
  const args = isPy ? [bin, JSON.stringify(payload)] : [JSON.stringify(payload)];
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d.toString()));
    p.stderr.on("data", (d) => (err += d.toString()));
    p.on("close", (code) => {
      resolve({ isError: code !== 0, images: undefined, texts: [(out || err || `cua-ink exited ${code}`).trim()] });
    });
  });
}

function simplifyResult(toolName, stepIdx, res) {
  const images = [];
  const texts = [];
  for (const b of res?.content ?? []) {
    if (b?.type === "image" && typeof b.data === "string") {
      fs.mkdirSync(outDir, { recursive: true });
      const ext = b.mimeType === "image/jpeg" ? "jpg" : "png";
      const p = path.join(outDir, `pi-cua-${Date.now()}-${stepIdx}.${ext}`);
      fs.writeFileSync(p, Buffer.from(b.data, "base64"));
      images.push(p);
    } else if (b?.type === "text" && typeof b.text === "string") {
      if (!isImageRefText(b.text)) texts.push(b.text);
    }
  }
  return {
    step: stepIdx,
    tool: toolName,
    isError: Boolean(res?.isError),
    images: images.length ? images : undefined,
    texts: texts.map((t) => (t.length > 8000 ? `${t.slice(0, 8000)}\n...(truncated, total ${t.length} chars)` : t)),
    structuredContent: res?.structuredContent,
  };
}

function isImageRefText(t) {
  try {
    const o = JSON.parse(t);
    return o && typeof o === "object" && o.image_ref && Object.keys(o).length <= 2;
  } catch {
    return false;
  }
}

export function preflightStep(toolName, rawArgs) {
  const args = { ...(rawArgs || {}) };
  const allowQuit = Boolean(args.allow_quit);
  delete args.allow_quit; // 剥离扩展字段，防官方 zod strict schema 拒绝

  // 动作工具默认开启紧凑状态回传（只在与 app_ref 配对时，避免官方返回 unavailable 噪音块）
  if (ACTION_TOOLS_WITH_RETURN_STATE.has(toolName) && args.return_state === undefined) {
    if (args.app_ref !== undefined && args.app_ref !== null) {
      args.return_state = "compact";
    }
  }

  const chordText = toolName === "key" ? args.text : undefined;
  if (!allowQuit && chordText && isQuitChord(chordText)) {
    return {
      refused: {
        isError: true,
        texts: [
          `[refused: quit_hotkey_guard] "${chordText}" 属于退出应用/强制关窗快捷键，本地安全门默认拦截（未发送任何按键）。若确实要关闭指定测试窗口，请显式传 allow_quit: true。`,
        ],
      },
    };
  }
  if (!allowQuit && toolName === "type" && typeof args.text === "string" && args.text.includes("\n")) {
    return {
      warn: `提示：type 文本包含换行符（\\n），在聊天/邮件类应用里换行可能直接触发发送消息。若只是想换行输入请确认目标为纯文本编辑器。`,
      args,
    };
  }
  return { args };
}

const realExit = process.exit.bind(process);
function safeExit(code = 0) {
  process.stdout.write("", () => realExit(code));
}
const IS_DIRECT_RUN = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_DIRECT_RUN) {
await main();
}

async function main() {
  const rawArgv = process.argv.slice(2);
  if (!rawArgv.length) {
    console.error("usage: pi-cua.mjs <toolName> '<json>' | --batch '<[...]>' | act_batch '<{\"steps\":[...]}>' | ink '<{...}>'");
    safeExit(2);
  }

  if (rawArgv[0] === "ink") {
    const payload = JSON.parse(rawArgv[1] || "{}");
    const res = await runInk(payload);
    console.log(JSON.stringify(res, null, 2));
    safeExit(res.isError ? 1 : 0);
  }

  if (rawArgv[0] === "act_batch") {
    const payload = JSON.parse(rawArgv[1] || "{}");
    const r = await callBrokerSocket("act_batch", payload, Number(process.env.CUA_BATCH_TIMEOUT_MS || 90000));
    const ok = r.ok === true;
    console.log(JSON.stringify({
      isError: !ok,
      ok,
      result: r.result,
      error: r.error,
    }, null, 2));
    safeExit(ok ? 0 : 1);
  }

  const isBatch = rawArgv[0] === "--batch";
  const steps = isBatch
    ? JSON.parse(rawArgv[1] || "[]")
    : [{ toolName: rawArgv[0], arguments: JSON.parse(rawArgv[1] || "{}") }];

  if (!steps.length || !steps[0]?.toolName) {
    console.error("invalid tool batch");
    safeExit(2);
  }

  const mod = await import(SERVER_JS);
  const runtime = mod.captureComputerUseRuntimeFromEnvironment({
    ...process.env,
    ZCODE_CUA_PERMISSION_BROKER_SOCKET: socketPath,
  });
  if (!runtime) {
    console.error("failed to create Computer Use runtime");
    safeExit(1);
  }

  const sessionId = process.env.CUA_SESSION_ID || `pi-cua-${process.pid}`;
  const context = {
    sessionId,
    workspacePath: process.cwd(),
    turnId: `turn-${Date.now()}`,
    clientMode: "desktop-continuous",
  };

  const results = [];
  let exitCode = 0;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const pf = preflightStep(s.toolName, s.arguments ?? {});
    if (pf.refused) {
      results.push({ step: i, tool: s.toolName, ...pf.refused });
      exitCode = 1;
      break;
    }
    if (pf.warn) console.error(`[pi-cua warn] step ${i} ${s.toolName}: ${pf.warn}`);
    const args = pf.args ?? s.arguments ?? {};

    // 允许在官方 runtime 工具批中穿插 act_batch（直连 Rust helper）
    if (s.toolName === "act_batch") {
      try {
        const r = await callBrokerSocket("act_batch", args, 90000);
        const ok = r.ok === true;
        results.push({ step: i, tool: "act_batch", isError: !ok, ok, result: r.result, error: r.error });
        if (!ok) { exitCode = 1; if (s.abortOnError !== false) break; }
      } catch (e) {
        results.push({ step: i, tool: "act_batch", error: String(e?.message || e) });
        exitCode = 1;
        break;
      }
      continue;
    }

    let timer;
    try {
      const res = await Promise.race([
        runtime.execute({ toolName: s.toolName, arguments: args, context }),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error(`tool ${s.toolName} timed out after 45s`)), 45000);
        }),
      ]);
      clearTimeout(timer);
      results.push(simplifyResult(s.toolName, i, res));
      if (res?.isError) {
        exitCode = 1;
        if (s.abortOnError !== false) break;
      }
    } catch (err) {
      clearTimeout(timer);
      results.push({ step: i, tool: s.toolName, error: String(err?.message || err) });
      exitCode = 1;
      break;
    }
  }

  // 注意：批量结束后用 runtime.dispose() 清理底层资源并显式 process.exit；
  // 不用 closeSession（node-repl-host 的 closeSession 可能因后台 keep-alive 定时器导致 Node 挂起不退出）。
  await runtime.dispose().catch(() => {});
  console.log(isBatch ? JSON.stringify(results, null, 2) : JSON.stringify(results[0], null, 2));
  safeExit(exitCode);
}
