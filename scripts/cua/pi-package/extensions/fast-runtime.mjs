/**
 * CUA 插件直连快路径运行时（spec 第 31 节方案 A）。
 *
 * 不走官方闭源 node-repl-host rt.execute 的 ActionSettler 固定睡眠与多连接放大：
 * - 常驻两条 helper socket 连接：action 通道严格串行派发动作，read 通道独立用于观察；
 * - 已发出的请求断线绝不盲目重放（返回 transportClosed 失败）；
 * - 元素索引优先用 AT-SPI native token 调 element_perform_action（无需抢前台焦点），
 *   失败且确认未发出鼠标事件时回退元素 bounds 中心坐标点击（带 expected_pid 遮挡保护）；
 * - 坐标目标按最近观察的 pointerRect 与 imageWidth/imageHeight 精确换算为屏幕逻辑坐标；
 * - 紧凑复观察复用 helper capture_app 原生 snapshot_mode（full/delta/no_change）与三态结果。
 */
import net from "node:net";
import { drawGridOnImage, probeImageSize, screenToImagePoint } from "./image-grid.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class PersistentChannel {
  constructor(socketPath, label) {
    this.socketPath = socketPath;
    this.label = label;
    this.cur = null; // { sock, pending: Map, nextId: number }
    this.connecting = null;
  }

  _isOpen() {
    return this.cur && !this.cur.sock.destroyed;
  }

  async ensureOpen() {
    if (this._isOpen()) return this.cur;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      let hsBuf = "";
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`${this.label} connect/auth timeout`));
      }, 5000);

      const failHs = (e) => {
        clearTimeout(timer);
        try { sock.destroy(); } catch {}
        reject(e);
      };
      sock.once("error", failHs);
      sock.on("connect", () => {
        sock.write(JSON.stringify({ id: 0, method: "authenticate", params: { clientApiVersion: 3 } }) + "\n");
      });
      const onHsData = (chunk) => {
        hsBuf += chunk.toString("utf8");
        let idx;
        while ((idx = hsBuf.indexOf("\n")) >= 0) {
          const line = hsBuf.slice(0, idx); hsBuf = hsBuf.slice(idx + 1);
          if (!line.trim()) continue;
          let m;
          try { m = JSON.parse(line); } catch { continue; }
          if (m.id === 0) {
            clearTimeout(timer);
            sock.off("error", failHs);
            sock.off("data", onHsData);
            if (m.ok !== true) {
              sock.destroy();
              reject(new Error(`${this.label} authenticate rejected`));
              return;
            }
            const cur = { sock, pending: new Map(), nextId: 1, buf: hsBuf };
            this.cur = cur;
            const onData = (d) => this._onData(cur, d);
            sock.on("data", onData);
            const onDead = (reason) => {
              if (this.cur === cur) this.cur = null;
              for (const [, p] of cur.pending) {
                clearTimeout(p.timer);
                const err = new Error(`${this.label} socket closed: ${String(reason?.message || reason || "closed")}`);
                err.transportClosed = true;
                p.reject(err);
              }
              cur.pending.clear();
            };
            sock.on("close", (e) => onDead(e));
            sock.on("error", (e) => onDead(e));
            resolve(cur);
            return;
          }
        }
      };
      sock.on("data", onHsData);
    });
    this.connecting.finally(() => { this.connecting = null; }).catch(() => {});
    return this.connecting;
  }

  _onData(cur, chunk) {
    cur.buf += chunk.toString("utf8");
    let idx;
    while ((idx = cur.buf.indexOf("\n")) >= 0) {
      const line = cur.buf.slice(0, idx); cur.buf = cur.buf.slice(idx + 1);
      if (!line.trim()) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      const p = cur.pending.get(m.id);
      if (p) {
        cur.pending.delete(m.id);
        clearTimeout(p.timer);
        p.resolve(m);
      }
    }
  }

  async call(method, params, timeoutMs = 30000) {
    const cur = await this.ensureOpen();
    return new Promise((resolve, reject) => {
      const id = cur.nextId++;
      const timer = setTimeout(() => {
        if (cur.pending.has(id)) {
          cur.pending.delete(id);
          const err = new Error(`${method} timeout after ${timeoutMs}ms`);
          err.timedOut = true;
          reject(err);
        }
      }, timeoutMs);
      cur.pending.set(id, { resolve, reject, timer });
      cur.sock.write(JSON.stringify({ id, method, params }) + "\n", (err) => {
        if (err && cur.pending.has(id)) {
          cur.pending.delete(id);
          clearTimeout(timer);
          err.transportClosed = true;
          reject(err);
        }
      });
    });
  }

  close() {
    if (this.cur) {
      try { this.cur.sock.destroy(); } catch {}
      this.cur = null;
    }
  }
}

