# 上游 ZCode 4.0.0 合并报告

- 上游提交：`a4b4445141eb7d3b3e99eada9292775383bfc44e`（`chore: sync ZCode source v4.0.0`，2026-11-23）
- fork 基线：`dc41918b`（`selfhost/maintained`，含 SSH 远程工作区 `5a203496` 与产品版本传递 `dc41918b`）
- 预演分支：`rehearsal/upstream-4.0.0`
- 合并提交：`6ec74120`
- 规模：上游改动 2209 文件（+149,753 / −24,801）；合并后提交 2212 文件（+150,446 / −25,104）

## 一、版本与依赖

| 项 | 3.18.2 | 4.0.0 |
|---|---|---|
| 根 `package.json` version | 3.18.2 | 4.0.0 |
| CLI 内部版本 | 0.17.1 | 0.18.0 |
| Node engines | >=24.0.0 | >=24.0.0 |
| pnpm | 10.33.2 | 10.33.2 |
| 闭源 deb | 3.18.2-10443 | 4.0.0-10870 |

## 二、冲突清单与处理（17 处）

### 纯格式化冲突（取上游，fork 侧无语义改动，已用去空白比对确认）

| 文件 | 说明 |
|---|---|
| `packages/ui/src/git-graph/GitGraphPane.tsx` | 仅缩进/换行 |
| `packages/ui/src/v4/conversationLayout.ts` | 仅格式 |
| `packages/zcode-server-cli/src/packaging/stageArchives.ts` | 仅格式 |
| `packages/services/src/conversation-session.ts` | 仅格式 |
| `docs/browser-use/2026-07-13-cli-headless-cdp-backend-spec.md` | 文档重排 |
| `docs/cua/2026-08-18-ax-action-state-consistency.md` | 文档重排 |
| `docs/mcp-async-tool-catalog-cache.md` | 文档重排 |
| `docs/testing/conversation-session-decision-backlog.md` | 文档重排 |
| `docs/testing/conversation-session-recovery-isolation-decision-worksheet.md` | 文档重排 |

### 双方各自新增（合并保留双方，无同名覆盖）

| 文件 | fork 侧 | 上游侧 |
|---|---|---|
| `packages/ui/src/i18n/locales/zh-CN.ts` | +110 key | +26 key |
| `packages/ui/src/i18n/locales/en-US.ts` | +110 key | +26 key |
| `architecture-policy.yaml` | 自部署模块登记 | 4.0.0 新模块登记 |

### 需语义合并

| 文件 | 处理 |
|---|---|
| `packages/ui/src/WorkspaceHelpMenuButton.tsx` | 保留上游预装工具菜单项；`导出日志` 保留 fork 的 `platform.canExportLogs` 能力门控（上游仍用 `isDesktop` 包整块）；`复制设备`、资源管理器仍归 `isDesktop` |
| `packages/ui/src/settings/ShortcutSettingsSection.tsx` | 保留上游语音输入门控；保留 fork 的 `supportsSidePaneFullView` 判定（`closeActiveContext`/`zoomIn`/`zoomOut`/`resetZoom` 继续禁用） |
| `packages/ui/src/shortcuts/conflicts.ts` | 保留上游 canonical 键集合；保留 fork 的 Web 可配置白名单（`newTask`/`openWorkspace`） |
| `hooks/useRemoteConnectionLogs.ts`（上游已迁移） | 删除 fork 本地 `getRemoteTransferProgressKey` 副本，改从 `@zcode/shared` 导入；自动合并曾产生重复定义 + 残留冲突标记，已修正 |

### 另需补的编译修复

| 项 | 处理 |
|---|---|
| `localWindowControllerService` 缺 2 个 4.0.0 新接口方法 | 补齐 `previewArchivedTaskDeletions` / `deleteArchivedTasks`，实现委托给既有批量预检与逐项执行路径 |
| 2 个 stale 生成文档 | 重新生成（fork 既有债，非本次合并引入） |

## 三、自部署能力保留核验

全部保留，无遗漏：

- `packages/server/src/entry-http.ts`：`ZCODE_APP_VERSION` 注入、`createLocalServices`、`mediaPreviewLeaseStore`、`logExportService`、SSH 工作区接线
- `packages/server/src/source-client/`：SSH 远程工作区全部 19 文件
- `packages/shared/src/platform.ts`：`canExportLogs` / `canEditUserInstructions` / `canConfigureManagedBrowserCertificates` / `canOpenLocalFiles` / `canSelectFilePath`
- `packages/ui/src/v4/commandFactory.ts`：`createUuid()` 替换（上游 4.0.0 仍是裸 `crypto.randomUUID()`）
- `packages/ui/src/shortcuts/webMenuShortcuts.ts`
- `DirectoryBrowser` 多选、`ProjectEditor` 批量添加
- `requestNotificationPermission`
- `packages/web/src/platform/` 自部署平台全模块

