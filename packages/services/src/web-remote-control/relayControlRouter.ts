import {
  resolveUnrecognizedWebRemoteControlRequest,
  type WebRemoteControlMobileDeviceInfo,
  type WebRemoteControlMobileDiagnosticPayload,
  type WebRemoteControlMobileTaskViewUpdatePayload,
  type WebRemoteControlMobileViewState,
} from "@zcode/shared";
import type { WebRemoteControlMobileLogPayload } from "@zcode/shared/web-remote-relay";
import type { ServiceLogger } from "../logger/serviceLogger.js";
import type { RelayWorkspaceSource } from "./relayWorkspaceSource.js";

/**
 * 官方手机页的控制消息路由（bootstrap / workspace-list / bridge-open / reconnect /
 * platform / 动作请求 / 手机状态与日志 / 数据面帧）。与桥的生命周期解耦：本模块只做协议分派，
 * 具体的桥挂载、RPC 数据面与业务执行由调用方注入。
 *
 * 任何异常都不得上抛：路由入口由 relay socket 事件驱动，
 * 未捕获异常会终止 server 主进程（曾实测）。
 */

export type RelayControlMessage = {
  zcode_type: string;
  requestId?: unknown;
  [key: string]: unknown;
};

export interface RelayControlRouterDeps {
  sendFrame(message: Record<string, unknown>): void;
  source: RelayWorkspaceSource;
  /** 挂载数据面桥并回 workspace-bridge-ready/error。 */
  openBridge(message: RelayControlMessage): Promise<void>;
  handleRpcFrame(message: RelayControlMessage): void;
  handlePlatformRequest(message: RelayControlMessage): Promise<Record<string, unknown>>;
  handleActionRequest(message: RelayControlMessage): Promise<Record<string, unknown> | null>;
  onBootstrap?(terminalClientSessionId?: string): void;
  onMobileViewStateUpdate?(
    viewState: WebRemoteControlMobileViewState,
    deviceInfo?: WebRemoteControlMobileDeviceInfo,
  ): void;
  onMobileTaskViewUpdate?(payload: WebRemoteControlMobileTaskViewUpdatePayload): void;
  onMobileLog?(payload: WebRemoteControlMobileLogPayload): void;
  onMobileDiagnostic?(payload: WebRemoteControlMobileDiagnosticPayload): void;
  onAppError?(payload: { requestId?: string; reason?: string; error?: string }): void;
  onTelemetryReport?(payload: unknown): void;
  logger: ServiceLogger;
}

