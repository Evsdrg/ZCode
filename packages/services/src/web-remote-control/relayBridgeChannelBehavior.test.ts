import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ServiceCollection } from "../collection.js";
import type { ServiceLogger } from "../logger/serviceLogger.js";
import { IHostNativeService } from "../host-native/contract.js";
import { IMcpSyncService } from "../mcp-sync/mcpSync.js";
import { IZCodeTaskService } from "../session/zcodeTaskService.js";
import { IFileService } from "../file/file.js";
import { IProjectService } from "../project/contract.js";
import { createRelayBridgeChannel } from "./relayBridgeChannel.js";
import { createRelayWorkspaceSource } from "./relayWorkspaceSource.js";
import { createRelaySessionState } from "./relaySessionState.js";

const workspace = {
  workspacePath: "/workspace/project",
  label: "helloworld",
  kind: "local" as const,
  connectionState: "connected",
};

function createCaptureLogger() {
  const entries: Array<{ level: string; args: unknown[] }> = [];
  const push = (level: string) => (...args: unknown[]) => {
    entries.push({ level, args });
  };
  const logger = {
    debug: push("debug"),
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
  } as unknown as ServiceLogger;
  return { logger, entries };
}

function createHarness(options?: {
  services?: ServiceCollection;
  workspaces?: typeof workspace[];
  sendFrame?: (payload: unknown) => boolean;
  sessionState?: ReturnType<typeof createRelaySessionState>;
  resolveWorkspaceFallback?: (key: string) => Promise<typeof workspace | null>;
  onDegraded?: (reasonCode: string) => void;
}) {
  const services = options?.services ?? new ServiceCollection();
  const { logger, entries } = createCaptureLogger();
  const sessionState = options?.sessionState ?? createRelaySessionState();
  const sent: unknown[] = [];
  const workspaces = options?.workspaces ?? [
    workspace,
    { ...workspace, workspacePath: "/workspace/project/zcode", label: "zcode" },
  ];
  const source = createRelayWorkspaceSource({
    primaryWorkspace: workspace,
    port: {
      listWorkspaces: async () => workspaces,
      listTasks: async () => [],
    },
    sessionState,
    ...(options?.resolveWorkspaceFallback
      ? { resolveWorkspaceFallback: options.resolveWorkspaceFallback }
      : {}),
    windowControlSessionId: "d_sid",
    logger,
  });
  const bridge = createRelayBridgeChannel({
    services,
    sendFrame: (payload) => {
      if (options?.sendFrame) return options.sendFrame(payload);
      sent.push(payload);
      return true;
    },
    workspace,
    source,
    logger,
    sessionState,
    ...(options?.onDegraded ? { onDegraded: options.onDegraded } : {}),
  });
  return { bridge, sent, services, sessionState, entries };
}

const flush = async (times = 1) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function bridgeOpen(overrides: Record<string, unknown> = {}) {
  return {
    zcode_type: "workspace-bridge-open",
    requestId: "req-1",
    bridgeSessionId: "bridge-1",
    bridgeGeneration: 1,
    workspaceKey: "/workspace/project",
    ...overrides,
  };
}