## 四、协议兼容性

| 检查项 | 结果 |
|---|---|
| 闭源 4.0.0 agent 方法总数 | 264（3.18.2 为 260），新增 4 个、删除 0 个 |
| 新增方法 | `plugins/workspaceTrust`、`session/readReplyLanguage`、`v4/storage/sessionData/deletionPreviewBatch`、`v4/telemetry/turn-admission` |
| 开源 4.0.0 host 使用的方法（113 host + 40 v4） | 闭源 4.0.0 全部支持 |
| 开源 4.0.0 host + 闭源 3.18.2 agent | 缺 `readReplyLanguage`（agent→host 反向，旧 agent 不发）、`workspaceTrust`（旧 agent 不返回 → 按钮不显示）、`deletionPreviewBatch`（`-32601` 逐项回退），均有安全降级 |
| 结论 | 开源 4.0.0 host 可配闭源 3.18.2 或 4.0.0 agent；推荐成对升级 |

## 五、门禁结果

| 项 | 结果 |
|---|---|
| `pnpm typecheck` | ✅ 通过 |
| `pnpm lint` | ✅ 0 error / 552 warning（均既有） |
| `pnpm architecture:check --changed` | ✅ 0 violations |
| `pnpm test:selfhost` | ✅ 64 文件通过 / 3 skipped；456 passed / 4 skipped |
| `pnpm test:engineering` | ✅ 179 文件通过 / 3 skipped；1155 passed / 27 skipped |
| Server bundle | ✅ 5,034,643 B；无裸 `@zcode/services/node` 导入 |
| Web 构建 | ✅ `ZCODE_ENV=production ZCODE_PRIVATE_DEPLOYMENT=1`，入口 `index-BhXgLz_F.js` |

## 六、隔离实例验收

使用独立端口、独立 `HOME` 与 `ZCODE_DATA_BASE_DIR`，生产快照的 tasks-index 副本。

| 项 | 结果 |
|---|---|
| `server-info.version` | ✅ `4.0.0` |
| `capabilities.hostNative` / `sshWorkspace` | ✅ 均为 true |
| 鉴权 | ✅ 无 token 401，有 token 200 |
| 完整对话闭环（配 4.0.0 闭源 agent） | ✅ 发出「v4 合并验证 + 4.0.0 agent：请回复 OK」，收到 `OK` 回复 |
| 设置页 18 分区全部渲染 | ✅ console error 0（仅 2 条 Tooltip controlled/uncontrolled 既有 warning） |
| 帮助 → 导出日志 | ✅ `/api/logs/export` 触发，ZIP 生成后临时目录自动清理（0 字节残留） |
| `/api/media/preview` | ✅ 已注册，缺参返回 400 |
| 归档永久删除预检 | ✅ `window-controller.previewArchivedTaskDeletions` OK，对话框正常渲染（0 个可删为快照数据所致） |

### 重要发现：4.0.0 host 与 3.18.2 agent 的 createSession 不兼容（已定位到字段级）

隔离实例配 3.18.2 闭源 agent 时，首页可打开、设置页正常，但发送消息报「发送失败，请稍后重试」→「草稿会话创建失败，请重试」。配 4.0.0 闭源 agent 时同一操作完全正常，收到预期回复。

**根因（插桩抓到的 ACK 原文）：**

```json
{
  "status": "failed",
  "reasonCode": "fault.command.executionFailed",
  "message": "[{\n  \"code\": \"unrecognized_keys\",\n  \"keys\": [\"totalTokensReminderEnabled\", \"agentAlwaysBackgroundEnabled\"],\n  \"path\": [],\n  \"message\": \"Unrecognized keys: ...\"\n}]"
}
```

拒绝发生在 CLI 回应的 `session/requestRuntimePreferences` 响应，而不是 `createSession` 命令本体。完整链路：

1. 浏览器发出 `createSession` → Host 转发给 CLI
2. CLI 建会话前发起反向请求 `session/requestRuntimePreferences（scope: runtime-materialization）`
3. Host 在 `packages/services/src/node.ts:2924` 的 `resolveSessionRuntimePreferences` 返回含 `totalTokensReminderEnabled` / `agentAlwaysBackgroundEnabled` 的对象
4. **3.18.2 闭源 agent 的 `zcodeSessionRuntimePreferencesResultSchema` 是 `.strict()`，且这两个字段在 3.18.2 中根本不存在**（源码证据：3.18.2 `zcode.cjs` 中这两个标识符出现 0 次；4.0.0 出现 11 次）
5. CLI 解析失败 → 回 `-32603`/执行失败 → 会话未真正建立 → 上层 `useDraftSessionPrewarm` 拿不到 `binding` → 报「草稿会话创建失败」

**决定性验证（三步对照）：**

