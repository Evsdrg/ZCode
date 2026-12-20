import {
  normalizeWebRemoteControlWorkspaceName,
  resolveWebRemoteControlWorkspaceKey,
} from "@zcode/shared";
import type { ServiceCollection } from "../collection.js";
import type { ServiceLogger } from "../logger/serviceLogger.js";
import { IZCodeTaskService } from "../session/zcodeTaskService.js";
import { IFileService } from "../file/file.js";
import { IProjectService } from "../project/contract.js";

export interface RelayActionRequestMessage {
  zcode_type: "task-pin-request" | "task-archive-request" | "workspace-create-request";
  requestId: string;
  taskId?: unknown;
  workspacePath?: unknown;
  workspaceIdentity?: unknown;
  pinned?: unknown;
  archived?: unknown;
  name?: unknown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireTaskService(services: ServiceCollection) {
  const taskService = services.getOptional(IZCodeTaskService);
  if (!taskService) throw new Error("Task service is unavailable on this server.");
  return taskService;
}

function taskTarget(message: RelayActionRequestMessage) {
  if (typeof message.taskId !== "string" || !message.taskId) throw new Error("Missing taskId");
  if (typeof message.workspacePath !== "string" || !message.workspacePath)
    throw new Error("Missing workspacePath");
  return {
    taskId: message.taskId,
    workspacePath: message.workspacePath,
    ...(typeof message.workspaceIdentity === "string" && message.workspaceIdentity
      ? { workspaceIdentity: message.workspaceIdentity }
      : {}),
  };
}

async function createLocalProject(
  services: ServiceCollection,
  name: string,
): Promise<{ workspacePath: string; projectId?: string; hostId?: string }> {
  const fileService = services.getOptional(IFileService);
  if (!fileService) throw new Error("File service is unavailable on this server.");
  const { path: workspacePath } = await fileService.createScratchWorkspace({ name });
  const projectService = services.getOptional(IProjectService);
  if (!projectService) return { workspacePath };
  const existing = (await projectService.readProjects()).find(
    (project) =>
      !project.deleted &&
      !project.legacySingleRoot &&
      project.roots.some((root) => root.rootPath === workspacePath),
  );
  const project =
    existing ??
    (await projectService.saveProject({
      name,
      defaultName: name,
      roots: [workspacePath],
      primaryRoot: workspacePath,
    }));
  return {
    workspacePath,
    projectId: project.id,
    ...(project.hostId ? { hostId: project.hostId } : {}),
  };
}

/**
 * 执行手机动作请求（置顶 / 归档 / 新建项目），返回对应 response payload。
 *
 * 与桌面 renderer 的 `executeWebRemoteControlRendererAction` 同语义，但自部署 server
 * 本身就是本地 Host，直接调用同一 service 层；任何失败都折成 success:false 应答。
 */
export async function handleRelayActionRequest(
  services: ServiceCollection,
  message: RelayActionRequestMessage,
  logger: ServiceLogger,
): Promise<Record<string, unknown> | null> {
  switch (message.zcode_type) {
    case "task-pin-request": {
      const requestId = message.requestId;
      const taskId = typeof message.taskId === "string" ? message.taskId : "";
      try {
        const target = taskTarget(message);
        if (typeof message.pinned !== "boolean") throw new Error("Missing pinned value");
        await requireTaskService(services).setTaskPinned({
          ...target,
          pinned: message.pinned,
        });
        return {
          zcode_type: "task-pin-response",
          requestId,
          taskId: target.taskId,
          success: true,
          pinned: message.pinned,
        };
      } catch (error) {
        const error_ = errorMessage(error);
        logger.warn(undefined, "[relay] task pin failed", { taskId, error: error_ });
        return {
          zcode_type: "task-pin-response",
          requestId,
          taskId,
          success: false,
          error: error_,
        };
      }
    }
    case "task-archive-request": {
      const requestId = message.requestId;
      const taskId = typeof message.taskId === "string" ? message.taskId : "";
      const archived = typeof message.archived === "boolean" ? message.archived : true;
      try {
        const target = taskTarget(message);
        const taskService = requireTaskService(services);
        if (archived) await taskService.archiveTask(target);
        else await taskService.unarchiveTask(target);
        return {
          zcode_type: "task-archive-response",
          requestId,
          taskId: target.taskId,
          success: true,
          archived,
        };
      } catch (error) {
        const error_ = errorMessage(error);
        logger.warn(undefined, "[relay] task archive failed", { taskId, error: error_ });
        return {
          zcode_type: "task-archive-response",
          requestId,
          taskId,
          success: false,
          error: error_,
        };
      }
    }
    case "workspace-create-request": {
      const requestId = message.requestId;
      try {
        const name = normalizeWebRemoteControlWorkspaceName(
          typeof message.name === "string" ? message.name : "",
        );
        const created = await createLocalProject(services, name);
        return {
          zcode_type: "workspace-create-response",
          requestId,
          success: true,
          workspacePath: created.workspacePath,
          workspaceKey: resolveWebRemoteControlWorkspaceKey({
            workspacePath: created.workspacePath,
          }),
          ...(created.projectId ? { projectId: created.projectId } : {}),
          ...(created.hostId ? { hostId: created.hostId } : {}),
        };
      } catch (error) {
        const error_ = errorMessage(error);
        logger.warn(undefined, "[relay] workspace create failed", { error: error_ });
        return {
          zcode_type: "workspace-create-response",
          requestId,
          success: false,
          error: error_,
        };
      }
    }
    default:
      return null;
  }
}