function sentOfType(sent: unknown[], type: string): Record<string, unknown>[] {
  return sent.filter(
    (item) => item && typeof item === "object" && (item as { zcode_type?: unknown }).zcode_type === type,
  ) as Record<string, unknown>[];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("relayBridgeChannel 数据面与 ready 顺序", () => {
  it("workspace-bridge-ready 先于 Initialize，future ACK 触发 bridge-degraded", async () => {
    const degraded: string[] = [];
    const { bridge, sent } = createHarness({ onDegraded: (reason) => degraded.push(reason) });
    bridge.routePayload(bridgeOpen());
    await flush();
    const types = sent.map((item) => (item as { zcode_type?: string }).zcode_type);
    expect(types.indexOf("workspace-bridge-ready")).toBeGreaterThanOrEqual(0);
    const readyIndex = types.indexOf("workspace-bridge-ready");
    const firstRpcIndex = types.indexOf("rpc-frame");
    expect(firstRpcIndex).toBeGreaterThan(readyIndex);
    const initialize = sentOfType(sent, "rpc-frame")[0]!;
    expect(initialize.messageSeq).toBe(1);
    expect(initialize.fragmentCount).toBe(1);

    bridge.routePayload({
      zcode_type: "rpc-frame-ack",
      bridgeSessionId: "bridge-1",
      bridgeGeneration: 1,
      ackMessageSeq: 1,
    });
    expect(sentOfType(sent, "bridge-degraded")).toHaveLength(0);
    bridge.routePayload({
      zcode_type: "rpc-frame-ack",
      bridgeSessionId: "bridge-1",
      bridgeGeneration: 1,
      ackMessageSeq: 2,
    });
    await flush();
    expect(degraded).toEqual(["remote.rpcFrame.futureAck"]);
    const degradedPayload = sentOfType(sent, "bridge-degraded")[0]!;
    expect(degradedPayload).toMatchObject({
      zcode_type: "bridge-degraded",
      bridgeSessionId: "bridge-1",
      bridgeGeneration: 1,
      reason: "rpc-transport-fault",
    });
    bridge.dispose();
  });

  it("入站 CRC 错误触发降级通知而不是静默丢弃", async () => {
    const degraded: string[] = [];
    const { bridge, sent } = createHarness({ onDegraded: (reason) => degraded.push(reason) });
    bridge.routePayload(bridgeOpen());
    await flush();
    bridge.routePayload({
      zcode_type: "rpc-frame",
      bridgeSessionId: "bridge-1",
      bridgeGeneration: 1,
      seq: 1,
      messageSeq: 1,
      fragmentIndex: 0,
      fragmentCount: 1,
      messageBytes: 3,
      checksum: { algorithm: "crc32", value: "00000000" },
      dataBase64: "AAAA",
    });
    await flush();
    expect(degraded).toEqual(["remote.rpcFrame.checksumMismatch"]);
    expect(sentOfType(sent, "bridge-degraded")).toHaveLength(1);
    bridge.dispose();
  });
});

describe("relayBridgeChannel project/draft 开桥", () => {
  it("project 意图调用 prepareSession 并回显解析出的目录", async () => {
    const prepareSession = vi.fn(async (params: { projectId?: string }) => ({
      workspacePath: params.projectId === "p1" ? "/workspace/project" : "/workspace/draft-1",
      additionalDirectories: [],
      projectId: params.projectId ?? null,
    }));
    const services = new ServiceCollection().register(IProjectService, {
      prepareSession,
    } as unknown as IProjectService);
    const { bridge, sent } = createHarness({ services });
    bridge.routePayload(
      bridgeOpen({
        workspaceKey: "ignored",
        project: { projectId: "p1", hostId: "local" },
      }),
    );
    await flush(2);
    expect(prepareSession).toHaveBeenCalledWith({ projectId: "p1", hostId: "local" });
    const ready = sentOfType(sent, "workspace-bridge-ready")[0]!;
    expect(ready).toMatchObject({
      bridge: { kind: "local", workspacePath: "/workspace/project", workspaceKey: "/workspace/project" },
    });
    expect(sentOfType(sent, "workspace-bridge-error")).toHaveLength(0);
    bridge.dispose();
  });

  it("project 草稿透传 draftId/reuseDraft，远程 hostId 直接拒绝", async () => {
    const prepareSession = vi.fn(async (params: { projectId?: string; draftId?: string }) => ({
      workspacePath: params.draftId ? `/workspace/draft-${params.draftId}` : "/workspace/project",
      additionalDirectories: [],
      projectId: params.projectId ?? null,
    }));
    const services = new ServiceCollection().register(IProjectService, {
      prepareSession,
    } as unknown as IProjectService);
    const { bridge, sent } = createHarness({ services });
    const draftId = "11111111-1111-4111-8111-111111111111";
    bridge.routePayload(
      bridgeOpen({
        requestId: "req-draft",
        project: { projectId: null, hostId: "local", draftId, reuseDraft: true },
      }),
    );
    await flush(2);
    expect(prepareSession).toHaveBeenCalledWith({
      hostId: "local",
      draftId,
      reuseDraft: true,
    });
    expect(sentOfType(sent, "workspace-bridge-ready")[0]).toMatchObject({
      bridge: { workspacePath: `/workspace/draft-${draftId}` },
    });
    bridge.dispose();

    const remote = createHarness({ services });
    remote.bridge.routePayload(
      bridgeOpen({
        requestId: "req-remote",
        project: { projectId: "p1", hostId: "remote:ssh:host-a" },
      }),
    );
    await flush(2);
    expect(remote.sent.some((item) => (item as { zcode_type?: string }).zcode_type === "workspace-bridge-error")).toBe(true);
    expect(prepareSession).toHaveBeenCalledTimes(1);
    remote.bridge.dispose();
  });

  it("taskHostId/fileTreeTaskId 校验任务并按 worktree cwd 打开文件树，远程任务拒绝", async () => {
    const task = {
      taskId: "task-1",
      hostId: "local",
      workspacePath: "/workspace/project",
      workspaceIdentity: undefined,
      cwd: "/workspace/worktree/task-1",
    };
    const readTree = vi.fn(async () => ({ projects: [], tasks: [task] }));
    const resolveSessionDirectories = vi.fn(async () => ({
      workspacePath: "/workspace/project",
      cwd: "/workspace/worktree/task-1",
      additionalDirectories: [],
      projectId: "p1",
    }));
    const services = new ServiceCollection().register(IProjectService, {
      readTree,
      resolveSessionDirectories,
    } as unknown as IProjectService);

    const treeBridge = createHarness({ services });
    treeBridge.bridge.routePayload(
      bridgeOpen({
        requestId: "req-file-tree",
        workspaceKey: "/workspace/project",
        taskHostId: "local",
        fileTreeTaskId: "task-1",
      }),
    );
    await flush(2);
    expect(readTree).toHaveBeenCalledWith({ hostId: "local", includeDeleted: true });
    expect(resolveSessionDirectories).toHaveBeenCalledWith(task, "local");
    expect(sentOfType(treeBridge.sent, "workspace-bridge-ready")[0]).toMatchObject({
      bridge: {
        kind: "local",
        workspaceKey: "/workspace/project",
        workspacePath: "/workspace/worktree/task-1",
      },
    });
    expect(sentOfType(treeBridge.sent, "workspace-bridge-ready")[0]).not.toHaveProperty(
      "bridge.initialTaskId",
    );
    treeBridge.bridge.dispose();

    const taskBridge = createHarness({ services });
    taskBridge.bridge.routePayload(
      bridgeOpen({
        requestId: "req-task",
        workspaceKey: "/workspace/project",
        taskHostId: "local",
        taskId: "task-1",
      }),
    );
    await flush(2);
    expect(sentOfType(taskBridge.sent, "workspace-bridge-ready")[0]).toMatchObject({
      bridge: {
        workspaceKey: "/workspace/project",
        workspacePath: "/workspace/project",
        initialTaskId: "task-1",
      },
    });
    taskBridge.bridge.dispose();

    const remote = createHarness({ services });
    remote.bridge.routePayload(
      bridgeOpen({
        requestId: "req-remote-task",
        workspaceKey: "/workspace/project",
        taskHostId: "remote:ssh:host-a",
        fileTreeTaskId: "task-1",
      }),
    );
    await flush(2);
    expect(sentOfType(remote.sent, "workspace-bridge-error")).toHaveLength(1);
    expect(sentOfType(remote.sent, "workspace-bridge-ready")).toHaveLength(0);
    remote.bridge.dispose();
  });

  it("后发 bridge-open 覆盖慢请求，慢请求完成不得挂回旧桥", async () => {
    const slow = deferred<{ workspacePath: string; additionalDirectories: string[]; projectId: string }>();
    const prepareSession = vi.fn((params: { projectId?: string }) => {
      if (params.projectId === "slow") return slow.promise;
      return Promise.resolve({
        workspacePath: "/workspace/fast",
        additionalDirectories: [],
        projectId: "fast",
      });
    });
    const services = new ServiceCollection().register(IProjectService, {
      prepareSession,
    } as unknown as IProjectService);
    const { bridge, sent } = createHarness({ services });
    bridge.routePayload(
      bridgeOpen({ requestId: "req-slow", project: { projectId: "slow", hostId: "local" } }),
    );
    await flush();
    bridge.routePayload(
      bridgeOpen({ requestId: "req-fast", project: { projectId: "fast", hostId: "local" } }),
    );
    await flush(2);
    expect(sentOfType(sent, "workspace-bridge-ready")[0]).toMatchObject({
      bridge: { workspacePath: "/workspace/fast" },
    });
    slow.resolve({ workspacePath: "/workspace/slow", additionalDirectories: [], projectId: "slow" });
    await flush(2);
    const ready = sentOfType(sent, "workspace-bridge-ready");
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({ requestId: "req-fast" });
    expect(sentOfType(sent, "workspace-bridge-error")[0]).toMatchObject({
      requestId: "req-slow",
      reason: "unsupported-action",
    });
    bridge.dispose();
  });
});

describe("relayBridgeChannel platform-request 与动作请求", () => {
  it("createTempTextAttachment 与 MCP/Docker/SSH 平台请求走本地服务并回 platform-response", async () => {
    const createTempTextAttachment = vi.fn(async (payload: { text: string }) => ({
      filename: "a.txt",
      localPath: "/tmp/a.txt",
      mimeType: "text/plain" as const,
      sizeBytes: payload.text.length,
    }));
    const hostNative = {
      createTempTextAttachment,
      isDockerAvailable: vi.fn(async () => true),
      listDockerContainers: vi.fn(async () => []),
      listSSHConfigAliases: vi.fn(async () => []),
    } as unknown as IHostNativeService;
    const loadMcpFromUserDirectory = vi.fn(async () => ({ servers: [] }));
    const saveMcpToUserDirectory = vi.fn(async () => undefined);
    const mcpSync = {
      loadMcpFromUserDirectory,
      saveMcpToUserDirectory,
    } as unknown as IMcpSyncService;
    const services = new ServiceCollection()
      .register(IHostNativeService, hostNative)
      .register(IMcpSyncService, mcpSync);
    const { bridge, sent } = createHarness({ services });

    bridge.routePayload({
      zcode_type: "platform-request",
      requestId: "p-create",
      method: "createTempTextAttachment",
      args: { text: "hello" },
    });
    bridge.routePayload({
      zcode_type: "platform-request",
      requestId: "p-wsl",
      method: "listWSLDistros",
    });
    bridge.routePayload({
      zcode_type: "platform-request",
      requestId: "p-load",
      method: "loadMcpFromUserDirectory",
      args: { workspacePath: "/workspace/project" },
    });
    bridge.routePayload({
      zcode_type: "platform-request",
      requestId: "p-docker",
      method: "isDockerAvailable",
    });
    bridge.routePayload({
      zcode_type: "platform-request",
      requestId: "p-unknown",
      method: "futureMethod",
    });
    await flush(2);
    const responses = sentOfType(sent, "platform-response");
    expect(responses.find((r) => r.requestId === "p-create")).toMatchObject({
      method: "createTempTextAttachment",
      success: true,
      result: { filename: "a.txt", localPath: "/tmp/a.txt" },
    });
    expect(createTempTextAttachment).toHaveBeenCalledWith({ text: "hello" });
    expect(responses.find((r) => r.requestId === "p-wsl")).toMatchObject({
      success: true,
      result: [],
    });
    expect(responses.find((r) => r.requestId === "p-load")).toMatchObject({
      success: true,
      result: { servers: [] },
    });
    expect(loadMcpFromUserDirectory).toHaveBeenCalledWith({ workspacePath: "/workspace/project" });
    expect(responses.find((r) => r.requestId === "p-docker")).toMatchObject({
      success: true,
      result: true,
    });
    expect(responses.find((r) => r.requestId === "p-unknown")).toMatchObject({
      success: false,
    });

    saveMcpToUserDirectory.mockRejectedValueOnce(new Error("write failed"));
    bridge.routePayload({
      zcode_type: "platform-request",
      requestId: "p-save",
      method: "saveMcpToUserDirectory",
      args: { action: "delete", name: "x" },
    });
    await flush();
    expect(sentOfType(sent, "platform-response").find((r) => r.requestId === "p-save")).toMatchObject({
      success: true,
      result: { success: false, error: "write failed" },
    });
    bridge.dispose();
  });

  it("migrateLegacyCommonMcp 从 legacyStorageDir 的 store.json 读取", async () => {
    const dir = await mkdtemp(join(tmpdir(), "relay-legacy-mcp-"));
    const storeJsonPath = join(dir, "store.json");
    await writeFile(
      storeJsonPath,
      JSON.stringify({
        "mcp-storage": JSON.stringify({
          state: { config: { mcp: { mcpServers: { legacy: { command: "node" } } } } },
        }),
      }),
    );
    try {
      const services = new ServiceCollection().register(IMcpSyncService, {
        loadMcpFromUserDirectory: async () => ({ servers: [] }),
        saveMcpToUserDirectory: async () => undefined,
      } as unknown as IMcpSyncService);
      const { bridge, sent } = createHarness({ services });
      bridge.routePayload({
        zcode_type: "platform-request",
        requestId: "p-migrate",
        method: "migrateLegacyCommonMcp",
        args: { legacyStorageDir: storeJsonPath },
      });
      await flush(2);
      expect(sentOfType(sent, "platform-response")[0]).toMatchObject({
        success: true,
        result: {
          totalCount: 1,
          servers: { legacy: { command: "node" } },
        },
      });
      bridge.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("置顶/归档/新建项目返回应答，新建项目成功后推送 workspace-list-updated", async () => {
    const setTaskPinned = vi.fn(async () => ({ taskId: "t1" }));
    const archiveTask = vi.fn(async () => ({ taskId: "t1" }));
    const unarchiveTask = vi.fn(async () => ({ taskId: "t1" }));
    const taskService = {
      setTaskPinned,
      archiveTask,
      unarchiveTask,
    } as unknown as IZCodeTaskService;
    const createScratchWorkspace = vi.fn(async ({ name }: { name: string }) => ({
      path: `/tmp/ZCodeProject/${name}`,
    }));
    const fileService = { createScratchWorkspace } as unknown as IFileService;
    const readProjects = vi.fn(async () => []);
    const saveProject = vi.fn(async (input: { name?: string }) => ({
      id: "p-new",
      hostId: "local",
      name: input.name ?? "demo",
    }));
    const projectService = { readProjects, saveProject } as unknown as IProjectService;
    const services = new ServiceCollection()
      .register(IZCodeTaskService, taskService)
      .register(IFileService, fileService)
      .register(IProjectService, projectService);
    const workspaces = [workspace];
    const { bridge, sent } = createHarness({
      services,
      workspaces,
      resolveWorkspaceFallback: async (key) =>
        key === "/tmp/ZCodeProject/demo"
          ? {
              workspacePath: key,
              label: "demo",
              kind: "local",
              connectionState: "connected",
            }
          : null,
    });
    bridge.routePayload(bridgeOpen());
    await flush(2);
    const listUpdatesBeforeAction = sentOfType(sent, "workspace-list-updated").length;

    bridge.routePayload({
      zcode_type: "task-pin-request",
      requestId: "a-pin",
      taskId: "t1",
      workspacePath: "/workspace/project",
      pinned: true,
    });
    bridge.routePayload({
      zcode_type: "task-archive-request",
      requestId: "a-archive",
      taskId: "t1",
      workspacePath: "/workspace/project",
      archived: false,
    });
    bridge.routePayload({
      zcode_type: "workspace-create-request",
      requestId: "a-create",
      name: "demo",
    });
    await flush(2);
    expect(setTaskPinned).toHaveBeenCalledWith({
      taskId: "t1",
      workspacePath: "/workspace/project",
      pinned: true,
    });
    expect(unarchiveTask).toHaveBeenCalledWith({
      taskId: "t1",
      workspacePath: "/workspace/project",
    });
    expect(createScratchWorkspace).toHaveBeenCalledWith({ name: "demo" });
    expect(saveProject).toHaveBeenCalledWith({
      name: "demo",
      defaultName: "demo",
      roots: ["/tmp/ZCodeProject/demo"],
      primaryRoot: "/tmp/ZCodeProject/demo",
    });
    const responses = sentOfType(sent, "task-pin-response");
    expect(responses[0]).toMatchObject({ requestId: "a-pin", success: true, pinned: true });
    expect(sentOfType(sent, "task-archive-response")[0]).toMatchObject({
      requestId: "a-archive",
      success: true,
      archived: false,
    });
    expect(sentOfType(sent, "workspace-create-response")[0]).toMatchObject({
      requestId: "a-create",
      success: true,
      workspacePath: "/tmp/ZCodeProject/demo",
      workspaceKey: "/tmp/ZCodeProject/demo",
      projectId: "p-new",
      hostId: "local",
    });
    expect(sentOfType(sent, "workspace-list-updated")).toHaveLength(listUpdatesBeforeAction + 1);

    bridge.routePayload({
      zcode_type: "workspace-create-request",
      requestId: "a-bad",
      name: "a/b",
    });
    await flush();
    expect(sentOfType(sent, "workspace-create-response").find((r) => r.requestId === "a-bad")).toMatchObject({
      success: false,
    });
    bridge.dispose();
  });
});

describe("relayBridgeChannel 手机状态、日志与生命周期", () => {
  it("mobile-view-state 更新 bootstrap/list 投影，mobile-task-view 只接受当前代", async () => {
    const sessionState = createRelaySessionState();
    sessionState.mobileTaskViewEpoch = "epoch-1";
    const { bridge, sent } = createHarness({ sessionState });
    bridge.routePayload({
      zcode_type: "mobile-view-state-update",
      viewState: {
        activeWorkspaceKey: "/workspace/project/zcode",
        activeTaskId: "t-mobile",
        updatedAt: 100,
      },
    });
    bridge.routePayload({
      zcode_type: "bootstrap-request",
      requestId: "b-1",
      terminalClientSessionId: "client-a",
    });
    await flush(2);
    const bootstrap = sentOfType(sent, "bootstrap-response")[0]!;
    expect(bootstrap).toMatchObject({
      requestId: "b-1",
      success: true,
      result: {
        activeWorkspaceKey: "/workspace/project/zcode",
        activeTaskId: "t-mobile",
        mobileViewState: {
          activeWorkspaceKey: "/workspace/project/zcode",
          activeTaskId: "t-mobile",
        },
        mobileTaskViewEpoch: "epoch-1",
      },
    });

    bridge.routePayload(bridgeOpen({ terminalClientSessionId: "client-a" }));
    await flush(2);
    bridge.routePayload({
      zcode_type: "mobile-task-view-update",
      epoch: "epoch-1",
      seq: 1,
      bridgeSessionId: "bridge-1",
      bridgeGeneration: 1,
      view: { workspacePath: "/workspace/project", taskId: "t1" },
    });
    expect(sessionState.mobileTaskView).toMatchObject({ taskId: "t1" });
    bridge.routePayload({
      zcode_type: "mobile-task-view-update",
      epoch: "epoch-1",
      seq: 1,
      bridgeSessionId: "bridge-1",
      bridgeGeneration: 1,
      view: { workspacePath: "/workspace/project", taskId: "t2" },
    });
    expect(sessionState.mobileTaskView).toMatchObject({ taskId: "t1" });
    bridge.routePayload({
      zcode_type: "mobile-task-view-update",
      epoch: "epoch-1",
      seq: 2,
      bridgeSessionId: "bridge-1",
      bridgeGeneration: 1,
      view: { workspacePath: "/other", taskId: "t3" },
    });
    expect(sessionState.mobileTaskView).toMatchObject({ taskId: "t1" });
    bridge.dispose();
  });

  it("mobile-log 与 mobile-diagnostic 写入结构化日志", async () => {
    const { bridge, entries } = createHarness();
    bridge.routePayload({
      zcode_type: "mobile-diagnostic",
      event: "failure",
      timestamp: 123,
      state: "paired",
      failureReason: "connection-recovery-timeout",
      failureMessage: "timeout",
    });
    bridge.routePayload({
      zcode_type: "mobile-log",
      sessionId: "mobile-session",
      events: [
        { ts: 1, level: "error", name: "ws-close", message: "closed" },
        { ts: 2, level: "info", message: "ignored" },
      ],
    });
    await flush();
    expect(entries.some((entry) => entry.level === "info" && String(entry.args[1]).includes("mobile diagnostic"))).toBe(true);
    expect(
      entries.some(
        (entry) =>
          entry.level === "info" &&
          String(entry.args[1]).includes("mobile-log 收到告警/错误") &&
          (entry.args[2] as { errorCount?: number })?.errorCount === 1,
      ),
    ).toBe(true);
    expect(entries.some((entry) => entry.level === "warn" && String(entry.args[1]).includes("mobile-log error"))).toBe(true);
    bridge.dispose();
  });

  it("workspace-reconnect 校验工作区存在，未知请求回 app-error", async () => {
    const { bridge, sent } = createHarness();
    bridge.routePayload({
      zcode_type: "workspace-reconnect-request",
      requestId: "r-ok",
      workspaceKey: "/workspace/project",
    });
    bridge.routePayload({
      zcode_type: "workspace-reconnect-request",
      requestId: "r-missing",
      workspaceKey: "/not/listed",
    });
    bridge.routePayload({ zcode_type: "future-request", requestId: "r-future" });
    await flush(2);
    const responses = sentOfType(sent, "workspace-reconnect-response");
    expect(responses.find((r) => r.requestId === "r-ok")).toMatchObject({ success: true });
    expect(responses.find((r) => r.requestId === "r-missing")).toMatchObject({ success: false });
    expect(sentOfType(sent, "app-error")[0]).toMatchObject({
      requestId: "r-future",
      reason: "unsupported-action",
    });
    bridge.dispose();
  });

  it("terminal owner 变化会降级旧桥，旧页面 open 被拒绝", async () => {
    const { bridge, sent } = createHarness();
    bridge.routePayload({
      zcode_type: "bootstrap-request",
      requestId: "b-a",
      terminalClientSessionId: "client-a",
    });
    await flush();
    bridge.routePayload(bridgeOpen({ terminalClientSessionId: "client-a" }));
    await flush(2);
    const readyA = sentOfType(sent, "workspace-bridge-ready")[0]!;
    expect((readyA.bridge as { terminalOwnerId?: string }).terminalOwnerId).toBeTruthy();

    bridge.routePayload({
      zcode_type: "bootstrap-request",
      requestId: "b-b",
      terminalClientSessionId: "client-b",
    });
    await flush(2);
    expect(sentOfType(sent, "bridge-degraded")[0]).toMatchObject({
      reason: "terminal-owner-ended",
    });
    bridge.routePayload(
      bridgeOpen({ requestId: "old-open", terminalClientSessionId: "client-a" }),
    );
    await flush(2);
    expect(sentOfType(sent, "workspace-bridge-error")[0]).toMatchObject({
      requestId: "old-open",
    });
    bridge.routePayload(
      bridgeOpen({ requestId: "new-open", terminalClientSessionId: "client-b" }),
    );
    await flush(2);
    expect(sentOfType(sent, "workspace-bridge-ready")[1]).toMatchObject({
      requestId: "new-open",
    });
    bridge.dispose();
  });

  it("pushWorkspaceListUpdated 按签名去重，force 强制重发", async () => {
    const { bridge, sent } = createHarness();
    bridge.routePayload(bridgeOpen());
    await flush(2);
    const before = sentOfType(sent, "workspace-list-updated").length;
    expect(before).toBeGreaterThanOrEqual(1);
    expect(await bridge.pushWorkspaceListUpdated()).toBe(false);
    expect(sentOfType(sent, "workspace-list-updated").length).toBe(before);
    expect(await bridge.pushWorkspaceListUpdated(true)).toBe(true);
    expect(sentOfType(sent, "workspace-list-updated").length).toBe(before + 1);
    bridge.dispose();
  });
});
