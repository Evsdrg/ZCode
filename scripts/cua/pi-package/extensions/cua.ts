/**
 * pi 原生 CUA 扩展（pi-package 形态，专为本机 codemode 编排优化）。
 *
 * 与 MCP 版本的区别：
 * - 扩展直接运行在 pi 主进程 Node 环境，直接 import 官方 createComputerUseRuntime，不另起 MCP 子进程；
 * - 工具声明 `exposure: "codemode"` 与 `namespace: cua`，不占用主模型工具表，只在 codemode 脚本中可见；
 * - 声明 `outputSchema` 并返回 `structuredContent`：codemode 脚本拿到的是 JS 对象本身（s.elements / s.receipt / s.image），
 *   且失败（含退出快捷键拦截、用户物理输入抢占）时带 structuredContent 返回，不会向脚本抛异常；
 * - `executionMode: "sequential"` 防止脚本内并行调用争抢同一桌面鼠标/键盘焦点；
 * - `session_start` 显式激活内置 `codemode` 工具（pi 仅对内置 MCP 扩展自动激活 codemode，普通扩展需自行激活），
 *   可用环境变量 `CUA_PI_NO_AUTO_ACTIVATE_CODEMODE=1` 关闭自动激活；
 * - `session_shutdown` 时 dispose 官方 runtime 释放会话与资源。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { drawGridOnImage, probeImageSize, screenToImagePoint } from "./image-grid.mjs";
import { FastCuaRuntime } from "./fast-runtime.mjs";

const lastFrameCacheByPid = new Map();
let lastFrameCacheAny: { windowBounds: number[]; imageWidth: number; imageHeight: number } | null = null;

const SERVER_JS = process.env.ZCODE_NODE_REPL_SERVER_JS ||
  "/opt/ZCode/resources/glm/packages/node-repl-host/dist/mcp/server.js";
const BRIDGE_MODULE = process.env.CUA_PI_BRIDGE_MODULE ||
  "/opt/helloworld/zcode/scripts/cua/pi-cua.mjs";
const HELPER_SOCKET = process.env.ZCODE_CUA_PERMISSION_BROKER_SOCKET ||
  `/tmp/zcode-cua-linux-helper-${process.getuid()}.sock`;
const INK_BIN = process.env.CUA_INK_BIN || path.join(os.homedir(), ".local/bin/cua-ink");

const CUA_NAMESPACE = {
  name: "cua",
  description: "Linux 桌面控制（可见无障碍树、三态增量快照、键鼠、批量动作与屏幕画屏标注）",
  instructions:
    "适用于 codemode 脚本内编排桌面操作。返回值均为对象（含 ok 字段；失败不抛异常，含退出快捷键安全拦截）。\n" +
    "典型流程：get_app_state({app_ref:{pid}}) → 从 s.elements（字段 index/role/title/value/bounds/editable/pressable）用 JS filter/find 选元素 → left_click({target:{type:'element',index}})。\n" +
    "坐标规则（极易混淆，严格区分）：① 优先用元素 index 点击；② left_click 的 target={type:'coordinate',x,y} 中 x,y 是【最近一次带截图 get_app_state 返回图片上的像素坐标】（整数，范围 0..imageWidth-1 / 0..imageHeight-1），不是屏幕逻辑坐标；③ 若要按屏幕逻辑坐标（如元素 bounds 中心）点击，用插件专用的 {type:'screen_coordinate',x,y}（会自动换算成图片坐标）。\n" +
    "对无 AT-SPI 树的目标（如 VirtualBox 虚拟机客户机画面或 Electron 应用）：get_app_state({app_ref:{pid}, overlay_grid:true}) 返回的图片上叠加了图片像素坐标网格，可用 image(s.image) 看图后直接按网格读数用 coordinate 点击；网格只画在返回图片上，不在真实桌面显示。\n" +
    "list_apps 的 hasVisibleWindow=false 表示缩在系统托盘/隐藏进程（无可见窗口坐标），多窗口同类应用看 windowTitle 区分。\n" +
    "菜单与树边界：点顶部菜单栏只选 role='menu'、bounds 非零且与窗口顶部 y 对齐的项（避开 [0,0,0,0] 未展开子项）；GTK/wxWidgets 菜单（如 KiCad）按 Escape 可能关不掉，优先点下拉框外的窗口空白区关闭；Electron 应用（如 VS Code、Winc）若树只有 0~2 个节点，直接走截图+overlay_grid 或快捷键，不要反复重读树找索引。\n" +
    "动作工具默认自动回传动作后紧凑状态（s.treeText / s.elements / s.effectEvidence），无需每步再单独 get_app_state；确定的操作串优先用 act_batch（可传 app_ref 先聚焦窗口，注意 act_batch 的 point 是屏幕逻辑坐标）。\n" +
    "截图通过 s.image 返回，需要模型看图时在脚本内调用 image(s.image)（不要 JSON.stringify s.image，base64 很大）。\n" +
    "用户物理键鼠会抢占并中止 agent 操作（返回 user_takeover），此时应立即停止批量点击并交还控制权，不要盲目重放已部分发送的 act_batch。",
};

const ImageBlock = Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() });
const ElementItem = Type.Object({
  index: Type.Number(),
  role: Type.String(),
  title: Type.Union([Type.String(), Type.Null()]),
  value: Type.Union([Type.String(), Type.Null()]),
  bounds: Type.Array(Type.Number()),
  enabled: Type.Boolean(),
  editable: Type.Boolean(),
  pressable: Type.Boolean(),
  focused: Type.Boolean(),
});

const StateResultSchema = Type.Object({
  ok: Type.Boolean(),
  snapshotMode: Type.String(),
  stateId: Type.Union([Type.String(), Type.Null()]),
  windowTitle: Type.Union([Type.String(), Type.Null()]),
  elementCount: Type.Number(),
  elements: Type.Array(ElementItem),
  treeText: Type.String(),
  image: Type.Union([ImageBlock, Type.Null()]),
  windowBounds: Type.Union([Type.Array(Type.Number()), Type.Null()]),
  imageWidth: Type.Union([Type.Number(), Type.Null()]),
  imageHeight: Type.Union([Type.Number(), Type.Null()]),
});

const ActionResultSchema = Type.Object({
  ok: Type.Boolean(),
  actionSent: Type.Boolean(),
  message: Type.String(),
  effectEvidence: Type.Optional(Type.String()),
  snapshotMode: Type.Optional(Type.String()),
  receipt: Type.Optional(Type.Any()),
  elements: Type.Optional(Type.Array(ElementItem)),
  treeText: Type.Optional(Type.String()),
  image: Type.Union([ImageBlock, Type.Null()]),
});

function compactElements(elements: any[]) {
  if (!Array.isArray(elements)) return [];
  return elements.map((e: any) => ({
    index: typeof e.index === "number" ? e.index : -1,
    role: String(e.role ?? "element"),
    title: e.title ?? null,
    value: typeof e.value === "string" ? e.value.slice(0, 80).replace(/\n/g, "\\n") : null,
    bounds: Array.isArray(e.bounds) ? e.bounds : [0, 0, 0, 0],
    enabled: e.enabled !== false,
    editable: Boolean(e.editable),
    pressable: Boolean(e.pressable),
    focused: Boolean(e.focused),
  }));
}

function parseImageBlock(res: any) {
  for (const b of res?.content ?? []) {
    if (b?.type === "image" && typeof b.data === "string") {
      return { type: "image" as const, data: b.data, mimeType: b.mimeType || "image/jpeg" };
    }
  }
  return null;
}

function parseReceipt(textBlocks: string[]) {
  for (const t of textBlocks) {
    try {
      const o = JSON.parse(t);
      if (o && o.action_receipt) return { receipt: o.action_receipt, actionSent: Boolean(o.action_receipt.action_sent) };
      if (o && typeof o.action_sent === "boolean") return { actionSent: o.action_sent };
    } catch { /* 非 JSON 文本 */ }
  }
  return { receipt: undefined, actionSent: false };
}

