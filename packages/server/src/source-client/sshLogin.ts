import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import type { CredentialCipher } from "@zcode/shared/credential-security";
import type { ICredentialService, RemoteProjectHost } from "@zcode/services";
import type { SSHConnectOptions } from "@zcode/shared";
import type { SshRoute } from "./sshRoutes.js";

export type SshLoginVault = Pick<ICredentialService, "load" | "save" | "delete">;
// SSH 登录材料与账号凭据共用密钥策略，不共用 RPC 可寻址的 credentials.json。
export function createSshLoginVault(directory: string, cipher: CredentialCipher): SshLoginVault {
  const path = (key: string) => join(directory, createHash("sha256").update(key).digest("hex"));
  return {
    async save(key, value) {
      await mkdir(directory, { mode: 0o700, recursive: true });
      await atomicWritePrivateTextFile(path(key), await cipher.encrypt(value));
    },
    async load(key) {
      let encrypted: string;
      try {
        encrypted = await readFile(path(key), "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
      return cipher.decrypt(encrypted);
    },
    async delete(key) {
      await rm(path(key), { force: true });
    },
  };
}
const key = (membership: string) => `selfhost-ssh-login:${membership}`;
const binding = (host: RemoteProjectHost, r: SshRoute) =>
  JSON.stringify([host.id, r.host, r.port, r.username, r.fingerprint, r.privateKeyPath ?? null]);

// 只接受 Host 内部从成员目录读出的身份，不允许浏览器或 target 中的引用选择凭据键。
export async function restoreSshLogin(
  vault: SshLoginVault,
  host: RemoteProjectHost,
  route: SshRoute,
  target: SSHConnectOptions,
): Promise<SSHConnectOptions> {
  if (target.password || target.privateKeyPassphrase) return target;
  const data = await vault.load(key(host.membershipId));
  if (!data) return target;
  const saved = JSON.parse(data);
  if (saved.binding !== binding(host, route)) throw new Error("ssh.login-binding-mismatch");
  return {
    ...target,
    ...(typeof saved.password === "string" ? { password: saved.password } : {}),
    ...(typeof saved.privateKeyPassphrase === "string"
      ? { privateKeyPassphrase: saved.privateKeyPassphrase }
      : {}),
  };
}

export function rememberSshLogin(
  vault: SshLoginVault,
  host: RemoteProjectHost,
  route: SshRoute & { fingerprint: string },
  target: SSHConnectOptions,
) {
  return vault.save(
    key(host.membershipId),
    JSON.stringify({
      binding: binding(host, route),
      password: target.password,
      privateKeyPassphrase: target.privateKeyPassphrase,
    }),
  );
}
export function forgetSshLogin(vault: SshLoginVault, membership: string) {
  return vault.delete(key(membership));
}
