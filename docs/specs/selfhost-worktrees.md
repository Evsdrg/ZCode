# 自部署 Web 端的受管 worktree（managed worktrees）

状态：已实施
范围：`packages/server`（能力声明）+ `packages/client`（代理创建）+ `packages/web`（bootstrap 透传）+ `packages/ui`（设置页与项目菜单门控）。
关联：`docs/git/worktree.md`（上游 worktree 契约）、`selfhost-web-platform-capability-gates.md`（能力判定必须用显式标志）。

## 背景

上游 ZCode 4.2.0 新增「设置 › Worktrees」分区（按设备列出全部受管 worktree，`docs/git/worktree.md` §3.10、§3.11），
并把 managed worktree 服务装配在 `createLocalServices` 内。该服务栈**不依赖 Electron**：

- `createManagedWorktreeServices`（`packages/services/src/managed-worktree-tasks/service.ts`）只依赖 git、任务库、
  终端查询、Agent 命令通道与删除租约；
- 4.2.0 同时移除了 4.0.0 中 managed worktree 的 `isLocalHost` 本地限定（`service.ts` 的 `supports()`
  从 `if (!ports.isLocalHost || target.workspaceIdentity?.trim()) return false` 变为直接询问 Agent），
  并新增 `packages/services/src/managed-worktree-tasks/router.ts` 按 `workspaceIdentity` 转发到目标设备。

因此自部署 Web 的限制不在服务端能力，而在**门控与代理创建**：

| 层 | 现状 | 结果 |
| --- | --- | --- |
| `createServerInfo`（`packages/server/src/http.ts`） | 未声明 `capabilities.managedWorktrees` | 浏览器不知道宿主支持 worktree |
| `connectViaWebSocket`（`packages/client/src/websocket.ts`） | `WebSocketConnectionOptions` 无 `managedWorktrees` | `RemoteServiceAccess` 不创建代理 |
| `RemoteServiceAccess` 构造 | 已有 `managedWorktreeService` / `managedWorktreeInventoryService` 开关 | 需上层传入 |
| `packages/web/src/main.tsx` bootstrap | 未读取、未透传该能力 | — |
| `DESKTOP_ONLY_SETTINGS_SECTIONS`（`settingsPageConfig.ts`） | 含 `"worktrees"` | 设置页不显示分区 |
| `SettingsPage.tsx` | `activeSection === "worktrees" && isDesktop` | 即使分区可见也不渲染 |
| `ProjectSidebarNode.tsx` | worktrees 菜单项要求 `isDesktop` | 项目菜单无入口 |

## 行为规则

1. **能力由 server 声明，浏览器按位创建代理。** `server-info.capabilities.managedWorktrees === true`
   表示宿主注册了 `IManagedWorktreeService` 与 `IManagedWorktreeInventoryService`，且 WebSocket
   主连接可直接暴露这两个频道（`workspaceRpcCollection` 不需要改：主 `/ws` 走
   `services.exposeOnChannelServer(server, overrides)`，注册即暴露）。
2. **不在 Web 新增 worktree 实现分支。** 桌面与 Web 共用同一套 `createManagedWorktreeServices`、
   `WorktreesSettingsSection`、`useWorktreeSupport`；只改能力接线与门控。
3. **worktree 创建入口（composer 复选框）保持现状。** `WorkspaceShellLayout` 的 `worktreeEligible`
   仍排除手机远控（`isWebRemoteControlShell`），自部署普通 Web 不排除；其可用性由
   `useWorktreeSupport` 询问当前设备 Agent 的 `worktreeCwd` 能力，失败按不可见处理。
4. **项目菜单的 worktrees 落点按设备解析。** 本机项目走本机；Source Server 项目带
   `sourceServerId`。Web 已有 SSH 远程工作区，因此 `project.hostId !== "local" && sourceServerId`
   的分支同样适用；不再要求 `isDesktop`。
5. **无能力设备显式提示。** 旧版本 Core 未声明 `managedWorktrees` 时，`sourceSettingsServiceCollection`
   注册「设备不支持」实现，设置页显示 `git.managedWorktree.manage.unsupportedDevice`，不渲染可点击的
   失败按钮。

## 状态所有者

- **能力事实**：`packages/server/src/http.ts` 的 `createServerInfo`（唯一声明点），由
  `entry-http.ts` 传入 `managedWorktrees: true`。
