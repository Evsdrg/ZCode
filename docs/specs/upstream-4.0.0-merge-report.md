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

端口 `13947` / `13948`，独立 `HOME` 与 `ZCODE_DATA_BASE_DIR`，生产快照的 tasks-index 副本。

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

### 重要发现：4.0.0 host 与 3.18.2 agent 的 createSession 不兼容

隔离实例配 3.18.2 闭源 agent 时，首页可打开、设置页正常，但发送消息报「发送失败，请稍后重试」→「草稿会话创建失败，请重试」。服务端 `sendConversationCommandV4` 返回 OK（RPC 层），失败发生在草稿绑定阶段：`useDraftSessionPrewarm` 收到 ACK 但 `ack.status !== "accepted"` 或 `ack.result?.type !== "createSession"`，于是 `current.binding` 为空并抛出该错误。配 4.0.0 闭源 agent 时同一操作完全正常，收到预期回复。

已排除的对比项：两版闭源 agent 的 `createSession` 字段集合完全一致（`sessionId`/`additionalDirectories`/`workspaceId`/`cwd`/`worktreeCreation`/`permissionScope`/`firstInput`/`config`/`mcpServers`/`offPeakToolEnabled`/`dynamicWorkflowEnabled`/`dynamicWorkflowMode`），command envelope 字段集合也一致，`commandResultSchema` 的 `createSession` 分支两版无变化，`useDraftSessionPrewarm` / `commandFactory` / `pendingCommandRegistry` / `agentConversationTransport` 在两版开源代码中无差异，两版 `zcode-builtin.json` md5 相同。

未定位项：具体是哪个嵌套字段或 ACK 结果形状导致 3.18.2 agent 拒绝，尚未逐字段闭环（需要插桩抓 ACK 原文）。

结论：**开源 4.0.0 host 与闭源 3.18.2 agent 不是完整配对**，生产部署 4.0.0 host 前必须同时升级闭源 deb 到 4.0.0。这比此前协议矩阵中「缺 3 个方法」的判断更严格：即使缺失方法都有降级，`createSession` 这一核心路径仍不可用。

## 七、未做

- 未合并回 `selfhost/maintained`
- 未推送
- 未部署生产、未重启 `zcode-web-local`、未升级闭源 deb
- 生产全程保持 3.18.2 运行，`NRestarts=3`、`MainPID=6272` 均未变化
