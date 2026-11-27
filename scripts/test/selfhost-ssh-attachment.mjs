// Loopback-only SSH + real Source Core ingress. No user SSH config, tokens or workspace data.
// mise exec -- node --import tsx --test scripts/test/selfhost-ssh-attachment.mjs
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { connect } from "node:net";
import test from "node:test";
import ssh2 from "ssh2";
import { WebSocket as NodeSocket } from "ws";
import { createHttpServer } from "../../packages/server/src/http.js";
import { connectViaWebSocket } from "../../packages/client/src/websocket.js";
import { createCoreHttpServer } from "../../packages/zcode-server-cli/src/server-core/http.ts";
import {
  IProviderProvisioningTargetService,
  IProjectService,
  ISourceServerWorkspaceService,
  ISystemService,
  ServiceCollection,
} from "../../packages/services/src/index.ts";
import { createProjectService } from "../../packages/services/src/project/index.ts";
import { projectStorage } from "../../packages/services/src/project-storage/index.ts";
import {
  buildServerRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
} from "../../packages/shared/src/remote-workspace-identity.ts";
import { SSHBackend } from "../../packages/server/src/remote/ssh-backend.ts";
import { createHostCapabilityStore } from "../../packages/zcode-server-cli/src/server-core/hostCapability.ts";
import {
  createSshWorkspaceHost,
  createSshLineFactory,
  createSshRouteStore,
  connectProvisionedSshDevice,
  DeviceGrants,
  SshProvisioningGate,
  connectReplayableSourceOverDuplex,
  connectServerRemoteOverDuplex,
} from "../../packages/server/src/source-client/index.ts";

const loopback = "127.0.0.1";

