import { readFile } from "node:fs/promises";
import { SSHBackend } from "@zcode/server/remote/ssh-backend.js";
import type { RemoteAssetNetworkPort } from "@zcode/server/remote/remoteAssetNetwork.js";
import { createSourceServerTransportAdapter } from "@zcode/server/source-server";
import { SOURCE_SERVER_INSTALL_REQUIRED_ERROR_CODE, type SSHConnectOptions } from "@zcode/shared";
import { readPinnedLineSource } from "./sshSourceIdentity.js";
import { resolveSourceServerReleaseAsset } from "./sourceServerReleaseResolver.js";
import type { SshRoute, SshRouteStore } from "./sshRoutes.js";
import type { SshLine } from "./sshWorkspaceHost.js";

export function createSshLineFactory(
  assets: Parameters<typeof resolveSourceServerReleaseAsset>[1],
  routes: SshRouteStore,
  network?: RemoteAssetNetworkPort,
) {
  return async (
    route: SshRoute,
    target: SSHConnectOptions,
    signal: AbortSignal,
    install: boolean,
  ): Promise<SshLine> => {
    signal.throwIfAborted();
    if (!route.privateKeyPath && !target.password)
      throw Object.assign(new Error("credentials-required"), { code: "credentials-required" });
    let fingerprint: string | undefined;
    const backend = new SSHBackend({
      host: route.host,
      port: route.port,
      username: route.username,
      privateKey: route.privateKeyPath ? await readFile(route.privateKeyPath) : undefined,
      privateKeyPassphrase: target.privateKeyPassphrase,
      password: target.password,
      verifyHostKey: async (actual) => {
        signal.throwIfAborted();
        await routes.verify(route, actual);
        signal.throwIfAborted();
        fingerprint = actual;
      },
    });
    const adapter = createSourceServerTransportAdapter("ssh", {
      createBackend: async () => backend,
    });
    const context = { signal };
    const dispose = () => {
      signal.removeEventListener("abort", dispose);
      adapter.dispose?.();
      backend.dispose();
    };
    signal.addEventListener("abort", dispose, { once: true });
    try {
      signal.throwIfAborted();
      const probe = await adapter.probe(target, context);
      if (!probe.installed) {
        if (!install)
          throw Object.assign(new Error(SOURCE_SERVER_INSTALL_REQUIRED_ERROR_CODE), {
            code: SOURCE_SERVER_INSTALL_REQUIRED_ERROR_CODE,
          });
        const release = await resolveSourceServerReleaseAsset(
          probe,
          assets,
          target,
          network,
          context,
        );
        await adapter.installOrUpdate(target, release, context);
      }
      const ingress = await adapter.ensureDaemon(target, context, {
        observedStatus: probe.daemonStatus,
      });
      signal.throwIfAborted();
      const transport = {
        ingressToken: ingress.ingressToken,
        createConnection: () => adapter.openChannel(target, ingress, context),
      };
      if (!fingerprint) throw new Error("ssh.source-unidentified");
      return {
        ...transport,
        fingerprint,
        sourceServerId: await readPinnedLineSource(transport),
        dispose,
      };
    } catch (error) {
      dispose();
      throw error;
    }
  };
}
