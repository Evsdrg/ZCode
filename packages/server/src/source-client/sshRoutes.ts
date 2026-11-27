import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@zcode/shared/node";
import type { SSHConnectOptions } from "@zcode/shared";

export interface SshRoute {
  host: string;
  port: number;
  username: string;
  fingerprint?: string;
  privateKeyPath?: string;
}

export function sshRouteKey(route: SshRoute): string {
  return JSON.stringify([
    route.host.toLowerCase(),
    route.port,
    route.username,
    route.privateKeyPath ?? null,
  ]);
}

/** Host-owned first-use key records, not an allowlist of devices the browser may connect to. */
export function createSshRouteStore(directory: string) {
  const pathFor = (route: Pick<SshRoute, "host" | "port">) =>
    join(
      directory,
      createHash("sha256")
        .update(JSON.stringify([route.host.toLowerCase(), route.port]))
        .digest("hex"),
    );
  const read = async (path: string): Promise<string | undefined> => {
    let file;
    try {
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 ||
        stat.size > 64
      )
        throw new Error("ssh.invalid-host-key-record");
      const fingerprint = await file.readFile("utf8");
      if (!/^SHA256:[A-Za-z0-9+/]{43}$/u.test(fingerprint))
        throw new Error("ssh.invalid-host-key-record");
      return fingerprint;
    } finally {
      await file.close();
    }
  };
  return {
    async resolve(target: SSHConnectOptions): Promise<SshRoute> {
      if (target.privateKeyPath && !isAbsolute(target.privateKeyPath))
        throw new Error("ssh.absolute-key-path-required");
      const route = {
        host: target.host,
        port: target.port ?? 22,
        username: target.username,
        ...(target.privateKeyPath ? { privateKeyPath: target.privateKeyPath } : {}),
      };
      return { ...route, fingerprint: await read(pathFor(route)) };
    },
    async verify(route: SshRoute, actual: string): Promise<void> {
      if (!/^SHA256:[A-Za-z0-9+/]{43}$/u.test(actual)) throw new Error("ssh.invalid-host-key");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const path = pathFor(route);
      await withFileLock(path, async () => {
        const known = await read(path);
        // 虚拟组网允许直接首连；只固定首次实际公钥，不能让并发连接覆盖已有设备身份。
        if ((known && known !== actual) || (route.fingerprint && route.fingerprint !== actual))
          throw Object.assign(
            new Error("SSH host key verification failed: the recorded key has changed"),
            { code: "remote-host-key-changed" },
          );
        if (!known) await atomicWritePrivateTextFile(path, actual);
      });
    },
  };
}

export type SshRouteStore = ReturnType<typeof createSshRouteStore>;
