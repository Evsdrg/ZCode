import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { ChannelServer, LoggingChannelServer } from "@zcode/rpc";
import {
  measureWebRemoteControlRpcRelayEnvelopeBytes,
  type WebRemoteControlMobileDiagnosticPayload,
  type WebRemoteControlMobileDeviceInfo,
  type WebRemoteControlMobileTaskViewUpdatePayload,
  type WebRemoteControlMobileViewState,
  type WebRemoteControlRpcTransportFramePayload,
  type WebRemoteControlRpcTransportIdentity,
} from "@zcode/shared";
import type { WebRemoteControlMobileLogPayload } from "@zcode/shared/web-remote-relay";
import { ServiceCollection } from "../collection.js";
import { IZCodeAgentService } from "../zcode-agent/zcodeAgent.js";
import { createZCodeAgentConnectionScope } from "../zcode-agent/zcodeAgentConnectionScope.js";
import { IProviderProvisioningTargetService } from "../model-provider/providerProvisioning.js";
import { IProjectService } from "../project/contract.js";
import type { ServiceLogger } from "../logger/serviceLogger.js";
import {
  buildRelayWorkspaceListSignature,
  resolveRelayWorkspaceKey,
  type RelayWorkspaceView,
} from "./relayControlProtocol.js";
import {
  createRelayControlRouter,
  type RelayControlMessage,
} from "./relayControlRouter.js";
import type { RelayWorkspaceSource } from "./relayWorkspaceSource.js";
import {
  createAcknowledgedWebRemoteControlRelayProtocol,
  type AcknowledgedWebRemoteControlRelayProtocolAdapter,
} from "./webRemoteControlAcknowledgedRelayProtocol.js";
import { handleRelayPlatformRequest } from "./relayPlatformRequests.js";
import { handleRelayActionRequest } from "./relayActionRequests.js";
import { createRelaySessionState, type RelaySessionState } from "./relaySessionState.js";

/**
 * relay 数据/控制面桥。
 *
 * 控制面路由官方手机页的全部 zcode_type 控制消息：bootstrap/workspace-list 从本地投影应答，
 * workspace-bridge-open 挂载 ChannelServer（数据面使用与官方手机页/桌面 Main 同构的
 * acknowledged transport，累计逻辑 ACK、重放、1 MiB 物理帧与 assembly 校验）。
 * platform-request / 动作请求 / 手机状态与日志分别交由对应处理函数。
 */

export interface RelayBridgeChannelOptions {
  services: ServiceCollection;
  sendFrame: (payload: unknown) => boolean;
  measureFrameBytes?: (frame: WebRemoteControlRpcTransportFramePayload) => number;
  workspace: RelayWorkspaceView;
  source: RelayWorkspaceSource;
  logger: ServiceLogger;
  /** 与 relay service 共享的手机侧会话状态（viewState、taskView epoch、terminal owner）。 */
  sessionState?: RelaySessionState;
  onDegraded?: (reasonCode: string) => void;
}

interface ActiveBridge {
  identity: WebRemoteControlRpcTransportIdentity;
  workspace: RelayWorkspaceView;
  adapter: AcknowledgedWebRemoteControlRelayProtocolAdapter;
  /** 日志包装层（LoggingChannelServer 只透传 registerChannel/ready，没有 dispose）。 */
  server: ChannelServer;
  /** 未包装的原始 ChannelServer：释放必须走它，否则 dispose 未定义会抛错。 */
  rawServer: ChannelServer;
  connectionScope: ReturnType<typeof createZCodeAgentConnectionScope> | undefined;
  readyAnnounced: boolean;
  disposeAdapterListeners: () => void;
}

export interface RelayBridgeChannel {
  /** relay data 帧 payload 入口；控制消息即时应答，rpc-frame 进入数据面。 */
  routePayload(payload: unknown): void;
  /** 同 bridge 重连后重放未 ACK 批次。 */
  replayUnacknowledged(): void;
  /** 推送 workspace-list-updated（按签名去重；force 强制）。 */
  pushWorkspaceListUpdated(force?: boolean): Promise<boolean>;
  /** transport 检测到 raw frame 超限等故障时标记 bridge degraded。 */
  markDegraded(reasonCode?: string): void;
  dispose(): void;
}

