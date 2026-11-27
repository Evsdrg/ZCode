import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { serverRemoteInfoSchema } from "@zcode/shared";
import type { SshRoute } from "./sshRoutes.js";
import { requestJsonOverDuplex } from "./serverRemoteDuplexTransport.js";
import type { ReplayableSourceOptions } from "./serverRemoteConnection.js";

export async function readPinnedLineSource(
  transport: Pick<ReplayableSourceOptions, "ingressToken" | "createConnection">,
) {
  const r = await requestJsonOverDuplex({
    url: "http://source-server.invalid/api/server-info",
    headers: { authorization: `Bearer ${transport.ingressToken}` },
    createConnection: transport.createConnection,
  });
  const info = serverRemoteInfoSchema.safeParse(r.body);
  if (r.status !== 200 || !info.success || !info.data.authRequired)
    throw new Error("ssh.source-unidentified");
  return info.data.serverId;
}

/** Never overwrite an observed installation identity, including on concurrent first connections. */
export async function verifySshSource(
  directory: string,
  route: SshRoute & { fingerprint: string },
  actual: string,
) {
  if (!/^[a-z0-9._-]{1,128}$/u.test(actual)) throw new Error("ssh.source-identity-mismatch");
  const key = createHash("sha256")
    .update(
      JSON.stringify([route.host.toLowerCase(), route.port, route.username, route.fingerprint]),
    )
    .digest("hex");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, key);
  const verify = async () => {
    const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await f.stat();
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 ||
        stat.size > 128 ||
        (await f.readFile("utf8")) !== actual
      )
        throw new Error("ssh.source-identity-mismatch");
    } finally {
      await f.close();
    }
  };
  try {
    await verify();
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const tmp = join(directory, randomUUID());
  await writeFile(tmp, actual, { mode: 0o600, flag: "wx" });
  try {
    try {
      await link(tmp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    await verify();
  } finally {
    await rm(tmp, { force: true });
  }
}