function parseErrorText(textBlocks: string[]) {
  for (const t of textBlocks) {
    try {
      const o = JSON.parse(t);
      if (o && o.error) return typeof o.error === "string" ? o.error : JSON.stringify(o.error);
    } catch { /* ignore */ }
  }
  return undefined;
}

function callHelperSocket(method: string, params: any, timeoutMs = 60000): Promise<any> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(HELPER_SOCKET);
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`${method} timeout`)); }, timeoutMs);
    sock.on("connect", () => {
      sock.write(JSON.stringify({ id: 0, method: "authenticate", params: { clientApiVersion: 3 } }) + "\n");
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.id === 0) sock.write(JSON.stringify({ id: 1, method, params }) + "\n");
        else if (m.id === 1) { clearTimeout(timer); sock.end(); resolve(m); return; }
      }
    });
    sock.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

function runInk(payload: any): Promise<any> {
  return new Promise((resolve) => {
    const p = spawn(INK_BIN, [JSON.stringify(payload)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d.toString()));
    p.on("close", (code) => {
      try { resolve(JSON.parse(out.trim())); } catch { resolve({ ok: code === 0, raw: out.trim() }); }
    });
  });
}

export default async function cuaPlugin(pi: ExtensionAPI) {
  let rtPromise: Promise<any> | null = null;
  // 在扩展异步工厂内完成 preflightStep 绑定（pi 会等待工厂 Promise resolve 后才进入 session_start），
  // 保证任何工具在首次 getRuntime() 之前就使用安全门前也不会出现未定义引用。
  const bridge = await import(pathToFileURL(BRIDGE_MODULE).href);
  const preflightStep = bridge.preflightStep;
  // 默认走插件直连快路径（常驻双通道 socket，无官方 ActionSettler 固定睡眠）；
  // CUA_PI_OFFICIAL_RUNTIME=1 时回退原官方 rt.execute 路径用于 A/B 对照与紧急回退。
  const useOfficialRuntime = process.env.CUA_PI_OFFICIAL_RUNTIME === "1";
  const fastRt = new FastCuaRuntime({ helperSocket: HELPER_SOCKET });

  function getRuntime() {
    if (!rtPromise) {
      rtPromise = (async () => {
        const mod = await import(pathToFileURL(SERVER_JS).href);
        const rt = mod.captureComputerUseRuntimeFromEnvironment({
          ...process.env,
          ZCODE_CUA_PERMISSION_BROKER_SOCKET: HELPER_SOCKET,
        });
        if (!rt) throw new Error("CUA runtime init failed: broker socket env unavailable");
        return rt;
      })();
      rtPromise.catch(() => { rtPromise = null; });
    }
    return rtPromise;
  }

  // pi 的内置 codemode 默认 defaultActive:false，且只有内置 MCP 扩展会自动激活它。
  // 原生扩展提供 codemode 专用工具时必须在会话开始时激活 codemode，否则模型看不到入口。
  pi.on("session_start", () => {
    if (process.env.CUA_PI_NO_AUTO_ACTIVATE_CODEMODE === "1") return;
    const active = pi.getActiveTools();
    if (!active.includes("codemode")) {
      pi.setActiveTools([...active, "codemode"]);
    }
  });

  pi.on("session_shutdown", async () => {
    fastRt.dispose();
    if (rtPromise) {
      const rt = await rtPromise.catch(() => null);
      rtPromise = null;
      if (rt?.dispose) await rt.dispose().catch(() => {});
    }
  });

  async function runOfficial(toolName: string, args: any, ctx: any) {
    const rt = await getRuntime();
    const sessionId = ctx?.sessionManager?.getSessionId?.() || `pi-ext-cua-${process.pid}`;
    return rt.execute({
      toolName,
      arguments: args,
      context: {
        sessionId: String(sessionId),
        workspacePath: ctx?.cwd || process.cwd(),
        turnId: `turn-${Date.now()}`,
        clientMode: "desktop-continuous",
      },
    });
  }

  async function toStateResult(res: any) {
    const textBlocks = (res?.content ?? []).filter((b: any) => b.type === "text" && typeof b.text === "string").map((b: any) => b.text);
    const sc = res?.structuredContent ?? {};
    const cleanTexts = textBlocks.filter((t: string) => !t.trim().startsWith('{"image_ref"'));
    const treeText = cleanTexts.join("\n").slice(0, 14000);
    const err = parseErrorText(textBlocks);
    const elements = compactElements(sc.elements);
    const rawWb = sc.window?.bounds;
    let windowBounds: number[] | null = (Array.isArray(rawWb) && rawWb.length >= 4 && rawWb.every((n: any) => typeof n === "number"))
      ? rawWb.slice(0, 4)
      : null;
    if (!windowBounds) {
      const frame = elements.find((e) => /^(frame|window)$/i.test(e.role) && e.bounds[2] > 0);
      if (frame) windowBounds = frame.bounds;
    }
    const image = parseImageBlock(res);
    const imgSize = await probeImageSize(image);
    const imageWidth = imgSize?.width ?? null;
    const imageHeight = imgSize?.height ?? null;
    if (windowBounds && imageWidth && imageHeight) {
      const info = { windowBounds, imageWidth, imageHeight };
      lastFrameCacheAny = info;
      const pid = Number(sc?.app?.pid);
      if (Number.isFinite(pid) && pid > 0) lastFrameCacheByPid.set(pid, info);
    }
    return {
      ok: !res?.isError && !err,
      snapshotMode: sc.snapshot_mode || sc.snapshotMode || "full",
      stateId: sc.state_id ?? null,
      windowTitle: sc.window?.title ?? null,
      elementCount: elements.length,
      elements,
      treeText: err ? `${err}\n${treeText}` : treeText,
      image,
      windowBounds,
      imageWidth,
      imageHeight,
    };
  }

  function toActionResult(res: any) {
    const textBlocks = (res?.content ?? []).filter((b: any) => b.type === "text" && typeof b.text === "string").map((b: any) => b.text);
    const { receipt, actionSent } = parseReceipt(textBlocks);
    const err = parseErrorText(textBlocks);
    const sc = res?.structuredContent ?? {};
    const nonJsonTexts = textBlocks.filter((t: string) => {
      try { JSON.parse(t); return false; } catch { return true; }
    });
    const message = err || nonJsonTexts.join("\n") || (actionSent ? "ok" : "failed");
    const out: any = {
      ok: !res?.isError && !err,
      actionSent,
      message: message.slice(0, 400),
      image: parseImageBlock(res),
    };
    if (receipt?.effect_evidence) out.effectEvidence = receipt.effect_evidence;
    if (receipt) out.receipt = receipt;
    if (sc.snapshot_mode) out.snapshotMode = sc.snapshot_mode;
    if (Array.isArray(sc.elements)) out.elements = compactElements(sc.elements);
    if (nonJsonTexts.length) out.treeText = nonJsonTexts.join("\n").slice(0, 6000);
    return out;
  }

  const ORCHESTRATION_GUIDELINE =
    "编排规则：把一个桌面任务的多步操作（如 get_app_state → left_click → press_key → type_text → press_key）写在同一个 codemode 脚本里连续 await 执行并记录关键结果后再 return，不要每做一步就结束脚本再起新脚本；动作返回对象已含紧凑状态，无需每步再单独观察。";

  const common = {
    exposure: "codemode" as const,
    namespace: CUA_NAMESPACE,
    executionMode: "sequential" as const,
  };

  const ctxOf = (c: any) => c;

  pi.registerTool({
    ...common,
    name: "cua__list_apps",
    label: "CUA list_apps",
    description: "列出当前运行的应用（返回 apps 数组，含 pid/name/active，以及插件补充的 hasVisibleWindow（false 表示缩在系统托盘或隐藏）和 windowTitle）。",
    parameters: Type.Object({}),
    outputSchema: Type.Object({ ok: Type.Boolean(), apps: Type.Array(Type.Any()) }),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const res = await runOfficial("list_apps", {}, ctxOf(ctx));
      const txt = (res?.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
      let apps: any[] = [];
      try { const a = JSON.parse(txt); if (Array.isArray(a)) apps = a; } catch { /* ignore */ }
      // 合并 helper 直连的窗口可见性信息（官方 list_apps 只透传 pid/name 等少数字段，会丢掉托盘标识与窗口标题）。
      const visMap = new Map<number, { hasVisibleWindow: boolean; windowTitle: string | null; active: boolean }>();
      try {
        const hr = await callHelperSocket("list_applications", {}, 3000);
        const arr = Array.isArray(hr?.result) ? hr.result : [];
        for (const it of arr) {
          if (typeof it?.pid === "number") {
            visMap.set(it.pid, {
              hasVisibleWindow: it.has_visible_window !== false,
              windowTitle: typeof it.window_title === "string" && it.window_title.length > 0 ? it.window_title : null,
              active: Boolean(it.active),
            });
          }
        }
      } catch { /* helper socket 不可用时默认 hasVisibleWindow=true，不影响官方 list_apps */ }
      const enriched = apps.map((a: any) => {
        const v = typeof a?.pid === "number" ? visMap.get(a.pid) : undefined;
        return {
          ...a,
          hasVisibleWindow: v ? v.hasVisibleWindow : true,
          windowTitle: v ? v.windowTitle : null,
          ...(v ? { active: v.active } : {}),
        };
      });
      const sc = { ok: !res?.isError, apps: enriched };
      return { content: [{ type: "text" as const, text: JSON.stringify(enriched.map((a: any) => ({ pid: a.pid, name: a.name, hasVisibleWindow: a.hasVisibleWindow, windowTitle: a.windowTitle }))) }], details: sc, structuredContent: sc, ...(res?.isError ? { isError: true } : {}) };
    },
  });

  pi.registerTool({
    ...common,
    name: "cua__get_app_state",
    label: "CUA get_app_state",
    description: "观察目标应用窗口：返回 s.elements（结构化元素数组）、s.treeText（可读树摘要）、s.image（截图块，用 image(s.image) 展示给模型）、s.windowBounds（窗口屏幕矩形）与 s.imageWidth/imageHeight（图片像素宽高）。传 overlay_grid:true 可在返回图片上叠加像素坐标网格标尺（仅叠在图片上，不在桌面显示），方便给无控件树的客户机画面精准读坐标。支持增量快照。",
    promptGuidelines: [ORCHESTRATION_GUIDELINE],
    parameters: Type.Object({
      app_ref: Type.Object({}, { description: "目标应用标识，如 {pid: 12345}" }),
      include_screenshot: Type.Optional(Type.Boolean({ description: "是否附带窗口截图，默认 true" })),
      disable_diffing: Type.Optional(Type.Boolean({ description: "强制全量树，默认 false" })),
      overlay_grid: Type.Optional(Type.Boolean({ description: "仅在返回给模型的截图上叠加图片像素坐标网格（不在真实桌面显示），默认 false" })),
    }),
    outputSchema: StateResultSchema,
    async execute(_id, params: any, _signal, _onUpdate, ctx) {
      if (!useOfficialRuntime) {
        const sc = await fastRt.getAppState(params);
        return { content: [{ type: "text" as const, text: sc.treeText }, ...(sc.image ? [sc.image] : [])], details: { ok: sc.ok, elementCount: sc.elementCount }, structuredContent: sc, ...(sc.ok ? {} : { isError: true }) };
      }
      const { overlay_grid, ...restParams } = params;
      const args = { include_screenshot: true, ...restParams };
      const res = await runOfficial("get_app_state", args, ctxOf(ctx));
      const sc = await toStateResult(res);
      if (overlay_grid && sc.image) {
        const g = await drawGridOnImage(sc.image);
        if (g.image) sc.image = g.image;
        if (g.gridApplied) {
          sc.treeText += `\n[overlay_grid] 网格数字为图片像素坐标（图片 ${sc.imageWidth}x${sc.imageHeight}），可直接作为 left_click 的 target:{type:'coordinate',x,y}。`;
        }
      }
      return { content: [{ type: "text" as const, text: sc.treeText }, ...(sc.image ? [sc.image] : [])], details: { ok: sc.ok, elementCount: sc.elementCount }, structuredContent: sc, ...(res?.isError ? { isError: true } : {}) };
    },
  });

  pi.registerTool({
    ...common,
    name: "cua__left_click",
    label: "CUA left_click",
    description: "点击元素或坐标。target 三种形式：① {type:'element',index}（有控件树的元素优先用此项）；② {type:'coordinate',x,y}：x,y 为【最近一次带截图 get_app_state 返回图片上的像素坐标】（整数，0..imageWidth-1 / 0..imageHeight-1；若开了 overlay_grid 可直接读网格数字），默认 strategy='event' 纯坐标注入；③ {type:'screen_coordinate',x,y}：【屏幕逻辑坐标】（如按元素 bounds 中心计算时使用），插件自动按最近截图几何换算成图片像素坐标再点击；坐标超出目标窗口矩形时 fail-closed 拒绝（不发送点击）。默认自动回传紧凑复观察。",
    parameters: Type.Object({
      target: Type.Object({}, { description: "元素目标或坐标目标（coordinate 用图片像素坐标；screen_coordinate 用屏幕逻辑坐标）" }),
      app_ref: Type.Optional(Type.Object({})),
      modifiers: Type.Optional(Type.String()),
      strategy: Type.Optional(Type.String()),
      return_state: Type.Optional(Type.String()),
    }),
    outputSchema: ActionResultSchema,
    async execute(_id, params: any, _signal, _onUpdate, ctx) {
      const pfParams: any = { ...params };
      const t = params.target;
      if (t && t.type === "screen_coordinate") {
        const pid = params.app_ref?.pid;
        const cached = (typeof pid === "number" ? lastFrameCacheByPid.get(pid) : undefined) || lastFrameCacheAny;
        const pt = cached
          ? screenToImagePoint(t.x, t.y, cached.windowBounds, cached.imageWidth, cached.imageHeight)
          : null;
        if (!pt) {
          const msg = cached
            ? `screen_coordinate 坐标 (${t.x}, ${t.y}) 不在目标窗口矩形 [${cached.windowBounds.join(", ")}] 内（或对应元素 bounds 为 [0,0,0,0] 隐藏子项），已拒绝点击且未发送任何鼠标事件。请确认所选元素 bounds 非零可见，或改用 overlay_grid 图片像素坐标点击。`
            : "screen_coordinate 需要先调用带截图的 get_app_state({include_screenshot:true}) 以获取窗口矩形与图片尺寸缓存（当前无可用缓存帧，未发送点击）。";
          const sc = { ok: false, actionSent: false, message: msg, image: null };
          return { content: [{ type: "text" as const, text: sc.message }], details: sc, structuredContent: sc, isError: true };
        }
        pfParams.target = { type: "coordinate", x: pt.x, y: pt.y };
      }
      if (pfParams.target && pfParams.target.type === "coordinate" && pfParams.strategy === undefined) {
        pfParams.strategy = "event";
      }
      const pf = preflightStep("left_click", pfParams);
      if (pf.refused) {
        const sc = { ok: false, actionSent: false, message: pf.refused.texts.join("\n"), image: null };
        return { content: [{ type: "text" as const, text: sc.message }], details: sc, structuredContent: sc, isError: true };
      }
      if (!useOfficialRuntime) {
        const sc = await fastRt.leftClick(pf.args);
        return { content: [{ type: "text" as const, text: sc.message }], details: { ok: sc.ok }, structuredContent: sc, ...(sc.ok ? {} : { isError: true }) };
      }
      const res = await runOfficial("left_click", pf.args, ctxOf(ctx));
      const sc = toActionResult(res);
      return { content: [{ type: "text" as const, text: sc.message }], details: { ok: sc.ok }, structuredContent: sc, ...(sc.ok ? {} : { isError: true }) };
    },
  });

  pi.registerTool({
    ...common,
    name: "cua__type_text",
    label: "CUA type_text",
    description: "输入文本（支持中文）。带 app_ref 时自动聚焦目标应用；默认自动回传紧凑复观察。",
    parameters: Type.Object({
      text: Type.String(),
      app_ref: Type.Optional(Type.Object({})),
      target: Type.Optional(Type.Object({})),
      strategy: Type.Optional(Type.String()),
      return_state: Type.Optional(Type.String()),
    }),
    outputSchema: ActionResultSchema,
    async execute(_id, params: any, _signal, _onUpdate, ctx) {
      const pf = preflightStep("type", params);
      if (pf.refused) {
        const sc = { ok: false, actionSent: false, message: pf.refused.texts.join("\n"), image: null };
        return { content: [{ type: "text" as const, text: sc.message }], details: sc, structuredContent: sc, isError: true };
      }
      if (!useOfficialRuntime) {
        const sc = await fastRt.typeText(pf.args);
        if (pf.warn && sc.ok) sc.message = `${pf.warn}\n${sc.message}`;
        return { content: [{ type: "text" as const, text: sc.message }], details: { ok: sc.ok }, structuredContent: sc, ...(sc.ok ? {} : { isError: true }) };
      }
      const realRes = await runOfficial("type", pf.args, ctxOf(ctx));
      const sc = toActionResult(realRes);
      if (pf.warn && sc.ok) sc.message = `${pf.warn}\n${sc.message}`;
      return { content: [{ type: "text" as const, text: sc.message }], details: { ok: sc.ok }, structuredContent: sc, ...(sc.ok ? {} : { isError: true }) };
    },
  });

  pi.registerTool({
    ...common,
    name: "cua__press_key",
    label: "CUA press_key",
    description: "按键盘键或组合键（Return、Tab、ctrl+a、ctrl+s 等）。带 app_ref 自动聚焦。退出快捷键默认拒绝（返回 ok=false），需 allow_quit=true 放行。默认回传紧凑复观察。",
    parameters: Type.Object({
      text: Type.String(),
      app_ref: Type.Optional(Type.Object({})),
      return_state: Type.Optional(Type.String()),
      allow_quit: Type.Optional(Type.Boolean()),
    }),
    outputSchema: ActionResultSchema,
    async execute(_id, params: any, _signal, _onUpdate, ctx) {
      const pf = preflightStep("key", params);
      if (pf.refused) {
        const sc = { ok: false, actionSent: false, message: pf.refused.texts.join("\n"), image: null };
        return { content: [{ type: "text" as const, text: sc.message }], details: sc, structuredContent: sc, isError: true };
      }
      if (!useOfficialRuntime) {
        const sc = await fastRt.pressKey(pf.args);
        return { content: [{ type: "text" as const, text: sc.message }], details: { ok: sc.ok }, structuredContent: sc, ...(sc.ok ? {} : { isError: true }) };
      }
      const res = await runOfficial("key", pf.args, ctxOf(ctx));
      const sc = toActionResult(res);
      return { content: [{ type: "text" as const, text: sc.message }], details: { ok: sc.ok }, structuredContent: sc, ...(sc.ok ? {} : { isError: true }) };
    },
  });

  pi.registerTool({
    ...common,
    name: "cua__act_batch",
    label: "CUA act_batch",
    description: "在本机一次连续执行 1~16 步动作（click/press_key/type_text/scroll/wait），可传 app_ref 先激活目标窗口。返回 completedSteps/totalSteps 与每步明细；用户物理输入中途接管会提前中止。传 return_state:'compact'|'full' 可在批结束后同一次调用直接带回末尾元素树/截图，省去再单独调 get_app_state。",
    promptGuidelines: [ORCHESTRATION_GUIDELINE],
    parameters: Type.Object({
      steps: Type.Array(Type.Object({}, { description: "动作步骤，如 {op:'press_key',text:'ctrl+s'} 或 {op:'type_text',text:'...'}" })),
      app_ref: Type.Optional(Type.Object({})),
      return_state: Type.Optional(Type.String({ description: "批结束是否附带目标窗口状态：none（默认）/ compact（元素树）/ full（元素树+截图）" })),
    }),
    outputSchema: Type.Object({
      ok: Type.Boolean(),
      completedSteps: Type.Number(),
      totalSteps: Type.Number(),
      steps: Type.Array(Type.Any()),
      elapsedMs: Type.Number(),
      errorCode: Type.String(),
      errorMessage: Type.String(),
      elements: Type.Optional(Type.Array(ElementItem)),
      treeText: Type.Optional(Type.String()),
      snapshotMode: Type.Optional(Type.String()),
      image: Type.Optional(Type.Union([ImageBlock, Type.Null()])),
    }),
    async execute(_id, params: any) {
      try {
        // act_batch 参数只下发 steps / app_ref，剔除插件专用的 return_state（避免 helper 收到多余字段）
        const { return_state: retState, ...batchParams } = params;
        const r = await callHelperSocket("act_batch", batchParams, 90000);
        const rr = r.result || {};
        const sc: any = {
          ok: r.ok === true,
          completedSteps: rr.completed_steps ?? 0,
          totalSteps: rr.total_steps ?? params.steps?.length ?? 0,
          steps: Array.isArray(rr.steps) ? rr.steps : [],
          elapsedMs: Number(rr.elapsed_ms ?? 0),
          errorCode: r.error?.code ?? "",
          errorMessage: r.error?.message ?? "",
        };
        if (sc.ok && (retState === "compact" || retState === "full") && params.app_ref?.pid) {
          await new Promise((res) => setTimeout(res, 40));
          const obs = await fastRt.getAppState({ app_ref: params.app_ref, include_screenshot: retState === "full" });
          if (obs.ok) {
            sc.elements = obs.elements;
            sc.treeText = obs.treeText;
            sc.snapshotMode = obs.snapshotMode;
            sc.image = obs.image;
          }
        }
        return { content: [{ type: "text" as const, text: JSON.stringify({ ...sc, elements: undefined, image: undefined }) }], details: { ok: sc.ok }, structuredContent: sc, ...(sc.ok ? {} : { isError: true }) };
      } catch (e: any) {
        const sc = { ok: false, completedSteps: 0, totalSteps: params.steps?.length ?? 0, steps: [], elapsedMs: 0, errorCode: "transport_error", errorMessage: String(e?.message || e) };
        return { content: [{ type: "text" as const, text: sc.errorMessage }], details: sc, structuredContent: sc, isError: true };
      }
    },
  });

  pi.registerTool({
    ...common,
    name: "cua__ink",
    label: "CUA ink",
    description: "本地 Overlay 画屏标注：{cmd:'box'|'arrow'|'label'|'clear'|'list', ...}（参数如 x,y,w,h 或 x1,y1,x2,y2、color、label/text、ttl_ms）。鼠标完全穿透。",
    parameters: Type.Object({}, { additionalProperties: true }),
    outputSchema: Type.Object({ ok: Type.Boolean(), detail: Type.Any() }),
    async execute(_id, params: any) {
      const detail = await runInk(params);
      const sc = { ok: Boolean(detail?.ok), detail };
      return { content: [{ type: "text" as const, text: JSON.stringify(sc) }], details: sc, structuredContent: sc, ...(sc.ok ? {} : { isError: true }) };
    },
  });

  pi.registerCommand("cua-status", {
    description: "检查本机 CUA helper 在线状态与官方 runtime 初始化情况",
    handler: async (_args, ctx) => {
      try {
        const info = await callHelperSocket("broker_info", {}, 5000);
        const msg = `CUA helper 在线 (socket=${HELPER_SOCKET})，broker_info keys=${Object.keys(info?.result || {}).join(",") || "ok"}`;
        if (ctx.hasUI) ctx.ui.notify(msg, "info"); else process.stdout.write(msg + "\n");
      } catch (e: any) {
        const msg = `CUA helper 不可达: ${e?.message || e}`;
        if (ctx.hasUI) ctx.ui.notify(msg, "error"); else process.stderr.write(msg + "\n");
      }
    },
  });
}
