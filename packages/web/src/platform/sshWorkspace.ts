import {
  buildServerRemoteWorkspaceIdentity,
  createUuid,
  stripRemoteTargetSecrets,
  type IPlatformService,
  type RemoteSessionClosedEvent,
} from "@zcode/shared";
import {
  bindLiveRemoteWorkspaceSession,
  confirmSshDeviceSync,
  registerRemoteWorkspaceSession,
  unregisterRemoteWorkspaceSession,
  getRemoteWorkspaceSession,
} from "@zcode/ui";
import { connectViaWebSocket } from "@zcode/client";

type SshPlatform = Required<
  Pick<
    IPlatformService,
    | "connectRemote"
    | "disposeRemoteSession"
    | "cancelPendingRemoteConnection"
    | "onRemoteSessionClosed"
    | "bindRemoteWorkspaceSessionContext"
  >
>;
interface Result {
  ticket?: string;
  confirmation?: string;
  hostId?: string;
  sourceServerId?: string;
  fingerprint?: string;
  error?: string;
}
async function post(action: string, input: unknown, signal?: AbortSignal): Promise<Result> {
  const r = await fetch(`/api/ssh-workspace/${action}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
    cache: "no-store",
    redirect: "error",
  });
  const result: Result = await r.json();
  if (!r.ok)
    throw Object.assign(new Error(result.error ?? "ssh.connection-failed"), { code: result.error });
  return result;
}

export function createSshWorkspacePlatform(): SshPlatform {
  const pending = new Map<string, AbortController>();
  const listeners = new Set<(e: RemoteSessionClosedEvent) => void>();
  return {
    onRemoteSessionClosed(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async cancelPendingRemoteConnection(id) {
      if (id) pending.get(id)?.abort();
    },
    async disposeRemoteSession(id) {
      unregisterRemoteWorkspaceSession(id);
    },
    async connectRemote(target, id = createUuid(), context) {
      if (target.kind !== "ssh") return { success: false, error: "ssh.unsupported-target" };
      const controller = new AbortController();
      pending.get(id)?.abort();
      pending.set(id, controller);
      const signal = controller.signal;
      const sessionId = createUuid();
      let registered = false;
      try {
        const first = await post(
          "connect",
          {
            target,
            install: context?.confirmSourceServerInstall === true,
            retain: context?.connectTrigger === "reconnect",
            workspaceIdentity: context?.workspaceIdentity,
          },
          signal,
        );
        if (!first.sourceServerId) throw new Error("ssh.source-unidentified");
        let ticket = first.ticket;
        if (first.confirmation) {
          const input = { hostId: first.hostId, confirmation: first.confirmation };
          const device = `${target.username}@${target.host}:${target.port ?? 22}\n${first.fingerprint}\nSource: ${first.sourceServerId}`;
          if (!(await confirmSshDeviceSync(device, signal))) {
            await post("cancel", input);
            throw new Error("ssh.confirmation-cancelled");
          }
          ticket = (await post("confirm", input, signal)).ticket;
        }
        if (!ticket) throw new Error("ssh.ticket-unavailable");
        const url = new URL(
          `/ws/ssh-workspace/${encodeURIComponent(ticket)}`,
          window.location.href,
        );
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        const services = await connectViaWebSocket(url.href, {
          signal,
          onClose: () => {
            if (!registered || signal.aborted) return;
            for (const listener of listeners)
              listener({ sessionId, reason: "host-exit", exitCode: null, signal: null });
            unregisterRemoteWorkspaceSession(sessionId);
          },
        });
        // upgrade 先于 Source RPC ready；必须拿到远端回应且未被取消才向共享 store 发布。
        await services.systemService.info();
        signal.throwIfAborted();
        const safeTarget = stripRemoteTargetSecrets(target);
        registerRemoteWorkspaceSession({
          sessionId,
          sourceServerId: first.sourceServerId,
          target: safeTarget,
          services,
          dispose: () => controller.abort(),
        });
        registered = true;
        return { success: true, sessionId };
      } catch (error) {
        controller.abort();
        return {
          success: false,
          error: error instanceof Error ? error.message : "ssh.connection-failed",
          ...(error &&
          typeof error === "object" &&
          "code" in error &&
          typeof error.code === "string"
            ? { reasonCode: error.code }
            : {}),
        };
      } finally {
        if (pending.get(id) === controller) pending.delete(id);
      }
    },
    async bindRemoteWorkspaceSessionContext({
      remoteSessionId,
      workspacePath,
      workspaceIdentity,
      workspacePurpose,
    }) {
      const s = getRemoteWorkspaceSession(remoteSessionId);
      if (!s?.sourceServerId || !workspacePath.startsWith("/"))
        throw new Error("ssh.workspace-not-ready");
      const identity = buildServerRemoteWorkspaceIdentity({
        serverId: s.sourceServerId,
        workspacePath,
      });
      if (workspaceIdentity && workspaceIdentity !== identity)
        throw new Error("ssh.workspace-identity-mismatch");
      await s.services.sourceServerWorkspaceService.resolveWorkspace({
        workspacePath,
        legacyRouteHint: identity,
      });
      bindLiveRemoteWorkspaceSession(s, {
        workspacePath,
        workspaceIdentity: identity,
        workspacePurpose,
      });
      return {
        remoteSessionId,
        sourceServerId: s.sourceServerId,
        workspacePath,
        workspaceIdentity: identity,
        workspacePurpose,
      };
    },
  };
}
