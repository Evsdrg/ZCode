import { randomUUID } from "node:crypto";
import type { IProjectService, IRemoteProjectService, RemoteProjectHost } from "@zcode/services";
import {
  remoteProjectHostIdForTarget,
  type ProviderProvisioningSource,
} from "@zcode/services/node";
import {
  remoteHostIdFromWorkspaceIdentity,
  sshConnectOptionsSchema,
  type SSHConnectOptions,
} from "@zcode/shared";
import { connectProvisionedSshDevice } from "./provisionedSshDevice.js";
import { DeviceGrants, SshProvisioningGate } from "./sshProvisioning.js";
import { sshRouteKey, type SshRoute, type SshRouteStore } from "./sshRoutes.js";
import {
  restoreSshLogin,
  rememberSshLogin,
  forgetSshLogin,
  type SshLoginVault,
} from "./sshLogin.js";
import { verifySshSource } from "./sshSourceIdentity.js";
import type { ReplayableSourceOptions } from "./serverRemoteConnection.js";

type Device = Awaited<ReturnType<typeof connectProvisionedSshDevice>>;
type Workspace = Awaited<ReturnType<Device["openWorkspace"]>>;
export interface SshLine extends Pick<
  ReplayableSourceOptions,
  "ingressToken" | "createConnection"
> {
  sourceServerId: string;
  fingerprint: string;
  dispose(): void;
}
type Entry = {
  hostId?: string;
  sourceServerId?: string;
  fingerprint?: string;
  membershipId?: string;
  pending: Promise<Device>;
  device?: Device;
  projects?: Promise<Workspace>;
  remember?: () => Promise<void>;
  ready: boolean;
  close(): void;
};