export class HelperClientPool {
  constructor(socketPath) {
    this.actionCh = new PersistentChannel(socketPath, "action");
    this.readCh = new PersistentChannel(socketPath, "read");
    this.actionTail = Promise.resolve();
  }

  action(method, params, timeoutMs = 30000) {
    const run = () => this.actionCh.call(method, params, timeoutMs);
    const next = this.actionTail.then(run, run);
    this.actionTail = next.catch(() => {});
    return next;
  }

  read(method, params, timeoutMs = 30000) {
    return this.readCh.call(method, params, timeoutMs);
  }

  close() {
    this.actionCh.close();
    this.readCh.close();
  }
}

function compactElements(elements) {
  if (!Array.isArray(elements)) return [];
  return elements.map((e, i) => ({
    index: typeof e.index === "number" ? e.index : i,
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

function errTextFromWire(r, fallback) {
  if (r && r.error && r.error.message) return String(r.error.message);
  return fallback || "helper request failed";
}

function actionSentFromWire(r) {
  if (r?.result && typeof r.result.action_sent === "boolean") return r.result.action_sent;
  if (r?.error?.details && typeof r.error.details.action_sent === "boolean") return r.error.details.action_sent;
  return false;
}

export class FastCuaRuntime {
  constructor({ helperSocket }) {
    this.pool = new HelperClientPool(helperSocket);
    this.obsByPid = new Map(); // pid -> { windowBounds, pointerRect, imageWidth, imageHeight, stateId, rawElements }
    this.lastPid = null;
  }

  dispose() {
    this.pool.close();
  }

  _rawToState(res, includeImageBlock, extraNote = "") {
    const rawEls = Array.isArray(res.elements) ? res.elements : [];
    const indexedRaw = rawEls.map((e, i) => ({ ...e, index: i }));
    const elements = compactElements(indexedRaw);
    const wb = res.window?.bounds;
    const windowBounds = Array.isArray(wb) && wb.length >= 4 ? wb.slice(0, 4) : null;
    let image = null;
    if (includeImageBlock && res.screenshot && typeof res.screenshot.data === "string") {
      image = { type: "image", data: res.screenshot.data, mimeType: "image/png" };
    }
    const pid = Number(res.app?.pid);
    const snapMode = res.snapshot_mode || "full";
    let body;
    if (snapMode === "no_change") {
      body = `[no_change] 自上次观察以来控件树未变化（共 ${elements.length} 个元素，索引与 bounds 完全不变）${extraNote}`;
    } else {
      let content = typeof res.content === "string" ? res.content : "";
      // helper content 首行是 "App: name (pid N)"，保留元素缩进行即可，首行换成带 window_id 的统一格式
      content = content.replace(/^App:[^\n]*\n/, "");
      const ch = res.changes ? ` changes=${JSON.stringify(res.changes).slice(0, 180)}` : "";
      body = `snapshot_mode=${snapMode}${ch}\n${content}${extraNote}`;
    }
    const treeText = `${body}`.slice(0, 14000);
    return { pid, snapMode, stateId: res.state_id ?? null, elements, rawElements: indexedRaw, windowBounds, image, treeText, res };
  }

  async getAppState(args) {
    const includeShot = args.include_screenshot !== false;
    const params = {
      app_ref: args.app_ref || {},
      include_screenshot: includeShot,
      force_full: args.disable_diffing === true,
    };
    let r;
    try {
      r = await this.pool.read("capture_app", params, 30000);
    } catch (e) {
      const msg = String(e?.message || e);
      return { ok: false, snapshotMode: "full", stateId: null, windowTitle: null, elementCount: 0, elements: [], treeText: msg, image: null, windowBounds: null, imageWidth: null, imageHeight: null };
    }
    if (!r || r.ok !== true || !r.result) {
      const msg = errTextFromWire(r, "capture_app failed");
      return { ok: false, snapshotMode: "full", stateId: null, windowTitle: null, elementCount: 0, elements: [], treeText: msg, image: null, windowBounds: null, imageWidth: null, imageHeight: null };
    }
    const st = this._rawToState(r.result, includeShot);
    const pr = st.res.pointer;
    const pointerRect = pr && Number(pr.width) > 0 && Number(pr.height) > 0
      ? [Number(pr.x), Number(pr.y), Number(pr.width), Number(pr.height)]
      : st.windowBounds;
    const imgSize = await probeImageSize(st.image);
    const imageWidth = imgSize?.width ?? null;
    const imageHeight = imgSize?.height ?? null;

    let image = st.image;
    let treeText = st.treeText;
    if (args.overlay_grid && image) {
      const g = await drawGridOnImage(image);
      if (g.image) image = g.image;
      if (g.gridApplied) treeText += `\n[overlay_grid] 网格数字为图片像素坐标（图片 ${imageWidth}x${imageHeight}），可直接作为 left_click 的 target:{type:'coordinate',x,y}。`;
    }

    if (Number.isFinite(st.pid) && st.pid > 0) {
      const prev = this.obsByPid.get(st.pid);
      this.obsByPid.set(st.pid, {
        windowBounds: st.windowBounds || prev?.windowBounds || null,
        pointerRect: st.image ? (pointerRect || prev?.pointerRect || st.windowBounds) : (prev?.pointerRect || pointerRect || st.windowBounds),
        imageWidth: imageWidth ?? prev?.imageWidth ?? null,
        imageHeight: imageHeight ?? prev?.imageHeight ?? null,
        stateId: st.stateId,
        rawElements: st.rawElements,
      });
      this.lastPid = st.pid;
    }

    return {
      ok: true,
      snapshotMode: st.snapMode,
      stateId: st.stateId,
      windowTitle: st.res.window?.title ?? null,
      elementCount: st.elements.length,
      elements: st.elements,
      treeText,
      image,
      windowBounds: st.windowBounds,
      imageWidth,
      imageHeight,
    };
  }

  _resolvePid(explicitRef) {
    if (typeof explicitRef?.pid === "number") return explicitRef.pid;
    return this.lastPid;
  }

  _imagePixelToScreen(cached, ix, iy) {
    const pr = cached.pointerRect || cached.windowBounds;
    if (!pr || !(cached.imageWidth > 0) || !(cached.imageHeight > 0)) return null;
    if (!Number.isInteger(ix) || !Number.isInteger(iy)) return null;
    if (ix < 0 || ix >= Math.floor(cached.imageWidth) || iy < 0 || iy >= Math.floor(cached.imageHeight)) return null;
    const sx = pr[0] + (ix + 0.5) * (pr[2] / cached.imageWidth);
    const sy = pr[1] + (iy + 0.5) * (pr[3] / cached.imageHeight);
    return { x: Math.round(sx * 100) / 100, y: Math.round(sy * 100) / 100 };
  }

  async _observeAfter(pid, returnState, kind, beforeStateId, modifiersNote = "") {
    if (returnState === "none" || (!pid && returnState !== "none")) {
      return { effectEvidence: "unknown" };
    }
    await sleep(kind === "click" ? 80 : 30);
    let r;
    try {
      r = await this.pool.read("capture_app", { app_ref: { pid }, include_screenshot: returnState === "full" }, 20000);
    } catch {
      return { effectEvidence: "unknown" };
    }
    if (!r || r.ok !== true || !r.result) return { effectEvidence: "unknown" };
    const st = this._rawToState(r.result, returnState === "full");
    const pr = st.res.pointer;
    const pointerRect = pr && Number(pr.width) > 0 ? [Number(pr.x), Number(pr.y), Number(pr.width), Number(pr.height)] : st.windowBounds;
    const imgSize = await probeImageSize(st.image);
    if (Number.isFinite(st.pid) && st.pid > 0) {
      const prev = this.obsByPid.get(st.pid);
      this.obsByPid.set(st.pid, {
        windowBounds: st.windowBounds || prev?.windowBounds || null,
        pointerRect: st.image ? (pointerRect || prev?.pointerRect || st.windowBounds) : (prev?.pointerRect || pointerRect || st.windowBounds),
        imageWidth: imgSize?.width ?? prev?.imageWidth ?? null,
        imageHeight: imgSize?.height ?? prev?.imageHeight ?? null,
        stateId: st.stateId,
        rawElements: st.rawElements,
      });
    }
    let effectEvidence = "changed";
    if (st.snapMode === "no_change") effectEvidence = "no_change";
    else if (beforeStateId && st.stateId === beforeStateId) effectEvidence = "no_change";
    return { effectEvidence, snapshotMode: st.snapMode, elements: st.elements, treeText: st.treeText, image: st.image || null };
  }

  async _dispatchClickPoint(pt, strategy, expectedPid, modifiers) {
    const params = { point: { x: pt.x, y: pt.y }, strategy: strategy || "event", clicks: 1 };
    if (typeof expectedPid === "number") params.expected_pid = expectedPid;
    if (modifiers) params.modifiers = modifiers;
    try {
      return await this.pool.action("click", params, 30000);
    } catch (e) {
      return { ok: false, error: { message: String(e?.message || e), details: { action_sent: false } } };
    }
  }

  async leftClick(params) {
    const t = params.target || {};
    const returnState = params.return_state || "compact";
    const modifiers = params.modifiers || undefined;
    const explicitPid = typeof params.app_ref?.pid === "number" ? params.app_ref.pid : undefined;
    const pid = this._resolvePid(params.app_ref);
    const cached = pid != null ? this.obsByPid.get(pid) : undefined;
    const beforeStateId = cached?.stateId ?? null;

    let actionResp = null;
    let usedStrategy = "";

    if (t.type === "element") {
      const idx = Number(t.index);
      if (!cached || !Number.isInteger(idx) || idx < 0 || idx >= cached.rawElements.length) {
        return { ok: false, actionSent: false, message: `元素索引 ${t.index} 不在 pid=${pid} 的最近观察缓存中（共 ${cached?.rawElements?.length ?? 0} 个），请先对该应用调用 get_app_state。`, image: null };
      }
      const el = cached.rawElements[idx];
      // 无修饰键时优先 AT-SPI native Press（不依赖前台焦点，也不受遮挡影响）。
      if (!modifiers && typeof el.native === "string" && el.native.includes("|")) {
        let er;
        try {
          er = await this.pool.action("element_perform_action", { native: el.native, action: "Press" }, 15000);
        } catch (e) {
          er = { ok: false, error: { message: String(e?.message || e), details: { action_sent: false } } };
        }
        if (er && er.ok === true) {
          actionResp = er;
          usedStrategy = "a11y";
        } else if (actionSentFromWire(er) === true) {
          actionResp = er;
        } else {
          // native Press 失败且确认未发送鼠标事件：回退元素非零 bounds 中心坐标点击
          const b = Array.isArray(el.bounds) ? el.bounds : [];
          if (b.length >= 4 && b[2] > 0 && b[3] > 0) {
            actionResp = await this._dispatchClickPoint({ x: b[0] + b[2] / 2, y: b[1] + b[3] / 2 }, "event", explicitPid ?? el.owner_pid ?? pid, modifiers);
            usedStrategy = "event-fallback";
          } else {
            actionResp = er;
          }
        }
      } else {
        const b = Array.isArray(el.bounds) ? el.bounds : [];
        if (b.length < 4 || b[2] <= 0 || b[3] <= 0) {
          return { ok: false, actionSent: false, message: `元素 index=${idx} 无可用 bounds（${JSON.stringify(b)}），无法坐标点击。`, image: null };
        }
        actionResp = await this._dispatchClickPoint({ x: b[0] + b[2] / 2, y: b[1] + b[3] / 2 }, params.strategy || "event", explicitPid ?? el.owner_pid ?? pid, modifiers);
        usedStrategy = params.strategy || "event";
      }
    } else if (t.type === "coordinate") {
      if (!cached) {
        return { ok: false, actionSent: false, message: "coordinate 图片像素坐标点击需要先调用带截图的 get_app_state({include_screenshot:true})。", image: null };
      }
      const pt = this._imagePixelToScreen(cached, t.x, t.y);
      if (!pt) {
        return { ok: false, actionSent: false, message: `图片像素坐标 (${t.x}, ${t.y}) 非法或超出图片范围（尺寸 ${cached.imageWidth}x${cached.imageHeight}），已拒绝点击。`, image: null };
      }
      actionResp = await this._dispatchClickPoint(pt, params.strategy || "event", explicitPid ?? pid, modifiers);
      usedStrategy = params.strategy || "event";
    } else if (t.type === "screen_coordinate") {
      if (!cached || !Array.isArray(cached.windowBounds)) {
        return { ok: false, actionSent: false, message: "screen_coordinate 需要先调用带截图的 get_app_state 获取窗口矩形缓存。", image: null };
      }
      const pt = screenToImagePoint(t.x, t.y, cached.windowBounds, cached.imageWidth || 1, cached.imageHeight || 1);
      if (!pt) {
        return { ok: false, actionSent: false, message: `screen_coordinate 坐标 (${t.x}, ${t.y}) 不在目标窗口矩形 [${cached.windowBounds.join(", ")}] 内，已拒绝点击且未发送任何鼠标事件。`, image: null };
      }
      actionResp = await this._dispatchClickPoint({ x: t.x, y: t.y }, params.strategy || "event", explicitPid ?? pid, modifiers);
      usedStrategy = params.strategy || "event";
    } else {
      return { ok: false, actionSent: false, message: `不支持的 target: ${JSON.stringify(t)}`, image: null };
    }

    const actionSent = actionSentFromWire(actionResp) || actionResp?.ok === true;
    if (!actionResp || actionResp.ok !== true) {
      return {
        ok: false,
        actionSent,
        message: errTextFromWire(actionResp, "click failed").slice(0, 400),
        receipt: { action_sent: actionSent, strategy_used: usedStrategy },
        image: null,
      };
    }

    const obs = await this._observeAfter(pid, returnState, "click", beforeStateId);
    return {
      ok: true,
      actionSent: true,
      message: `Clicked ${t.type} via ${usedStrategy || "event"}`,
      effectEvidence: obs.effectEvidence || "changed",
      snapshotMode: obs.snapshotMode,
      receipt: { action_sent: true, dispatch_status: "accepted", strategy_used: usedStrategy },
      elements: obs.elements,
      treeText: obs.treeText,
      image: obs.image ?? null,
    };
  }

  async typeText(params) {
    const text = typeof params.text === "string" ? params.text : "";
    const returnState = params.return_state || "compact";
    const pid = this._resolvePid(params.app_ref);
    const beforeStateId = (pid != null ? this.obsByPid.get(pid)?.stateId : null) ?? null;

    if (params.target && params.target.type === "element") {
      await this.leftClick({ target: params.target, app_ref: params.app_ref, return_state: "none" });
      await sleep(40);
    }

    if (!text) return { ok: true, actionSent: false, message: "empty text", image: null };
    let r;
    try {
      r = params.app_ref
        ? await this.pool.action("type_text_to_app", { text, app_ref: params.app_ref }, 30000)
        : await this.pool.action("type_text", { text }, 30000);
    } catch (e) {
      r = { ok: false, error: { message: String(e?.message || e), details: { action_sent: false } } };
    }
    if (!r || r.ok !== true) {
      return { ok: false, actionSent: actionSentFromWire(r), message: errTextFromWire(r, "type failed").slice(0, 400), image: null };
    }
    const obs = await this._observeAfter(pid, returnState, "type", beforeStateId);
    return {
      ok: true,
      actionSent: true,
      message: `Typed ${text.length} char(s)`,
      effectEvidence: obs.effectEvidence || "changed",
      snapshotMode: obs.snapshotMode,
      receipt: { action_sent: true, dispatch_status: "accepted", strategy_used: "keys" },
      elements: obs.elements,
      treeText: obs.treeText,
      image: obs.image ?? null,
    };
  }

  async pressKey(params) {
    const text = typeof params.text === "string" ? params.text : "";
    const returnState = params.return_state || "compact";
    const pid = this._resolvePid(params.app_ref);
    const beforeStateId = (pid != null ? this.obsByPid.get(pid)?.stateId : null) ?? null;
    let r;
    try {
      r = params.app_ref
        ? await this.pool.action("press_key_to_app", { text, app_ref: params.app_ref }, 20000)
        : await this.pool.action("press_key", { text }, 20000);
    } catch (e) {
      r = { ok: false, error: { message: String(e?.message || e), details: { action_sent: false } } };
    }
    if (!r || r.ok !== true) {
      return { ok: false, actionSent: actionSentFromWire(r), message: errTextFromWire(r, "press_key failed").slice(0, 400), image: null };
    }
    const obs = await this._observeAfter(pid, returnState, "key", beforeStateId);
    return {
      ok: true,
      actionSent: true,
      message: `Key pressed: ${text}`,
      effectEvidence: obs.effectEvidence || "changed",
      snapshotMode: obs.snapshotMode,
      receipt: { action_sent: true, dispatch_status: "accepted", strategy_used: "key" },
      elements: obs.elements,
      treeText: obs.treeText,
      image: obs.image ?? null,
    };
  }
}
