import type { Hono, Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { createNodeWebSocket } from "@hono/node-ws";
import type { WebSocket } from "ws";
import type { IServiceAccessor } from "@zcode/services";
import { isPublicZCodeErrorCode } from "@zcode/shared";
import type { createSshWorkspaceHost } from "./sshWorkspaceHost.js";

/** Mount only behind deployment authentication. Same-origin is checked separately for cookies and upgrades. */
export function registerWorkspaceHttp(
  app: Hono,
  upgrade: ReturnType<typeof createNodeWebSocket>["upgradeWebSocket"],
  host: ReturnType<typeof createSshWorkspaceHost>,
  expose: (ws: WebSocket, services: IServiceAccessor) => void,
) {
  // node-ws 在 upgrade 时用固定 http://localhost 构造 req.url，实际 authority 在 Host 头；
  // 不能用这个占位 URL 判断来源，也不信任浏览器可伪造的 forwarded 头。
  const sameOrigin = (c: Context) => {
    const scheme = c.env?.incoming?.socket?.encrypted ? "https:" : "http:";
    return c.req.header("origin") === `${scheme}//${c.req.header("host")}`;
  };
  app.use("/api/ssh-workspace/*", async (c, next) => {
    if (!sameOrigin(c) || c.req.header("content-type")?.split(";")[0] !== "application/json")
      return c.json({ error: "ssh.origin-required" }, 403);
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.use("/api/ssh-workspace/*", bodyLimit({ maxSize: 16 * 1024 }));
  app.post("/api/ssh-workspace/:action", async (c) => {
    try {
      const input: unknown = await c.req.json();
      if (!input || typeof input !== "object") return c.json({ error: "ssh.invalid-request" }, 400);
      if (c.req.param("action") === "connect" && "target" in input)
        return c.json(
          "retain" in input && input.retain === true
            ? await host.reconnect(
                input.target,
                "workspaceIdentity" in input ? input.workspaceIdentity : undefined,
              )
            : await host.start(input.target, "install" in input && input.install === true),
        );
      if (
        !("hostId" in input) ||
        typeof input.hostId !== "string" ||
        !("confirmation" in input) ||
        typeof input.confirmation !== "string"
      )
        return c.json({ error: "ssh.invalid-request" }, 400);
      if (c.req.param("action") === "confirm")
        return c.json(await host.confirm(input.hostId, input.confirmation));
      if (c.req.param("action") === "cancel") {
        await host.cancel(input.hostId, input.confirmation);
        return c.json({});
      }
      return c.notFound();
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      const message = error instanceof Error ? error.message : "";
      return c.json(
        {
          error:
            code === "credentials-required" || isPublicZCodeErrorCode(code)
              ? code
              : /^(ssh\.|remote-project\.)[a-z-]+$/.test(message)
                ? message
                : "ssh.connection-failed",
        },
        409,
      );
    }
  });
  app.get("/ws/ssh-workspace/:ticket", async (c, next) => {
    if (!sameOrigin(c) || c.req.header("upgrade")?.toLowerCase() !== "websocket")
      return c.json({ error: "ssh.origin-required" }, 403);
    let ws: WebSocket | undefined;
    let lost = false;
    try {
      const a = await host.attach(c.req.param("ticket"), () => {
        lost = true;
        ws?.terminate();
      });
      let opened = false;
      const expire = setTimeout(() => {
        if (!opened) a.dispose();
      }, 15_000);
      expire.unref();
      return await upgrade(() => ({
        onOpen(_event, socket) {
          opened = true;
          clearTimeout(expire);
          ws = socket.raw as WebSocket;
          ws.once("close", a.dispose);
          if (lost) {
            ws.terminate();
            return;
          }
          expose(ws, a.services);
        },
      }))(c, next);
    } catch {
      return c.json({ error: "ssh.attachment-unavailable" }, 403);
    }
  });
}
