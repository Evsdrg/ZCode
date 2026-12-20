import { describe, expect, it, vi } from "vitest";
import { parseWebRemoteControlAppPayload } from "@zcode/shared";
import type { ServiceLogger } from "../logger/serviceLogger.js";
import { createRelayControlRouter, type RelayControlRouterDeps } from "./relayControlRouter.js";
import type { RelayWorkspaceSource } from "./relayWorkspaceSource.js";

function createLogger(): ServiceLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as ServiceLogger;
}

function createHarness(overrides: Partial<RelayControlRouterDeps> = {}) {
  const sent: Record<string, unknown>[] = [];
  const source: RelayWorkspaceSource = {
    buildListResult: vi.fn(async () => ({ workspaces: [], tasks: [] })),
    buildBootstrapResult: vi.fn(async () => ({
      windowControlSessionId: "sid",
      workspaces: [],
      tasks: [],
    })),
    resolveWorkspaceByKey: vi.fn(async (key: string) =>
      key === "/workspace/project"
        ? {
            workspacePath: "/workspace/project",
            label: "project",
            kind: "local" as const,
            connectionState: "connected",
          }
        : null,
    ),
  };
  const deps: RelayControlRouterDeps = {
    sendFrame: (message) => {
      sent.push(message);
    },
    source,
    openBridge: vi.fn(async () => {}),
    handleRpcFrame: vi.fn(),
    handlePlatformRequest: vi.fn(async () => ({
      zcode_type: "platform-response",
      requestId: "req-platform",
      method: "createTempTextAttachment",
      success: true,
      result: { path: "/tmp/a.txt" },
    })),
    handleActionRequest: vi.fn(async () => null),
    logger: createLogger(),
    ...overrides,
  };
  const router = createRelayControlRouter(deps);
  return { router, sent, deps, source };
}

describe("relayControlRouter 控制消息分派", () => {
  it("platform-request 的 createTempTextAttachment 可通过共享 schema 校验并进入处理函数", async () => {
    const payload = parseWebRemoteControlAppPayload({
      zcode_type: "platform-request",
      requestId: "req-platform",
      method: "createTempTextAttachment",
      args: { text: "hello" },
    });
    expect(payload).not.toBeNull();

    const { router, sent, deps } = createHarness();
    router.route(payload);
    await Promise.resolve();
    await Promise.resolve();
    expect(deps.handlePlatformRequest).toHaveBeenCalledWith(payload);
    expect(sent[0]).toMatchObject({
      zcode_type: "platform-response",
      requestId: "req-platform",
      method: "createTempTextAttachment",
      success: true,
    });
  });

  it("workspace-reconnect-request 校验工作区是否存在，未知工作区回 success:false", async () => {
    const { router, sent } = createHarness();
    router.route({
      zcode_type: "workspace-reconnect-request",
      requestId: "req-ok",
      workspaceKey: "/workspace/project",
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(sent[0]).toMatchObject({
      zcode_type: "workspace-reconnect-response",
      requestId: "req-ok",
      workspaceKey: "/workspace/project",
      success: true,
    });

    router.route({
      zcode_type: "workspace-reconnect-request",
      requestId: "req-missing",
      workspaceKey: "/workspace/missing",
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(sent[1]).toMatchObject({
      zcode_type: "workspace-reconnect-response",
      requestId: "req-missing",
      success: false,
    });
  });

  it("带 requestId 的未知请求回 app-error(unsupported-action)，不静默超时", () => {
    const { router, sent } = createHarness();
    router.route({
      zcode_type: "unknown-app-request",
      requestId: "req-unknown",
    });
    expect(sent[0]).toMatchObject({
      zcode_type: "app-error",
      requestId: "req-unknown",
      reason: "unsupported-action",
    });
  });

  it("手机状态、诊断与日志消息交给对应回调", () => {
    const onMobileViewStateUpdate = vi.fn();
    const onMobileLog = vi.fn();
    const onMobileDiagnostic = vi.fn();
    const { router } = createHarness({
      onMobileViewStateUpdate,
      onMobileLog,
      onMobileDiagnostic,
    });
    router.route({
      zcode_type: "mobile-view-state-update",
      viewState: { activeWorkspaceKey: "/workspace/project", updatedAt: 1 },
      deviceInfo: { platform: "ios" },
    });
    router.route({
      zcode_type: "mobile-diagnostic",
      event: "state",
      timestamp: 1,
    });
    router.route({
      zcode_type: "mobile-log",
      sessionId: "sid",
      events: [],
    });
    expect(onMobileViewStateUpdate).toHaveBeenCalledWith(
      { activeWorkspaceKey: "/workspace/project", updatedAt: 1 },
      { platform: "ios" },
    );
    expect(onMobileDiagnostic).toHaveBeenCalled();
    expect(onMobileLog).toHaveBeenCalled();
  });

  it("路由入口吞掉依赖抛出的同步异常，不影响主进程", () => {
    const { router } = createHarness({
      openBridge: () => {
        throw new Error("boom");
      },
    });
    expect(() => router.route({ zcode_type: "workspace-bridge-open", requestId: "req" })).not.toThrow();
  });
});
