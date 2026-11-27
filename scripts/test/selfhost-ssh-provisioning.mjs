// mise exec -- node --import tsx --test scripts/test/selfhost-ssh-provisioning.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, stat, rm } from "node:fs/promises";
import { createSshLoginVault } from "../../packages/server/src/source-client/sshLogin.js";
import { createSystemCredentialCipher } from "../../packages/shared/src/credential-security/module.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSshRouteStore } from "../../packages/server/src/source-client/sshRoutes.js";
import {
  DeviceGrants,
  SshProvisioningGate,
} from "../../packages/server/src/source-client/sshProvisioning.js";

test("SSH login uses a private encrypted file, separate from the RPC credential collection", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zc-ssh-login-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const accountFile = join(dir, "credentials.json");
  const loginDir = join(dir, "ssh-login");
  const create = () =>
    createSshLoginVault(
      loginDir,
      createSystemCredentialCipher({
        filePath: accountFile,
        env: { ZCODE_CREDENTIAL_SECRET: "isolated-test-key-not-an-account-secret" },
      }),
    );
  const vault = create();
  await vault.save("fixture-key", "synthetic-password");
  const [file] = await readdir(loginDir);
  assert.match(await readFile(join(loginDir, file), "utf8"), /^enc:v2:env:/);
  assert.equal((await stat(join(loginDir, file))).mode & 0o777, 0o600);
  assert.equal(await create().load("fixture-key"), "synthetic-password");
  await assert.rejects(stat(accountFile), { code: "ENOENT" });
  await vault.delete("fixture-key");
  assert.equal(await vault.load("fixture-key"), null);
});

test("SSH first-use key records survive restart and concurrent different keys cannot overwrite them", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zc-ssh-first-use-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSshRouteStore(dir);
  const target = {
    kind: "ssh",
    host: "unregistered.invalid",
    username: "new-user",
    port: 2222,
    privateKeyPath: "/isolated/fixture.key",
  };
  const route = await store.resolve(target);
  assert.equal(route.fingerprint, undefined);
  assert.equal(route.privateKeyPath, target.privateKeyPath);
  const fingerprints = ["SHA256:" + "A".repeat(43), "SHA256:" + "B".repeat(43)];
  const results = await Promise.allSettled(fingerprints.map((fp) => store.verify(route, fp)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(
    results.filter((r) => r.status === "rejected")[0].reason.code,
    "remote-host-key-changed",
  );
  const restarted = createSshRouteStore(dir);
  const recorded = await restarted.resolve(target);
  const winner = fingerprints[results.findIndex((r) => r.status === "fulfilled")];
  assert.equal(recorded.fingerprint, winner);
  assert.equal(
    (await restarted.resolve({ ...target, host: "UNREGISTERED.INVALID", username: "another-user" }))
      .fingerprint,
    winner,
  );
  const [file] = (await readdir(dir)).filter((name) => !name.endsWith(".lock"));
  assert.equal((await stat(join(dir, file))).mode & 0o777, 0o600);
  await restarted.verify(recorded, winner);
  await assert.rejects(
    restarted.resolve({ ...target, privateKeyPath: "relative.key" }),
    /absolute-key-path/,
  );
});

test("no secret read before per-device consent, failed initial sync cannot publish, offline and stale registrations do not sync", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zc-grants-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const grants = new DeviceGrants(dir);
  let now = 0;
  const gate = new SshProvisioningGate(grants, () => now);
  let reads = 0,
    writes = 0,
    fail = true,
    live = true;
  const binding = {
    sourceServerId: "fixture",
    membershipId: "member",
    username: "fixture-user",
    fingerprint: "SHA256:" + "x".repeat(43),
    host: "fixture.invalid",
    port: 22,
  };
  const owner = {
    binding,
    isCurrent: async () => live,
    source: {
      read: async (syncId) => {
        reads++;
        return { syncId };
      },
    },
    target: {
      apply: async ({ syncId }) => {
        writes++;
        return { syncId, status: fail ? "failed" : "applied" };
      },
    },
  };
  await assert.rejects(gate.activate(owner));
  assert.equal(reads, 0);
  const token = gate.challenge(owner);
  await assert.rejects(
    gate.confirm(token, { ...owner, binding: { ...binding, membershipId: "another" } }),
  );
  const expired = gate.challenge(owner);
  now += 120_001;
  await assert.rejects(gate.confirm(expired, owner));
  assert.equal(await grants.has(binding), false);
  assert.equal(reads, 0);
  const cancelled = gate.challenge(owner);
  gate.cancel(owner);
  await assert.rejects(gate.confirm(cancelled, owner));
  const good = gate.challenge(owner);
  await gate.confirm(good, owner);
  await assert.rejects(gate.confirm(good, owner));
  await assert.rejects(gate.activate(owner));
  assert.equal(writes, 1);
  fail = false;
  const session = await gate.activate(owner);
  assert.equal(writes, 2);
  await gate.changed("credential");
  assert.equal(writes, 3);
  live = false;
  await gate.changed("account-settings");
  assert.equal(writes, 3);
  session.dispose();
  await gate.changed("personal-config");
  assert.equal(reads, 3);
  assert.equal(await new DeviceGrants(dir).has(binding), true);
  assert.equal(await grants.has({ ...binding, sourceServerId: "replacement" }), false);
});
