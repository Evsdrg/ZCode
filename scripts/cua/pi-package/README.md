# pi-cua-local（pi 原生 CUA 插件包）

把本机自研 Linux CUA 后端以 **pi 原生扩展 + 技能** 的形式接入 pi，配合内置 `codemode` 使用。

- **扩展**：`extensions/cua.ts` — 在 pi 主进程内直接加载官方 `createComputerUseRuntime`（无 MCP 子进程），
  以 `exposure: "codemode"`、`namespace: "cua"` 注册 7 个离散工具，脚本直接拿到 `structuredContent` 对象。
- **技能**：`skills/cua/SKILL.md` — 桌面编排规则（多步合并、结构化元素筛选、截图展示、批量动作与抢占安全）。

## 依赖前提

1. 本机 Rust CUA helper 正在运行并监听 Unix socket（默认 `/tmp/zcode-cua-linux-helper-<uid>.sock`），
   可用环境变量 `ZCODE_CUA_PERMISSION_BROKER_SOCKET` 覆盖。
2. 官方闭源包存在 `/opt/ZCode/resources/glm/packages/node-repl-host/dist/mcp/server.js`（或用 `ZCODE_NODE_REPL_SERVER_JS` 指定）。

## 安装

在 `~/.pi/agent/settings.json` 的 `packages` 数组里加入本目录的绝对路径（不会影响原有其它包）：

```json
{
  "packages": [
    "/opt/helloworld/pi-work/pdf-rag-pi",
    "/opt/helloworld/zcode/scripts/cua/pi-package"
  ],
  "codemode": {
    "inlineBudget": 1500
  }
}
```

说明：
- 扩展会在 `session_start` 自动激活内置 `codemode` 工具（原生扩展不享有 MCP 的自动激活逻辑）。
  若不希望自动激活，设环境变量 `CUA_PI_NO_AUTO_ACTIVATE_CODEMODE=1`，或手动在 `defaultTools` 配置 `+codemode`。
- `inlineBudget: 1500` 可将 7 个工具的内联 TS 签名与返回结构放进提示词，省去模型每次先调 `api("cua")` 查签名的一轮往返（不设则默认只列命名空间名）。
- 修改配置后，已打开的 pi 会话需执行 `/reload`，或新开会话生效。
- 在交互式 pi 中可输入 `/cua-status` 检查 CUA helper 在线状态。

## 卸载 / 回退

从 `settings.json` 的 `packages` 中移除本目录路径（以及不再需要的 `codemode.inlineBudget`）后 `/reload` 即可。

## 相关测试与文档

- 聚合运行全部 CUA 专项测试（离线安全门 + 线协议契约 + 插件/MCP 契约，需本机有 Cargo 离线缓存）：
  `pnpm test:selfhost:cua`
- 离线单独运行本插件包契约测试（不触碰桌面与真实 socket）：
  `pnpm test:selfhost:cua-pi-pkg`
- 设计与实测记录：`docs/specs/linux-computer-use-adaptation.md` 第 23～27 节。