| 实验 | 结果 |
|---|---|
| 原样发送（含两个字段） | ❌ `status: failed`，`unrecognized_keys` |
| 源码中注释掉两个字段赋值 | ❌ 仍失败（**因为 `zcodeSessionRuntimePreferencesResultSchema` 的 `.default()` 会自动补齐这两个字段**） |
| 在 `client.respond` 前从响应对象里 `delete` 两个字段 | ✅ `status: accepted`，`createSession` 与 `sendText` 全部 accepted，agent 正常执行工具 |

**关键约束：不能用注释赋值的方式修。** `packages/shared/src/zcode-protocol/index.ts:2217/2219` 的 `totalTokensReminderEnabled: z.boolean().default(false)`、`agentAlwaysBackgroundEnabled: z.boolean().default(true)` 会在 `parse()` 阶段自动注入，必须在**序列化到 wire 之前**按能力协商剔除。

**结论：** 开源 4.0.0 host 与闭源 3.18.2 agent 不是完整配对，`createSession` 核心路径不可用。生产部署 4.0.0 host 必须同时升级闭源 deb 到 4.0.0。

**可选修复方向（尚未实施）：**

- **方案 A（推荐，符合既有模式）**：在 `runtimeCapabilities` 增加一个能力位（如 `sessionRuntimePreferencesV4`），4.0.0 CLI 返回 true；Host 仅在能力位为 true 时才在响应中保留这两个字段，否则 delete。这与现有 `worktreeCwd` / `extensionInputSource` / `conversationQuoteComment` 的单向能力协商完全同构。代价：需同时改 shared schema、CLI（闭源侧无法改，只能等官方）、Host 三处，且对闭源 3.18.2 只能靠“没这个位 = 不带字段”的缺省路径生效。
- **方案 B（只改 Host，可立即兼容旧 agent）**：Host 的 `resolveSessionRuntimePreferences` 里按 agent 版本/能力决定是否返回这两个字段。问题：目前没有现成的 agent 版本探测（`--version` 可用但值不可靠：3.18.2 报 `0.17.1`、4.0.0 报 `0.18.0`），只能靠 `runtimeCapabilities` 新增位或 method-not-found 探测。
- **方案 C（不建议）**：所有情况下都不发这两个字段。会让 4.0.0 的“令牌用量提醒”和“子任务默认后台运行”两个功能失效。

## 七、生产部署（2026-11-28）

按用户决定「升级到 4」执行成对升级，不采用 host 侧兼容方案。

| 步骤 | 结果 |
|---|---|
| 冻结基线 | 合并 `rehearsal/upstream-4.0.0` 快进到 `selfhost/maintained`，HEAD `9b3010c4`，工作区 clean |
| 依赖 | `pnpm install --frozen-lockfile` 完成（Node 24.14.0 / pnpm 10.33.2） |
| 门禁 | typecheck ✅；lint 0 error / 552 warning ✅；架构检查 0 violations ✅；`pnpm test:selfhost` 456 passed / 4 skipped ✅ |
| 构建 | server `5,034,643 B`、无裸 `@zcode/services/node`；web `ZCODE_ENV=production ZCODE_PRIVATE_DEPLOYMENT=1` |
| 闭源 deb | 3.18.2-10443 → **4.0.0-10870**；deb SHA-512 与官方 manifest 逐字节一致；`dpkg -V zcode` 无差异；`zcode.cjs` md5 `e98c7764` 与安装包内文件一致 |
| 数据库/凭据/产物备份 | 任务库、setting、credentials、credential-secret、provider_config、旧 server/web dist、旧 zcode.cjs 与 dpkg 状态全部备份 |
| 服务重启 | `zcode-web-local` 新 PID，`NRestarts=0`，`server-info.version` = `4.0.0` |
| 鉴权 | 无 token 401 / 有 token 200 |

**部署后实测：**

| 项 | 结果 |
|---|---|
| 4.0.0 host + 4.0.0 agent 完整对话 | ✅ 浏览器发送消息后 3 秒收到 `OK`，`sendConversationCommandV4` 全部 OK |
| `ZCODE_APP_VERSION` 传递 | ✅ agent 子进程环境中为 `4.0.0` |
| 设置页分区 | ✅ 18 个分区全部渲染（含 4.0.0 新增的「键盘快捷键」「行为与工具」），console error = 0 |
| 归档批量预检 `deletionPreviewBatch` | ✅ `previewArchivedTaskDeletions` 返回 OK，26 个归档会话完成预检并显示逐项范围与「本次无法删除」原因 |
| 日志导出 | ✅ `/api/logs/export` 返回 200、`application/zip`，临时目录随后清空 |
| 媒体预览路由 | ✅ 已注册，缺参返回 400 |
| CUA helper | ✅ 新进程 socket 就绪 |

### 关于 host 侧兼容 3.18.2 agent

按用户决定**不做**兼容层，改为成对升级。上面「重要发现」一节保留字段级根因与三个候选方案，作为历史记录，供将来若需回退或支持旧 agent 时参考。
