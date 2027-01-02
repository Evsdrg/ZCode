/**
 * 截图像素坐标网格叠加与屏幕坐标换算工具（spec 第 29 节）。
 *
 * 关键原则：
 * - 网格只叠加在「返回给模型看的图像数据」上，绝不在真实桌面绘制；
 * - 叠加前后图像像素宽高严格不变，因此网格上的读数可直接传给官方 left_click coordinate；
 * - 使用官方包自带的 sharp（支持 JPEG/PNG 输入，输出无损 PNG），若 sharp 不可用则优雅降级返回原图。
 */
import { createRequire } from "node:module";
import path from "node:path";

let cachedSharp;

function getSharp() {
  if (cachedSharp !== undefined) return cachedSharp;
  cachedSharp = null;
  const serverJs = process.env.ZCODE_NODE_REPL_SERVER_JS ||
    "/opt/ZCode/resources/glm/packages/node-repl-host/dist/mcp/server.js";
  const bases = [
    path.join(path.dirname(serverJs), "../../package.json"),
    "/opt/ZCode/resources/glm/packages/node-repl-host/package.json",
    "/opt/ZCode/resources/glm/packages/zcode-cua-plugin/package.json",
  ];
  for (const base of bases) {
    try {
      cachedSharp = createRequire(base)("sharp");
      if (cachedSharp) break;
    } catch { /* try next */ }
  }
  return cachedSharp;
}

function pngSizeHeader(buf) {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return null;
}

/** 返回图片的像素尺寸（{width,height}），失败返回 null。 */
export async function probeImageSize(imageBlock) {
  if (!imageBlock || typeof imageBlock.data !== "string" || !imageBlock.data) return null;
  const sharp = getSharp();
  const buf = Buffer.from(imageBlock.data, "base64");
  if (sharp) {
    try {
      const m = await sharp(buf).metadata();
      if (m.width && m.height) return { width: m.width, height: m.height };
    } catch { /* fall through */ }
  }
  return pngSizeHeader(buf);
}

/**
 * 在截图上叠加图片像素坐标网格（50px 浅线、100px 主线，边缘标注图片像素坐标数字）。
 * 返回 { image, width, height, gridApplied }；图片尺寸严格保持不变。
 */
export async function drawGridOnImage(imageBlock) {
  const size = await probeImageSize(imageBlock);
  const sharp = getSharp();
  if (!size || !sharp || !imageBlock) {
    return { image: imageBlock, width: size?.width ?? null, height: size?.height ?? null, gridApplied: false };
  }
  const { width, height } = size;
  try {
    const parts = [];
    // 50px 次网格线（跳过 100 的倍数）
    for (let x = 50; x < width; x += 50) {
      if (x % 100 === 0) continue;
      parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${height}" stroke="#00E5FF" stroke-opacity="0.16" stroke-width="1"/>`);
    }
    for (let y = 50; y < height; y += 50) {
      if (y % 100 === 0) continue;
      parts.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="#00E5FF" stroke-opacity="0.16" stroke-width="1"/>`);
    }
    // 100px 主网格线
    for (let x = 100; x < width; x += 100) {
      parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${height}" stroke="#FFE600" stroke-opacity="${x % 500 === 0 ? 0.85 : 0.45}" stroke-width="1"/>`);
    }
    for (let y = 100; y < height; y += 100) {
      parts.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="#FFE600" stroke-opacity="${y % 500 === 0 ? 0.85 : 0.45}" stroke-width="1"/>`);
    }
    // 标签：黑底黄字（顶边 x 值、左边 y 值；左上角统一标 (0,0)）
    const label = (text, lx, ly, w) => {
      parts.push(`<rect x="${lx}" y="${ly}" width="${w}" height="20" rx="2" fill="#000000" fill-opacity="0.76"/>`);
      parts.push(`<text x="${lx + 4}" y="${ly + 15}" font-family="DejaVu Sans, Liberation Sans, monospace" font-size="13" font-weight="bold" fill="#FFE600">${text}</text>`);
    };
    label("0", 2, 2, 18);
    for (let x = 100; x < width - 30; x += 100) {
      label(String(x), x + 2, 2, String(x).length * 10 + 8);
    }
    for (let y = 100; y < height - 24; y += 100) {
      label(String(y), 2, y + 2, String(y).length * 10 + 8);
    }
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts.join("")}</svg>`);
    const buf = Buffer.from(imageBlock.data, "base64");
    const out = await sharp(buf)
      .composite([{ input: svg, top: 0, left: 0 }])
      .png({ compressionLevel: 6 })
      .toBuffer();
    return {
      image: { type: "image", data: out.toString("base64"), mimeType: "image/png" },
      width,
      height,
      gridApplied: true,
    };
  } catch {
    return { image: imageBlock, width, height, gridApplied: false };
  }
}

/**
 * 屏幕逻辑坐标 (sx, sy) → 图片像素坐标（整数）。
 * 与官方 projectFramePixelToPointer 的逆运算一致：screen = pointer.x + (x + 0.5) * (pointer.width / deliveredW)。
 * 入参无效、或坐标超出目标窗口矩形（含 [0,0,0,0] 隐藏元素）时返回 null，绝不把窗口外坐标静默 clamp 到边缘。
 */
export function screenToImagePoint(sx, sy, winBounds, imgW, imgH) {
  if (!Array.isArray(winBounds) || winBounds.length < 4 || typeof imgW !== "number" || typeof imgH !== "number") return null;
  if (winBounds[2] <= 0 || winBounds[3] <= 0 || imgW <= 0 || imgH <= 0) return null;
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
  const [wx, wy, ww, wh] = winBounds;
  if (sx < wx || sx > wx + ww || sy < wy || sy > wy + wh) return null;
  const x = Math.round((sx - wx) * imgW / ww - 0.5);
  const y = Math.round((sy - wy) * imgH / wh - 0.5);
  return {
    x: Math.max(0, Math.min(Math.floor(imgW) - 1, x)),
    y: Math.max(0, Math.min(Math.floor(imgH) - 1, y)),
  };
}