- **代理存在性**：`RemoteServiceAccess` 构造参数，由 `connectViaWebSocket` 的
  `managedWorktrees` 选项控制；缺失即 `undefined`，UI 按可选能力消费。
- **分区可见性**：`settingsPageConfig.ts` 的 `DESKTOP_ONLY_SETTINGS_SECTIONS`（唯一定义点）。
- **分区渲染**：`SettingsPage.tsx` 按 `activeSection` 直接渲染，不再叠加 `isDesktop`。

## 不变量

1. `managedWorktrees` 是**显式能力位**，不得用「`managedWorktreeService` 方法存在」判断——代理对象是
   本地构造的，无法证明远端注册了频道（与 `docs/git/worktree.md` §6.1 同一约束）。
2. 手机远控（`isWebRemoteControlShell`）不获得 worktree 创建入口；设置页 worktrees 分区在手机远控下
   无本机设备可管，`useSettingsScope` 的设备列表为空时显示空态，不报错。
3. 桌面端行为零变化：`isDesktop === true` 时原有入口、分区、菜单全部保持。
4. 服务端不因 Web 而额外注册服务：`createLocalServices` 已注册两个 descriptor，`managedWorktrees: true`
   只是**如实声明**，不新增装配。

## 失败语义

| 场景 | 行为 |
| --- | --- |
| server 未声明 `managedWorktrees`（旧 server / 手机远控） | `RemoteServiceAccess` 不创建代理；设置页显示「设备不支持」 |
| 远端 Source Server 的 Core 未声明 `managedWorktrees` | `sourceSettingsServiceCollection` 注册不支持实现，显示同一提示 |
| `gitService.getWorkspaceRepositoryInfo` 失败 | `useWorktreeSupport` 记录 warn 并返回 `{visible:false, available:false}`，不阻断对话 |
| Agent 未声明 `worktreeCwd` | `supportsWorktreeCwd` 返回 false，创建入口不可用（可见但 disabled） |
| 删除 worktree 被拒（脏工作区 / 有任务 / 有终端） | `inventory.remove` 返回结构化错误，行内展示，不静默 |

## 验收场景

1. 自部署 WebUI → 设置 → 「Worktrees」分区可见，与「项目管理」「归档管理」同组。
2. 本机项目列表 → 项目菜单 → 「Worktrees」可见；点击进入设置页并预选该项目。
3. SSH 远程项目 → 项目菜单 → 「Worktrees」可见，并预选该 Source Server 设备。
4. 设置页 Worktrees 分区 → 设备下拉列出本机与在线 Source Server 设备。
5. 无 worktree 的设备 → 显示「这个设备没有受管 worktree」空态。
6. 旧 Core（未声明能力）→ 显示「设备不支持」。
7. Electron 桌面端：以上全部保持原有行为。
8. 手机远控：设置页无 worktrees 分区（`DESKTOP_ONLY_SETTINGS_SECTIONS` 仍由 `isDesktop` 控制，
   手机远控的 `isDesktop` 为 false）。

## 测试

- `packages/server/test/serverInfoHttp.test.ts`：新增 `managedWorktrees: true` 时
  `capabilities.managedWorktrees === true`；缺省时字段不出现。
- `packages/web/test/webPlatformHostNative.test.ts` 或新增用例：`connectViaWebSocket` 传入
  `managedWorktrees` 时 `services.managedWorktreeService` / `managedWorktreeInventoryService` 非
  `undefined`；未传时为 `undefined`。
- `packages/ui/src/lib/settingsNavigation.test.ts`：`worktrees` 分区在 `isDesktop=false` 时可用。

## 不在本次范围

| 项 | 原因 |
| --- | --- |
| 手机远控的 worktree 管理 | 手机远控没有本机设备概念，`useSettingsScope` 的设备组为空；不构造伪设备 |
| `requestSourceSettingsAttachment` 的 Web 实现 | 该能力用于「设置页选远端设备」的 source-settings attachment；当前 Web 只有本机 base，远端设备仅在 SSH 工作区场景出现，需单独设计 attachment 申请路由 |
| worktree 创建的全新 UI | 上游已有 composer 复选框与 `ForkDestinationMenu`，本次只接线 |