function identityFromMessage(message: RelayControlMessage): WebRemoteControlRpcTransportIdentity {
  const bridgeSessionId = typeof message.bridgeSessionId === "string" ? message.bridgeSessionId : "";
  const bridgeGeneration =
    typeof message.bridgeGeneration === "number" && Number.isSafeInteger(message.bridgeGeneration)
      ? message.bridgeGeneration
      : undefined;
  const recoveryId =
    typeof message.recoveryId === "string" && message.recoveryId ? message.recoveryId : undefined;
  return {
    bridgeSessionId,
    ...(bridgeGeneration !== undefined ? { bridgeGeneration } : {}),
    ...(recoveryId ? { recoveryId } : {}),
  };
}

function identityEcho(identity: WebRemoteControlRpcTransportIdentity): Record<string, unknown> {
  return {
    ...(identity.bridgeSessionId ? { bridgeSessionId: identity.bridgeSessionId } : {}),
    ...(identity.bridgeGeneration !== undefined
      ? { bridgeGeneration: identity.bridgeGeneration }
      : {}),
    ...(identity.recoveryId ? { recoveryId: identity.recoveryId } : {}),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

export function createRelayBridgeChannel(options: RelayBridgeChannelOptions): RelayBridgeChannel {
  let activeBridge: ActiveBridge | null = null;
  let bridgeOpenToken = 0;
  const sessionState = options.sessionState ?? createRelaySessionState();

  function sendControl(message: Record<string, unknown>): boolean {
    try {
      return Boolean(options.sendFrame(message));
    } catch (error) {
      options.logger.warn(undefined, "[relay] 控制消息发送失败", {
        zcodeType: message.zcode_type,
        message: errorMessage(error),
      });
      return false;
    }
  }

  function sendTransportFrame(payload: unknown): boolean {
    const bridge = activeBridge;
    if (!bridge || !bridge.readyAnnounced) return false;
    return options.sendFrame(payload);
  }

  /**
   * 释放桥。任何失败都只降级、绝不上抛：曾因日志包装层没有 dispose 抛出未捕获
   * TypeError，直接终止 server 主进程（表现为 WebUI 无响应、刷新后会话被停掉）。
   */
  function disposeActiveBridge(): void {
    if (!activeBridge) return;
    const bridge = activeBridge;
    activeBridge = null;
    try {
      bridge.disposeAdapterListeners();
    } catch (error) {
      options.logger.warn(undefined, "[relay] 释放桥监听失败（已忽略）", {
        message: errorMessage(error),
      });
    }
    try {
      bridge.adapter.dispose();
    } catch (error) {
      options.logger.warn(undefined, "[relay] 释放桥协议失败（已忽略）", {
        message: errorMessage(error),
      });
    }
    try {
      void bridge.connectionScope?.dispose();
    } catch (error) {
      options.logger.warn(undefined, "[relay] 释放桥连接作用域失败（已忽略）", {
        message: errorMessage(error),
      });
    }
    try {
      bridge.rawServer.dispose();
    } catch (error) {
      options.logger.warn(undefined, "[relay] 释放桥失败（已忽略，不影响主进程）", {
        message: errorMessage(error),
      });
    }
  }

  function endTerminalOwnerBridge(): void {
    const current = activeBridge;
    if (current) {
      sendControl({
        zcode_type: "bridge-degraded",
        ...identityEcho(current.identity),
        reason: "terminal-owner-ended",
      });
    }
    bridgeOpenToken += 1;
    disposeActiveBridge();
  }

  function handleBootstrapOwner(terminalClientSessionId?: string): void {
    if (terminalClientSessionId) {
      if (sessionState.terminalClientSessionId === terminalClientSessionId) return;
      endTerminalOwnerBridge();
      sessionState.terminalClientSessionId = terminalClientSessionId;
      sessionState.terminalOwnerId = randomUUID();
      return;
    }
    if (sessionState.terminalClientSessionId) {
      endTerminalOwnerBridge();
      sessionState.terminalClientSessionId = undefined;
      sessionState.terminalOwnerId = undefined;
    }
  }

  function mountBridge(
    identity: WebRemoteControlRpcTransportIdentity,
    workspace: RelayWorkspaceView,
  ): void {
    disposeActiveBridge();
    sessionState.lastWorkspaceListSignature = undefined;
    let bridge!: ActiveBridge;
    const adapter = createAcknowledgedWebRemoteControlRelayProtocol({
      ...identity,
      sendFrame: sendTransportFrame,
      ...(options.measureFrameBytes
        ? { measureFrameBytes: options.measureFrameBytes }
        : { measureFrameBytes: measureWebRemoteControlRpcRelayEnvelopeBytes }),
    });
    // deferInit：ChannelServer 构造即发 Initialize 握手帧，此时手机端的桥协议对象要等
    // 收到 workspace-bridge-ready 才建立，先到的帧会被可选链静默丢弃，因此必须挂载完成后
    // 显式 ready() 再发。LoggingChannelServer 只透传 registerChannel/ready。
    const rawServer = new ChannelServer(adapter.protocol, "web-remote-control-relay", 1000, true);
    bridge = {
      identity,
      workspace,
      adapter,
      server: new LoggingChannelServer(rawServer, (...args: unknown[]) =>
        options.logger.debug(undefined, "[relay:rpc]", ...args),
      ) as unknown as ChannelServer,
      rawServer,
      connectionScope: undefined,
      readyAnnounced: false,
      disposeAdapterListeners: () => {},
    };

    const disposeDegraded = adapter.onDegraded((fault) => {
      if (activeBridge !== bridge) return;
      options.logger.warn(undefined, "[relay] raw relay bridge degraded", {
        bridgeSessionId: identity.bridgeSessionId,
        bridgeGeneration: identity.bridgeGeneration,
        recoveryId: identity.recoveryId,
        reasonCode: fault.reasonCode,
        seq: fault.seq,
        messageSeq: fault.messageSeq,
      });
      sendControl({
        zcode_type: "bridge-degraded",
        ...identityEcho(identity),
        reason: "rpc-transport-fault",
      });
      options.onDegraded?.(fault.reasonCode);
    });
    const disposeSaturated = adapter.onSaturated(() => {
      if (activeBridge !== bridge) return;
      options.logger.debug(undefined, "[relay] 发送缓冲区达到饱和水位", {
        bridgeSessionId: identity.bridgeSessionId,
        unacknowledgedBytes: adapter.unacknowledgedBytes,
      });
    });
    const disposeDrained = adapter.onDrained(() => {
      if (activeBridge !== bridge) return;
      options.logger.debug(undefined, "[relay] 发送缓冲区已排空", {
        bridgeSessionId: identity.bridgeSessionId,
      });
    });
    bridge.disposeAdapterListeners = () => {
      disposeDegraded.dispose();
      disposeSaturated.dispose();
      disposeDrained.dispose();
    };

    const agentService = options.services.getOptional(IZCodeAgentService);
    bridge.connectionScope = agentService
      ? createZCodeAgentConnectionScope(agentService, {
          connectionId: `relay-bridge-${randomUUID()}`,
          clientMode: "web-remote-replayable",
          role: "terminal-client",
        })
      : undefined;
    const overrides = new Map<string, unknown>();
    if (bridge.connectionScope) {
      overrides.set(IZCodeAgentService.channelName, bridge.connectionScope.service);
    }
    // 与 server /ws 相同的边界：replayable 客户端不得获得 Provider Provisioning 写入面。
    if (options.services.getOptional(IProviderProvisioningTargetService)) {
      overrides.set(IProviderProvisioningTargetService.channelName, {
        apply: async () => {
          throw new Error("Provider Provisioning 仅支持受信 Desktop Host");
        },
      });
    }
    options.services.exposeOnChannelServer(bridge.server, overrides);
    activeBridge = bridge;
  }

  function readyActiveBridge(): void {
    const bridge = activeBridge;
    if (!bridge) return;
    bridge.readyAnnounced = true;
    bridge.rawServer.ready();
    bridge.adapter.flushPendingFrames();
  }

  async function respondToWorkspaceBridgeOpen(message: RelayControlMessage): Promise<void> {
    const identity = identityFromMessage(message);
    const echo = {
      requestId: message.requestId,
      ...identityEcho(identity),
    };
    const token = ++bridgeOpenToken;
    try {
      if (!identity.bridgeSessionId) throw new Error("workspace-bridge-open 缺少 bridgeSessionId");
      const terminalClientSessionId =
        typeof message.terminalClientSessionId === "string"
          ? message.terminalClientSessionId
          : undefined;
      if (
        terminalClientSessionId &&
        sessionState.terminalClientSessionId !== terminalClientSessionId
      ) {
        throw new Error("Terminal page session has ended; bootstrap is required.");
      }
      let matched: RelayWorkspaceView | null = null;
      let bridgeWorkspacePath: string | undefined;
      const project = message.project;
      const requestedKey = String(message.workspaceKey ?? "");
      const taskHostId =
        typeof message.taskHostId === "string" && message.taskHostId ? message.taskHostId : undefined;
      const taskId = typeof message.taskId === "string" && message.taskId ? message.taskId : undefined;
      const fileTreeTaskId =
        typeof message.fileTreeTaskId === "string" && message.fileTreeTaskId
          ? message.fileTreeTaskId
          : undefined;
      const taskTargetId = fileTreeTaskId ?? taskId;
      if (project && typeof project === "object" && !Array.isArray(project)) {
        const projectValue = project as Record<string, unknown>;
        const hostId = typeof projectValue.hostId === "string" ? projectValue.hostId : undefined;
        if (hostId && hostId !== "local") {
          throw new Error("远程项目暂不支持通过自部署 relay 打开");
        }
        const projectService = options.services.getOptional(IProjectService);
        if (!projectService) throw new Error("project.service-unavailable");
        const projectId =
          typeof projectValue.projectId === "string" && projectValue.projectId
            ? projectValue.projectId
            : undefined;
        const draftId =
          typeof projectValue.draftId === "string" && projectValue.draftId
            ? projectValue.draftId
            : undefined;
        const reuseDraft = projectValue.reuseDraft === true;
        const prepared = await projectService.prepareSession({
          ...(projectId ? { projectId } : {}),
          ...(hostId ? { hostId } : {}),
          ...(draftId ? { draftId } : {}),
          ...(reuseDraft ? { reuseDraft } : {}),
        });
        if (token !== bridgeOpenToken) {
          sendControl({
            zcode_type: "workspace-bridge-error",
            ...echo,
            reason: "unsupported-action",
            error: "Workspace bridge request was superseded.",
          });
          return;
        }
        if (prepared.workspaceIdentity) {
          throw new Error("远程工作区暂不支持通过自部署 relay 打开");
        }
        matched = {
          workspacePath: prepared.workspacePath,
          label: basename(prepared.workspacePath) || prepared.workspacePath,
          kind: "local",
          connectionState: "connected",
        };
      } else if (taskHostId && taskTargetId) {
        if (!requestedKey) throw new Error("workspace-bridge-open 缺少 workspaceKey");
        if (taskHostId !== "local") {
          throw new Error("远程任务暂不支持通过自部署 relay 打开");
        }
        const projectService = options.services.getOptional(IProjectService);
        if (!projectService) throw new Error("project.service-unavailable");
        const tree = await projectService.readTree({ hostId: "local", includeDeleted: true });
        const task = tree.tasks.find(
          (item) =>
            item.hostId === "local" &&
            item.taskId === taskTargetId &&
            (item.workspaceIdentity?.trim() || item.workspacePath) === requestedKey,
        );
        if (!task) throw new Error("project.task-not-found");
        const directories = await projectService.resolveSessionDirectories(task, "local");
        if (
          directories.workspacePath !== task.workspacePath ||
          directories.workspaceIdentity !== task.workspaceIdentity
        ) {
          throw new Error("project.task-directory-mismatch");
        }
        if (token !== bridgeOpenToken) {
          sendControl({
            zcode_type: "workspace-bridge-error",
            ...echo,
            reason: "unsupported-action",
            error: "Workspace bridge request was superseded.",
          });
          return;
        }
        matched = {
          workspacePath: directories.workspacePath,
          label: basename(directories.workspacePath) || directories.workspacePath,
          kind: "local",
          connectionState: "connected",
        };
        // fileTreeTaskId 只解析任务目录供文件树使用：worktree 任务在 cwd 打开文件树，不选择任务或标记已读。
        if (fileTreeTaskId && !taskId && directories.cwd) {
          bridgeWorkspacePath = directories.cwd;
        }
      } else {
        if (!requestedKey) throw new Error("workspace-bridge-open 缺少 workspaceKey");
        matched = await options.source.resolveWorkspaceByKey(requestedKey);
        if (token !== bridgeOpenToken) {
          sendControl({
            zcode_type: "workspace-bridge-error",
            ...echo,
            reason: "unsupported-action",
            error: "Workspace bridge request was superseded.",
          });
          return;
        }
      }
      if (!matched) throw new Error("目标工作区不在当前自部署 server 中");
      mountBridge(identity, matched);
      const terminalOwnerId =
        terminalClientSessionId && sessionState.terminalOwnerId
          ? sessionState.terminalOwnerId
          : undefined;
      const sentReady = sendControl({
        zcode_type: "workspace-bridge-ready",
        ...echo,
        bridge: {
          ...identityEcho(identity),
          kind: matched.kind,
          workspaceKey: resolveRelayWorkspaceKey(matched),
          workspacePath: bridgeWorkspacePath ?? matched.workspacePath,
          ...(typeof message.taskId === "string" && message.taskId
            ? { initialTaskId: message.taskId }
            : {}),
          ...(terminalOwnerId ? { terminalOwnerId } : {}),
        },
      });
      if (!sentReady) {
        disposeActiveBridge();
        options.logger.warn(undefined, "[relay] workspace-bridge-ready 发送失败，桥未就绪", {
          workspaceKey: resolveRelayWorkspaceKey(matched),
          bridgeSessionId: identity.bridgeSessionId,
        });
        return;
      }
      // Initialize 握手帧必须在 workspace-bridge-ready 控制消息之后发送：
      // 手机端的桥协议对象（acceptPayload 路由目标）收到 ready 才建立，先到的
      // rpc-frame 会被可选链静默丢弃，ChannelClient 将永远等不到握手（实测卡死）。
      // 同一流上先 ready 后 Initialize，手机端微任务先完成桥建立再处理下一帧。
      readyActiveBridge();
      options.logger.info(undefined, "[relay] workspace bridge 已就绪", {
        workspaceKey: resolveRelayWorkspaceKey(matched),
        bridgeSessionId: identity.bridgeSessionId,
      });
      // 桥就绪后立即推送一次 workspace-list-updated（按签名去重），让手机刷新项目树/列表。
      await pushWorkspaceListUpdated();
    } catch (error) {
      const message_ = errorMessage(error);
      options.logger.warn(undefined, "[relay] workspace bridge open 拒绝", { error: message_ });
      sendControl({
        zcode_type: "workspace-bridge-error",
        ...echo,
        reason: "unsupported-action",
        error: message_,
      });
    }
  }

  function handleRpcFrame(message: RelayControlMessage): void {
    const bridge = activeBridge;
    if (!bridge) {
      options.logger.debug(undefined, "[relay] 无活动桥，丢弃 rpc-frame");
      return;
    }
    const accepted = bridge.adapter.acceptPayload(message);
    if (!accepted) {
      options.logger.debug(undefined, "[relay] rpc-frame 未被当前桥接收（identity 不匹配或桥已降级）");
    }
  }

  function handleMobileViewStateUpdate(
    viewState: WebRemoteControlMobileViewState,
    deviceInfo?: WebRemoteControlMobileDeviceInfo,
  ): void {
    sessionState.mobileViewState = viewState;
    if (deviceInfo) sessionState.mobileDeviceInfo = deviceInfo;
    options.logger.debug(undefined, "[relay] 更新手机视图状态", {
      activeWorkspaceKey: viewState.activeWorkspaceKey,
      activeTaskId: viewState.activeTaskId,
      updatedAt: viewState.updatedAt,
    });
  }

  function handleMobileTaskViewUpdate(payload: WebRemoteControlMobileTaskViewUpdatePayload): void {
    const bridge = activeBridge;
    if (!bridge || !bridge.readyAnnounced) return;
    if (payload.epoch !== sessionState.mobileTaskViewEpoch) return;
    if (payload.seq <= (sessionState.mobileTaskViewSeq ?? -1)) return;
    if (
      payload.bridgeSessionId !== bridge.identity.bridgeSessionId ||
      payload.bridgeGeneration !== bridge.identity.bridgeGeneration
    ) {
      return;
    }
    const view = payload.view;
    if (
      view &&
      (view.workspacePath !== bridge.workspace.workspacePath ||
        resolveRelayWorkspaceKey(view) !== resolveRelayWorkspaceKey(bridge.workspace))
    ) {
      return;
    }
    sessionState.mobileTaskViewSeq = payload.seq;
    sessionState.mobileTaskView = view;
    options.logger.debug(undefined, "[relay] 更新手机可见任务", {
      bridgeSessionId: payload.bridgeSessionId,
      seq: payload.seq,
      taskId: view?.taskId,
    });
  }

  function handleMobileDiagnostic(payload: WebRemoteControlMobileDiagnosticPayload): void {
    options.logger.info(undefined, "[relay] mobile diagnostic", {
      event: payload.event,
      timestamp: payload.timestamp,
      state: payload.state,
      previousState: payload.previousState,
      pairStatus: payload.pairStatus,
      closeCode: payload.closeCode,
      closeReason: payload.closeReason,
      wasClean: payload.wasClean,
      wasPaired: payload.wasPaired,
      failureReason: payload.failureReason,
      failureMessage: truncate(payload.failureMessage, 500),
      visibilityState: payload.visibilityState,
      online: payload.online,
      hiddenDurationMs: payload.hiddenDurationMs,
    });
  }

  function handleMobileLog(payload: WebRemoteControlMobileLogPayload): void {
    const events = Array.isArray(payload.events) ? payload.events : [];
    let warnCount = 0;
    let errorCount = 0;
    for (const event of events) {
      if (event.level === "warn") warnCount += 1;
      if (event.level === "error") errorCount += 1;
    }
    const summary = {
      sessionId: payload.sessionId,
      deviceId: payload.device?.id,
      count: events.length,
      warnCount,
      errorCount,
    };
    if (warnCount + errorCount > 0) {
      options.logger.info(undefined, "[relay] mobile-log 收到告警/错误", summary);
    } else {
      options.logger.debug(undefined, "[relay] mobile-log 摘要", summary);
    }
    for (const event of events) {
      if (event.level !== "warn" && event.level !== "error") continue;
      const details = {
        level: event.level,
        ts: event.ts,
        name: event.name,
        tag: event.tag,
        message: truncate(event.message, 500),
      };
      if (event.level === "error") {
        options.logger.warn(undefined, "[relay] mobile-log error", details);
      } else {
        options.logger.info(undefined, "[relay] mobile-log warn", details);
      }
    }
  }

  function handleAppError(payload: { requestId?: string; reason?: string; error?: string }): void {
    options.logger.warn(undefined, "[relay] mobile app-error", {
      requestId: payload.requestId,
      reason: payload.reason,
      error: truncate(payload.error, 500),
    });
  }

  async function pushWorkspaceListUpdated(force = false): Promise<boolean> {
    const bridge = activeBridge;
    if (!bridge || !bridge.readyAnnounced) return false;
    let result;
    try {
      result = await options.source.buildListResult();
    } catch (error) {
      options.logger.warn(undefined, "[relay] 构建 workspace-list-updated 失败", {
        message: errorMessage(error),
      });
      return false;
    }
    const signature = buildRelayWorkspaceListSignature(result);
    if (!force && sessionState.lastWorkspaceListSignature === signature) return false;
    const sent = sendControl({
      zcode_type: "workspace-list-updated",
      result,
    });
    if (sent) sessionState.lastWorkspaceListSignature = signature;
    return sent;
  }

  const router = createRelayControlRouter({
    sendFrame: (message) => {
      sendControl(message);
    },
    source: options.source,
    openBridge: respondToWorkspaceBridgeOpen,
    handleRpcFrame,
    handlePlatformRequest: (message) =>
      handleRelayPlatformRequest(
        options.services,
        message as unknown as Parameters<typeof handleRelayPlatformRequest>[1],
        options.logger,
      ),
    handleActionRequest: async (message) => {
      const response = await handleRelayActionRequest(
        options.services,
        message as unknown as Parameters<typeof handleRelayActionRequest>[1],
        options.logger,
      );
      if (
        response &&
        response.zcode_type === "workspace-create-response" &&
        response.success === true
      ) {
        void pushWorkspaceListUpdated(true);
      }
      return response;
    },
    onBootstrap: handleBootstrapOwner,
    onMobileViewStateUpdate: handleMobileViewStateUpdate,
    onMobileTaskViewUpdate: handleMobileTaskViewUpdate,
    onMobileLog: handleMobileLog,
    onMobileDiagnostic: handleMobileDiagnostic,
    onAppError: handleAppError,
    onTelemetryReport: (payload) => {
      options.logger.debug(undefined, "[relay] telemetry-report", {
        zcodeType: (payload as { zcode_type?: string }).zcode_type,
      });
    },
    logger: options.logger,
  });

  return {
    routePayload: (payload: unknown) => router.route(payload),
    replayUnacknowledged() {
      const bridge = activeBridge;
      if (bridge?.readyAnnounced && !bridge.adapter.isDegraded()) {
        bridge.adapter.replayUnacknowledged();
      }
    },
    pushWorkspaceListUpdated,
    markDegraded(reasonCode?: string) {
      const bridge = activeBridge;
      if (bridge && !bridge.adapter.isDegraded()) bridge.adapter.markDegraded(reasonCode);
    },
    dispose() {
      bridgeOpenToken += 1;
      try {
        disposeActiveBridge();
      } catch (error) {
        options.logger.warn(undefined, "[relay] 关闭桥失败（已忽略）", {
          message: errorMessage(error),
        });
      }
    },
  };
}
