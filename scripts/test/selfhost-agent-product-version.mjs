// Host/Agent 启动环境的工程冒烟；只使用回环连接、临时 HOME 和不调用模型的测试 Agent。
// ZCODE_TEST_SERVER_ENTRY=/absolute/staged/dist/entry-http.js pnpm test:selfhost:product-version
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { WebSocket as NodeSocket } from "ws";
import { connectViaWebSocket } from "../../packages/client/src/websocket.js";
import { buildCliZCodeSourceHeaders } from "../../apps/zcode-cli/packages/bootstrap/src/model-config.ts";

const entry = process.env.ZCODE_TEST_SERVER_ENTRY;
// 本用例必须跨真实 HTTP Host → Agent 子进程边界，因此需要先构建好的 Server 产物；
// 未提供时跳过而不是失败，避免默认门禁把“未构建”误报成回归。
const missingEntry = !entry || !isAbsolute(entry);
const skipReason = missingEntry
  ? "ZCODE_TEST_SERVER_ENTRY must name an absolute staged HTTP Server entry"
  : false;
const repo = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const { version } = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));

async function waitFor(read, child, diagnostic) {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`HTTP fixture exited: ${diagnostic()}`);
    const result = await read();
    if (result) return result;
    await delay(50);
  }
  throw new Error(`Timed out waiting for HTTP/Agent fixture: ${diagnostic()}`);
}

for (const inheritedVersion of [undefined, "0.0.0-stale-shell"]) {
  test(
    `HTTP Host passes product version to Agent (${inheritedVersion ?? "missing environment"})`,
    { timeout: 60000, skip: skipReason },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "zc-host-version-"));
      let child;
      t.after(async () => {
        try {
          if (child?.exitCode === null) {
            if (process.platform === "linux") {
              const values = (await readFile(`/proc/${child.pid}/environ`, "utf8")).split("\0");
              assert.ok(values.includes(`HOME=${home}`) && values.includes(`PORT=${port}`));
            }
            const exited = once(child, "exit");
            child.kill("SIGTERM");
            const timer = setTimeout(() => child.kill("SIGKILL"), 23000);
            try {
              await exited;
            } finally {
              clearTimeout(timer);
            }
          }
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });
      const home = join(root, "home");
      const config = join(home, ".zcode", "v2");
      const workspace = join(root, "workspace");
      await mkdir(config, { recursive: true, mode: 0o700 });
      await mkdir(workspace);
      await writeFile(join(config, "credential-secret"), randomBytes(64).toString("hex"), {
        mode: 0o600,
      });
      const capture = join(root, "agent-env.json");
      const agent = join(root, "fixture-agent.mjs");
      await writeFile(
        agent,
        `
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], JSON.stringify({
  pid: process.pid,
  HOME: process.env.HOME,
  ZCODE_DESKTOP_HOME_DIR: process.env.ZCODE_DESKTOP_HOME_DIR,
  ZCODE_APP_VERSION: process.env.ZCODE_APP_VERSION,
}), {mode: 0o600});
process.stdin.resume();
process.on("SIGTERM", () => process.exit(0));
`,
      );
      const listener = createServer();
      listener.listen(0, "127.0.0.1");
      await once(listener, "listening");
      const port = listener.address().port;
      await new Promise((resolve) => listener.close(resolve));
      const token = randomBytes(16).toString("hex");
      const base = `http://127.0.0.1:${port}`;
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        ZCODE_DESKTOP_HOME_DIR: home,
        ZCODE_DATA_BASE_DIR: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        PORT: String(port),
        ZCODE_SERVER_HOST: "127.0.0.1",
        ZCODE_SERVER_WORKSPACE: workspace,
        ZCODE_SERVER_AUTH_TOKEN: token,
        ZCODE_ENV: "production",
        ZCODE_AGENT_SERVER_COMMAND: process.execPath,
        ZCODE_AGENT_SERVER_ARGS_JSON: JSON.stringify([agent, capture]),
        ...(inheritedVersion ? { ZCODE_APP_VERSION: inheritedVersion } : {}),
      };
      child = spawn(process.execPath, [entry], {
        cwd: home,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      await writeFile(
        join(root, "server.pid.json"),
        JSON.stringify({ pid: child.pid, home, port, entry }),
        { mode: 0o600 },
      );
      let diagnostic = "";
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (data) => {
          diagnostic = (diagnostic + data).slice(-6000);
        });
      const info = await waitFor(
        async () => {
          try {
            const response = await fetch(`${base}/api/server-info`, {
              headers: { authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(1000),
            });
            return response.ok ? response.json() : undefined;
          } catch {
            return undefined;
          }
        },
        child,
        () => diagnostic,
      );
      assert.equal(info.version, version, "fixture must run the current product build");
      const originalSocket = globalThis.WebSocket;
      globalThis.WebSocket = class extends NodeSocket {
        constructor(url) {
          super(url, { origin: base, headers: { authorization: `Bearer ${token}` } });
        }
      };
      const controller = new AbortController();
      try {
        const services = await connectViaWebSocket(`${base.replace("http:", "ws:")}/ws`, {
          signal: controller.signal,
        });
        // prepareStorage 是既有的不依赖账号/模型的控制面入口；测试 Agent 只记录启动环境。
        void services.zcodeAgentService
          .prepareStorage({ workspacePath: workspace })
          .catch(() => {});
        const recorded = await waitFor(
          async () => {
            try {
              return JSON.parse(await readFile(capture, "utf8"));
            } catch {
              return undefined;
            }
          },
          child,
          () => diagnostic,
        );
        assert.equal(recorded.HOME, home);
        assert.equal(recorded.ZCODE_DESKTOP_HOME_DIR, home);
        assert.equal(
          recorded.ZCODE_APP_VERSION,
          version,
          "product version must survive the real Agent spawn boundary",
        );
        const headers = buildCliZCodeSourceHeaders(recorded, {
          appVersion: "0.0.0-cli-fixture",
          sourceTitle: "electron",
        });
        assert.equal(headers["X-ZCode-App-Version"], version);
        assert.equal(headers["User-Agent"], `ZCode/${version}`);
      } finally {
        controller.abort();
        globalThis.WebSocket = originalSocket;
      }
    },
  );
}