test(
  "SSH attachment learns new peers without route registration, verifies Source identity and uses only replayable RPC",
  { timeout: 15000 },
  async (t) => {
    const ingressToken = randomBytes(32).toString("hex");
    const store = createHostCapabilityStore();
    const hostCalls = { issue: 0, consume: 0 };
    const root = await mkdtemp(join(tmpdir(), "zcode-source-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "only-on-source"), "source");
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec(
      await readFile(
        new URL("../../packages/services/src/project-storage/schema.baseline.sql", import.meta.url),
        "utf8",
      ),
    );
    const stable = buildServerRemoteWorkspaceIdentity({
      serverId: "fixture-source",
      workspacePath: root,
    });
    const hostId = remoteHostIdFromWorkspaceIdentity(stable);
    db.prepare("insert into hosts(host_id,kind) values (?, 'server')").run(hostId);
    const project = createProjectService({
      repository: async () => projectStorage.repository(db, hostId),
      workspaceDirectory: root,
      ownerHostId: hostId,
      directories: {
        home: async () => root,
        read: async ({ path }) =>
          (await readdir(path)).map((name) => ({ name, isDirectory: false })),
      },
    });
    const registered = [];
    let writes = 0,
      reads = 0,
      fail = true;
    const source = await createCoreHttpServer(
      new ServiceCollection()
        .register(IProviderProvisioningTargetService, {
          apply: async ({ syncId }) => {
            writes++;
            return {
              syncId,
              status: fail ? "failed" : "applied",
              personalProviderCount: 0,
              credentialCount: 0,
              rolledBack: false,
            };
          },
        })
        .register(ISystemService, {
          info: async () => ({ hostname: "fixture-source" }),
        })
        .register(IProjectService, project)
        .register(ISourceServerWorkspaceService, {
          resolveWorkspace: async ({ workspacePath }) => {
            registered.push(workspacePath);
            return { canonicalWorkspaceKey: workspacePath, mergedKeys: [] };
          },
        }),
      {
        serverId: "fixture-source",
        ingressToken,
        hostCapabilityStore: {
          issue() {
            hostCalls.issue++;
            return store.issue();
          },
          consume(value) {
            hostCalls.consume++;
            return store.consume(value);
          },
        },
      },
    );
    t.after(() => source.close());
    const key = ssh2.utils.generateKeyPairSync("ed25519");
    const fingerprint = createHash("sha256")
      .update(ssh2.utils.parseKey(key.private).getPublicSSH())
      .digest("base64")
      .replace(/=+$/u, "");
    let passwordAttempts = 0;
    let forwards = 0;
    const peers = new Set();
    const fixtureCommands = [];
    let sourceInstalled = false;
    const endpoint = new ssh2.Server({ hostKeys: [key.private] }, (peer) => {
      peers.add(peer);
      peer.on("close", () => peers.delete(peer));
      peer.on("error", () => {});
      peer.on("authentication", (ctx) => {
        if (ctx.method === "password") passwordAttempts++;
        if (
          ctx.method === "password" &&
          ctx.username === "fixture" &&
          ctx.password === ingressToken
        )
          ctx.accept();
        else ctx.reject(["password"]);
      });
      peer.on("session", (accept) =>
        accept().on("exec", (open, _reject, { command }) => {
          fixtureCommands.push(command);
          const stream = open();
          if (command.includes("__ZCODE_PROBE_INSTALLED__")) {
            stream.write(
              `__ZCODE_PROBE_PLATFORM__\nLinux\n__ZCODE_PROBE_ARCH__\nx86_64\n__ZCODE_PROBE_ROOT__\n/fixture\n__ZCODE_PROBE_KERNEL__\nLinux\n__ZCODE_PROBE_LIBC__\nglibc 2.38\n__ZCODE_PROBE_INSTALLED__\n${sourceInstalled ? 1 : 0}\n__ZCODE_PROBE_STATUS__\n${JSON.stringify({ state: "ready", port: source.port })}\n__ZCODE_PROBE_END__\n`,
            );
            stream.exit(0);
          } else if (command.includes("ingress-token")) {
            stream.write(ingressToken);
            stream.exit(0);
          } else if (command.includes("printf %s") && command.includes("$HOME")) {
            stream.write("/fixture");
            stream.exit(0);
          } else stream.exit(1);
          stream.end();
        }),
      );
      peer.on("tcpip", (accept, reject, info) => {
        if (info.destIP !== loopback || info.destPort !== source.port) return reject();
        forwards++;
        const tcp = connect(source.port, loopback);
        tcp.on("connect", () => {
          const channel = accept();
          channel.on("error", () => tcp.destroy());
          channel.on("close", () => tcp.destroy());
          tcp.pipe(channel).pipe(tcp);
        });
        tcp.on("error", () => tcp.destroy());
      });
    });
    endpoint.listen(0, loopback);
    await once(endpoint, "listening");
    t.after(() => {
      for (const peer of peers) peer.end();
      endpoint.close();
    });
    const makeBackend = (pin) =>
      new SSHBackend({
        host: loopback,
        port: endpoint.address().port,
        username: "fixture",
        password: ingressToken,
        expectedHostKeySha256: `SHA256:${pin}`,
      });
    const untrusted = makeBackend("A".repeat(43));
    try {
      await assert.rejects(() => untrusted.openDirectTcpChannel(source.port));
    } finally {
      untrusted.dispose();
    }
    assert.equal(passwordAttempts, 0, "host key mismatch must fail before password authentication");
    const ssh = makeBackend(fingerprint);
    try {
      const opts = { ingressToken, createConnection: () => ssh.openDirectTcpChannel(source.port) };
      await assert.rejects(
        () =>
          connectReplayableSourceOverDuplex({ ...opts, expectedSourceServerId: "other-device" }),
        /identity/i,
      );
      await assert.rejects(() =>
        connectReplayableSourceOverDuplex({
          ...opts,
          ingressToken: "not-the-token",
          expectedSourceServerId: "fixture-source",
        }),
      );
      const attachment = await connectReplayableSourceOverDuplex({
        ...opts,
        expectedSourceServerId: "fixture-source",
      });
      try {
        assert.equal((await attachment.services.systemService.info()).hostname, "fixture-source");
        const projects = attachment.services.projectService;
        assert.deepEqual(
          (await projects.readDirectory({ hostId })).entries.map((x) => x.name),
          ["only-on-source"],
        );
        const saved = await projects.saveProject({ hostId, roots: [root], name: "SSH fixture" });
        assert.equal(saved.hostId, hostId);
        assert.equal(
          db.prepare("select count(*) as n from projects where host_id=?").get(hostId).n,
          1,
        );
        const prepared = await projects.prepareSession({ projectId: saved.id, hostId });
        assert.equal(prepared.workspacePath, root);
        assert.equal(prepared.workspaceIdentity, stable);
        assert.deepEqual(registered, [root]);
        await projects.readTree();
        assert.deepEqual(registered, [root], "same connection does not bind the same root twice");
      } finally {
        attachment.dispose();
      }
      assert.equal(
        forwards,
        3,
        "one direct-tcpip channel per attempt, no second host ticket transport",
      );
      assert.equal(passwordAttempts, 1, "three attempts share one SSH line");
      assert.deepEqual(hostCalls, { issue: 0, consume: 0 });
      const routeStore = createSshRouteStore(join(root, "host-keys"));
      const testPeer = {
        host: loopback,
        username: "fixture",
        port: endpoint.address().port,
      };
      const targetForProbe = { kind: "ssh", ...testPeer, password: ingressToken };
      assert.equal((await routeStore.resolve(targetForProbe)).fingerprint, undefined);
      await assert.rejects(
        createSshLineFactory({}, routeStore)(
          await routeStore.resolve(targetForProbe),
          {
            kind: "ssh",
            host: loopback,
            username: "fixture",
            port: testPeer.port,
            password: ingressToken,
          },
          new AbortController().signal,
          false,
        ),
        { code: "source-server-install-required" },
      );
      assert.equal(fixtureCommands.length, 1, "no install/daemon command without consent");
      const reopened = createSshRouteStore(join(root, "host-keys"));
      assert.equal((await reopened.resolve(targetForProbe)).fingerprint, `SHA256:${fingerprint}`);
      const changedStore = createSshRouteStore(join(root, "changed-host-keys"));
      await changedStore.verify(testPeer, `SHA256:${"A".repeat(43)}`);
      const authBeforeChangedKey = passwordAttempts;
      await assert.rejects(
        createSshLineFactory({}, changedStore)(
          await changedStore.resolve(targetForProbe),
          targetForProbe,
          new AbortController().signal,
          false,
        ),
        { code: "remote-host-key-changed" },
      );
      assert.equal(
        passwordAttempts,
        authBeforeChangedKey,
        "changed key rejected before password authentication",
      );
      sourceInstalled = true;
      const browserOptions = { ...opts, expectedSourceServerId: "fixture-source" };
      const [a, b] = await Promise.all([
        connectReplayableSourceOverDuplex(browserOptions),
        connectReplayableSourceOverDuplex(browserOptions),
      ]);
      try {
        a.dispose();
        assert.equal((await b.services.systemService.info()).hostname, "fixture-source");
        assert.deepEqual(hostCalls, { issue: 0, consume: 0 });
      } finally {
        a.dispose();
        b.dispose();
      }
      await assert.rejects(
        () => connectServerRemoteOverDuplex({ ...opts, expectedSourceServerId: "replacement" }),
        /identity/i,
      );
      assert.deepEqual(hostCalls, { issue: 0, consume: 0 });
      const desktop = await connectServerRemoteOverDuplex({
        ...opts,
        expectedSourceServerId: "fixture-source",
      });
      try {
        assert.equal((await desktop.services.systemService.info()).hostname, "fixture-source");
        assert.deepEqual(hostCalls, { issue: 1, consume: 1 });
      } finally {
        desktop.dispose();
      }
      const grants = new DeviceGrants(join(root, "grants"));
      const gate = new SshProvisioningGate(grants);
      const config = {
        binding: {
          host: loopback,
          port: endpoint.address().port,
          username: "fixture",
          fingerprint: `SHA256:${fingerprint}`,
          sourceServerId: "fixture-source",
          membershipId: "member",
        },
        transport: opts,
        grants,
        gate,
        isMemberCurrent: async () => true,
        source: {
          read: async (syncId) => {
            reads++;
            return { syncId, credentials: [] };
          },
        },
      };
      const pending = await connectProvisionedSshDevice(config);
      await assert.rejects(pending.openWorkspace(), /not-ready/);
      assert.equal(reads, 0);
      assert.equal(writes, 0);
      await assert.rejects(pending.confirm(pending.confirmation), /not-applied/);
      await assert.rejects(pending.openWorkspace(), /not-ready/);
      assert.equal(writes, 1);
      fail = false;
      const connected = await connectProvisionedSshDevice(config);
      try {
        assert.equal(connected.confirmation, undefined);
        assert.equal(writes, 2);
        const before = { ...hostCalls };
        const workspace = await connected.openWorkspace();
        assert.equal((await workspace.services.systemService.info()).hostname, "fixture-source");
        assert.deepEqual(hostCalls, before);
        workspace.dispose();
        await gate.changed("credential");
        assert.equal(writes, 3);
      } finally {
        connected.dispose();
      }
      await gate.changed("credential");
      assert.equal(reads, 3);
      const { membershipId, sourceServerId, ...route } = config.binding;
      const target = { kind: "ssh", host: route.host, port: route.port, username: route.username };
      let member,
        actual = sourceServerId;
      const secrets = new Map();
      const logins = [];
      const workspaceRoutes = createSshRouteStore(join(root, "workspace-host-keys"));
      const hostOptions = {
        routes: workspaceRoutes,
        identityDirectory: join(root, "ids"),
        grants,
        source: config.source,
        directory: {
          saveHost: async (row) => (member ??= { ...row, membershipId: "fixture-2" }),
          readDirectory: async () => ({ hosts: member ? [member] : [], entries: [] }),
        },
        credentials: {
          load: async (key) => secrets.get(key) ?? null,
          save: async (key, value) => secrets.set(key, value),
          delete: async (key) => secrets.delete(key),
        },
        openLine: async (resolved, login, signal, install) => {
          logins.push(login.password);
          const line = await createSshLineFactory({}, workspaceRoutes)(
            resolved,
            login,
            signal,
            install,
          );
          return { ...line, sourceServerId: actual };
        },
      };
      const owner = createSshWorkspaceHost(hostOptions);
      try {
        const first = await owner.start({ ...target, password: ingressToken });
        assert.ok(first.confirmation);
        assert.equal(secrets.size, 0);
        assert.equal(reads, 3);
        await assert.rejects(owner.project(first.hostId));
        const { ticket } = await owner.confirm(first.hostId, first.confirmation);
        const view = await owner.attach(ticket, () => {});
        await assert.rejects(owner.attach(ticket, () => {}));
        assert.equal((await view.services.systemService.info()).hostname, sourceServerId);
        await owner.project(first.hostId);
        view.dispose();
        // 两台设备报告同一个绝对路径；只能由 hostId 选择读取端，不能按路径回落本机。
        const controllerProject = createProjectService({
          workspaceDirectory: root,
          directories: {
            home: async () => root,
            read: async () => [{ name: "only-on-controller", isDirectory: true }],
          },
          resolveHost: (id) => owner.project(id),
        });
        const names = async (request) =>
          (await controllerProject.readDirectory(request)).entries.map((e) => e.name);
        assert.deepEqual(await names({ path: root }), ["only-on-controller"]);
        assert.ok((await names({ path: root, hostId: first.hostId })).includes("only-on-source"));
        await assert.rejects(names({ path: root, hostId: "remote:server:absent" }), /host-offline/);
        const web = createHttpServer(new ServiceCollection(), 0, {
          host: loopback,
          authToken: "fixture-only",
          authRequired: true,
          sshWorkspace: owner,
        });
        await once(web, "listening");
        try {
          const base = `http://${loopback}:${web.address().port}`;
          const req = (origin, auth, params) =>
            fetch(`${base}/api/ssh-workspace/connect`, {
              method: "POST",
              headers: {
                origin,
                "content-type": "application/json",
                ...(auth ? { authorization: "Bearer fixture-only" } : {}),
              },
              body: JSON.stringify(params),
            });
          assert.equal((await req(base, false, { target })).status, 401);
          assert.equal((await req("http://elsewhere.invalid", true, { target })).status, 403);
          const response = await req(base, true, {
            target,
            retain: true,
            workspaceIdentity: stable,
          });
          assert.equal(response.status, 200);
          const payload = await response.json();
          assert.ok(payload.ticket);
          const real = globalThis.WebSocket;
          globalThis.WebSocket = class extends NodeSocket {
            constructor(url) {
              super(url, { origin: base, headers: { authorization: "Bearer fixture-only" } });
            }
          };
          const controller = new AbortController();
          try {
            const remote = await connectViaWebSocket(
              `${base.replace("http:", "ws:")}/ws/ssh-workspace/${payload.ticket}`,
              { signal: controller.signal },
            );
            assert.equal((await remote.systemService.info()).hostname, sourceServerId);
            const listing = await remote.projectService.readDirectory({ path: root });
            assert.ok(listing.entries.some((e) => e.name === "only-on-source"));
          } finally {
            controller.abort();
            globalThis.WebSocket = real;
          }
        } finally {
          web.closeAllConnections();
          await new Promise((r) => web.close(r));
        }
        assert.equal(secrets.size, 1);
        const restarted = createSshWorkspaceHost(hostOptions);
        try {
          const receipt = await restarted.reconnect(target, stable);
          assert.ok(receipt.ticket);
          assert.equal(logins.at(-1), ingressToken);
          await restarted.forgetMember(member.membershipId);
          assert.equal(secrets.size, 0);
        } finally {
          restarted.dispose();
        }
        member = undefined;
        await owner.checkMembers();
        await assert.rejects(owner.project(first.hostId));
        actual = "new-source";
        await assert.rejects(
          owner.start({ ...target, password: ingressToken }),
          /identity-mismatch/,
        );
        assert.equal(reads, 5);
      } finally {
        owner.dispose();
      }
    } finally {
      ssh.dispose();
    }
  },
);
