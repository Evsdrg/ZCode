import type { IProviderProvisioningTargetService } from "@zcode/services";
import type { ProviderProvisioningSource } from "@zcode/services/node";
import {
  connectReplayableSourceOverDuplex,
  connectServerRemoteOverDuplex,
  type ServerRemoteConnection,
  type ReplayableSourceOptions,
} from "./serverRemoteConnection.js";
import { DeviceGrants, SshProvisioningGate, type SshDeviceBinding } from "./sshProvisioning.js";

/** Host-owned generation. The privileged accessor never leaves this closure. */
export async function connectProvisionedSshDevice(options: {
  binding: SshDeviceBinding;
  transport: Pick<ReplayableSourceOptions, "ingressToken" | "createConnection">;
  grants: DeviceGrants;
  gate: SshProvisioningGate;
  source: ProviderProvisioningSource;
  isMemberCurrent(): Promise<boolean>;
  onClose?(): void;
}) {
  const { binding, gate } = options;
  let closed = false;
  let registration: { dispose(): void } | undefined;
  const children = new Set<ServerRemoteConnection>();
  let host: ServerRemoteConnection | undefined;
  let cancelChallenge: (() => void) | undefined;
  const dispose = () => {
    if (closed) return;
    closed = true;
    cancelChallenge?.();
    registration?.dispose();
    for (const child of children) child.dispose();
    children.clear();
    host?.dispose();
    options.onClose?.();
  };
  const isCurrent = async () => !closed && (await options.isMemberCurrent()) && !closed;
  const check = async () => {
    if (!(await isCurrent())) throw new Error("ssh.stale-device");
  };
  const transport = { ...options.transport, expectedSourceServerId: binding.sourceServerId };
  try {
    await check();
    host = await connectServerRemoteOverDuplex({ ...transport, onClose: dispose });
    if (closed) {
      host.dispose();
      throw new Error("ssh.connection-closed");
    }
    await check();
    const target = (
      host.services as typeof host.services & {
        providerProvisioningTargetService?: IProviderProvisioningTargetService;
      }
    ).providerProvisioningTargetService;
    if (!target) throw new Error("ssh.provisioning-unavailable");
    const owner = { binding, isCurrent, source: options.source, target };
    cancelChallenge = () => gate.cancel(owner);
    let activating: Promise<void> | undefined;
    const activate = async () => {
      if (!activating)
        activating = (async () => {
          registration = await gate.activate(owner);
          try {
            await check();
          } catch (error) {
            registration.dispose();
            throw error;
          }
        })().catch((error) => {
          dispose();
          throw error;
        });
      await activating;
    };
    const confirmation = (await options.grants.has(binding)) ? undefined : gate.challenge(owner);
    if (!confirmation) await activate();
    await check();
    return {
      confirmation,
      async confirm(token: string) {
        await gate.confirm(token, owner);
        await activate();
      },
      async openWorkspace(onClose?: () => void) {
        if (!registration || closed) throw new Error("ssh.workspace-not-ready");
        await activate();
        await check();
        let child: ServerRemoteConnection | undefined;
        let childClosed = false;
        child = await connectReplayableSourceOverDuplex({
          ...transport,
          onClose: () => {
            childClosed = true;
            if (child) children.delete(child);
            onClose?.();
          },
        });
        try {
          await check();
          if (childClosed) throw new Error("ssh.attachment-closed");
          children.add(child);
          return {
            services: child.services,
            dispose: () => {
              if (child && children.delete(child)) child.dispose();
            },
          };
        } catch (error) {
          child.dispose();
          throw error;
        }
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
