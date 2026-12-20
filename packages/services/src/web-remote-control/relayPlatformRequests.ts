import type {
  CreateTempTextAttachmentRequest,
  LoadCliMcpFromUserDirectoryRequest,
  MigrateLegacyCommonMcpRequest,
  SaveCliMcpToUserDirectoryRequest,
  WSLDistro,
} from "@zcode/shared";
import type { ServiceCollection } from "../collection.js";
import type { ServiceLogger } from "../logger/serviceLogger.js";
import { IHostNativeService } from "../host-native/contract.js";
import { IMcpSyncService } from "../mcp-sync/mcpSync.js";
import { migrateLegacyCommonMcp } from "./relayLegacyMcpMigration.js";

export interface RelayPlatformRequestMessage {
  zcode_type: "platform-request";
  requestId: string;
  method: string;
  args?: unknown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireHostNative(services: ServiceCollection) {
  const hostNative = services.getOptional(IHostNativeService);
  if (!hostNative) throw new Error("Host-native platform service is unavailable on this server.");
  return hostNative;
}

function requireMcpSync(services: ServiceCollection) {
  const mcpSync = services.getOptional(IMcpSyncService);
  if (!mcpSync) throw new Error("MCP sync service is unavailable on this server.");
  return mcpSync;
}

/**
 * 执行手机 `platform-request`，返回 `platform-response` payload。
 *
 * 自部署 server 已注册 `IHostNativeService`（hostNative: true）与 `IMcpSyncService`；
 * 与桌面 Main 的 platformHandlers 同语义，但所有失败都折成 success:false 应答，
 * 不能让手机端因没有响应而等到 10s 超时。
 */
export async function handleRelayPlatformRequest(
  services: ServiceCollection,
  message: RelayPlatformRequestMessage,
  logger: ServiceLogger,
): Promise<Record<string, unknown>> {
  const base = {
    zcode_type: "platform-response",
    requestId: message.requestId,
    method: message.method,
  };
  try {
    let result: unknown;
    switch (message.method) {
      case "isDockerAvailable":
        result = await requireHostNative(services).isDockerAvailable();
        break;
      case "listWSLDistros":
        // WSL 仅存在于 Windows 宿主；自部署 Linux 宿主没有可列出的发行版。
        result = [] satisfies WSLDistro[];
        break;
      case "listDockerContainers":
        result = await requireHostNative(services).listDockerContainers(
          (message.args ?? undefined) as { all?: boolean } | undefined,
        );
        break;
      case "listSSHConfigAliases":
        result = await requireHostNative(services).listSSHConfigAliases();
        break;
      case "createTempTextAttachment":
        result = await requireHostNative(services).createTempTextAttachment(
          message.args as CreateTempTextAttachmentRequest,
        );
        break;
      case "loadMcpFromUserDirectory":
        result = await requireMcpSync(services).loadMcpFromUserDirectory(
          message.args as LoadCliMcpFromUserDirectoryRequest | undefined,
        );
        break;
      case "saveMcpToUserDirectory":
        try {
          await requireMcpSync(services).saveMcpToUserDirectory(
            message.args as SaveCliMcpToUserDirectoryRequest,
          );
          result = { success: true };
        } catch (error) {
          result = { success: false, error: errorMessage(error) };
        }
        break;
      case "migrateLegacyCommonMcp":
        result = await migrateLegacyCommonMcp(
          message.args as MigrateLegacyCommonMcpRequest | undefined,
        );
        break;
      default:
        throw new Error(`Unsupported platform request method: ${message.method}`);
    }
    return { ...base, success: true, result } as Record<string, unknown>;
  } catch (error) {
    const error_ = errorMessage(error);
    logger.warn(undefined, "[relay] platform request failed", {
      method: message.method,
      requestId: message.requestId,
      error: error_,
    });
    return { ...base, success: false, error: error_ };
  }
}