export interface RelayControlRouter {
  route(payload: unknown): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createRelayControlRouter(deps: RelayControlRouterDeps): RelayControlRouter {
  const sendControl = deps.sendFrame;

  function routeUnsafe(payload: unknown): void {
    if (!payload || typeof payload !== "object") return;
    const message = payload as RelayControlMessage;
    const requestId = message.requestId;
    switch (message.zcode_type) {
      case "bootstrap-request":
        deps.onBootstrap?.(
          typeof message.terminalClientSessionId === "string"
            ? message.terminalClientSessionId
            : undefined,
        );
        void deps.source.buildBootstrapResult().then(
          (result) => {
            const sent = sendControl({
              zcode_type: "bootstrap-response",
              requestId,
              success: true,
              result,
            });
            deps.logger.info(undefined, "[relay] bootstrap-response 已发送", { sent });
          },
          (error: unknown) => {
            const sent = sendControl({
              zcode_type: "bootstrap-response",
              requestId,
              success: false,
              error: errorMessage(error),
            });
            deps.logger.info(undefined, "[relay] bootstrap-response(失败) 已发送", { sent });
          },
        );
        break;
      case "workspace-list-request":
        void deps.source.buildListResult().then(
          (result) =>
            sendControl({
              zcode_type: "workspace-list-response",
              requestId,
              success: true,
              result,
            }),
          (error: unknown) =>
            sendControl({
              zcode_type: "workspace-list-response",
              requestId,
              success: false,
              error: errorMessage(error),
            }),
        );
        break;
      case "workspace-bridge-open":
        void deps.openBridge(message).catch((error: unknown) => {
          deps.logger.warn(undefined, "[relay] workspace bridge open 抛错（已忽略）", {
            error: errorMessage(error),
          });
        });
        break;
      case "workspace-reconnect-request": {
        const workspaceKey = typeof message.workspaceKey === "string" ? message.workspaceKey : "";
        void deps.source.resolveWorkspaceByKey(workspaceKey).then(
          (matched) => {
            if (matched) {
              sendControl({
                zcode_type: "workspace-reconnect-response",
                requestId,
                workspaceKey,
                success: true,
              });
              return;
            }
            sendControl({
              zcode_type: "workspace-reconnect-response",
              requestId,
              workspaceKey,
              success: false,
              error: "目标工作区不在当前自部署 server 中",
            });
          },
          (error: unknown) => {
            sendControl({
              zcode_type: "workspace-reconnect-response",
              requestId,
              workspaceKey,
              success: false,
              error: errorMessage(error),
            });
          },
        );
        break;
      }
      case "platform-request":
        void deps.handlePlatformRequest(message).then(
          (response) => sendControl(response),
          (error: unknown) => {
            deps.logger.warn(undefined, "[relay] platform request 处理抛错", {
              method: message.method,
              error: errorMessage(error),
            });
            sendControl({
              zcode_type: "platform-response",
              requestId,
              method: message.method,
              success: false,
              error: errorMessage(error),
            });
          },
        );
        break;
      case "task-pin-request":
      case "task-archive-request":
      case "workspace-create-request":
        void deps.handleActionRequest(message).then(
          (response) => {
            if (response) sendControl(response);
          },
          (error: unknown) => {
            deps.logger.warn(undefined, "[relay] action request 处理抛错", {
              zcodeType: message.zcode_type,
              error: errorMessage(error),
            });
            const responseType =
              message.zcode_type === "task-pin-request"
                ? "task-pin-response"
                : message.zcode_type === "task-archive-request"
                  ? "task-archive-response"
                  : "workspace-create-response";
            sendControl({
              zcode_type: responseType,
              requestId,
              ...(responseType === "workspace-create-response"
                ? {}
                : { taskId: typeof message.taskId === "string" ? message.taskId : "" }),
              success: false,
              error: errorMessage(error),
            });
          },
        );
        break;
      case "mobile-view-state-update":
        if (message.viewState && typeof message.viewState === "object") {
          deps.onMobileViewStateUpdate?.(
            message.viewState as WebRemoteControlMobileViewState,
            message.deviceInfo as WebRemoteControlMobileDeviceInfo | undefined,
          );
        }
        break;
      case "mobile-task-view-update":
        if (typeof message.epoch === "string" && typeof message.seq === "number") {
          deps.onMobileTaskViewUpdate?.(message as unknown as WebRemoteControlMobileTaskViewUpdatePayload);
        }
        break;
      case "mobile-task-view-request":
        deps.logger.debug(undefined, "[relay] 忽略手机发来的 mobile-task-view-request", {
          epoch: message.epoch,
        });
        break;
      case "mobile-diagnostic":
        deps.onMobileDiagnostic?.(message as unknown as WebRemoteControlMobileDiagnosticPayload);
        break;
      case "mobile-log":
        deps.onMobileLog?.(message as unknown as WebRemoteControlMobileLogPayload);
        break;
      case "app-error":
        deps.onAppError?.({
          ...(typeof message.requestId === "string" ? { requestId: message.requestId } : {}),
          ...(typeof message.reason === "string" ? { reason: message.reason } : {}),
          ...(typeof message.error === "string" ? { error: message.error } : {}),
        });
        break;
      case "telemetry-report":
        deps.onTelemetryReport?.(message);
        break;
      case "rpc-frame":
      case "rpc-frame-ack":
        deps.handleRpcFrame(message);
        break;
      default: {
        const unrecognized = resolveUnrecognizedWebRemoteControlRequest(payload);
        if (unrecognized) {
          sendControl({
            zcode_type: "app-error",
            requestId: unrecognized.requestId,
            reason: "unsupported-action",
            error: `Self-host relay does not recognize app payload type: ${unrecognized.zcodeType}`,
          });
          break;
        }
        deps.logger.debug(undefined, "[relay] 忽略未知控制消息", {
          zcodeType: message.zcode_type,
        });
        break;
      }
    }
  }

  return {
    route(payload: unknown) {
      try {
        routeUnsafe(payload);
      } catch (error) {
        deps.logger.warn(undefined, "[relay] 路由 payload 抛错（已忽略，不影响主进程）", {
          message: errorMessage(error),
        });
      }
    },
  };
}