/** Owns exactly one current device generation per SSH route. Browser attachment disposal never owns this line. */
export function createSshWorkspaceHost(options: {
  routes: SshRouteStore;
  identityDirectory: string;
  grants: DeviceGrants;
  credentials: SshLoginVault;
  source: ProviderProvisioningSource;
  directory: IRemoteProjectService;
  openLine(
    route: SshRoute,
    target: SSHConnectOptions,
    signal: AbortSignal,
    install: boolean,
  ): Promise<SshLine>;
  notify?(): void;
}) {
  const gate = new SshProvisioningGate(options.grants);
  const entries = new Map<string, Entry>();
  const tickets = new Map<string, { entry: Entry; expire: NodeJS.Timeout }>();
  let stopped = false;
  const byHost = (id: string) => [...entries.values()].find((e) => e.hostId === id);
  const member = async (e: Entry) =>
    (await options.directory.readDirectory()).hosts.some(
      (h) => h.id === e.hostId && h.membershipId === e.membershipId,
    );
  const current = async (e: Entry) =>
    Boolean(e.hostId && byHost(e.hostId) === e && (await member(e)) && byHost(e.hostId) === e);
  async function ensureProject(e: Entry) {
    const device = await e.pending;
    if (!(await current(e))) throw new Error("remote-project.host-removed");
    e.projects ??= device
      .openWorkspace(() => e.close())
      .then(async (p) => {
        if (!(await current(e))) {
          p.dispose();
          throw new Error("project.host-offline");
        }
        try {
          await e.remember?.();
          e.remember = undefined;
        } catch (error) {
          p.dispose();
          throw error;
        }
        if (!(await current(e))) {
          p.dispose();
          throw new Error("remote-project.host-removed");
        }
        e.ready = true;
        options.notify?.();
        return p;
      })
      .catch((error) => {
        e.close();
        throw error;
      });
    return e.projects;
  }
  function ticket(entry: Entry) {
    if (!entry.hostId || byHost(entry.hostId) !== entry || !entry.ready || tickets.size >= 256)
      throw new Error("ssh.attachment-unavailable");
    const id = randomUUID();
    const expire = setTimeout(() => tickets.delete(id), 30_000);
    expire.unref();
    tickets.set(id, { entry, expire });
    return id;
  }
  function connect(
    route: SshRoute,
    target: SSHConnectOptions,
    install: boolean,
    retain?: RemoteProjectHost,
  ) {
    const abort = new AbortController();
    const routeKey = sshRouteKey(route);
    let line: SshLine | undefined;
    const timer = setTimeout(() => e.close(), 150_000);
    timer.unref();
    const e: Entry = {
      ready: false,
      pending: Promise.resolve()
        .then(async () => {
          const login = retain
            ? await restoreSshLogin(options.credentials, retain, route, target)
            : target;
          line = await options.openLine(route, login, abort.signal, install);
          abort.signal.throwIfAborted();
          const sourceServerId = line.sourceServerId;
          const verifiedRoute = { ...route, fingerprint: line.fingerprint };
          if (!/^SHA256:[A-Za-z0-9+/]{43}$/u.test(verifiedRoute.fingerprint))
            throw new Error("ssh.source-unidentified");
          await verifySshSource(options.identityDirectory, verifiedRoute, sourceServerId);
          abort.signal.throwIfAborted();
          const id = remoteProjectHostIdForTarget(target, sourceServerId);
          if (byHost(id) || (retain && retain.id !== id))
            throw new Error("remote-project.source-identity-changed");
          e.hostId = id;
          e.sourceServerId = sourceServerId;
          e.fingerprint = verifiedRoute.fingerprint;
          const saved =
            retain ??
            (await options.directory.saveHost({
              id,
              target: {
                kind: "ssh",
                host: route.host,
                port: route.port,
                username: route.username,
                ...(route.privateKeyPath ? { privateKeyPath: route.privateKeyPath } : {}),
              },
            }));
          e.membershipId = saved.membershipId;
          if (target.password || target.privateKeyPassphrase)
            e.remember = async () => {
              await rememberSshLogin(options.credentials, saved, verifiedRoute, target);
              if (!(await member(e))) await forgetSshLogin(options.credentials, saved.membershipId);
            };
          abort.signal.throwIfAborted();
          const device = await connectProvisionedSshDevice({
            binding: { ...verifiedRoute, sourceServerId, membershipId: saved.membershipId },
            transport: line,
            source: options.source,
            gate,
            grants: options.grants,
            isMemberCurrent: () => current(e),
            onClose: e.close,
          });
          if (abort.signal.aborted) {
            device.dispose();
            abort.signal.throwIfAborted();
          }
          e.device = device;
          return device;
        })
        .catch((error) => {
          line?.dispose();
          e.close();
          throw error;
        }),
      close: () => {
        if (abort.signal.aborted) return;
        abort.abort();
        clearTimeout(timer);
        if (entries.get(routeKey) === e) entries.delete(routeKey);
        for (const [id, t] of tickets)
          if (t.entry === e) {
            clearTimeout(t.expire);
            tickets.delete(id);
          }
        e.device?.dispose();
        line?.dispose();
        options.notify?.();
      },
    };
    entries.set(routeKey, e);
    return { entry: e, clearDeadline: () => clearTimeout(timer) };
  }
  const deadlines = new WeakMap<Entry, () => void>();
  async function start(
    raw: unknown,
    install = false,
    retain?: RemoteProjectHost,
    issueTicket = true,
  ) {
    if (stopped) throw new Error("ssh.host-closed");
    const target = sshConnectOptionsSchema.strict().parse(raw);
    const route = await options.routes.resolve(target);
    const routeKey = sshRouteKey(route);
    let entry = entries.get(routeKey);
    if (entry?.membershipId && !(await current(entry))) {
      entry.close();
      entry = entries.get(routeKey);
    }
    if (stopped) throw new Error("ssh.host-closed");
    if (!entry) {
      const c = connect(route, target, install, retain);
      entry = c.entry;
      deadlines.set(entry, c.clearDeadline);
    }
    const device = await entry.pending;
    if (
      !entry.hostId ||
      !entry.sourceServerId ||
      (retain && retain.membershipId !== entry.membershipId) ||
      !(await current(entry))
    )
      throw new Error("remote-project.host-removed");
    const meta = { hostId: entry.hostId, sourceServerId: entry.sourceServerId };
    if (!entry.ready && device.confirmation)
      return { ...meta, confirmation: device.confirmation, fingerprint: entry.fingerprint };
    await ensureProject(entry);
    deadlines.get(entry)?.();
    return { ...meta, ...(issueTicket ? { ticket: ticket(entry) } : {}) };
  }
  return {
    forgetMember: async (membership: string) => {
      for (const e of entries.values()) if (e.membershipId === membership) e.close();
      await forgetSshLogin(options.credentials, membership);
    },
    start: (raw: unknown, install = false) => start(raw, install),
    async reconnect(raw: unknown, identity: unknown) {
      if (typeof identity !== "string") throw new Error("ssh.workspace-identity-mismatch");
      const id = remoteHostIdFromWorkspaceIdentity(identity);
      const host = (await options.directory.readDirectory()).hosts.find((h) => h.id === id);
      if (
        !host ||
        host.target?.kind !== "ssh" ||
        sshRouteKey(await options.routes.resolve(host.target)) !==
          sshRouteKey(await options.routes.resolve(sshConnectOptionsSchema.strict().parse(raw)))
      )
        throw new Error("remote-project.host-removed");
      return start(raw, false, host);
    },
    async confirm(hostId: string, token: string) {
      const entry = byHost(hostId);
      if (!entry) throw new Error("ssh.confirmation-expired");
      await (await entry.pending).confirm(token);
      await ensureProject(entry);
      deadlines.get(entry)?.();
      return { ticket: ticket(entry) };
    },
    async cancel(hostId: string, token: string) {
      const entry = byHost(hostId);
      if (entry && !entry.ready && (await entry.pending).confirmation === token) entry.close();
    },
    async attach(token: string, onClose: () => void) {
      const t = tickets.get(token);
      tickets.delete(token);
      if (!t) throw new Error("ssh.ticket-expired");
      clearTimeout(t.expire);
      await ensureProject(t.entry);
      return (await t.entry.pending).openWorkspace(onClose);
    },
    async project(hostId: string): Promise<IProjectService> {
      const e = byHost(hostId);
      if (!e?.ready || !(await current(e))) throw new Error("project.host-offline");
      const project = (await e.projects)?.services.projectService;
      if (!project) throw new Error("project.service-unavailable");
      return project;
    },
    async connectHost(host: RemoteProjectHost) {
      if (host.target?.kind !== "ssh") throw new Error("ssh.unsupported-target");
      const {
        passwordCredentialKey: _pw,
        privateKeyPassphraseCredentialKey: _pk,
        ...target
      } = host.target;
      const result = await start(target, false, host, false);
      if ("confirmation" in result) throw new Error("ssh.confirmation-required");
      return host.id;
    },
    async states() {
      return new Map(
        [...entries.values()].flatMap((e) =>
          e.hostId
            ? [
                [
                  e.hostId,
                  { connectionStatus: e.ready ? ("online" as const) : ("connecting" as const) },
                ] as const,
              ]
            : [],
        ),
      );
    },
    async checkMembers() {
      const existing = [...entries.values()].filter((e) => e.membershipId);
      const { hosts } = await options.directory.readDirectory();
      for (const e of existing)
        if (!hosts.some((h) => h.id === e.hostId && h.membershipId === e.membershipId)) e.close();
    },
    changed: gate.changed.bind(gate),
    dispose() {
      stopped = true;
      for (const e of entries.values()) e.close();
    },
  };
}
