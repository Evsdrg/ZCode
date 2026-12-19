import { describe, expect, it } from "vitest";
import type { IPlatformService } from "@zcode/shared";
import { supportsLocalWindowsCuaEntry } from "@/lib/cuaPlatform.js";
import { shouldOpenAssistantHtmlInBrowser } from "@/lib/assistantPreviewCards.js";
import {
  shouldAutoOpenAssistantPptx,
  shouldEnablePaneSessionRestore,
  shouldRenderWorkspaceHeader,
  shouldRestoreRemoteWorkspaceSelection,
} from "@/lib/rootStartupGate.js";

/**
 * 能力门控回归：`executeDesktopCommand` 是 IPlatformService 的**必需**方法，
 * `createWebPlatform` 必须提供一个空实现，因此 `typeof platform.executeDesktopCommand === "function"`
 * 在浏览器里恒为真。若用它当 Windows CUA 能力判据，Windows 上的普通浏览器会被误判成桌面。
 */
describe("supportsLocalWindowsCuaEntry", () => {
  const stubPlatform = (overrides: Partial<IPlatformService>) =>
    ({
      // Web 形态：必需方法全部存在（含空桩），但 canOpenLocalFiles 为 false。
      executeDesktopCommand: () => Promise.resolve(),
      canOpenLocalFiles: false,
      ...overrides,
    }) as Pick<IPlatformService, "canOpenLocalFiles">;

  const withUserAgent = (ua: string, fn: () => void) => {
    const original = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: ua },
    });
    try {
      fn();
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: original,
      });
    }
  };

  it("Windows 桌面（canOpenLocalFiles=true）判定为可用", () => {
    withUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", () => {
      expect(supportsLocalWindowsCuaEntry(stubPlatform({ canOpenLocalFiles: true }))).toBe(true);
    });
  });

  it("Windows 浏览器（canOpenLocalFiles=false，但必需方法桩存在）判定为不可用", () => {
    withUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", () => {
      expect(supportsLocalWindowsCuaEntry(stubPlatform({ canOpenLocalFiles: false }))).toBe(false);
    });
  });

  it("canOpenLocalFiles 缺失按 false 处理", () => {
    withUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", () => {
      expect(supportsLocalWindowsCuaEntry(stubPlatform({}))).toBe(false);
    });
  });

  it("非 Windows 平台一律不可用（macOS UA）", () => {
    withUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", () => {
      expect(supportsLocalWindowsCuaEntry(stubPlatform({ canOpenLocalFiles: true }))).toBe(false);
    });
  });

  it("platform 为 null/undefined 时不可用", () => {
    withUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", () => {
      expect(supportsLocalWindowsCuaEntry(null)).toBe(false);
      expect(supportsLocalWindowsCuaEntry(undefined)).toBe(false);
    });
  });
});

describe("自部署 Web 壳层平台门控", () => {
  it("HTML 文件仅在宿主有内嵌浏览器时才打开浏览器", () => {
    const base = { path: "/workspace/report.html" };
    expect(shouldOpenAssistantHtmlInBrowser({ ...base, supportsEmbeddedBrowser: true })).toBe(
      true,
    );
    expect(shouldOpenAssistantHtmlInBrowser({ ...base, supportsEmbeddedBrowser: false })).toBe(
      false,
    );
    // 旧调用方未传能力位时保持原语义（默认有内嵌浏览器）。
    expect(shouldOpenAssistantHtmlInBrowser(base)).toBe(true);
  });

  it("HTML 文件在远程工作区 / 手机远控仍走文件预览", () => {
    expect(
      shouldOpenAssistantHtmlInBrowser({
        path: "/workspace/report.html",
        supportsEmbeddedBrowser: true,
        workspaceIdentity: "remote:ssh:host",
      }),
    ).toBe(false);
    expect(
      shouldOpenAssistantHtmlInBrowser({
        path: "/workspace/report.html",
        supportsEmbeddedBrowser: true,
        compactForRemoteControl: true,
      }),
    ).toBe(false);
  });

  it("草稿页头在桌面与自部署 Web 渲染，手机远控仍隐藏", () => {
    expect(
      shouldRenderWorkspaceHeader({ activeTaskId: null, isWebRemoteControlShell: false }),
    ).toBe(true);
    expect(
      shouldRenderWorkspaceHeader({ activeTaskId: null, isWebRemoteControlShell: true }),
    ).toBe(false);
    expect(
      shouldRenderWorkspaceHeader({ activeTaskId: "sess_1", isWebRemoteControlShell: true }),
    ).toBe(true);
  });

  it("远程重连选中会话在桌面与自部署 Web 保留，手机远控仍回草稿", () => {
    expect(
      shouldRestoreRemoteWorkspaceSelection({
        isWebRemoteControlRoot: false,
        restoreSelection: true,
        selectedTask: "sess_1",
      }),
    ).toBe(true);
    expect(
      shouldRestoreRemoteWorkspaceSelection({
        isWebRemoteControlRoot: true,
        restoreSelection: true,
        selectedTask: "sess_1",
      }),
    ).toBe(false);
    expect(
      shouldRestoreRemoteWorkspaceSelection({
        isWebRemoteControlRoot: false,
        restoreSelection: false,
        selectedTask: "sess_1",
      }),
    ).toBe(false);
  });

  it("pane 会话恢复与 PPTX 自动打开对手机远控关闭", () => {
    expect(shouldEnablePaneSessionRestore(false)).toBe(true);
    expect(shouldEnablePaneSessionRestore(true)).toBe(false);
    expect(shouldAutoOpenAssistantPptx(false)).toBe(true);
    expect(shouldAutoOpenAssistantPptx(true)).toBe(false);
  });
});
