# Linux 桌面（Wayland + KDE6）Computer Use 适配

状态：设计草案（未实施；阶段 0 决议已定稿，见 §5 / §11）
范围：`packages/ui` 设置页电脑控制分区；`packages/shared` CUA 权限类型与协议；
`packages/services` CUA 权限/能力后端装配；`packages/desktop` 或本机 Host 的 Linux producer。
目标环境：**Wayland + KDE Plasma 6**（本机 AOSC OS 14 / Linux 7.1 / kwin_wayland 6.7.5）。

## 1. 背景与问题

现状：Computer Use（CUA）在 Linux 桌面**结构性不可用**，且是代码里写死的，不是运行时缺依赖：

| 层         | 证据                                                                                                                                                                                                                                         | 现状                    |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| 可用性判定 | `packages/ui/src/settings/computerUseAvailability.ts` 的 `resolveComputerUseAvailability`：`isMacDesktop → local-macos(supported:true)`、`isWindowsDesktop → local-windows(supported:true)`、**其余桌面一律 `local-linux(supported:false)`** | Linux 被硬判为不支持    |
| 设置页     | `ComputerUseSection.tsx:693-697` 走 `settings.computerUse.unsupported.linuxDescription`（「暂不支持 Linux 桌面环境」）                                                                                                                       | 只渲染一句不可用提示    |
| 权限服务   | `packages/services/src/node.ts:2021` `getStatus` 首行 `if (process.platform !== "darwin" && !== "win32") return { available:false, reason:"...only macOS and Windows." }`                                                                    | Linux 直接短路          |
| 权限类型   | `packages/shared/src/cuaAccessibilitySettings.ts` `CuaPermissionKind = "accessibility" \| "screen_recording"`（mac 语义）                                                                                                                    | 无 Linux 概念           |
| 协议       | `packages/shared/src/zcode-protocol-v4/cuaPermission.ts` `platform: z.literal("darwin")`                                                                                                                                                     | 线上 schema 只认 darwin |
| 平台门     | `packages/ui/src/lib/cuaPlatform.ts` 只有 `supportsLocalMacCuaPermissionOnboarding` / `supportsLocalWindowsCuaEntry`                                                                                                                         | 无 Linux 门             |

而**权限检测与授权 UI、状态缓存、事件驱动刷新这一整套在 Linux 上完全可复用**——它们是平台无关的，缺的只是「Linux 的权限种类」和「Linux 的能力后端」。

前提约定：**权限模型只按 ZCode 自己那套（fail-closed + 受信身份），不引入 codex 的配置模型。**

## 2. 本机能力实测基线（设计依据，非文档推断）

全部为本机实测（详见本轮调研记录）。**目标环境本身就是 Wayland+KDE6，因此做的是 Wayland 原生适配**，
而不是把 X11 时代的手段（uinput）当正路、把 portal 授权当摩擦。

| 能力                    | 本机实测结果                                                                                                                                                                                                                                                                                                                             | Wayland 契合度                               |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| **抓屏**                | xdg-desktop-portal `ScreenCast`（v5，`AvailableSourceTypes=7` 含**单窗口**、`AvailableCursorModes=7`、`OpenPipeWireRemote` 返回 PipeWire fd）→ 走 PipeWire 帧；`restore_token` 持久授权可用（`PermissionStore[screencast]` 已有 2 条持久授权条目）                                                                                       | ⭐ 协议内正规路径                            |
| **输入注入**            | xdg-desktop-portal `RemoteDesktop`（v2，`AvailableDeviceTypes=7` = 键盘+指针+触摸）：`NotifyPointerMotion(Absolute)` / `NotifyPointerButton` / `NotifyPointerAxis` / `NotifyKeyboardKeycode` / `NotifyKeyboardKeysym` / `NotifyTouch*`，以及 **`ConnectToEIS` 返回 EIS fd**；本机已具备 `libei/libeis/liboeffis` 运行库 **+ 开发头文件** | ⭐ 协议内正规路径                            |
| **读 UI 树**            | AT-SPI2（`at-spi2-core 2.58.2`，bus `unix:path=/run/user/1000/at-spi/bus_0`）；实测：`org.a11y.Status.IsEnabled=false` 时 `dolphin/konsole` 树不可见，临时置 true 后 `dolphin/VirtualBox/konsole` 树可读                                                                                                                                 | ✅ 唯一可行（Wayland 未把 a11y 纳入 portal） |
| **窗口枚举/激活**       | KWin DBus：`org.kde.KWin` `/KWin` `queryWindowInfo` / `getWindowInfo(uuid)`；`/Scripting` 可 `loadScript`                                                                                                                                                                                                                                | ✅ KDE 原生，仅窗口管理，**不能注入事件**    |
| 直调 KWin `ScreenShot2` | 实测 `org.kde.KWin.ScreenShot2.Error.NoAuthorized`（仅 KDE 受信进程如 spectacle 可调）                                                                                                                                                                                                                                                   | ✗ 不走                                       |
| `/dev/uinput`           | 实测可建虚拟设备并注入按键（ESC 关闭了弹窗），需 `/dev/uinput` 写权限                                                                                                                                                                                                                                                                    | ⚠️ 仅作 fallback（内核层，绕过协议栈）       |
| xdotool                 | 只能操作 Xwayland（X11 客户端），**控不了 Wayland 原生窗口**                                                                                                                                                                                                                                                                             | ✗ 不作主路径                                 |

结论：**Linux producer 必须拼三套后端**（portal ScreenCast + portal RemoteDesktop + AT-SPI2），
uinput 仅备用；不存在像 mac AX/CG、win UIA/WGC 那样的单一系统统一 API。

## 3. 核心机制：一次授权长期信任（mega-authorization / restore_token）

ZCode CUA 有**两层**授权，Linux 适配必须分别映射，不能混为一谈：

### 第 1 层：OS 系统权限层（宿主机原生权限）

- mac 对应 TCC（辅助功能 + 屏幕录制），**一次授予、系统层长期有效**，撤销前一直有效。
- **Linux 对应 KDE portal 的 RemoteDesktop 单 session 授权**（实测 2026-10-25，xdg-desktop-portal 1.22.1 + xdg-desktop-portal-kde 6.7.5）：
  - **单个 RemoteDesktop session 同时承载抓屏与输入注入**。`RemoteDesktopSession` 继承 `ScreenCastSession`；`ScreenCast.SelectSources` 作用在该 session 上会置 `screenSharingEnabled=true`，`RemoteDesktop.Start` 的返回里带 `streams`。**不要建 ScreenCast + RemoteDesktop 两个独立 session**——那样既不共享授权，也拿不到可持久化的 token（实测：纯 ScreenCast session 的对话框无「允许恢复」选项、不返回 restore_token）。
  - 真正实现「一次授权、长期信任」有两条正交途径，**我们两者都用**：
    1. **KDE mega-authorization（首选的免交互机制）**：KDE portal 私有的 `kde-authorized` 权限表。命中即 `isAppMegaAuthorized()` 直接跳过所有对话框与通知。源码注释明写适用于 **headless 与用户不在机器前的场景**，正是 systemd 后端形态。
       - 写入：`PermissionStore.SetPermission(table="kde-authorized", create=true, id="remote-desktop", app=<app_id>, permissions=["yes"])`（D-Bus `org.freedesktop.impl.portal.PermissionStore`）。
       - 实测：写入后 PoC **两次连续运行均 0 秒完成、完全无弹框**（抓屏 fd + 注入 F1x 均成功）。
       - 这是**配置态的一次性授权**：由安装脚本/管理员写一次，之后永久生效；撤销即删除该行（实测 `Delete("kde-authorized","remote-desktop")` 可复原）。
    2. **restore_token（跨会话复用，兜底/兼容其它 portal）**：`persist_mode=2` 时 `RemoteDesktop.Start` 返回 `restore_token`；**下次把它传给 `RemoteDesktop.SelectDevices`**（不是 SelectSources、不是 restore_data）。前端 1.22.1 `remote_desktop_select_devices_options={types,restore_token,persist_mode}` 会把 token 桥接成后端 `restore_data`。仅在设备类型/屏幕不变时静默恢复；屏幕几何变化会失效并重新询问——与用户观察的“除非屏幕本身改变”一致。
  - portal 授权按**发起应用的 `app_id`** 记录，持久化在 D-Bus 权限库（本机 `PermissionStore` 已有持久条目为证）。
  - **命名复用现有语义（已定稿）**：不新造 `screen_cast` / `remote_desktop`，而是复用已有的 `CuaPermissionKind = "accessibility" | "screen_recording"`，语义映射为：
    - `screen_recording` ⇄ portal 抓屏（ScreenCast 源）
    - `accessibility` ⇄ portal 输入注入（RemoteDesktop 设备）
  - 这样做的代价是：`accessibility` 在 mac 指「辅助功能」，在 Linux 实指「输入注入」——语义略有偏移；收益是 UI 层（`computerUseAvailability` / `ComputerUseSection` / 双权限行 / `isCuaPermissionTccGranted` 等）无需为 Linux 新增枚举分支，且线上 `cuaRequestAccessStatusSchema` 的字段名（`accessibility` / `screenRecording`）原样复用，只需放宽 `platform` 字面量。
  - `restore_token`（单个，随 RemoteDesktop session）与 mega-auth 记录都由 main/Host 侧持有/维护（存于应用配置目录，与工作区无关——同 mac 的 TCC 归属 Helper bundle 而非 workspace）。

### 第 2 层：ZCode 应用 permission（每次工具调用过闸门）

- 与平台无关，**原样复用** `PermissionService`（`packages/zcode-cli/packages/core/src/permission/service.ts`）与
  `buildProtocolPermissionOptions`（`permission-options.ts`）：
  - `allow_once`（单次）/ `allow_project`（「Always allow Computer Use in this project」，写 SQLite `project permission`，跨会话持久）/
    `allow_session`（仅内存）/ `deny`；
  - `user-once` 表示每次必问。
- CUA 走「项目级持久」档，落盘点为 `sessionStore.saveProjectPermission`（`sqlite-session-store.ts`）。
- 该项目级规则的防仿冒：`matchesRuleScope` 只在工具条目携带宿主验证过的 `official_cua` 能力组时才匹配
  `OFFICIAL_CUA_PERMISSION_RULE_TOOL_NAME`——Linux producer 也必须挂同一 `permissionCapabilityGroup`，否则持久授权无法命中。

**一句话：不是「单次授权永久信任」，而是 OS 权限层一次性（mega-authorization 一次配置 / restore_token 一次确认）+ 应用 permission 层默认逐次确认、可显式升级为项目级持久。**

## 4. 状态所有者与事件顺序

### 4.1 所有者（唯一真相）

| 状态                                  | 唯一所有者                                                             | 说明                                           |
| ------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------- |
| portal 授权是否已建立 & restore_token | main/Host（Linux producer 的 permission 模块）                         | 进程内持有 + 持久化到配置目录；UI 不缓存第二份 |
| 权限展示态                            | `packages/ui/src/lib/cuaPermissionStatusStore.ts`（每 workspace 一槽） | 复用现有缓存，新增 Linux 分支                  |
| 应用 permission 规则（allow_project） | `sessionStore`（SQLite `project permission`）                          | 复用，不改                                     |
| 插件总开关                            | 现有 `isCuaEnabledForContext`                                          | 复用，不改                                     |

### 4.2 授权建立时序（主动授权按钮触发）

```
[用户] 设置页点「授权电脑控制」
   │
   ▼
[UI] ComputerUseSection → platform.requestCuaPermissionOnboarding()（新增，Linux 分支）
   │  operationId（renderer 生成，单次）
   ▼
[main/Host Linux producer] setupRemoteDesktopSession()
   │  1) RemoteDesktop.CreateSession（**单个 session**）
   │  2) RemoteDesktop.SelectDevices(types=keyboard|pointer, persist_mode=2, restore_token?)
   │  3) ScreenCast.SelectSources(同一 session, types=MONITOR, cursor_mode)  → 置 screenSharingEnabled
   │  4) RemoteDesktop.Start  ──┐  mega-auth 命中则 0 秒免弹框；否则首次弹 RemoteDesktopDialog
   │                             │  返回 { streams, devices, persist_mode, restore_token }
   │  5) 保存返回的 restore_token 到配置目录（供下次 SelectDevices 复用）
   │  6) （installation-time，管理员一次性）SetPermission("kde-authorized","remote-desktop",app_id,["yes"]) 落 mega-auth
   │  7) 可选：一次显式截图探针（includeFunctionalProbes 语义）
   ▼
[main/Host] 返回 { grantedKinds, grantOwner(=app_id), restoreTokens 已存 }
   │
   ▼
[UI] refresh()（事件驱动，与 Focus 刷新同路）→ store 更新展示态 → 按钮变「已授权」
```

- 顺序约束：**先 ScreenCast 后 RemoteDesktop**（注入需知道目标 stream / 屏几何）。
- 幂等：同一 `operationId` 只建一次会话；已有有效 restore_token 时直接恢复、不弹框。
- 失败即 fail-closed：任一步被拒 → 对应 `CuaPermissionKind` 保持未授权，CUA 工具不可用。

### 4.3 权限查询时序（getStatus）

沿用现有事件驱动模型（挂载 / 窗口重获焦点 / 显式 refresh），**不新增轮询**。
Linux 侧 `getStatus` 不再首行短路，改为：

1. 插件总开关检查（复用 `shouldUseCuaPermissionService`）；
2. 检查 `kde-authorized` mega-auth 是否已配置（是 → 直接视为 OS 层已授权）；
3. 否则检查本地是否持有有效 restore_token 且会话可恢复；
4. 若需要探针（`options.includeFunctionalProbes` 显式意图）且探针开关允许 → 做**一次**抓屏探针；
5. 返回 `CuaPermissionStatus`，把 `accessibility/screenRecording` 两字段替换为 Linux 语义（见 §3）。

## 5. app_id / 受信身份（Linux 特有难点，已定稿）

- portal 按发起进程的 **`app_id`** 识别授权主体。**从终端或裸进程启动时 `app_id` 可能为空**，会导致 restore_token 无法稳定绑定、每次重建会话都像"新应用"授权。
- mac 用 Helper 代码签名 + TCC 绑定；Linux **没有等价统一物**。这是 Linux 权限模型的核心工程点。
- **已定稿方案（按部署形态分治）**：让 Linux CUA producer 以**稳定的应用身份**常驻，使 portal 看到的 `app_id` 恒定。

### 5.1 桌面安装形态 → 固定 `.desktop`

- 由 `.desktop` 文件启动的应用，systemd 会以 `app-<launcher>-<AppID>-<rand>.scope` 形式起进程，portal 从 unit 名解出 desktop id 作为 `app_id`（前提：对应 `<AppID>.desktop` 存在）。
- 本机已有 `/usr/share/applications/zcode.desktop`（`Exec=/opt/ZCode/zcode %U`），若从其启动则 `app_id` 即 `zcode`。
- CUA producer 若作为该 desktop 应用的一部分启动，直接沿用此身份，无需额外注册。

### 5.2 分离式前后端（systemd user 单元，我们当前的部署）→ 必须显式 `Registry.Register`

- 本机形态：`zcode-web-local.service`。
- ⚠️ **实测更正（前一版有误）**：portal 对 host 应用从 cgroup 的 user unit 名推断 app_id，但**仅当 unit 名以 `app-` 开头**（systemd 桌面启动约定 `app-<launcher>-<AppID>-<rand>.scope`）时才解析；`zcode-web-local.service` **不以 `app-` 开头 → app_id 解析为「空串 `''`」**（**不是**上一个版本写的 unit 名）。实测：`app-...scope` → 解析出 id；`zcode-web-local.service` / 普通 service → `app ''`。
- 更严格的约束：即使 unit 以 `app-` 开头，解析出 id 后**还必须存在同名 `<app_id>.desktop`**（`g_desktop_app_info_new` 找不到即回退空串）。
- 因此 systemd 形态**必须显式 `Registry.Register(stable_id)`**。本机确认 portal 暴露 `org.freedesktop.host.portal.Registry`（v1，`Register(sa{sv})`）。
- ✅ **实测结论（2026-10-25，隔离环境，多组对照实验）**：`Registry.Register` 注册的 id **就是** portal 之后用于 RemoteDesktop 会话的 app_id，**完全覆盖 cgroup 解析**，且**后端 mega-auth 也精确按它匹配**。证据链：
  1. dbus-monitor 抓到前端→后端 `RemoteDesktop.Start` 的 app_id 参数 = **Register 的 id**（`string "com.zcode.AgentCuaTest"`），而非 cgroup 解析的 `com.zcode.cuaY`。
  2. cgroup 解析 `com.zcode.cuaY` + Register `com.zcode.AgentCuaTest` + mega-auth 只授 `AgentCuaTest` → **0.1s 免弹框**（证明用 Register id，不是 cgroup id）。
  3. mega-auth 未授该 id（Register 成功）→ **仍弹框超时**（证明 Register 本身不免弹框，免弹框唯一原因是 mega-auth 命中）。
  4. 真实 user **service** unit（非 `app-`，最贴近生产 `zcode-web-local.service`）+ Register + mega-auth → **0.1s 免弹框**。
  5. cgroup id 自身写 mega-auth（不 Register）→ 0.1s 免弹框，且后端收到的 app_id 就是该 cgroup id（证实后台确实按收到的 app_id 查 mega-auth）。
- **推翻前一版错误判断**：曾写「Register 只改 portal 会话 app_id、不覆盖后端 mega-auth」，实为当时 app_id 未对齐/未写 mega-auth 所致，已被上述实验推翻。
- ⚠️ Register 前置条件：**必须先存在 `<stable_id>.desktop`**（`~/.local/share/applications/`），否则报 `App info not found for '<id>'`。producer 安装时须一并落地。
- 结论：systemd 分离式部署可做到**一次 mega-auth 授权 → 永久 0 秒免弹框**（headless 友好），前提是：Register 的 stable_id = mega-auth 写入的 app_id，且同名 `.desktop` 存在。
- 对齐 ZCode 既有「受信 Helper」概念：
  - ZCode 受信 Helper ⇄ `Registry.Register` 声明的稳定 `app_id` + mega-auth（kde-authorized）+ restore_token
  - ZCode fail-closed ⇄ portal 未授权即不可用（查询 PermissionStore / 会话状态）
  - 不引入 codex 的配置模型。

### 5.3 两种形态的共同约束

- `app_id` 与 mega-auth / restore_token 强绑定：`app_id` 一变，旧记录失效。因此 **stable-id 一旦发布不得更改**，否则需重新授权。
- 授权记录落在 D-Bus 权限库（本机 `PermissionStore` 已有持久条目为证），按 `app_id` 索引。
- **kde-authorized mega-auth 建议在安装时一次性写入**（管理员脚本），是 headless/systemd 场景免交互的官方机制；普通交互安装则走首次弹框 + restore_token。

## 6. UI：主动请求授权按钮（本次不实现，先记录）

原因：Wayland 授权**首次必然弹一次系统弹窗**（实测：RemoteDesktopDialog）。因此不像 mac 那样能"静默探测后自动提示"，需要一个**用户主动触发**的授权入口。
注意：若安装时已写入 mega-auth（`kde-authorized`），首次也可 0 秒免弹框（实测）；但那是管理员/安装阶段动作，**面向普通用户的默认路径仍需按钮**。

设计要点（落到 `ComputerUseSection.tsx` 由 `unsupported.linuxDescription` 分支改造而来）：

- Linux 可用时，替换「暂不支持」提示卡，展示：
  - 两个权限行：`screen_recording`（抓屏）/ `accessibility`（输入注入）的当前状态（已授权 / 未授权 / 需要重新授权）；
  - **「授权电脑控制」按钮** → 调 `platform.requestCuaPermissionOnboarding()`（Linux 分支）；
  - 「重新授权」入口（restore_token 失效时）；
  - 授权返回后的恢复链复用现有 `cuaPermissionAction.ts` / `waitForAccessibilityNotStale` 的等价逻辑。
- 文案明确「首次授权会弹出系统对话框，请允许」，中英双语必须同时补齐（`AGENTS.md` 国际化要求）。
- 按钮触发的是 OS 层授权（portal），**不是**应用 permission；应用层的 allow_once/allow_project 仍在每次工具调用时由 `PermissionDialog` 处理。

## 7. 能力后端映射（Linux producer 实现契约）

| ZCode CUA 能力                 | Linux 实现路径                                                      | 备注                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `getScreenshot` / 帧           | RemoteDesktop session → PipeWire → 像素                             | 帧契约复用 `frame-contract`，注意 stride/format 归一；**用同一 RemoteDesktop session 的流**，不单开 ScreenCast session                |
| 读 UI 树 / `elements()`        | AT-SPI2（a11y bus；Python `gi.repository.Atspi` 或 D-Bus）          | 实测 Qt/KDE 覆盖优秀（dolphin **741** 元素、VirtualBox **877**）；**AT-SPI SCREEN extents 是逻辑点**；GTK 视环境而定；Electron/自绘差 |
| `click` / 坐标点击             | RemoteDesktop `NotifyPointerMotionAbsolute` + `NotifyPointerButton` | **注入坐标 = 逻辑空间**（实测超逻辑宽报 `Invalid position`）；元素 extents(逻辑) 直接注入；帧像素(物理) 需 ÷DPR                       |
| `typeText` / `pressKey`        | RemoteDesktop `NotifyKeyboardKeysym` / `NotifyKeyboardKeycode`      | keysym 映射到 XKB keysym                                                                                                              |
| 窗口枚举 / `app_ref.window_id` | KWin `queryWindowInfo` + 单窗口源                                   | 窗口激活可辅以 `/Scripting`                                                                                                           |
| 授权/恢复                      | mega-auth（`kde-authorized`）+ restore_token（SelectDevices）       | 见 §3；mega-auth 优先                                                                                                                 |
| 抓帧失败 / portal 不可用降级   | `/dev/uinput`（注入）+ 一次性抓屏 backend                           | **仅 fallback**，默认不启用                                                                                                           |

**AT-SPI 可访问性开关（`org.a11y.Status.IsEnabled`，阶段 2 实测修正）**：

- 实测：**已在运行的 Qt/GTK 应用，无论 `IsEnabled` 开/关，AT-SPI 树内容完全相同**（dolphin 恒 741、clash-verge 恒 63）——即树上是否有内容不取决于运行时 `IsEnabled`，而取决于**应用启动时**是否构建了 a11y 桥。
- Qt 应用：`IsEnabled=false` 时仍构建桥（日志 `Read ...toolkit-accessibility`）；且环境设 `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1` 可强制所有新 Qt 应用无条件构建桥（可靠性最高）。
- GTK 应用：是否随 `IsEnabled` 构建桥有版本差异，GTK3/4 一般需要 `GTK_MODULES=gail:atk-bridge`；Electron 需 `--force-renderer-accessibility`。
- **部署建议**：CUA producer 的「OS 层授权」步骤中**显式设 `IsEnabled=true` + `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1`** 并常驻；这是最低成本的可靠性保障（开销是全局 a11y 树构建），仍尊重「按需开启」作为后续设置项；producer 退出时**恢复原有 `IsEnabled` 值**（fail-closed 且不污染系统）。

## 8. 不变量

1. **权限模型只按 ZCode 现有两套语义**：OS 层（Linux=portal mega-auth / restore_token）+ 应用 permission 层（复用，不改）；不引入 codex 配置项。
2. **平台代码能力开关优先，绝不按 UA 猜**：Linux 门用 capability（`typeof platform.requestCuaPermissionOnboarding === "function"` 与 producer 存在性）判定，
   与 mac/win 现有的 capability 门一致；不能用 `navigator.userAgent` 推断 Linux。
3. **fail-closed**：任一层授权缺失，CUA 工具一律不可用；不得为可用性放宽。
4. **单一真相**：权限展示态只在 `cuaPermissionStatusStore`；restore_token 只在 main/Host；不在 UI 另起缓存。
5. **cua-ui a11y bus 授权状态与 workspace 解耦**：OS 授权（restore_token / IsEnabled）是本机属性，不属于某个 workspace（同 TCC 语义）。
6. **不追求 Wayland 下的 X11 兼容路径**：xdotool/Xwayland 不作主路径；uinput 只作 fallback。
7. **持久授权必须绑定受信身份**：应用层用 `official_cua` 能力组防仿冒（沿用）；OS 层用稳定 `app_id`（桌面形态=`zcode.desktop`；systemd 形态=`Registry.Register` 的 stable-id=`com.zcode.Agent`）。
8. **单 session 原则**：抓屏与注入用**同一个 RemoteDesktop session**，不得拆成两个独立 session。
9. **`CuaPermissionKind` 不新增枚举**：复用 `accessibility` / `screen_recording`，仅做语义映射；线上 schema 只放宽 `platform` 字面量。
10. **AT-SPI `IsEnabled` 默认常开、可切按需**：默认常开保证开箱可用；按需模式作为后续设置项，不得因切换改变 fail-closed 语义。
11. **坐标唯一基准（阶段 2.5 实测修正）**：AT-SPI extents = **逻辑点**；portal `Notify*Absolute` 注入 = **逻辑空间**（实测传 >逻辑宽 的值报 `Invalid position`）；portal 抓帧 = **物理像素** = 逻辑 × DPR。因此：**元素 extents(逻辑) 直接注入、无需缩放**；只有用**帧像素**做坐标时要先 ÷DPR 转回逻辑。

## 9. 验收场景（设计目标，其中 PoC 部分已实测）

1. Linux 桌面设置页不再显示「暂不支持」，而是展示 `screen_recording`（抓屏）/ `accessibility`（输入注入）两行 + 「授权电脑控制」按钮。
2. 点「授权电脑控制」→ 首次弹一次 portal 对话框（或已配 mega-auth 则免弹）；允许后按钮变「已授权」，restore_token 落盘。
3. 重启 ZCode / 重新进入设置页 → 用 restore_token 或 mega-auth 恢复，**不再弹框**（符合「一次性授权」）。
4. 授权后 CUA 工具可：截图（整屏/单窗口）、读 UI 树、坐标点击、键盘输入、枚举窗口。（✅ PoC 已证：抓屏 PipeWire fd + 键盘注入 NotifyKeyboardKeysym；✅ 阶段2已证：AT-SPI 读完整 UI 树 741 元素 + 逻辑→物理坐标映射）
5. 撤销授权（PermissionStore 无条目 / IsEnabled 关）→ `getStatus` 如实返回未授权，工具不可用（fail-closed），提示重新授权。
6. 应用 permission 层：首次调用工具仍弹 `PermissionDialog`（allow_once / allow_project / deny），选 allow_project 后该项目内免再问（SQLite 持久）。
7. 应用层项目持久授权不能被子类/第三方 MCP 冒用（`official_cua` 能力组校验）。
8. 中英双语齐全，无缺 key。

## 10. 分阶段落地（阶段 1 PoC 部分已完成）

- **阶段 0（本文档）**：设计定稿。已确认——(a) `CuaPermissionKind` 复用 `accessibility` / `screen_recording` 语义映射；(b) 受信身份按形态分治：桌面用 `zcode.desktop`、systemd 用 `Registry.Register` 稳定 id=`com.zcode.Agent`；(c) AT-SPI `IsEnabled` 默认常开、预留按需切换项。
- **阶段 1（能力 PoC）— 已实测通过（2026-10-25，本机 AOSC/KDE6）**：
  - ✅ 单 RemoteDesktop session：`CreateSession → SelectDevices → ScreenCast.SelectSources → Start` 全 response=0。
  - ✅ 抓屏：`OpenPipeWireRemote` 返回有效 PipeWire fd（流 node HDMI-A-1，物理 3072×1728 / 逻辑 1536×864 @2x）。
  - ✅ 输入注入：`NotifyKeyboardKeysym` 成功。
  - ✅ 免弹框：写入 `kde-authorized` mega-auth 后，连续两次运行 **0 秒完成、完全无弹框**。
  - ✅ restore_token：`persist_mode=2` 时 Start 返回 restore_token（下次传 SelectDevices）。
  - ⚠️ 已澄清（见 §5.2）：从 Pi bridge / systemd 启动的进程**可以通过 `Registry.Register` 让 mega-auth 命中**（实测 0.1s 免弹框）；此前不命中是 Register 未落地或缺 `.desktop` 所致。
- **阶段 2（AT-SPI 读树）— 已实测完成（2026-10-25，本机 KDE6）**：
  - ✅ 读树途径：`at-spi2-core 2.58.2` + Python `gi.repository.Atspi`（`Atspi.init()` → `get_desktop(0)` 遍历）可用；a11y bus 在 `/run/user/1000/at-spi/bus_0`（`org.a11y.Bus.GetAddress`）。pyatspi2 未装，但 GIR Atspi 够用。
  - ✅ 投影契约：`AXElement = { index, kind(title=role_name), title(get_name), value(text/value iface), actions(action_iface names[]) }`，`kind`=AT-SPI `role_name`。
  - ✅ 字段完整度实测：dolphin(741) `kind` 741/741、`actions` 522/741、`extents` 595/741、`title` 570/741；VirtualBox(877) 同样可映射。
  - ⚠️ **坐标闭环（阶段 2.5 修正）**：阶段 2 曾记「×2 / DPR=2」——**错误**。阶段 2.5 实测本机 DPR=**1.25**，桌面对话逻辑 **3072×1728**、抓帧物理 **3840×2160**（=逻辑×1.25）；且 portal 注入坐标是**逻辑空间**（传 3600 报 `Invalid position`）。故「元素 extents(逻辑) → 注入」**直接可用、不需要缩放**。阶段 2 的 ×2 结论作废。
  - ✅ `IsEnabled` 开/关对已运行 Qt/GTK 应用的树**无影响**（见 §7 末），部署应设 `IsEnabled=true` + `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1`。
  - ⚠️ 局限：Qt 大量 filler 无语义（可保留作容器，或投影时对无 title/无 action 的容器压缩）；`getAXState()` 的文本树格式与 macOS `kind/title/value/actions` 渲染需在 producer 里自实现（ZCode 契约的 state 文本是 producer 产出）。
- **阶段 2.5（Linux producer 原型）— 已跑通（2026-10-25，本机 KDE6）**：见 §12。
- **阶段 3（接线）**：`resolveComputerUseAvailability` 增 `local-linux(supported:true)`；`getStatus` 去 Unix 短路并接 Linux producer；
  `cuaPlatform.ts` 增 capability 门；协议 `platform` 从 `z.literal("darwin")` 放宽为 `"darwin" | "linux"`（保持向后兼容）。
- **阶段 4（UI）**：设置页授权按钮 + 双权限行 + 授权返回恢复链（§6）。
- **阶段 5（降级）**：uinput fallback + 抓屏失败兜底。

## 11. 开放问题

已拍板（阶段 0 结论）：

- ✅ `CuaPermissionKind` 复用 `accessibility` / `screen_recording` 语义映射（见 §3）。
- ✅ 受信身份按形态分治：桌面 `zcode.desktop`、systemd `Registry.Register` 稳定 id（见 §5）。
- ✅ AT-SPI `IsEnabled` 默认常开，预留按需切换项（见 §7 末）。
- ✅ stable-id 取值：`com.zcode.Agent`。

阶段 1 新发现、待后续处理：

1. ✅ **mega-auth 与 Registry 的关系（已实测澄清）**：`Registry.Register` 的 id **就是** portal 用于 RemoteDesktop 会话的 app_id，**且后端 mega-auth 精确按它匹配**（dbus-monitor 实证 + 多组隔离对照实验）。systemd 部署可做到一次 mega-auth → 永久 0 秒免弹框。实现前提：Register 的 stable_id == mega-auth 写入的 app_id，且同名 `<stable_id>.desktop` 存在。
2. **⚠️ 安全决策点（产品级，未定）**：自动写入 mega-auth（`kde-authorized`）= 安装后即可**完全控制桌面而无需任何确认**，实质是预设全权信任。两种选择：
   - (a) **安装时自动写入** —— headless/无人值守最方便，但默认全权信任、安全面最大；不推荐作默认。
   - (b) **用户主动授权**（推荐，与 §6 的「授权电脑控制」按钮一致）：用户在设置页点按钮 → 首次弹一次 portal 框并勾选「下次不再询问」→ 由**用户确认**后写入 mega-auth 或保存 restore_token；之后永久免弹框。符合用户明确要求的「主动请求授权」。
3. 单窗口 vs 整屏抓取的默认源类型；**多屏与 HiDPI 坐标映射已实测（阶段 2.5）：注入=逻辑空间、元素extents=逻辑直接可用、帧像素=物理需÷DPR；多屏叠加当前仅单屏验证，多屏输出偏移待补**。
4. Linux 下 portal 不可用（非 KDE / 无 portal 的桌面）时是否声明"仅 uinput 降级模式"，以及降级模式的安全边界。
5. `restore_token` 在屏幕几何变化后失效重问（与 RustDesk “除非屏幕改变”一致）；需在 UX 上说明。
6. **隔离验证方法（存档备查）**：验证 app_id/mega-auth 全部在隔离环境完成——独立 app_id `com.zcode.AgentCuaTest` / `com.zcode.cuaX/Y` / `com.zcode.NotAuthed` + 独立 `systemd-run --scope`/`--unit` 模拟 cgroup + 临时 `~/.local/share/applications/*.desktop` + 临时打开 portal `G_MESSAGES_DEBUG=all` 观察 `Adding XdpAppInfo ... app '<id>'`。**全程零弹框观测**（只做 `CreateSession` 不 `Start` 即可读 app_id）；测完后已删除全部 mega-auth 条目、desktop、debug drop-in 并重启 portal。生产 `com.zcode.Agent` 及 AT-SPI 状态未被触碰。

阶段 2 新发现、待后续处理：7. **producer 契约落点（已核清源码）**：Linux 需要的只是一个 **producer**——按 broker 私有 socket 协议（行分隔 JSON `{id,token,method,input}`）收发，返回 MCP `CallToolResult`（`content` 文本树 + `structuredContent{state_id, elements[]}` + `_meta` app-associations）。三段 broker/bridge/SDK **平台无关可原样复用**；只需换掉 producer 内部实现（mac=AXUIElement / win=UIA / **linux=AT-SPI + portal**）。不实现 `computer-use-client.mjs`（它是通用 SDK）。8. **getAXState() 文本树格式需 producer 自实现**：ZCode 契约的树文本（缩进、`kind title value actions` 渲染、diff、`showing A-B of N items`）由 producer 产出，非 AT-SPI 原生；macOS 那份在闭源 Helper 里，Linux 需照契约自写渲染器。`elements()` 表格则直接来自 `structuredContent.elements`（即 AXElement[]）。9. **AT-SPI 到 AXElement 的语义差**：`kind` 取 AT-SPI `role_name`（小写带空格，如 `push button`/`menu item`）会与 macOS 的 `AXButton`/`AXMenuItem` 不同；若模型/skill 依赖 `kind` 字面，需做一层归一映射（待定是否必须）。10. **filler/容器噪声**：Qt 树中 `filler`/`separator` 占多数（dolphin 741 里 filler 42、separator 39；menu item 445 多为 popup 子项）。producer 可选择在 `elements()` 全量保留（模型可过滤）而 `getAXState()` 只渲染有语义节点，以减少上下文。11. **静态 app_id 与 helper 区**：AT-SPI producer 是一个常驻的 Linux 原生进程（Node/Go/Python 均可），以 `Registry.Register("com.zcode.Agent")` 声明的身份运行（需同名 `.desktop`）。它同时是 portal RemoteDesktop 与 AT-SPI 的发起方，地位等同 macOS 的 Helper。

## 12. 阶段 2.5：Linux producer 原型（已跑通）

**产物**：`/tmp/cua-linux-producer/producer.py`（原型，未入库）。Python 栈：`gi.repository.Atspi`（读树）+ `dbus`/`GLib`（portal）+ `Gst`（PipeWire 取帧）+ `PIL`（PNG）。

**架构（对应 §11.7 的 producer 契约）**：

```
broker(socket) → producer.py（GLib/selectors 单线程）→ dispatch(method)
  ├─ list_apps / list_windows / get_app_state   → AT-SPI 读树 → AXElement[]
  ├─ get_app_state(+include_screenshot)          → portal 抓帧 → base64 PNG（image+image_ref 在 text 前）
  ├─ left_click / type / key / scroll            → portal NotifyPointer*/NotifyKeyboard*
  └─ request_access                              → portal ensure()（首次可能弹框）
```

协议形状：请求 `{id?,method,params?}`、响应 `{id,ok,result|error}`（与 `broker.d.ts` 的 BrokerRequest/BrokerResponse 一致）。

**实测结果（本机 KDE6 / x86_64 / DPR 1.25）**：

| 项                                     | 结果                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| `list_apps`                            | ✅ 返回 22 个 app（含 `_meta` items 关联）                                                |
| `get_app_state(dolphin)`               | ✅ 741 elements、522 可交互、`state_id` 生成、文本树渲染                                  |
| `get_app_state(+include_screenshot)`   | ✅ 有效 PNG 6190170 bytes、3840×2160、取帧 ~0.9–1.7s；`content` 顺序 image→image_ref→tree |
| `left_click`（帧物理坐标 (1920,1250)） | ✅ producer ÷1.25 → 逻辑 (1536,1000)；KWin `cursorPos` 精确 (1536,1000)                   |
| `key`/`type`（如 Shift_L）             | ✅ `NotifyKeyboardKeysym` 注入成功                                                        |
| `request_access`                       | ✅ portal ensure() 建立 session（register+select+start+openpipewire）                     |
| 未知方法                               | ✅ fail-closed 返回 `isError:true`                                                        |

**授权（免弹框）**：`host.portal.Registry.Register(app_id)` + 写入 KDE `kde-authorized`/`remote-desktop`/`app_id=["yes"]` 后，`Start` code=0 **免弹框**（隔离用什么 `com.zcode.CuaProbe` 验证）。权限集实际存储在 KDE 后端 `~/.local/share/kde-backend-permissions*`（PermissionStore D-Bus 对象 `/org/freedesktop/impl/portal/PermissionStore` 回读为空但文件有记录，说明 KDE 后端持久化在文件而非该对象）。

**关键坑（已入代码）**：

1. **单线程必须**：portal 走 GLib 主循环 + D-Bus 信号；与 socket 多线程混用会卡死。原型用 `selectors` 单线程事件循环驱动。
2. **`Registry.Register` 与 mega-auth 是两条腿**：Register 只改 portal 会话 app_id；免弹框靠 mega-auth 按该 app_id 命中。两者 id 必须一致，且 require `<app_id>.desktop` 存在。
3. **响应可能很大**（截图 base64 数 MB）：读完请求后要**恢复阻塞**再 sendall，否则 `EAGAIN`。

**未做/后续**：`type` 仅 ASCII keysym（非 ASCII 需 keymap）；`left_click_drag`/`set_value`/`select_text`/`perform_action`/`paste` 未实现；多屏坐标偏移未处理；`frame-contract` 的 image_ref 权威只是文本占位，未做官方帧完整性签名。

**前置结论（阶段 2.5 时的假设，阶段 6 已纠正）**：当时以为 `@zcode/zcode-cua` 是 placeholder 包、Linux 落地要「用真实现重新打包它」。**阶段 6 实测证明这个假设不对**——真正运行的是闭源 agent 自带的 `node-repl-host`（它有真实 BrokerClient），`@zcode/zcode-cua` 的桩只影响开源构建。见 §13。

## 13. 阶段 6：实际接入路径与落地进展（2026-10-25，已纠正阶段 2.5 假设）

### 13.1 关键发现：整条 CUA 链只差「一个平台判断」

实测确认（非推断）：

- **实际运行的是闭源 agent 自带的 `node-repl-host`**（`~/.zcode/server/agents/glm/packages/node-repl-host/dist/mcp/server.js`，5.07MB，`"not available in this build"` 出现 0 次）——它有**完整真实实现**。
- 它的 `createComputerUseRuntime` 是一个 **`BrokerClient`**：连 `ZCODE_CUA_PERMISSION_BROKER_SOCKET`，把 `list_apps`/`get_app_state`/`left_click`… 转发给后端 **permission broker Helper**。真正执行引擎在 Helper（mac 原生 app / win 安装包 runtime），Linux 分支 `ensureStandaloneHelperLaunched` 直接 return。
- **唯一堵点**：`packages/services/src/node.ts` 的 `resolveSpawnEnv` 只在 `darwin || win32` 时给 agent 注入 `ZCODE_CUA_PERMISSION_BROKER_SOCKET`。Linux 不注入 ⇒ BrokerClient 无 socket ⇒ CUA 不挂。

因此 Linux 只缺两样：① 一个 Linux 版 broker Helper（监听 socket、执行工具）；② 把 `node.ts` 的平台判断加上 linux + 起停这个 Helper。**闭源 agent、node-repl-host、broker/bridge、UI 都不用动。**

### 13.2 broker 线协议（从闭源 bundle 挖出，PermissionBrokerClient 侧，IPC_VERSION=3）

NDJSON over unix socket：

1. 首帧 `{"id":0,"method":"authenticate","params":{"clientApiVersion":3}}` → `{"id":0,"ok":true}`
2. 业务 `{"id":N,"method":"<m>","params":{...}}` → `{"id":N,"ok":true,"result":...}` 或 `{"id":N,"ok":false,"error":{"message","code","details"}}`
3. 必须应答 `broker_info`（Helper 启动看门狗 claim 探针）
4. peer 校验：socket 文件 uid==euid 且非 world-writable（同用户创建即通过）
5. 真实 method：`list_applications`（裸数组）、`capture_app`（`get_app_state` 底层）、`list_windows`、`screenshot`、`application_info`、`element_at_point`，及动作方法

### 13.3 已完成（阶段 6 步 1-2）

- ✅ **Rust Helper**：`packages/zcode-cua/linux-helper/`（`cargo build --release`，8MB 单二进制，零运行时依赖）。已实现 `authenticate`/`broker_info`/`ping`/`list_applications`/`capture_app`（AT-SPI 读树）。实测：7 个真实 app；`capture_app(dolphin)` 701 元素、`plasmashell` 911 元素、DPR=1.25 逻辑坐标、中文正确。
- ✅ **服务端接线**：`packages/services/src/cua-permission-broker/linuxCuaHelper.ts`（惰性单例 spawn + ping 探活 + 退出清理 + 稳定 socket `/tmp/zcode-cua-linux-helper-<uid>.sock`），`node.ts` 的 `resolveSpawnEnv` 在 `linux && cuaPluginEnabled` 时注入 helper socket，dispose 时停 helper。
- ✅ 类型检查 `tsc -p packages/services --noEmit` 通过；`pnpm --filter @zcode/server build` 产物 5.4MB bundle、含新逻辑、无裸 import 污染。
- ✅ 用真实 Node `net` 客户端精确对拍协议（auth → broker_info → list_applications 裸数组 7 项 → capture_app 701 elements 520ms）。

### 13.4 待完成

- ~~补 `list_windows` / `application_info` / `element_at_point`；动作方法（`left_click`/`type`/`key`/`set_value`/`perform_action`/`scroll`/`paste`）~~ → **见 13.5（元素级动作已完成；坐标/全局输入注入待阶段 4）**
- 抓屏（ScreenCast→PipeWire→PNG）与坐标/全局输入注入（RemoteDesktop，需 portal 授权）。
- `getStatus`/`computerUseAvailability`/`cuaPlatform`/协议 `platform` literal 的 Linux 分支与 UI 授权按钮。

## 14. 阶段 6 步 3：元素级 a11y 动作（2026-10-25，已完成）

### 14.1 关键架构发现：动作分两类，只有一类需要 portal

从闭源 `node-repl-host/dist/mcp/server.js` 反查出每个工具的底层 broker method：

| 工具                                           | 底层 method                 | 需要 portal？                 |
| ---------------------------------------------- | --------------------------- | ----------------------------- |
| `left_click`（元素目标）/ `perform_action`     | `element_perform_action`    | ❌ 纯 AT-SPI Action.do_action |
| `set_value`（元素目标）                        | `element_set_value`         | ❌ EditableText / Value 接口  |
| `select_text`                                  | `element_select_text`       | ❌ Text.set_selection         |
| `left_click`（坐标）/ `scroll`（坐标）/ `drag` | `click` / `scroll` / `drag` | ✅ 需 RemoteDesktop           |
| `type`（app 级/全局）/ `key` / `paste`         | `type` / `key` / `paste`    | ✅ 需 RemoteDesktop           |

**结论**：模型「观察 → 按元素 index 操作」的主路径（click/perform/set_value/select_text）**零授权即可工作**——它们都是 AT-SPI 语义动作。只有「坐标点击 / 全局键盘 / 滚动 / 拖拽 / 截图」需要 portal。

### 14.2 native token 约定

`capture_app` 为每个 element 填 `native = "<bus_name>|<object_path>"`（AT-SPI 对象在 a11y bus 上的唯一定位）。`element_*` 动作方法据此反查对象并调用对应接口。

### 14.3 已实现并实测（生产 socket）

- ✅ `list_windows`（窗口 index/title/bounds）、`application_info`（app 身份）
- ✅ `element_perform_action`（`AX` 前缀归一：SDK 传 `AXPress`，AT-SPI 实际 `Press`，已做去前缀比对）
- ✅ `element_set_value`（优先 `EditableText.set_text_contents`，退化 `Value.set_current_value`；不可设置时 fail-closed `not_settable` + `action_sent=false`）
- ✅ `element_select_text`（`Text.set_selection`）
- ✅ 坐标/全局输入注入一律 fail-closed `action_unavailable`（待阶段 4）
- ✅ 并发修复：每连接独立线程 + 独立 `AccessibilityConnection`（原单线程串行 accept 会被一条长连接阻塞，实际有多个 node-repl-host 连接）。

### 14.4 已知限制（诚实记录）

- **`element_at_point` 在本机 Wayland+Qt 下 hit-test 不可靠**：`Component.GetAccessibleAtPoint` 对非全屏窗口返回固定对象（`:1.5|/accessible/11`），与真实落点不符。已按窗口面积升序缓解（避免全屏窗口吃掉所有点），但仍不能可靠定位。→ 主路径是元素 index 动作，坐标 hit-test 仅 best-effort。
- `element.value` 投影对多数 Qt 文本元素返回 null（Value 接口仅数值控件，Text 接口未遍历取串）；`editable` 靠 role 启发式。
- `kind` 用 AT-SPI `role_name`（如 `push button`），与 macOS `AXButton` 字面不同；动作名已做 `AX` 前缀归一，但 role 字面若模型依赖需另做映射。

### 14.5 验证

- `cargo build --release` 通过、无警告；安装到 `/usr/local/bin/cua-linux-helper`（旧版备份 `.bak-stage1`）。
- 重启 `zcode-web-local` 后 helper ready；生产 socket 实测：8 app、`capture_app(dolphin)` 735 元素、`element_perform_action(SetFocus/AXPress)`、`element_select_text`、`list_windows`、`application_info` 全部 `ok:true`；`click`（坐标）正确 fail-closed `action_unavailable`。

## 15. 阶段 5：UI 门控与 getStatus Linux 分支（2026-10-25，已完成）

### 15.1 宿主平台贯通（关键：浏览器 UA 不等于宿主）

自部署 WebUI 跑在浏览器里，`isDesktop` 恒 undefined，浏览器 UA 也无法反映宿主进程平台。
而 Linux CUA 后端（Rust Helper）真实跑在**宿主**上。故新增一条宿主平台链路：

```
server 进程 process.platform
  → GET /api/server-info 增加 hostPlatform 字段（shared serverRemoteInfoBaseShape，optional）
  → web main.tsx resolveWebBootstrap 读取 → WebBootstrapResult.hostPlatform
  → <Root hostPlatform=...> → RootInner → settingsLayerProps.hostPlatform → <SettingsPage>
  → createSettingsPageConfig({ isLinuxDesktop: hostPlatform==="linux" })
  → <ComputerUseSection isLinuxDesktop>
```

`hostPlatform` 为 optional：旧 server 不返回时一切保持原样（不误开 CUA）。

### 15.2 判定逻辑（纯函数，已单测）

`resolveComputerUseAvailability` 新增 `isLinuxDesktop` 入参：

- `isLinuxDesktop: true` → `{kind:"local-linux", supported:true}`（承认受支持）
- 远端优先级最高：远端 workspace 即使 `isLinuxDesktop` 也判 remote/unsupported
- 仅 `isDesktop`（无平台细分，Electron Linux 桌面且未细分）→ 仍 `local-linux/unsupported`（保持既有语义，避免回归）

`ComputerUseSection`：`supportsLocalLinuxWorkspace = isLinuxDesktop && isLocalWorkspace`，与 Windows 同构——只展示插件总开关，无 TCC/Helper 权限行（portal 授权由独立「请求授权」按钮负责，见阶段 4/UI 待办）。

### 15.3 服务端 getStatus Linux 分支

`packages/services/src/cua-permission-broker/linuxCuaPermissionStatus.ts`：连 Helper socket 握手
`authenticate` + 调 `permission_status`，取回 `{accessibility, screen_recording, grant_owner, needs_grant}`。

`node.ts` 的 `cuaPermissionService.getStatus` 在 `process.platform==="linux"` 分支：

- 插件未启用 → `available:false`（与 mac/win 一致）
- `ensureLinuxCuaHelper()` 起 Helper，再 `probeLinuxCuaPermissionStatus()`
- 返回 `platform:"linux"`、`accessibility`（AT-SPI，能读树即 granted）、`screenRecording`（portal ScreenCast，阶段 4 前如实 denied）
- Helper 起不来 / 探测失败 → fail-closed

Helper 新增 `permission_status` 应答：`accessibility=granted`（AT-SPI 可用）、`screen_recording=denied` + `needs_grant=true`（portal 授权待阶段 4）。

### 15.4 验证

- `pnpm typecheck` 全通过（tsc -b 所有包 + zcode-cua）。
- `pnpm lint` 0 error（105 warning 全为既有文件）。
- `computerUseAvailability.test.ts` 9 passed（Linux 支持、远端优先、isDesktop-only 保持 unsupported、isComputerUseRemoteOrLinux 边界）。
- `pnpm --filter @zcode/server build` → entry-http.js 5.31MB bundle、含 hostPlatform/linuxCuaPermissionStatus、无裸 import。
- `ZCODE_ENV=production pnpm --filter @zcode/web build` 成功。
- 重启后：`/api/server-info` 返回 `hostPlatform:"linux"`；helper ready；生产 socket `permission_status` 返回 `accessibility:granted, screen_recording:denied, needs_grant:true`。

### 15.5 剩余（阶段 4：portal 抓屏 + 输入注入 + 主动授权按钮）

- Helper 侧用 `ashpd` 接 `ScreenCast`（PipeWire 抓帧）与 `RemoteDesktop`（Notify\* 坐标/键盘注入、ConnectToEIS）。
- 补 `click`/`scroll`/`drag`/`type`/`key`/`paste` 的 portal 实现（当前 fail-closed `action_unavailable`）。
- `permission_status` 改从 portal `PermissionStore`/会话状态读真值；`request_access` 走 portal 授权（一次弹窗 + restore_token 持久化）。
- UI：设置页新增「请求授权」按钮（用户明确要求：主动触发 portal 一次弹窗），并显示 screen_recording 授权状态。

## 16. 阶段 4：portal 输入注入后端（2026-10-25，代码完成，注入待人工授权验证）

### 16.1 实现

新增 `src/portal.rs`（`ashpd 0.13`，features `tokio,remote_desktop,screencast`，与 atspi 的 zbus 5 同版本）：

- **专用线程 + 多线程 runtime 持有 portal 会话**：portal 会话绑定创建它的 tokio reactor，不能跨 runtime await。故起独立线程（`mpsc` 命令串行驱动），与「每连接 current-thread runtime 读树」完全隔离——portal 不可用不影响 a11y。
- 会话建立：`RemoteDesktop::new` → `create_session` → `select_devices(Keyboard|Pointer, persist=ExplicitlyRevoked)` → `start`，`restore_token` 落 `/tmp/zcode-cua-portal-<uid>.token`（一次授权后免弹）。
- 注入：`click`=NotifyPointerMotionAbsolute + NotifyPointerButton(evdev 0x110/111/112)；`scroll`=NotifyPointerAxis；`key`=组合键解析为 keysym 序列；`type`/`paste`=文本转 keysym（仅 ASCII，非 ASCII 需输入法，暂 fail-closed）。
- `request_access`=建立会话（触发一次 portal 弹窗）；`reset_access`=清会话与 token；`permission_status` 的 `screen_recording`/注入授权=是否有活会话。

### 16.2 已验证

- 未授权时：`permission_status` 返回 `screen_recording:denied, needs_grant:true`；`click`/`key`/`type` 一律 fail-closed `action_unavailable`（message 含 `needs_grant`），不误发事件。
- 已授权注入与抓屏的端到端验证**尚未做**——它需要一次人工确认的 portal 授权弹窗，未在自动会话中触发（避免弹窗打扰）。这是本阶段唯一未验证项，需用户点「请求授权」或在交互会话里跑一次。

### 16.3 抓屏（ScreenCast）状态

`ashpd` screencast feature 已引入，但 PipeWire 帧获取（`open_pipe_wire_remote` → 消费 PipeWire node → PNG）尚未接入；`screenshot`/`capture_app+screenshot` 的 `image` 仍为空。后续在 portal.rs 里补 ScreenCast 会话 + PipeWire 读取。

### 16.4 UI 授权按钮（按用户要求，主动触发）

用户明确要求：Wayland 授权需一次弹窗，应在 ZCode 启用该功能时提供「主动请求授权」按钮。设计：设置页 Linux CUA 区加一个按钮，调 helper `request_access`（经 getStatus 侧或新 RPC），显示授权态。此项 UI 未实现，留作下一步。

## 17. 阶段 4 续：UI 主动授权按钮 + requestAccess RPC（2026-10-25）

### 17.1 用户要求

「Wayland 的授权需要一次弹窗，我们应该在 ZCode 中启用这个功能的时候，提供一个主动请求授权的按钮。」

### 17.2 实现

- **协议**：`ICuaPermissionService` 增可选方法 `requestAccess?(workspacePath?, workspaceIdentity?)`。
  RPC 通道是动态转发的（`ProxyChannel.fromService` / `toService`），无需额外注册。
- **服务端**（`node.ts` 的 `cuaPermissionService.requestAccess`）：仅 linux；过插件门控 →
  `ensureLinuxCuaHelper()` → 调 helper 的 `request_access`（超时 120s，等用户在弹窗里操作）。
- **helper**：`request_access` → portal `RemoteDesktop` 会话建立（弹一次系统授权窗）→
  成功后落 `restore_token`；`reset_access` 清会话与 token。
- **UI**（`ComputerUseSection`）：Linux 分区新增一行「屏幕抓取与输入注入授权」，
  显示 `screen_recording` 状态徽章 + 「请求授权」按钮（授权中显示「等待授权…」）。
  accessibility（AT-SPI）不需授权，故不展示。
- **i18n**：zh-CN / en-US 各 6 个 key（label/description/button/requesting/两个 toast）。

### 17.3 诊断改进

helper 的 stderr 原先经 `logger.debug` 转发，而 debug 级在生产环境不落盘，导致 portal
会话步骤日志全丢。改为 `stdio: ["ignore","ignore","inherit"]`——helper 的 stderr 直接进
systemd journal。

### 17.4 实测结论（关键）

portal 调用链**已验证通到系统授权窗**：helper 日志显示

```
[portal] build_session: RemoteDesktop::new
[portal] build_session: create_session
[portal] build_session: select_devices (restore_token=false)
[portal] build_session: start (会弹系统授权窗，等待用户确认)
```

`start` 之后停住等待用户确认；portal-kde 日志在同秒记录到请求（`AtSpiAdaptor::applicationInterface`）。
即：**链路正确，缺的是一次人工确认**。`AvailableDeviceTypes=7`（键盘+指针+触摸全支持）。

⚠️ 由此暴露一个**尚未解决的身份问题**：Rust helper 进程没有注册 `app_id`
（阶段 1 的 Python 原型用过 `Registry.Register("com.zcode.CuaProbe")` + `.desktop` +
KDE `kde-authorized` 才拿到免弹框授权）。当前正式 helper 走的是「每次弹窗」路径，
且身份为空时 KDE 对话框的主体显示可能不明确。这属于阶段 4.5（受信身份）待办。

**端到端注入验证（授权后 click/key/type 真的生效）尚未完成**——需用户在弹窗上点一次确认。

## 18. 阶段 4.5：受信身份 + 抓屏 + KWin 窗口激活（2026-10-25，已完成并端到端验证）

### 18.1 app_id 受信身份（授权持久化的前提）

- `portal.rs` 注册 `APP_ID = "com.zcode.cua-linux-helper"`：`ashpd::register_host_app` + 幂等写入
  `~/.local/share/applications/com.zcode.cua-linux-helper.desktop`（portal 要求非沙箱程序显式注册，
  否则授权对话框无法显示应用身份）。
- 重复注册报 "Connection already associated with an application ID"——按已注册容错。
- 实测：KDE portal 对话框显示「ZCode Computer Use Helper」；**授权一次后凭 app_id 记住**，
  helper 重启 / 会话重建不再弹窗（restore_token KDE 不返回，靠 PermissionStore 的 app 级记忆）。

### 18.2 ScreenCast 接线（与 RemoteDesktop 同一会话）

三个 KDE 特有事实（全部实测）：

1. **ashpd 的 Screencast 必须与 RemoteDesktop 共享同一 D-Bus 连接**
   （`Screencast::with_connection(desktop.connection().clone())`）——独立连接 select_sources 后
   start 不返回 streams。
2. **absolute 指针注入的 stream 参数用 `pipe_wire_node_id`**（KDE 实现里 portal stream id 为 None）。
3. **抓帧必须 `pipewiresrc fd=N path=<node_id>`**——只传 fd 报 `stream error: target not found`。

`start` 返回后 `open_pipe_wire_remote` 拿 fd 存入会话；`screenshot` 方法经
`gst-launch-1.0 pipewiresrc fd=N path=<id> ! videoconvert ! pngenc ! filesink` 子进程抓帧
（零编译期依赖，不链 libpipewire；尝试过 pipewire crate，需要 libspa-sys pkg-config 头文件，
放弃），base64 返回 MCP image content。实测 8.1MB PNG / 3840×2160（物理）——portal stream 的
3072×1728 是逻辑坐标。

官方来源核对（2026-10-25 补，修正此前仅凭实测的表述）：

- **stream 参数 = PipeWire node id**：官方 XML `@stream: The PipeWire stream node the
coordinate is relative to`；KDE remotedesktop.cpp:369 按 nodeId 匹配 ScreencastingStream，
  screencasting.cpp 确证 Start 响应 streams 元组第一元素就是 m_nodeid。ashpd 报 `id: None`
  只因该字段接口 v6 起废弃（官方推荐 pipewire-serial），但 KDE 实现仍按 node id 匹配——
  对 KDE 用 node id 是正确值。
- **pipewiresrc 的目标属性**：gst 官方属性文档里 `path` 已标 deprecated（推荐
  target-object "source name/serial"）。实测 target-object 传 node id 在本机 PipeWire 0.3
  报 target not found（它只接受 name/serial）；path 语义正是 node id 且可靠。故用 path，
  迁移路径：PipeWire 1.x 后改 serial 作 target-object。
- **Screencast 须与 RemoteDesktop 同 session**：官方 XML "Persistent remote desktop screen
  cast sessions can only be handled via the RemoteDesktop interface"——独立连接不返回
  streams 是该设计的直接体现（ashpd 层共享 D-Bus 连接即可）。

### 18.3 Wayland 坐标语义（重大修正，解释此前所有"注入 ok 但无效"）

- **指针注入 = stream 的逻辑坐标空间 + stream 几何偏移**（官方语义，已对照源码）：
  官方规范 org.freedesktop.portal.RemoteDesktop.xml 写明 "(x, y) represents the new pointer
  position in the streams logical coordinate space (see the logical_size stream property)"；
  KDE 实现 waylandintegration.cpp:297 做 `pos + stream->geometry().x/y` 平移。
  本实现只选单个整屏 Monitor stream（position=(0,0)），故等价于全屏逻辑坐标——
  多显示器 / 窗口级 stream 场景需要按 position 平移（尚未支持）。
  此前 click 无效纯粹是**坐标错**：AT-SPI 报的 `CoordType::Screen` 在 KDE Wayland 下是
  **窗口内局部坐标**（kdialog 实际在 (1464,814)，AT-SPI 报 (0,0,200,103)——原点=窗口内容区）。
- **键盘注入 = seat 焦点窗口**（grab_focus 后 type 立即生效的实验佐证）。
- 结论：元素 bounds 投影（`capture_app` 的 bounds）在 KDE Wayland 下是窗口局部坐标，
  不可直接当屏幕坐标用；屏幕绝对坐标只有 KWin（frameGeometry）与 portal 截图可信。

### 18.4 KWin 窗口激活（click 前置）

`kwin.rs`：click(point) 前经 KWin `/Scripting` D-Bus 加载一次性 JS：
按 `workspace.stackingOrder`（z 序，顶层在前）找覆盖该点的最顶层 normalWindow 并
`workspace.activeWindow = target`。语义=**视觉一致**（坐标处看到什么窗口就激活/操作什么窗口；
多窗口遮挡时点击作用于视觉最上层）。激活后焦点落在目标窗口，紧接的 type/key 送达它——
覆盖 agent 典型 click→type 序列。非 KWin 合成器（GNOME 等）无等价接口，静默跳过（尽力而为）。

调试记录：gdbus loadScript 返回 `(15,)`，id 解析曾因 `split_whitespace` 拿到 `15,)` 而
parse 失败静默跳过 start——改为提取首个连续数字串。另注意脚本文件名含 pid 且执行后
unloadScript + 删除，避免同名脚本只加载一次。

### 18.5 permission_status 真值化

`screen_recording` 改为「portal 会话存在」的真实读数（授权后 granted / needs_grant:false）；
`request_access` 自动建会话（已授权时不弹窗）。`ensure(state)`：注入/抓帧命令发现无会话时
自动重建（授权记忆使其零打扰）。

### 18.6 端到端验证矩阵（全部实测通过）

| 能力                       | 结果                                                                        |
| -------------------------- | --------------------------------------------------------------------------- |
| list_applications          | 10 apps                                                                     |
| capture_app(kdialog)       | 7 元素                                                                      |
| element_set_value → 读回   | ✅ 'FINAL-1'（a11y 写路径闭环）                                             |
| screenshot                 | ✅ 8.1MB PNG（3840×2160）                                                   |
| permission_status          | ✅ granted / needs_grant:false                                              |
| KWin 激活                  | ✅ ZCODE-ACTIVATED（stackingOrder 顶层）                                    |
| click+type（视觉一致目标） | ⚠️ 已被 §19 推翻：motion/keyboard 分段有效，但 button 在 KDE 6.7.5 实际无效 |

### 18.7 已知限制（开放问题）⚠️ 已被第 20 节推翻——下述坐标相关结论错误，保留作调查历史

> **勘误**：本节「AT-SPI Screen 坐标在 KDE Wayland 不可信（窗口局部坐标）」的说法不成立。
> 实测是**应用实现差异**（有的报屏幕坐标、有的报局部坐标），已由 `capture_app` 的
> KWin clientGeometry 逐窗口校准解决。`element_at_point` 也已按同一逻辑做双坐标尝试。
> 见第 20.3 节。

- `element_at_point`：AT-SPI Screen 坐标在 KDE Wayland 不可信（窗口局部坐标）。正确实现需要
  「KWin 真实几何 ↔ AT-SPI 局部坐标」配准（KWin JS callDBus 回报 helper 的 D-Bus 服务，或
  journal 通道），工程量大，留待后续。当前返回 best-effort（可能错位）。
  官方核对新增线索：portal stream 元数据含 `position`（本机 (0,0)）与 `logical_size`
  （3072×1728）——窗口级 stream 时 position 即其在 workspace 的偏移，可作配准的官方数据源。
- type/key 不带坐标/元素目标，无法自动定位焦点窗口——依赖 agent 先 click（激活）再 type。
- 拖拽（drag）/element_scroll/hold_key 未实现（fail-closed）。

## 19. button/axis 注入缺陷调查与官方源码全景核对（2026-10-26）⚠️ 调查过程保留，结论已被第 20 节推翻

### 19.1 触发：全链路「应该工作」但 click 无可观察效果

阶段 4.5 验证时 click 返回 ok 但多次实验观察不到点击效果。按「官方文档与源码优先」
方法论做了全链路核对与运行时观测，结论出乎意料：**D-Bus 与 wl 层全部正常，
button 事件确实到达 KWin，但在 KDE 6.7.5 上不产生效果**。

### 19.2 官方源码核对全景（本轮拉取核对的所有一手来源）

| 层              | 来源                                                                       | 核对结果                                                                                                                                                                                                                               |
| --------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| portal 接口定义 | flatpak/xdg-desktop-portal `data/org.freedesktop.portal.RemoteDesktop.xml` | `NotifyPointerButton(button, state)`：button=Linux evdev code（BTN_LEFT=0x110=272），state=1 press/0 release；`NotifyPointerAxis(dx,dy)`=smooth 设备 motion 向量语义，无符号约定文档                                                   |
| portal 参考测试 | 同仓库 `tests/test_remotedesktop.py`                                       | 调用形状 `(session, {}, button, state)` 与 ashpd 一致                                                                                                                                                                                  |
| broker（中转）  | flatpak/xdg-desktop-portal `src/remote-desktop.c`                          | 所有 Notify\* 均 fire-and-forget 转发给 impl，**Ok 返回≠impl 处理**；button handler 无额外过滤                                                                                                                                         |
| impl（KDE）     | KDE/xdg-desktop-portal-kde **v6.7.5 tag**（与本机同版本）                  | `NotifyPointerButton→requestPointerButtonPress(quint32)→m_fakeInput->button(linuxButton,…)` 原样透传，无 Qt 枚举映射；与 master 一致                                                                                                   |
| KWin 协议后端   | KDE/kwin **v6.7.5 tag** `src/backends/fakeinput/fakeinputbackend.cpp`      | button 处理：authenticate 守卫 + pressedButtons 状态机（press 查重入/release 查不存在）+ `buttonToQtMouseButton`（`src/mousebuttons.cpp`：**BTN_LEFT→Qt::LeftButton 映射明确存在**）；与 master diff 仅 keysym 细节，button 路径零差异 |
| wl 协议         | wayland.xml（本机 /usr/share）+ KWin `org_kde_kwin_fake_input` v6          | axis 无方向符号文档；fake-input 协议声明「Regular clients must not use」，KWin 不对普通客户端广播（实测直连 bind 失败）——portal 是唯一合法通道                                                                                         |
| GNOME 对照      | GNOME/mutter RemoteDesktop 实现                                            | discrete 版官方源码写死 `steps>0 → CLUTTER_SCROLL_DOWN`（正=向下）；mutter 走 libinput 虚拟设备注入（与 KDE fake-input 完全不同路径）                                                                                                  |
| ashpd 0.13.13   | 本机 cargo registry 源码                                                   | `notify_pointer_button(session, button, state, options)` D-Bus 参数序与 XML 一致；KeyState Pressed=1/Released=0 与规范一致                                                                                                             |

### 19.3 运行时观测（决定性证据）

1. **dbus-monitor**：helper 的 click → broker → portal-kde 的 `NotifyPointerButton`
   调用**确实发出且到达**（同批 NotifyPointerMotionAbsolute/NotifyKeyboardKeysym 均到达）。
2. **WAYLAND_DEBUG=1 重启 portal-kde**（临时 override，事后已撤销）抓到 wl 层流量：
   ```
   -> org_kde_kwin_fake_input#50.authenticate("xdg-desktop-portal-kde", "Remote desktop session input")
   -> org_kde_kwin_fake_input#50.pointer_motion_absolute(1527.0, 890.0)
   -> org_kde_kwin_fake_input#50.button(272, 1)
   -> org_kde_kwin_fake_input#50.button(272, 0)
   -> org_kde_kwin_fake_input#50.keyboard_keysym(97, 1/0)
   ```
   **button(272) press/release 成对发出**，与 motion/keysym 同一连接、同一 FakeInput 对象。
3. **效果分化**（同连接！）：
   - `pointer_motion_absolute` ✅ 生效（KWin `workspace.cursorPos` 精确等于注入坐标）
   - `keyboard_keysym` ✅ 生效（AT-SPI SetFocus 聚焦后 type，输入框值读回一致，多次复现）
   - `button` ❌ 无效——**决定性实验**：点击 kdialog 标题栏关闭按钮（窗口装饰由 KWin
     直接处理，不经应用；button 生效则窗口必关）→ 窗口不关。首次点击（portal-kde
     重启后、全新 FakeInput device、pressedButtons 必为空）同样无效。
   - `axis`（continuous 与 discrete 均试）❌ 无可观察效果（测试时光标在可滚动区域上，
     目标窗口经 KWin 确认在前台）。

### 19.4 已排除的假设（全部有证据）

| 假设                                                            | 排除证据                                                                                      |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| button 编码错（应传 Qt 值 1 而非 evdev 272）                    | KWin `mousebuttons.cpp` 明确映射 BTN_LEFT(272)→Qt::LeftButton；且 portal XML 规定 evdev 编码  |
| portal-kde 版本差异（6.7.5 用旧 KWayland Qt::MouseButton 接口） | 拉 v6.7.5 tag 源码核对：与 master 相同的 quint32 透传；二进制符号含 QtWayland fake-input 类   |
| D-Bus/wl 层丢包                                                 | dbus-monitor + WAYLAND_DEBUG 双重观测，请求全部到达                                           |
| pressedButtons 状态机残留（历史未配对 press）                   | portal-kde 重启后**首次** click 即无效                                                        |
| 坐标错位/窗口遮挡/焦点不对                                      | 决定性实验点的是**标题栏关闭按钮**（KWin 装饰区、窗口经 KWin 脚本确认 active 且在最前）仍无效 |
| ashpd 参数序/序列化错                                           | ashpd 源码与官方 XML 逐参核对一致；keysym 同封装方式生效                                      |
| KWin 6.7.5 与 master 的 fakeinput 差异                          | v6.7.5 tag diff：button 路径零差异                                                            |

### 19.5 结论与 workaround ⚠️ 已被第 20 节推翻（button/axis 实际正常，是误判）

> **勘误**：本节「fake-input 的 button/axis 到达 KWin 后不产生效果」的结论错误。
> 真实原因是**测试窗口被 RustDesk 全屏窗口遮挡** + **截图裁剪用了过期窗口坐标**。
> 已用 kcalc 连续点击「七/八/九」得到 99→997→9978→99789 的决定性验证。见第 20.1 节。
> 下表「坐标级点击 ❌」「滚动 ❌」两行作废。

**结论**：在本机（KDE Plasma 6.7.5 / KWin 6.7.5 / xdg-desktop-portal-kde 6.7.5）上，
fake-input 的 button/axis 事件到达 KWin 后不产生效果，而同一设备同一连接的
motion_absolute/keyboard_keysym 正常。静态源码核对未发现缺陷，根因未定位
（疑 KWin 运行时问题，待上游 bug 报告/修复或 KWin 升级后复测）。KDE Bugzilla
检索（fake input / remote desktop / portal click）未找到已报告的相同问题。

**对 CUA 能力面的实际影响有限**，因为主交互路径不依赖 button 注入：

| 操作       | 主路径                                                                     | 状态                                                                                         |
| ---------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 点击元素   | `element_perform_action`（AT-SPI AXPress/Press，D-Bus 直达，不经输入注入） | ✅ 已验证（FINAL-1 实验）                                                                    |
| 输入文本   | AT-SPI SetFocus/grab_focus 聚焦 + `keyboard_keysym` 注入                   | ✅ 已验证（TODAY-1/FINAL-1）                                                                 |
| 设值       | `element_set_value`（AT-SPI EditableText/Value）                           | ✅ 已验证                                                                                    |
| 移动光标   | `pointer_motion_absolute`                                                  | ✅ 已验证（cursorPos 精确）                                                                  |
| 激活窗口   | KWin scripting（stackingOrder 顶层）                                       | ✅ 已验证（ZCODE-ACTIVATED）                                                                 |
| 抓屏       | ScreenCast + PipeWire（gst-launch）                                        | ✅ 已验证（3840×2160 PNG）                                                                   |
| 坐标级点击 | portal button                                                              | ~~❌ 本机失效~~ **✅ 已验证正常**（99→997→9978→99789，见 20.1） |
| 滚动       | portal axis discrete                                                       | ~~❌ 本机失效~~ **✅ 已验证正常**（截图对比 2586px 变化，见 20.6） |

**工程决定**：

- `click`/`scroll` 保留现实现（协议正确、其它合成器/未来 KWin 版本可用），不做本机
  特判——button 无效是环境缺陷而非协议错误；spec 如实记录。
- agent 工作流应优先走元素级动作（这也正是 mac/win CUA 的推荐路径，坐标点击是兜底）。

### 19.6 坐标空间勘误（capture_app 契约）⚠️ 结论已修正，见第 20.3 节

> **勘误**：本节「AT-SPI Screen extents 实为窗口 client 区局部坐标」是**部分应用的**
> 行为，不是 KDE Wayland 的普遍规律。腾讯会议/VirtualBox 报真实屏幕坐标。
> 已改为逐窗口校合并如实标注 `coordinate_space` / `coordinate_source`。见第 20.3 节。

本轮同时确证：**KDE Wayland 的 AT-SPI `CoordType.Screen` extents 实为窗口 client 区
局部坐标**（kdialog/konsole/plasmashell 面板元素均以 (0,0) 或面板局部原点报告；
KWin 真实几何 (1464,814) 对照 AT-SPI (0,0)）。因此：

- `capture_app` 结果新增 `"coordinate_space": "window-local"` 字段如实声明；
- agent 若需按 bounds 换算屏幕点击坐标，须叠加窗口真实屏幕位置（KWin clientGeometry）；
- 完整修复（helper 内经 KWin 几何配准把 bounds 转成屏幕坐标）与 `element_at_point`
  配准是同一件事，留待后续（见 18.7）。

### 19.7 本轮方法论教训

1. **「返回 ok」≠「生效」**：portal 全链 fire-and-forget，每层都可能在下游静默丢弃。
   验证注入类能力必须设计**有确定性可观察效果**的实验（如点标题栏关闭按钮）。
2. **对照组污染**：多个同名测试窗口（kdialog×2 重叠）导致读回错误对象，浪费两轮。
   测试载体必须唯一且可判别（caption 带唯一 token）。
3. **版本核对**：对照源码必须拉**与本机同版本的 tag**（v6.7.5），master 可能已变。
4. `pkill -f` 会匹配到执行命令的 shell 自身 cmdline（本轮再次踩中，exit 143）；
   `pkill -x` 对 >15 字符进程名因 comm 截断而失效。一律 `pgrep -af | grep -v pgrep`
   人工过滤后按 pid 杀。

## 20. 坐标点击与坐标空间：最终结论（2026-10-26，推翻第 18.7 / 19.5 / 19.6 节）

本节修正前文 8.7 / 16 节的多处错误判断。所有结论均经官方源码 + 可复现实验确认。

### 20.1 坐标点击本身完全正常（此前「失效」是误判）

错误的排除过程：
1. 以为 button 编码错 → KWin `mousebuttons.cpp` 的 `buttonToQtMouseButton()` 明确把
   `BTN_LEFT(272)` 映射为 `Qt::LeftButton`；portal XML 也定义了 evdev 编码。
2. 以为 portal-kde 版本差异 → 拉 `xdg-desktop-portal-kde` v6.7.5 tag 与 master 对比，
   button/motion/axis 路径零差异；`FakeInput` 用 Qt 生成的
   `QtWayland::org_kde_kwin_fake_input`，参数为 `quint32 linuxButton`，直通。
3. 以为 KWin 事件过滤器吞事件 → 逐一核对 `EisInputCaptureFilter`（需 activeCapture，
   本机无）、`MouseKeysPlugin`（只处理键盘）、`EffectsFilter`（m_grabbedMouseEffects 为空）。
4. 以为 D-Bus/wl 丢包 → dbus-monitor + WAYLAND_DEBUG 证明请求全部到达并发出。

**真正的两次误判原因**：
- 第一次：目标窗口（kcalc）被 **RustDesk 全屏窗口完全覆盖**；`activate_window_at`
  按「视觉一致」语义正确激活了 RustDesk，点击自然打到 RustDesk 上。
- 第二次：截图裁剪用了**过期的窗口坐标**（KWin 之后移动了 kcalc），裁错了区域。

**最终验证**（kcalc，置于最顶层）：连续点击「七」「八」「九」，显示区从 `99` 依次变为
`997` → `9978` → `99789`。**坐标点击、motion_absolute、button 全链路正常。**

### 20.2 显示缩放（DPR）是必须处理的真实差异

本机：KWin 逻辑尺寸 `3072×1728`，`devicePixelRatio = 1.25`，portal ScreenCast 上报
`size = (3072, 1728)`（逻辑），而抓帧 PNG 为 `3840×2160`（物理/raster）。

**因此：从截图量出的像素坐标必须除以 `scale` 才是逻辑坐标**（注入、AT-SPI bounds、
KWin 几何全部是逻辑坐标）。`screenshot` 方法现在返回：

```json
{"raster_size":[3840,2160], "logical_size":[3072,1728], "scale":1.25,
 "coordinate_note":"screenshot pixels are physical (raster) pixels; divide by `scale` ..."}
```

### 20.3 AT-SPI 坐标不是「一律局部」也不是「一律屏幕」，须逐窗口校准

实测（同一时刻对比 KWin `clientGeometry`）：

| 应用 | AT-SPI 窗口 extents | KWin clientGeometry | 性质 |
|---|---|---|---|
| 腾讯会议 | (1203,639,722,482) | (1203,639,722,482) | 真实屏幕坐标 |
| VirtualBox | (837,346,1536,864) | (836.8,345.6,1536,864) | 真实屏幕坐标（≈client） |
| rustdesk | (0,0,300,490) | (1414,634,300,490) | 局部坐标（原点 0,0） |
| phone-cam-manager | (0,0,820,720) | (779,794,820,720) | 局部坐标 |
| kcalc | (0,0,640,480) | (1477,697,640,480) | 局部坐标 |

并且**同一应用内也可能混用**（wemeetapp 有元素报 (0.2,0.2) 也有报 (1828,640)）。
另外 AT-SPI 用 `INT_MIN` 表示「位置未知」，这类元素的 bounds 必须置 null。

**实现**：`capture_app` 按 **pid + 尺寸匹配** 找到对应 KWin 窗口，用
`offset = kwin.client_origin − atspi_window_origin` 平移所有元素 bounds；
尺寸不匹配则不做校正，并在响应里标 `coordinate_space: "atspi-raw"` /
`coordinate_source: "none"`，让调用方知道 bounds 不可直接用于点击。
校正成功时标 `coordinate_space: "screen"` / `coordinate_source: "kwin-client-geometry"`。

### 20.4 AT-SPI 调用必须有超时（否则 capture 会挂死）

部分应用的 accessible 节点永不回 D-Bus（实测 rustdesk 的应用根节点）。**无超时会
让整次 capture_app 挂 100s+**。已给所有 AT-SPI 调用加 1.5s 超时（`timed()`），
超时元素跳过而非中断整棵树。同时 `journalctl` 调用加 `timeout 2` 硬兜底（它在
systemd service cgroup 里曾阻塞 110s）。

### 20.5 Helper 单实例保护

`ensureLinuxCuaHelper` 原先在 spawn 前 `rm(socketPath)`。若 `probeHelperSocket`
因 500ms 超时误判，会删掉仍在服务的旧 helper 的 socket 再起新的，导致 helper 泄漏
（实测同时存在两个进程）。修复：父进程不再删 socket；helper 自身用
`flock(<socket>.lock, LOCK_EX|LOCK_NB)` 做单实例保护，抢不到锁直接退出（退出码 0）。
已验证：第二个实例立即退出且不影响第一个。

### 20.6 滚动（axis）同样正常

针对第 19.5 节「axis 无效」的结论，用 KWrite（200 行文本）复测：

- 点击文本区聚焦 → `scroll(direction=down, amount=30)` ×3 → 截图对比文本区
  **2586 个像素发生变化**（对照组 PageDown 仅 45px）；
- 目视确认：起始行从 `LINE 003` 变为 `LINE 005`，滚动真实生效。

`scroll` 现用 `NotifyPointerAxisDiscrete`（整数步进，与真实滚轮一致），
`amount` 按 `round(amount/10)` 换算为步数并 clamp 到 1..10。

**注意**：不要用 AT-SPI 的 `text` 元素 `value` 判断滚动位置——它返回的是整个文档的
缓存内容（长度上限 4096），不随视口移动。判断可见内容变化必须用截图对比。

### 20.7 窗口遮蔽的正确语义

`activate_window_at(x, y)` 按 `stackingOrder`（顶→底）激活「视觉上覆盖该点」的最顶层
窗口——这是正确行为。**若目标元素被其他窗口遮挡，坐标点击必然打到遮挡窗口**；
调用方应先用 `capture_app` 拿到元素 bounds 并确认目标窗口可见，或改用元素级动作
（`element_perform_action` / `element_set_value`，走 AT-SPI D-Bus，不依赖坐标与焦点）。

## 21. 补齐 drag / element_scroll / hold_key / cancel_input_holds

第 20 节之后仍 fail-closed 的四个方法在本节补齐。契约全部来自闭源
`zcode-node-repl-host/dist/mcp/server.js` 的实际调用点（不是推测）：

| 方法 | params | 调用点 |
|---|---|---|
| `drag` | `{start:{x,y}, end:{x,y}, modifiers, app_ref?, frame_provenance?}` | `leftClickDragTool` 114254-114275 |
| `element_scroll` | `{native, direction, amount}` | `scrollTool` 114122-114132（仅 `strategy!=="event"` 且有 native 时） |
| `hold_key` | `{text, duration, session_key}` | 114943-114955 |
| `hold_key_to_app` | 同上 + `{app_ref, strategy?}` | 同上（`hasAppRef` 时） |
| `cancel_input_holds` | `{session_key}` | `callBrokerControl`（**另一条 broker 连接**，2s 超时） |

### 21.1 `element_scroll`：走 AT-SPI 滚动条动作

Qt/KDE **不实现 `Component.ScrollTo`**（实测对所有层都返回
`atspi_error: No such object path`）。可行路径是**滚动条动作**：在目标元素所在滚动容器内
找 `scroll bar` 兄弟节点，调用其 `Increase` / `Decrease`：

- 目标元素自身可能就是 scroll bar；否则向上最多找 4 层，逐层检查子节点角色；
- 朝向用 `extents` 判定（高 > 宽 = 竖直），`direction=up/down` 用竖直条、`left/right` 用水平条；
- `amount`(0..100) → 动作重复次数 `clamp(round(amount/10), 1, 10)`。

实测（KWrite 200 行）：6 次 `Increase` 使文本区产生 1911 像素变化。

### 21.2 `drag`：portal 按下 → 分步移动 → 抬起

`NotifyPointerMotionAbsolute` 到起点 → `NotifyPointerButton(BTN_LEFT, Pressed)` →
12 步插值移动（每步 16ms）→ `Released`。修饰键（mac 命名 cmd/opt/ctrl/shift）
映射为 keysym（super/alt/ctrl/shift），全程按住、结束倒序释放。

实测：拖 KWrite 标题栏 (1564,640)→(1200,500)，窗口从 (1554,786) 移动到 (1101,594)，
位移方向与量级完全一致。

### 21.3 `hold_key` 与 `cancel_input_holds`：跨连接取消

`hold_key` 按下 keysym → 分片等待（每 50ms 检查取消标志）→ 释放。
`cancel_input_holds` 来自**另一条 broker 连接**（BrokerClient 每次 `call` 都新建
`PermissionBrokerClient`），因此用 `static AtomicBool` 做跨线程/跨连接通信，
helper 的「每连接独立线程」模型正好支持。

实测：10 秒 hold 在 1.5 秒时被另一连接取消，立即返回 `cancelled`（<0.05s）。

### 21.4 `hold_key_to_app`：Linux 无 pid 定向键盘

Wayland 的 `keyboard_keysym` 只送 **seat 焦点窗口**，没有 per-app 定向通道。
等价实现 = 先用 KWin 脚本按 pid 把目标窗口提到前台，再注入；无法前置则
**fail-closed**（绝不把按键发给错误窗口）。

实测：不存在的 pid 正确返回 `no window for pid 999999`；真实 pid 连续 3 次成功。

### 21.5 `scroll` 的真实语义：像素级 delta（重要修正）

第 20.6 节说「用 `NotifyPointerAxisDiscrete`，amount 按 round(amount/10) 换算步数」——
**这个结论是错的**，本轮实测推翻。

根因在 KWin `src/wayland/pointer.cpp::PointerInterface::sendAxis`：

```cpp
if (deltaV120) {
    updateAccumulators(...);          // 高精度滚轮（120 基准）
} else {
    valueAxisLowRes = delta;          // ← fakeinput 永远走这里
}
...
} else {
    // Finger or continuous scroll
    d->send_axis(resource, timestamp, orientation, wl_fixed_from_double(delta));
}
```

`fakeinputbackend.cpp` 恒传 `deltaV120 = 0`，因此 KWin 把 axis 当作
**finger/continuous scroll 的像素级 delta**，而不是滚轮格数。
`steps=3` 只等于 3 像素——肉眼完全不可见，这才是「axis 无效」的真正原因
（第 19.5 节的「KWin 缺陷」结论已在第 20 节撤回，本节补上机制解释）。

修复：`amount`(0..100) → 像素 delta `amount * 40`（amount=10 ≈ 400px）。
实测 amount=44 → 文本区 6406 像素变化，反向 3942 像素变化。

### 21.6 KWin 脚本读回的三个坑

1. **fixed marker + journal 时间窗 = 读到上一次的输出**。`journalctl --since @t` 是
   全局的，同进程/前进程的同名 marker 会串。修复：marker 带 `pid + nanos` nonce。
2. **`start` 是异步的**，固定 `sleep(200ms)` 在高负载下会漏读。修复：最多轮询 2 秒
   （150ms 起，每 200ms 一次），出现 marker 立即返回。
3. **`unloadScript` 传的是脚本 id**（不是路径），且必须在读完之后调用。

`activate_window_at` 同时从「fire-and-forget 返回 Some(true)」改为读回真实结果
（`ACTIVATED`/`WASACTIVE`/`NOTFOUND`），使 `click` 的窗口激活可验证。

### 21.7 验证矩阵

全部 23 个方法在真实生产 socket 上逐项通过（kwrite / plasmashell / krunner 真实应用）：

```
authenticate ✅  broker_info ✅  list_applications ✅(5 apps)  capture_app ✅(663 elements)
list_windows ✅(20)  application_info ✅  element_at_point ✅  element_perform_action ✅
element_set_value ✅  element_select_text ✅  move_pointer ✅  click ✅
scroll ✅  element_scroll ✅  drag ✅  key ✅  type ✅  hold_key ✅
hold_key_to_app ✅  cancel_input_holds ✅  screenshot ✅  permission_status ✅
ping ✅  未知方法正确 fail-closed ✅
```

## 22. 截图回传链路修复与两处坐标系契约缺陷（2026-10-28）

第 21 节验证的是**直连 helper socket**。本节补做**真实模型链路**
（`node-repl-host/dist/mcp/server.js` → `PermissionBrokerClient` → helper）的验证，
发现并修复了四个此前完全没暴露的缺陷——它们只在经过闭源侧的严格校验时才会显形。

### 22.1 `bounds: null` 会让整次 `capture_app` 失败（P0）

闭源 `asElements()` 对每个元素调用 `asBounds2`：

```js
if (!Array.isArray(value) || value.length !== 4) throw new Error(...)
```

而 helper 原先对「AT-SPI `INT_MIN`（位置未知）/ 零尺寸」返回 `bounds: null`。
实测六个应用全部命中（Firefox 74/393、VirtualBox 80/305、krunner 18/24 …），
**任意一个 null 就让整次 `capture_app` 抛错，模型连树都拿不到**。

修复：无法定位的元素返回 `[0,0,0,0]`。闭源侧所有消费点都以 `w > 0 && h > 0`
判定可用性（`elementPriority` 扣分、`resolveElement` 不给 point），零尺寸天然安全。

### 22.2 `window.bounds` 与 `elements[].bounds` 坐标系不一致（P0）

`walk()` 已把元素 bounds 用 `offset = kwin.client - atspi_window_origin` 校正成
**屏幕逻辑坐标**，但 `window.bounds` 一直原样透传 AT-SPI 的**窗口局部坐标**。

闭源 `visibleElementCenter()` 会用 `window.bounds` 裁剪元素 bounds 来判定元素可见性：

```js
const left = Math.max(ex, wx), top = Math.max(ey, wy);
if (right <= left || bottom <= top) return undefined;   // → element_no_native_no_bounds
```

实测 KWrite（窗口在屏幕 (1244,654)，AT-SPI 报 [0,0,640,480]）：
**452/452 个元素全部被判为窗口外**，所有元素坐标点击都不可能成功。
修复后同一窗口只剩 12/452 不可见（真正在窗口外的元素）。

修复：`window.bounds` 加上同一 `offset`。`list_windows` 同样处理（此前它也是原始坐标）。

### 22.3 `capture_app` 完全忽略 `include_screenshot`

闭源从不调用 helper 的独立 `screenshot` 方法（枚举 `broker.call` 的方法字面量确认：
只有 12 个方法，无 `screenshot`）。截图的唯一入口是
`get_app_state({include_screenshot:true})` → `capture_app` 附带 `raw.screenshot.data`。

helper 原先直接丢弃该参数。现已实现：

- 读 `params.include_screenshot`；
- 抓整屏 → 按目标窗口 `clientGeometry` 裁剪（GStreamer `videocrop`，端到端自测；
  `videocrop` 的裁剪量取整必须保证「裁剪后尺寸 == round(逻辑尺寸 × scale)」，否则
  640x480@1.25 会得到 800x599）；
- 返回 `screenshot{data,format}`、`pointer{x,y,width,height,unit}`（描述**裁剪后 raster
  对应的屏幕逻辑矩形**，不是光标位置）、`display{id,topology_fingerprint}`、
  `coordinate_contract: "frame_pixel_projection_v1"`。

实测像素级正确：全屏 3840×2160 裁剪 (1555,818)-(2355,1418) 与 helper 输出
**逐像素完全一致（最大差 0）**。

### 22.4 截图必须处理「窗口不可见」

Wayland portal 的 ScreenCast 是**整屏流**，没有按窗口捕获。裁剪窗口矩形的前提是
目标窗口真的渲染在那里：

- **被遮挡**：实测 KWrite 被 Firefox 覆盖时，剪出来的 800×600 是一张白底+鼠标
  （那块区域属于 Firefox 的页面空白）。修复：截图前临时 `keepAbove=true` 并激活目标
  窗口，截图后只复位 `keepAbove`（不动焦点，避免抢用户正在操作的窗口）。
- **最小化**：compositor 不为最小化窗口渲染任何像素，剪出来的是它背后的桌面壁纸。
  修复：直接从 KWin 读 `w.minimized`，最小化时**报错**而不是返回一张看似正常的图。

### 22.5 `pipewiresrc` 无 `num-buffers` 导致写满 `/tmp`

`pipewiresrc` 是实时流，不限制缓冲区数就会无限出帧，`pngenc ! filesink` 一直追写
同一个文件。实测单个临时 PNG 涨到 **197MB**，最终把 11GB 的 `/tmp`（tmpfs）写到
「Error while writing to file descriptor: 超出磁盘配额」，此后所有截图都失败。

修复：`num-buffers=15` + `multifilesink`，取最后一帧。取 15 而不是 1 是因为
KWin ScreenCast 建立后的**前几帧是空白/未渲染**的（`num-buffers=1` 实测得到纯白
画面 + 鼠标指针）；15 帧在 30fps 下约 0.5 秒。

### 22.6 验证

生产 socket（`/tmp/zcode-cua-linux-helper-1000.sock`）+ 真实 MCP 链路
（`node-repl-host` 的 `js` 工具 + 官方 `computer-use-client.mjs` 引导）：

```
listApps=6  getAXState len=16542  elements=393  sizedElements=319
getScreenshot bytes=43420  getAXStateAndScreenshot tree=16542 shot=43400
image_ref actionable=true  image_size={width:1280,height:720}
structuredContent.state_id=s-5  has_image=true
```

截图内容人工核对为 Firefox 窗口真实画面（25364 个唯一色，非空白/非壁纸）。
连续 5 次抓帧耗时 0.84–1.5 秒，`/tmp` 无残留 `zcode-cua-frame-*` 文件。

## 23. 闭源 node-repl-host wire 契约对齐与安全加固（2026-12-30 规格）

### 23.1 背景与根因证据

2026-12-30 只读审计对照生产 `node-repl-host`（`0.7.2` 缓存与 deb 内置 `server.js` 方法集完全一致）发现：
- 客户端键盘/文本工具实际经 `deps.broker.call` 发送的 wire 方法是 `press_key`、`press_key_to_app`、`type_text`、
  `type_text_to_app`，而 Rust helper 原实现只有 `key` 与 `type`/`paste`（已实测返回 `method not implemented`），
  导致按键与打字工具 100% 失败。
- 客户端 `PermissionBrokerClient` 的 `isValidErrorEnvelope` 要求 `ok:false` 时 `error` 为对象且含非空 `message` 或 `code`
  （`details` 若存在必须为非 null 对象）；helper 多处返回字符串 `error`，被客户端判为 `invalid_envelope` 而丢失真实原因。
- `restore_token` 原存在 tmpfs `/tmp/zcode-cua-portal-<uid>.token`（默认 0644），重启即丢且同机可读；`permission_status`
  只看内存 `state.is_some()`，helper 重启即误报 denied。

### 23.2 wire 方法契约

| wire 方法 | 参数 | 语义 |
|---|---|---|
| `press_key`（兼容别名 `key`） | `{text, strategy?}` | 解析组合键（`ctrl+a`、`return`、单修饰键等），按下→松开，失败保底抬起本次已按下键 |
| `press_key_to_app` | `{text, app_ref{pid|name|bundle_id}, strategy?}` | 先按 `app_ref` 解析 pid 并用 KWin 前置目标窗口（失败 `action_unavailable` + `action_sent:false`），再注入组合键 |
| `type_text`（兼容别名 `type`） | `{text}` | 空串返回 `action_sent:false` no-op；纯 ASCII 用 keysym 序列；含非 ASCII 走剪贴板粘贴以支持中文/Unicode |
| `type_text_to_app` | `{text, app_ref{...}}` | 先前置目标窗口（同 `press_key_to_app`），再按 `type_text` 语义输入；非 ASCII 输入不得静默丢字 |
| `paste` | `{text}` | 按官方语义执行剪贴板粘贴：保存当前剪贴板文本 → 写入目标文本 → 发 `Ctrl+V` → 延时后还原旧剪贴板 |

键名解析兼容 X11 keysym 常见名称（大小写不敏感）：`return`/`enter`、`esc`/`escape`、`tab`、`space`、`backspace`、
`delete`/`del`、`insert`、`home`/`end`/`pageup`/`pagedown`/`up`/`down`/`left`/`right`、`f1`–`f24`、标点键名（`comma`、
`period`、`slash`、`minus`、`equal`、`plus` 等）以及单字符；末尾 `+`（如 `"+"` 或 `"ctrl++"`）表示 `+` 键本身。

### 23.3 错误信封与响应不变量

- 所有 `ok:false` 响应必须在出口处经 `normalize_wire_response` 规范化：`error` 一律为
  `{"message": <非空字符串>, "code": <非空字符串>, "details": {"action_sent": false}}`（若原始 `error` 已含合法
  `details` 则保留其中字段并补 `action_sent`）。任何 `details.action_sent == true` 仅允许在动作已发出后的取消/部分失败场景出现。
- `permission_status` 授权判定：`granted` = helper 内存已有活会话 **或** 存在可用 restore_token **或** PermissionStore
  `kde-authorized` 表中 `com.zcode.cua-linux-helper` 为 `yes`（mega-authorization 免弹窗有效）。`needs_grant` 与 `!granted` 一致。

### 23.4 restore_token 持久化与所有权

- 新路径：`$HOME/.zcode/v2/cua/portal-restore-token`，权限 `0600`，目录权限 `0700`，原子写入。
- 读取顺序：先读新路径；不存在时读取旧 `/tmp/zcode-cua-portal-<uid>.token`，成功则迁移到新路径并尽力删除旧文件。
- `reset_access` 清除新旧 token 文件、调用 portal `session.close()` 关闭底层 D-Bus 会话并清空内存状态。

### 23.5 输入与 worker 安全不变量

1. **保底释放**：`Click`（含组合修饰键）、`Keyseq`、`Drag`、`HoldKey` 在任意中途 D-Bus 失败时必须尽力抬起本次按下的
   所有修饰键与鼠标按键后再返回错误，绝不把 Ctrl/Alt/Shift/Super/鼠标左键卡在按下状态。
2. **断连丢弃**：portal worker 的每个 `Cmd` 在入队执行前与 `ensure`（可能等待授权）完成后、真正注入动作前检查
   `oneshot::Sender::is_closed()`；调用方已超时或断开时直接丢弃命令，绝不执行迟到的键鼠副作用。
3. **`hold_key` 按 `session_key` 隔离**：每个 hold 有独立取消标志，`cancel_input_holds` 传入 `session_key` 时只取消
   该会话的 hold；未传 `session_key` 时取消全部（兼容全量清理语义）。
4. **`click` 参数处理**：支持 `modifiers`（字符串或数组）、`expected_pid`（前置后校验 KWin 活跃窗口 pid，不一致且可确认时
   在发出点击前返回 `action_unavailable` + `action_sent:false`）；`strategy` 为 `auto`/`a11y` 时先做 AT-SPI 元素命中与
   `Press`（a11y 路径需满足 `expected_pid` 约束），`event` 或带 `modifiers` 时走原始指针注入；`auto` 下 a11y 失败回落坐标点击。

### 23.6 窗口枚举与 KWin 性能

- `WindowGeometry` 增加真实 `focused`（来自 KWin `w.active`）。`list_windows` 在 KWin 可用时以 KWin 普通窗口为主干
  （含真实标题、pid、`onscreen = !minimized`、`focused`、`main`），AT-SPI 补充 `app_name`；非 KWin 回退原 AT-SPI 路径并
  修正 `onscreen`（排除屏幕外隐藏假窗口）。`list_applications` 优先汇总 KWin 窗口所属应用与真实 `active` 状态。
- KWin 脚本结果读取改用单个 `journalctl --user --no-pager -n 0 -f` follow 流 + 结束标记（`__DONE__`）实时返回，
  去掉最多 8 次 `journalctl` 子进程轮询，保证临时脚本 `unloadScript` 与 follow 子进程在任何路径都被清理。

### 23.7 连接层与测试验收

- `authenticate` 校验 `clientApiVersion > 3` 返回 `version_mismatch` 并关闭连接；除 `ping`/`broker_info` 外的业务方法
  要求本连接已认证（未认证返回 `not_authorized` 并关闭连接，兼容官方 broker 行为与 TS 未认证 `ping` 探活）。
- 并发连接上限 64（超出立即关闭），连接空闲读超时 120s（不影响正在执行的 `dispatch`，hold 最长 30s 与授权最长 120s 仍正常）。
- 验收：
  1. Rust 纯函数单测覆盖键名/chord 解析、`+` 边界、错误信封规范化、Unicode 输入分流、token 路径与参数解析。
  2. 契约集成测试启动独立临时 socket 的真实 Rust helper 进程，按 `PermissionBrokerClient` 线协议验证全部客户端 wire
     方法名可用或返回合法错误信封、字符串错误零出现、未认证与版本超限拒绝、token 路径与权限。
  3. 生产平滑替换 helper 二进制（仅重启 helper 进程，socket 路径不变，agent 因 per-call 连接自动重连，不重启生产 server）；
     从 pi 当前会话用隔离临时测试窗口完成读树、截图、点击、`press_key` 与 `type_text`（含中文）的端到端验证。

## 24. 借鉴 Skydive 经验的本地 CUA 增强规格（2026-12-31 规格）

### 24.1 范围与原则

只借鉴官方 Skydive 在客户端执行与交互层的工程经验，不引入非官方 Skydive 服务端客户端、不使用外部账号凭据，
全部运行在本机现有 Rust helper 与本地桥接脚本中：

1. **增量观察协议（Skydive 省视觉上下文的对应物）**：`capture_app` 对齐官方 `AxSnapshotCache` /
   `diffAxSnapshots` / `decideSnapshotMode` 三态协议（`full` / `delta` / `no_change`），让官方
   `node-repl-host` 的 `mapRawCaptureAppResult` 自动把重复或微变树压缩为 `formatAxChangeSummary`。
2. **动作后状态直达（对应「模型不用单独请求截屏」）**：桥接脚本 `pi-cua.mjs` 对带 `app_ref` 的动作工具默认注入
   `return_state: "compact"`，由官方 `postActionObserve` 在动作后做一次观察并返回紧凑状态与效果回执。
3. **毫秒级抓帧与动作后新鲜帧（对应 `client_action_freshness`）**：常驻 PipeWire 帧流缓存替代每次冷启动
   `gst-launch` 取 15 帧；动作后截图优先等待动作时刻之后产出的新帧。
4. **用户物理输入优先（对应 Skydive takeover / pause）**：基于 `/dev/input/event*` 只读监听外部物理/远程键鼠
   （实测 KWin portal `Notify*` 注入不产生 evdev 事件，故零自触发），用户一碰键鼠即递增打断 epoch、松开所有
   `hold_key` 长按；所有键鼠命令携带到达时间票据 `Permit`，在 portal worker 真正注入前检查 epoch 与用户输入
   静默宽限期，过期或在用户活动期内的命令一律 fail-closed 返回 `user_takeover` 且 `action_sent=false`。
5. **本地复合动作序列 `act_batch` 与 Overlay Ink 画屏（对应 `computer.commands` 批与 `computer.ink`）**。

### 24.2 Snapshot 三态契约（`capture_app`）

- 请求参数：`force_full === true`（或 `disable_diffing === true`）强制返回 `full`；否则与上次同 `(pid, window_key)`
  （`window_key` = `bounds` 或 `title` 拼接）快照比对。
- 输出字段：`elements` 始终返回完整数组（满足官方 `mapRawCaptureAppResult` 的 `Array.isArray(raw.elements)` 与
  指纹计算要求）；`snapshot_mode` 取 `full`/`delta`/`no_change`，`state_id` 为本次新状态标识（`s-N` 递增）；
  非 `full` 时携带 `base_state_id`。
- diff 算法（与官方 `diffAxSnapshots` 一致）：
  - 稳定分组键 `sid = "${win.toLowerCase()}\0${role.toLowerCase()}\0${title.toLowerCase()}"`，按首次出现顺序匹配。
  - `materialFieldDiff` 比较 `value`、`label`（`title ?? description`）、`focused`、`enabled`、`editable`、
    `bounds`（四元组）、`actions`（连接字符串比较）。
  - `added`/`updated`/`removed` 数组各最多截断 50 条，但 `added_count`/`updated_count`/`removed_count`
    记录未截断的真实数量（超过 50 条时客户端 `changeSummaryIsComplete` 会自动拒绝摘要并回退全树，保证不丢信息）。
  - `focus_changed` = 两次快照的 `focused` 元素的 `title ?? value` 是否变化；`focused_title` 记录当前值。
- 模式判定（`decideSnapshotMode`）：无缓存、`window.title` 变、`bounds` 变或 `force_full` → `full`；
  `added_count + removed_count + updated_count == 0 && !focus_changed` → `no_change`（若
  `include_screenshot == false` 则 `screenshot` 置 `null`，并设 `repeat_observation: true`）；
  `totalElements > 0 && changed / totalElements > 0.4` → `full`；否则 → `delta`。
- 缓存容量最多 64 个窗口键（超出清理最早条目），进程级共享（跨 socket 连接生效）。

### 24.3 用户物理输入抢占与 Permit 票据

- evdev 监听线程：
  - 扫描 `/dev/input/event*`，以 `O_RDONLY | O_NONBLOCK` 打开（绝不 `EVIOCGRAB`），每 30s 重扫一次。
  - 只监听含 `EV_KEY` 或 `EV_REL` 能力的设备，排除名称含 `Power Button`、`Speaker`、`Audio`、`HDMI`、`Mic` 的设备。
  - 有效用户事件：`EV_KEY`（code < 0x120，value 任意非负）、`EV_REL`（`REL_X`/`REL_Y`/`REL_WHEEL`/`REL_HWHEEL`）、
    `EV_ABS`（`ABS_X`/`ABS_Y`）。命中后原子更新 `LAST_INPUT_MONO_MS`、递增 `EPOCH`，并触发 `portal::cancel_hold(None)`。
  - 环境变量 `ZCODE_CUA_DISABLE_INPUT_TAKEOVER=1` 可关闭监听（默认开启；无读取权限时静默降级为仅手动 epoch 作废）。
- `Permit { epoch: u64, received_mono_ms: u64 }`：
  - 每个注入类请求（`click`/`scroll`/`drag`/`press_key`/`press_key_to_app`/`type_text`/`type_text_to_app`/`paste`/
    `hold_key`/`hold_key_to_app`/`act_batch` 内各子步骤）在 `dispatch` 入口生成 `Permit`。
  - portal worker 在 `ensure_session` 完成后、真正发送键鼠事件前检查：若当前 `EPOCH != permit.epoch` 或当前单调时间
    距 `LAST_INPUT_MONO_MS` 小于 `TAKEOVER_GRACE_MS`（默认 350ms，可用 `ZCODE_CUA_TAKEOVER_GRACE_MS` 调整），则返回
    错误字符串 `user_takeover:<reason>`，由 helper 映射为 `code: "user_takeover"`、`action_sent: false`、`ok: false`。
  - 只读方法（`capture_app`/`list_*`/`permission_status`/`element_at_point`）不检查 Permit，保证随时可观察画面。
- `cancel_input_holds` 同时递增 `EPOCH`（提供显式主动打断并作废所有在途旧指令的接口）。
- `element_perform_action` / `element_set_value` 等 AT-SPI 后台元素级动作不发全局键鼠，不受物理指针抢占阻塞。

### 24.4 常驻抓帧流与新鲜帧

- 首次需要截图时（portal session 建立且持有 `pipewire_fd` 后），启动常驻抓帧线程：
  - 通过 `dup(pipewire_fd)` 为 `gst-launch-1.0` 子进程复制 PipeWire fd（`dup` 出的 fd 默认无 `FD_CLOEXEC`，exec 后保留），
    管道为 `pipewiresrc fd=<dup_fd> path=<stream_id> ! videoconvert ! pngenc ! fdsink`（`path` 必须传 ScreenCast node id，否则 pipewiresrc 报 `target not found`；每次流会话跳过前 5 帧以避开 KWin 初始空白帧）。
  - 读取线程从 stdout 流式按 PNG signature 与 `IEND` chunk 边界切分完整 PNG 帧，原子更新共享缓存
    `{ png, seq, mono_ms }` 并用 `Condvar` 唤醒等待者；缓冲超过 32 MiB 无完整帧时清空防膨胀。
  - 子进程退出后清理并 500ms 后自动用仍存活的 `pipewire_fd` 重启 gst 流；`reset_access` 停止流并清理。
- `capture_png` 行为：
  - 若刚完成过注入动作（3 秒内），记录动作完成时的帧序号 `seq_at_action`，等待缓存出现 `seq >= seq_at_action + 1`
    的帧（最长等 600ms），确保动作后拿到的是动作后的画面；超时则返回当前最新帧。
  - 无近期动作时直接取缓存最新帧（无缓存则等待最多 2.5s 首帧）。
  - 若常驻流异常在 3 秒内完全无帧，回退旧的单次 `gst-launch` 15 帧抓取保底。

### 24.5 `act_batch` 本地连续动作序列

- wire 方法 `act_batch`，参数 `{ steps: [...] }`（1..=16 步）。每步 `{"op": "click"|"press_key"|"type_text"|"scroll"|"wait", ...}`
  复用对应单步逻辑与参数（`point`、`text`、`button`、`clicks`、`modifiers`、`direction`、`amount`、`ms`）。
- 每步执行前重新生成或继承检查当前 Permit/物理输入抢占；遇到 `user_takeover` 或硬错误立即停止后续步骤。
- 结果返回：`{"completed_steps": k, "total_steps": n, "steps": [每步摘要], "action_sent": <k>0 且执行过非 wait 步骤>}`；
  若全部成功 `ok: true`，中途失败 `ok: false` 且 `details.action_sent` 如实反映是否已发出过至少一步（防盲目整体重放）。

### 24.6 本地 Overlay Ink 画屏工具（`cua-ink`）

- 源码 `scripts/cua/cua-ink.py`（PyQt5），安装至 `~/.local/bin/cua-ink`；单实例后台守护进程通过 Unix socket
  `/tmp/cua-ink-<uid>.sock`（权限 `0600`）接收单行 JSON 命令。
- 命令：`box {x,y,w,h,color,label,ttl_ms}`、`arrow {x1,y1,x2,y2,color,label,ttl_ms}`、
  `label {x,y,text,color,ttl_ms}`、`clear`、`list`、`ping`。
- 视觉与安全约束：
  - 全屏无边框透明窗口（`Qt.FramelessWindowHint | Qt.WindowStaysOnTopHint | Qt.Window | Qt.WindowTransparentForInput`，不用随应用组隐藏的 `Qt.Tool`），
    `WA_TranslucentBackground`、`WA_TransparentForMouseEvents`、`WA_ShowWithoutActivating` 与 `WindowDoesNotAcceptFocus`，
    绝不抢键盘焦点、绝不拦截鼠标点击（绘制区域下照常点击到底层应用）。
  - 守护进程在有 Wayland socket 时强制 `QT_QPA_PLATFORM=wayland`（避免无 Xauthority 时 `xcb` abort），先初始化 QApplication 再 bind socket，启动时探测并清理死 socket；`pi-cua.mjs` 输出统一通过 `process.stdout.write(..., cb)` 写完再退出，避免管道大于 64KB 时 stdout 截断。
- `ttl_ms` 默认 8000ms（到点自动淡出移除），`0` 表示持久保留直至 `clear`；`clear` 立即清空全部标注。
  - `pi-cua.mjs` 增加 `ink` 子命令透传 JSON 参数给 `cua-ink`，方便模型画箭头指导学生操作。

### 24.7 验收场景

1. Rust 单测：`snapdiff`（首帧 full、值变 delta 含 `updated`、无变 no_change、结构/标题/比例超限回退 full、截断计数
   一致性）；`takeover` Permit 判定（同 epoch 且过宽限期允许、epoch 变化拒绝、宽限期内拒绝）；PNG 流切包解析。
2. 进程级契约测试扩展：对临时 socket 的真实 helper 验证 `act_batch` 参数校验与空/零副作用步骤返回结构、
   `capture_app` 响应含合法 `state_id` 且二次只读观察 `snapshot_mode` 为 `delta` 或 `no_change`（或合理 `full`）、
   所有错误信封继续符合 `isValidErrorEnvelope`。
3. 隔离测试窗口（kwrite）端到端验收（从 pi 调用官方 runtime + 新 helper）：
   - `return_state: compact` 动作后同一次返回里拿到 delta 或 no_change 文本与效果回执；
   - 连续第二次 `get_app_state`（不带 `disable_diffing`）树文本从几百行降为几行 `ax_snapshot` 摘要；
   - 截图延迟显著降低且动作后返回的截图反映动作后状态；
   - 模拟外部 evdev 输入（或显式 bump epoch）后，在途/过期 Permit 动作被拒绝为 `user_takeover` 且 `action_sent=false`；
   - `act_batch`（click→type→key）一次调用按序完成并写入文件；
   - `cua-ink` 画箭头与方框后，抓屏截图里可见标注，且标注下方执行点击仍命中底层测试应用（鼠标穿透验证），`clear` 后消失。

## 25. 实操反馈调优：AT-SPI 可见子树剪枝、并行遍历与并发安全修正（2026-12-31）

实际以模型视角用 `pi-cua.mjs` 与 `act_batch` 连续操作 KWrite 时发现并修正以下问题：

1. **不可见子树剪枝**：此前 `walk` 遍历所有 AT-SPI 子节点（包括未展开下拉菜单里的 385 个隐藏
   `menu item` 与 75 个 `popup menu`，占 KWrite 667 个元素的 78%），并把所有 `role` 含 `text` 的元素
   一律标为 `editable: true`、`enabled: true`、`focused: false`（导致不可见的 `[0,0,0,0]` 占位元素
   被标成可编辑文本框、禁用按钮显示为可用）。
   - 规则：每个非根节点先读 `Accessible.get_state()`（`StateSet`）；仅当查询明确成功且
     `!Showing && !Visible`（或 `popup menu` 且 `!Showing`）时剪掉整棵子树。查询失败/超时一律保守保留，
     根节点永不剪。
   - 字段改为真实 `StateSet`：`enabled`=`State::Enabled`、`focused`=`State::Focused`；
     `editable`=`has_usable_bounds && (State::Editable || is_text_like_role(role))`（排除零尺寸占位元素）；
     仅对文本类角色调用 `TextProxy` 读取文本值。
2. **两波并行 D-Bus 读取**：`walk` 改为第一波 `tokio::join!` 并行读取 `role`/`name`/`state`（完成剪枝判定），
   未剪枝节点第二波 `tokio::join!` 并行读取 `actions`/`extents`/`text`（含非文本角色直接跳过 `TextProxy`）。
   实测 KWrite 元素数 **667 → 48**（-93%），全树文本 **8,417 → 2,677 字符**（-68%），`type` 动作后自带观察
   文本 **8,613 → 2,876 字符**（-67%）。
3. **`cancel_input_holds` 不再递增全局 epoch**：官方 runtime 每次正常会话清理都会调用该方法。若在此递增
   全局 epoch，会导致一个会话正常结束时误作废其他并发 Agent 会话在途 Permit。该方法仅保留松开对应
   `session_key` 长按按键的原语义；全局 epoch 只由 evdev 物理/远程键鼠事件递增。
4. **`act_batch` 可打断等待与精确 `action_sent`**：
   - `wait` 改为 25ms 分片检查 Permit，用户输入到达立即提前结束等待（实测 850ms 注入输入，860ms 返回中止）。
   - 出错出口 `fail` 不再把 `user_takeover` 的 `action_sent` 强制改写为 `false`：单步拦截未发出为 `false`，
     `act_batch` 部分执行后被中止如实返回 `action_sent: true`（`reason: "partial_sent_then_user_takeover"`），
     防止客户端误以为整批未发送而盲目重放前半段。
5. **官方 runtime 会话级绑定使用须知**：官方 `AccessibilitySession` 中的元素索引和坐标帧绑定属于单个
   runtime 会话（进程退出即释放）。因此 `pi-cua.mjs` 跨进程调用时，「`get_app_state` 观察 → 用元素索引/坐标点击」
   应放在同一个 `--batch` 内执行；跨进程的独立键盘/文本序列直接走 `act_batch`。

## 26. pi `codemode` 与本机 CUA 的适配规格与实测结论（2026-12-31）

### 26.1 pi codemode 机制要点（pi 1.11.0）

- `codemode` 是内置扩展工具，模型输出原生 JS 在 **QuickJS 沙箱** async 函数体里运行：支持顶层 `await`/`return`，
  支持首行 `// @options: {"max_output_tokens": ..., "timeout_ms": ...}`。
- 沙箱无 Node API、无 fs/网络、**无 setTimeout 等定时器**；外部交互只能通过 `tools.<name>(args)`、`models` 与 `image()`。
  `bash` 在脚本内 resolve 为 `{ output, exit_code, ... }`（最多 1 MiB，非模型端 50KB 截断）；MCP 工具 resolve 为
  `CallToolResult`（含 `content` 与 `structuredContent`）。`image(block)` 可直接接收 MCP 的 `image` block。
- 启用方式：`--tools +codemode`、`settings.json` `"defaultTools": ["+codemode"]`，或 `mcp.json` 中有 `exposure: "codemode"`
  的 server 连接时自动激活（`autoEnableCodemode` 默认 `true`）。`codemode.mode` 为 `"only"` 时其他工具不直接声明给模型。
- 注意 `--no-extensions` 会禁用内置扩展（含 `builtin:codemode`）。事件流中脚本内的子工具调用带 `parentToolCallId` 指向
  外层 `codemode` 调用。

### 26.2 三条接入路径的实测对比

1. **推荐：本地离散 CUA MCP server + `exposure: "codemode"`**（`scripts/cua/cua-mcp-server.mjs`，零外部依赖）
   - server 常驻同一个官方 `createComputerUseRuntime` 与固定 `sessionId` → `AccessibilitySession` 跨 MCP 调用保持，
     元素索引、坐标帧绑定、三态增量基线都能复用（实测 `get_app_state` 后另一次 MCP 调用 `left_click(index)` 成功）。
   - 7 个工具：`list_apps` / `get_app_state` / `left_click` / `type_text` / `press_key` / `act_batch`（可选 `app_ref` 先激活
     目标窗口）/ `ink`（Overlay 画屏）。保留退出快捷键安全门；`structuredContent.elements` 提供精简结构化数组供
     脚本 `.filter()`；图片块直接透传给 codemode `image()`。
   - 实测（同任务 `kimi-k3.2-flash` 单次样本）：Codemode+MCP 顶层 3 次 `codemode` 调用、提示词处理总量（input+cacheRead）
     **20.8k tokens**、总墙钟 **18.4s**；对照组直接逐个调用 `exposure: "direct"` 工具为 6+1 次顶层调用、**34.1k tokens**、
     **123.0s**。增益主要来自中间观察留在脚本内部不回灌模型、减少模型推理往返与截图重复进上下文。
2. **零配置可用：codemode + `tools.bash` 调 `pi-cua.mjs` / `cua-ink`**（无需 MCP）
   - 实测可行（模型在一次脚本里循环调 `pi-cua.mjs key/type` 完成输入保存）。但每次 `node pi-cua.mjs` 约 550ms 进程开销，
     且跨 `bash` 调用不共享官方会话（元素索引/坐标帧绑定跨进程失效），适合独立键盘序列或跨进程 `act_batch`。
3. **不推荐：官方 `node-repl-host` 自带 MCP `js` 工具**
   - 官方 server.js 只暴露单个 `js` 工具，每次调用创建全新 Node worker 内核（`finally { session.dispose() }`），需每次重新
     bootstrap `agent` 绑定；放进 pi codemode 会形成 QuickJS→Node 双层代码沙箱嵌套且每次状态清零。

### 26.3 本机交互冲突修正

- `kwin.rs` 窗口几何列表排除 `cua-ink-overlay`（`applicationName`/`desktopFileName` 设为该值）：避免画屏的全屏透明置顶层
  被 `top_pid_at` 误判为遮挡窗口（曾实测导致 `click` 报 `window at point does not match expected_pid`）。
- `click` 坐标回落路径在目标点被其他窗口遮挡且给了 `expected_pid` 时，先 `activate_window_by_pid` 激活目标窗口到前台，
  重新读取几何并复核，复核仍不匹配才 fail-closed。
- `act_batch` 支持顶层可选 `app_ref`：执行前通过 KWin 激活目标应用窗口到前台，避免多窗口下打进错误焦点窗口。

### 26.4 接入方式（按需手动配置，默认不改动用户全局配置）

`~/.pi/agent/mcp.json`（或项目 `.pi/mcp.json` 配合项目信任）：
```json
{
  "mcpServers": {
    "cua": {
      "type": "stdio",
      "command": "/usr/bin/node",
      "args": ["/opt/helloworld/zcode/scripts/cua/cua-mcp-server.mjs"],
      "env": { "ZCODE_CUA_PERMISSION_BROKER_SOCKET": "/tmp/zcode-cua-linux-helper-1000.sock" },
      "exposure": "codemode",
      "timeout": 120,
      "description": "Local Linux CUA (element/coordinate control, batch actions, overlay ink)."
    }
  }
}
```
可选在 `settings.json` 设 `"codemode": { "mode": "only" }` 让模型只通过 codemode 编排工具；手机/多会话并行时
物理输入抢占对全部客户端一视同仁生效。测试命令：`pnpm test:selfhost:cua-mcp`。

## 27. pi 原生插件（pi-package）接入方案与 MCP 对比实测（2026-12-31）

### 27.1 插件包位置与机制

插件包位于 `scripts/cua/pi-package/`（标准 pi-package 目录，与 `pi-pdf-rag` 同构）：
- `package.json`：`"pi": { "extensions": ["./extensions/cua.ts"], "skills": ["./skills"] }`，宿主包 `typebox` / `@earendil-works/pi-coding-agent` 以 `peerDependencies: "*"` 声明（严禁在包内放置 `node_modules` 物理副本）。
- `extensions/cua.ts`：在 pi 主进程内直接 `import` 官方 `createComputerUseRuntime`（懒加载单例），不另起 MCP 子进程；
  注册 7 个工具 `cua__list_apps / cua__get_app_state / cua__left_click / cua__type_text / cua__press_key / cua__act_batch / cua__ink`：
  - 均设 `exposure: "codemode"`、`namespace: { name: "cua", ... }`、`executionMode: "sequential"`、`outputSchema`；
  - `outputSchema` 使 codemode 脚本直接拿到 `structuredContent` 对象本体（`s.elements`、`s.image`），失败时同样返回 `{ ok:false, ... }` 而不向脚本抛异常；
  - 工具结果 `image` 字段是 `{type:'image', data, mimeType}`，脚本调 `image(s.image)` 即可展示截图；
  - `preflightStep` 在扩展异步工厂内提前 `await import` 绑定，确保任何工具在 `getRuntime()` 之前调用都有安全门；
  - `session_start` 自动激活内置 `codemode` 工具（可用 `CUA_PI_NO_AUTO_ACTIVATE_CODEMODE=1` 关闭）；`session_shutdown` 自动 `dispose()`。
- `skills/cua/SKILL.md`：提供桌面任务编排规则（多步合并进同一脚本、脚本内 `.find()` 选元素、`image(s.image)` 展示截图、`act_batch` 字段规范与 `user_takeover` 处理）。
- 另注册 `/cua-status` 命令检查 helper 连通性。

### 27.2 pi 原生扩展与 MCP 接入的关键机制差异（源码核实）

1. **codemode 激活规则**：内置 `codemode` 工具默认 `defaultActive: false`（`extensions/codemode/index.ts` 注释明确）。只有**内置 MCP 扩展**会因 `autoEnableCodemode`（默认 true）在存在 `exposure: "codemode"` 的 MCP 工具时自动激活 `codemode`；**普通扩展注册的 `exposure: "codemode"` 工具不会自动激活 `codemode`**。原生扩展必须在 `session_start` 调 `pi.setActiveTools` 激活，或要求用户配 `"defaultTools": ["+codemode"]`。（实测遗漏时模型报告「当前会话未暴露 codemode 主工具」并退回 `bash`。）
2. **inlineBudget 默认 0**：`codemode.inlineBudget` 默认 `0`，此时 `<codemode>` 提示区只列命名空间一行摘要（如 `- cua: ...`），模型须先写一轮脚本 `return await api(...)` 查签名。
   - 配置 `"codemode": { "inlineBudget": 1500 }` 后，插件包 7 个工具的内联 TS 签名（含 `outputSchema` 返回类型，约 1.4k tokens）可全部内联进提示词，模型无需先跑 `api()` 即可写脚本。
   - MCP 工具的返回类型经 pi 包装为 `{ content, structuredContent, isError }`，7 个工具的内联声明约需 `inlineBudget: 4000` 才放得下。实测 `inlineBudget: 2500` 放不下时内联签名被整体挤掉，模型在未先查 `api()` 的情况下转向了 `bash`/`write` 绕路，务必注意预算与签名体积匹配。
   - 工具 `promptGuidelines` 会拼进该工具的 codemode 声明：同一段长指引不要挂在全部 7 个工具上（会重复 7 遍），仅挂在 `get_app_state` / `act_batch` 入口工具即可。
3. **Codemode 脚本收到的返回值**（`extensions/codemode/execute.ts` `toScriptValue`）：
   - 工具声明了 `outputSchema` 且结果有 `structuredContent` 时：脚本收到 `structuredContent`（**即使 `isError: true` 也照常返回而不抛异常**）。
   - 对 pi 的 MCP 包装工具：`structuredContent` 就是 MCP 返回的 `{ content, structuredContent, isError }` 整个 CallToolResult 外壳，脚本需再取 `r.structuredContent.elements` 或 filter `r.content`；若 MCP server 未提供 `structuredContent`（如无输出参数的工具），MCP 工具在脚本侧会退化收到文本内容。插件原生工具则可始终保证结构化对象返回。

### 27.3 同任务 A/B 实测数据（`kimi-k3.2-flash`，单次样本）

任务：在指定 KWrite 窗口文件末尾新起一行输入指定英文 token、Ctrl+S 保存、截图确认并展示截图。两边均 `codemode.mode: "only"` 且内联签名开启：

| 方案 | 内联预算 | 模型顶层调用 | 模型轮次 | 提示词处理总量（input+cacheRead） | 端到端耗时 | 结果 |
|---|---|---|---|---|---|---|
| 原生插件包 | `inlineBudget: 1500` | **1 次 `codemode`**（0 次 `api()`） | 2 | **9.26k tokens** | **12.5s** | 一次脚本内完成 6 步，磁盘精确命中 |
| CUA MCP server | `inlineBudget: 4000` | 2 次 `codemode`（含 1 次 `api()`） | 3 | 12.68k tokens | 15.2s | 一次脚本内完成 6 步，磁盘精确命中 |

结论：
- **在 pi 内部长期使用，原生插件包略更合适**：无 MCP 子进程（省一个常驻 Node 进程及 stdio IPC 序列化），脚本拿到干净的 `structuredContent` 对象且错误不抛异常，自带 Skill 与 `/cua-status` 命令；配合 `inlineBudget: 1500` 能达到「单脚本、2 轮模型完成整段 GUI 任务」的最优形态。
- **MCP 版本同样保留价值**：跨客户端通用（任意 MCP 客户端均可连）、有 pi 原生 `/mcp` 管理与自动激活 `codemode`、子进程故障隔离。两者底层共用同一个 Rust CUA helper socket，可同时安装互不冲突。

### 27.4 安装方式（按需启用，默认不改用户全局配置）

在 `~/.pi/agent/settings.json` 的 `packages` 数组中加入插件包绝对路径（与 `pi-pdf-rag` 一致），并按需开启内联签名：
```json
{
  "packages": ["/opt/helloworld/zcode/scripts/cua/pi-package"],
  "codemode": { "inlineBudget": 1500 }
}
```
也可执行 `pi install /opt/helloworld/zcode/scripts/cua/pi-package` 写入 `packages`。安装后新开的 pi 会话（或执行 `/reload`）即可在 codemode 中使用 `cua` 命名空间工具与 `cua` 技能；MCP 方式（第 26.4 节）继续独立可用。

测试命令：聚合入口 `pnpm test:selfhost:cua`（依次运行 `pi-cua` 安全门测试、MCP server 协议测试、`pi-package` 离线契约测试与 Rust helper 线协议契约测试）；其中离线、不触碰桌面的子集可单独用 `pnpm test:selfhost:cua-pi-pkg` / `pnpm test:selfhost:cua-mcp` 运行。CUA 独立 `.mjs` 断言脚本与 SSH 专项一致，经 `package.json` 的 `test:selfhost:*` 运行，不放进 Vitest 用的 `scripts/selfhost-test-files.json`。

## 28. XWayland 与 Qt 应用兼容：AT-SPI 总开关确保、KWin 窗口目标兜底与稳定 window_id（2027-01-02 规格）

### 28.1 实测现象与根因

在 KDE Wayland 桌面用 VirtualBox（Qt X11/XWayland 应用，含管理器与虚拟机窗口）实测：

1. **系统 AT-SPI 总开关为关闭状态**：session bus 上 `org.a11y.Bus`（`/org/a11y/bus`）的 `org.a11y.Status.IsEnabled` 属性默认为 `false`（尽管 dconf/gsettings `org.gnome.desktop.interface toolkit-accessibility` 已为 `true`，KDE 会话不会像 GNOME session 那样去 `Set` 该属性）。此时 Qt5/Qt6 内置的 AT-SPI bridge 不激活、不注册控件树，AT-SPI root 只剩少数自行注册的应用。实测把 `IsEnabled` 设为 `true` 后，**正在运行中的** VirtualBox 管理器、两个 VirtualBoxVM、Telegram 等 Qt 应用立即动态注册到 AT-SPI root（root children 由 2 变为 21），`get_app_state` 随即能拿到完整菜单/工具栏/画布树，元素 bounds 经 KWin `clientGeometry` 校正后与窗口位置精确对齐。
2. **列表与观察的目标解析数据源不一致（产品缺陷）**：helper 的 `list_applications` 在 AT-SPI 列表之外合并了 KWin 窗口列表，因此把未注册 AT-SPI 的 VirtualBox 窗口 pid 列给了模型；但 `application_info` 与 `capture_app` 只查纯 AT-SPI `list_apps`（且过滤 `childCount <= 0`），导致按列表返回的 pid 调 `get_app_state` 报 `app not found (target app could not be resolved)`。这违背「列出的应用必须可观察」的基本契约，也使纯自绘、无 AT-SPI 的 X11/XWayland 程序（游戏、模拟器、`xeyes` 等）永远无法截图或用坐标点击。
3. **`window_id` 恒为 `null`**：导致客户端 surface 标识为 `unknown`，且窗口标题含动态文本（如 VirtualBox 运行状态或文档未保存标记）时，按标题匹配窗口的 delta 优化无法稳定命中。

### 28.2 规则与状态所有者

- **状态所有者**：自部署 Rust CUA helper 负责本 helper 会话内 AT-SPI 可用性的确保（仅将 AT-SPI 总开关置为开启，不改动 gsettings/dconf 文件，不碰输入）；KWin 仍是窗口几何与窗口存在性的权威来源，AT-SPI 是无障碍元素树的权威来源。
- **规则 R1 — 自动确保 AT-SPI `IsEnabled=true`**：
  - helper 启动时执行一次；并在应用列表与观察入口以 **10 秒节流**检查 session bus 的 `org.a11y.Status.IsEnabled`。
  - 若为 `false` 则通过标准 `org.freedesktop.DBus.Properties.Set` 设为 `true`，并最多等待 **400ms** 供运行中的 Qt bridge 动态注册；之后刷新一次 AT-SPI 应用列表。
  - 检查或设置失败仅记录内部降级，不阻断业务（继续走 KWin 窗口目标兜底）。
- **规则 R2 — 统一候选目标列表（AT-SPI 优先，KWin 窗口兜底）**：
  - 新增内部统一候选函数：先放 AT-SPI `list_apps`（`childCount > 0`）条目，再按 `pid` 补齐 KWin 普通窗口中尚未出现的 pid（`bname`/`path` 为空字符串表示「仅 KWin 窗口目标，无 AT-SPI 树」）。
  - `list_applications`、`application_info`、`capture_app` 必须使用同一候选集合进行名称/pid 解析；`list_applications` 对外返回字段与合并语义保持兼容。
  - `application_info` 对 KWin 兜底目标返回 `{pid, name, bundle_id: null, ...}`；只有候选集合与 KWin 中均不存在时才返回 `element_unavailable`（`message: "app not found (target app could not be resolved)"`，`details.action_sent: false`）。
- **规则 R3 — 无 AT-SPI 窗口的可观察与可点击**：
  - `capture_app` 对 `bname` 为空的目标：跳过 AT-SPI 遍历，`elements` 返回 `[]`，窗口标题与 `window.bounds` 取 KWin 对应窗口的 `caption` 与 `clientGeometry`（屏幕逻辑坐标，`coordinate_space: "screen"`、`coordinate_source: "kwin-client-geometry"`），截图裁剪、缩放契约（`pointer` + `frame_pixel_projection_v1`）照常执行。
  - 对有 AT-SPI 但 `wbounds` 无效（宽高 `<=0`）而 KWin `clientGeometry` 有效的窗口，也用 KWin `clientGeometry` 作为窗口 bounds 基准。
  - 对纯 KWin 兜底结果，在 `content` 附加说明（提示该窗口未暴露 AT-SPI 控件树，应根据截图使用屏幕逻辑坐标点击或键盘输入）。
- **规则 R4 — 稳定数字 `window_id`**：
  - KWin 脚本导出 `w.internalId`（可选第 8 列，解析保持向后兼容 7 列旧格式）。
  - helper 以 `internalId`（为空时退回 `pid:caption` 键）计算 FNV-1a 64 位哈希，映射到 `1..=2^52` 的正整数，写入 `capture_app.window.window_id` 与 `list_windows` 各项的 `window_id`，保证同一窗口跨标题变化稳定、不同窗口不冲突且符合闭源侧 `> 0` 校验。

### 28.3 验收场景

1. **开关自愈**：将 session bus `org.a11y.Status.IsEnabled` 设为 `false` 后调用 `capture_app`（目标为 Qt 应用 pid），helper 自动恢复 `IsEnabled=true`，并在后续观察中返回非空 AT-SPI 元素树与可用截图。
2. **VirtualBox 观察与点击**：三个 VirtualBox 窗口 `get_app_state` 均成功，`coordinate_space == "screen"`、`window_id` 为稳定正整数，菜单项 bounds 与窗口客户区左上角吻合；菜单元素点击与 `Escape` 关闭正常。
3. **纯 X11 无 AT-SPI 窗口（`xeyes`）**：出现在 `list_applications` 中；`application_info` 与 `get_app_state` 均成功，返回窗口截图、`window.bounds` 与 `window_id`，`elements` 为空数组；按截图逻辑坐标点击不报错且不落到其它窗口。
4. **负例**：对未在桌面存在的 pid（如 `999999`），`capture_app` / `application_info` 返回 `ok:false`、`code: "element_unavailable"`、`action_sent: false`，不崩溃、不误报成功。

### 28.4 追加实测根因：KWin `stackingOrder` 方向与 XWayland 激活抬升（2027-01-02）

在 `xeyes` / `xmessage`（X11/XWayland 纯自绘窗口）重叠场景下复核点击前置激活时发现两个既有 KWin 适配缺陷，一并修复：

1. **`workspace.stackingOrder` 是「从底到顶」，不是「从顶到底」**：
   - 实测数组末尾才是顶层（桌面 panel `plasmashell` 的非 normalWindow 位于末尾索引，当前活跃 normal 窗口位于靠后索引），而 `list_window_geometries` 原注释误以为是从顶到底，`top_pid_at` 从数组头部找第一个命中点——**找到的是该点最底层窗口而非最上层窗口**，导致坐标点击的 `expected_pid` 遮挡归属判定在多层窗口重叠时出错。
   - **规则**：`parse_window_geometries` 保持纯解析输入顺序不变；`list_window_geometries` 对外返回前反转列表，明确对外契约始终为「从顶到底」（顶层窗口排 `geoms[0]`）。
2. **KWin 脚本 `workspace.activeWindow = target` 赋值无效（no-op），`target.active = true` 抛只读异常**：
   - 在 KWin 6 Wayland 下，脚本内给 `activeWindow` 赋值会被防焦点窃取拦截且立即返回原活跃窗口；实测 `workspace.activateWindow` 不存在（`undefined`），而 `workspace.raiseWindow(target)` 为存在的函数。
   - 实测行为：`workspace.raiseWindow(target)` 能可靠把窗口抬升到普通窗口层叠最上方（z 序置顶，且 `xeyes` 等 XWayland 窗口同样有效），但对未激活窗口不改变键盘焦点（`t.active` 仍为 false）；而 X11 通道 `xdotool windowactivate <XID>`（本机已安装 `/usr/bin/xdotool`，helper 环境自带 `DISPLAY`/`XAUTHORITY`）能成功激活 XWayland 键盘焦点。
   - **规则**（`activate_window_by_pid`）：
     a. 先用 KWin 脚本对目标窗口取消最小化并调用 `workspace.raiseWindow(target)` 抬升层叠；
     b. 若抬升后 `target.active` 尚不为 true 且环境有 `DISPLAY`，追加非阻塞 `xdotool windowactivate`（XID 来自 `xdotool search --onlyvisible --pid <pid>`）激活 X11/XWayland 键盘焦点；
     c. 坐标点击在激活抬升后仍以**修正后的顶层优先 `top_pid_at`** 复核目标点归属，复核不通过才 fail-closed 拒绝发送事件（防误点其它窗口）。

## 29. 面向 VBox 等复杂窗口的操作精度增强：坐标口径对齐、屏幕坐标目标与图片坐标网格（2027-01-02 规格）

### 29.1 背景与痛点（实测确认）

1. **坐标口径两套且插件描述写错**：闭源 `left_click({target:{type:'coordinate', x, y}})` 的 `x, y` 实际语义为 **最近一次带截图观察所返回图像上的像素坐标**（源码 `projectFramePixelToPointer`：`screen = pointer.x + (x + 0.5) * (pointer.width / deliveredWidth)`，要求整数且 `0 <= x < imageWidth`）。pi-package 此前描述误写为「屏幕逻辑坐标」，且返回的 `s.elements[i].bounds` 又是屏幕逻辑坐标；而 `act_batch` 的 `point` 也是屏幕逻辑坐标，模型极易混用导致点偏或越界。
2. **换算信息缺失**：`get_app_state` 的 `structuredContent` 只有 `elements`/`treeText`/`image`（base64），没有窗口屏幕矩形 `windowBounds` 与图片像素尺寸 `imageWidth/imageHeight`，模型在脚本内做坐标换算需自行解析 PNG 头，容易出错。
3. **客户机纯视觉定位缺标尺**：VirtualBox 客户机内部在宿主机 AT-SPI 里只是一块 `canvas`（无内部控件树），且 1864px 宽窗口截图被缩略到 1280px 宽，纯肉眼估像素坐标误差约 ±10～20px，缺直观读数手段。
4. **AT-SPI 噪音与瞬时 `window_id` 回退**：Qt 应用大量 `filler` 容器与空列表项增加树长度与 D-Bus 读取开销；KWin 脚本偶发超时返回空 `geoms` 时 `window_id` 曾瞬时回落为 `null`。

### 29.2 规则与接口契约

- **规则 R1 — 坐标口径明确与三态目标支持**（仅改 pi-package `cua.ts`，不改官方 runtime）：
  - `left_click` 的 `target` 支持三种形式并在 description 中明确区分：
    1. `{type:"element", index}`：按最近一次观察的元素索引点击；
    2. `{type:"coordinate", x, y}`：`x, y` 为**最近一次带截图 `get_app_state` 返回图片上的像素坐标**（整数，范围 `0..imageWidth-1`、`0..imageHeight-1`）；未显式指定 `strategy` 时默认注入 `strategy: "event"`（纯坐标注入，避免命中重叠 filler 的 AT-SPI 动作）；
    3. `{type:"screen_coordinate", x, y}`：插件扩展形式，`x, y` 为**屏幕逻辑坐标**（可直接取 `bounds` 中心）；插件根据该 `app_ref.pid`（无 pid 时取最近一次）最近一次带图观察的 `windowBounds` 与 `imageWidth/imageHeight` 换算为 `coordinate` 后调用官方 `left_click`；无可用截图帧或缺少窗口几何时返回 `ok:false, actionSent:false`（不抛异常、不发送输入）。
  - 屏幕坐标 `(sx, sy)` → 图片像素 `(ix, iy)` 公式：`ix = round((sx - wx) * imageWidth / ww)`，`iy = round((sy - wy) * imageHeight / wh)`，并 clamp 到图片有效范围内；`overlay_grid` 绘制网格前后图像尺寸不变，因此网格图上的读数直接传给 `coordinate` 无需换算。
- **规则 R2 — 观察与动作返回补齐几何字段**：
  - `get_app_state` 的 `structuredContent` 新增 `windowBounds`（4 元素屏幕逻辑矩形，取 `window.bounds` 或主 frame 元素 bounds，缺失为 `null`）、`imageWidth`、`imageHeight`（整数像素，无截图时为 `null`）。
  - `windowBounds/imageWidth/imageHeight` 同时用于插件内部的 `screen_coordinate` 缓存换算；插件 `CUA_NAMESPACE.instructions` 同步写清坐标规则。
- **规则 R3 — 纯图片叠加的坐标网格 `overlay_grid`**：
  - `get_app_state` 新增可选参数 `overlay_grid: boolean`（默认 `false`）。插件在调用官方 runtime 前将其从参数中剥离（官方 schema 为 strict，不可透传）。
  - 为 `true` 且返回了 PNG 截图时，由插件用纯 Node（`zlib` + 纯 JS PNG 解码/编码，无第三方依赖）在**返回给模型的图像数据上**绘制：50px 浅线、100px 主线（半透明），并沿上边缘与左边缘标注 **图片像素坐标数字**（5×7 点阵字放大 2 倍、黑底黄字确保明暗背景可读）。**绝不向真实桌面或屏幕画任何内容**。
  - 网格叠加后 `imageWidth/imageHeight` 与原图完全一致，`treeText` 末尾附一行简短说明提示网格数字即图片像素坐标。非 PNG 或解码失败时降级返回原图并附说明，不让观察失败。
- **规则 R4 — AT-SPI 树降噪与 window_id 韧性**：
  - Rust helper `walk` 遇到 `role` 为 `filler` 的节点时：跳过动作/extents/value 的第二波查询且不将其加入 `elements`/`lines`，仍以相同 `depth` 递归遍历其子节点（压平纯布局占位层，不改变有效控件的相对顺序；不改动 `list item` 等有语义角色）。
  - `capture_app` 的 `window.window_id` 在 KWin 几何短暂获取不到（`kwin_geom == None`）时，回退为基于 pid 的稳定哈希 `stable_window_id("pid:<pid>")` 而非 `null`，保证同一应用窗口身份不抖动。

### 29.3 验收场景

1. **网格纯函数测试**：合成 RGBA PNG 经解码/编码往返尺寸与像素正确；叠加网格后 PNG 尺寸不变、像素中心区域含网格线/标签像素。
2. **离线插件契约测试**：`get_app_state` 传 `overlay_grid` 时官方 runtime 收到的参数不含 `overlay_grid`；`screen_coordinate` 正确换算为 `coordinate` 且默认 `strategy="event"`；无截图缓存时 `screen_coordinate` 返回 `ok:false` 不抛异常。
3. **真实 VirtualBox 验收**：
   - 管理器 `get_app_state` 树中不再出现 `filler` 行，窗口矩形与 `imageWidth/imageHeight` 返回正确；
   - 开启 `overlay_grid:true` 观察客户机 Windows11 窗口，返回图像含清晰网格与坐标标签，按网格读数执行安全的客户机视觉点击（如桌面右键菜单打开→Esc 关闭）落点准确。

### 29.4 实机验收结果（2027-01-02 实测）

1. **离线测试**：`scripts/test/selfhost-cua-pi-package.mjs` 扩展验证通过：`overlay_grid` 不透传给官方 `get_app_state`、返回 `windowBounds/imageWidth/imageHeight` 准确、网格前后图片尺寸不变、`screen_coordinate` 换算为 `coordinate` 且默认 `strategy="event"`、无缓存帧时不派发点击并返回 `ok:false`。
2. **生产实机验收**：
   - 生产 helper 从 `/usr/local/bin/cua-linux-helper` 运行新二进制（PID `1603049`）；VirtualBox 管理器 AT-SPI 树 `filler` 数量由原来十余个降为 **0**（总元素 75→64），`window_id` 稳定非空。
   - 管理器 `screen_coordinate`：以屏幕逻辑坐标 `(461, 232)`（`帮助(H)` bounds 中心）点击成功弹出帮助菜单，读到 `内容(C)...`、`在线文档(O)...` 等菜单项，按 Esc 后元素数回到 64。
   - 客户机视觉网格定位：对 Windows11 客户机（窗口 `1864×1020` 屏幕矩形、图片 `1280×700`）开启 `overlay_grid:true` 返回无损 PNG，网格与像素坐标标签清晰可读；读取图片像素坐标 `(22, 666)` 用 `left_click` `coordinate`（默认 `strategy="event"`）点击，Windows11 **开始菜单成功弹出**，随后 `press_key Escape` 干净关闭，客户机桌面与 cmd 窗口完全恢复原状。
   - 经验边界（已写入 `skills/cua/SKILL.md` 第 7 条）：VirtualBox 未聚焦窗口的第一次坐标点击常被「聚焦虚拟机窗口」消费；宿主全局快捷键（如 `Alt+F2`）会被宿主机拦截。另注：官方 runtime 内部 `ActionSettler` 定时器带 `unref()`，在缺少其它活跃句柄的裸独立脚本里顶层 `await` 可能触发 Node `unsettled top-level await`（退出码 13）；pi 主进程常驻 TUI/网络句柄，不受影响。

## 30. 桌面多应用实测问题修复：KWin 几何毫秒级缓存、坐标越界 fail-closed 与边界提示（2027-01-02 规格）

### 30.1 背景（9 个真实应用全量实测结论）

对桌面上的 Winc（Electron）、VS Code（Electron）、KiCad（wxWidgets）、VirtualBox 管理器与 2 台客户机、Telegram（Qt6 Wayland 托盘）、LocalSend（Flutter `--hidden` 托盘）、plasmashell 全量实测后确认：

1. **KWin 几何查询贴着 500ms 超时悬崖**：`run_script_sync` 每次调用重新 spawn `journalctl --user -f` 并等待其连接就绪，实测 `journalctl` 冷启动就绪需 322～500ms（而 3 次 `gdbus` 合计仅约 24ms），导致 `list_windows`/`application_info`/`capture_app` 耗时 350～500ms；官方 runtime `resolveTargetAppDisplay` 调用 `application_info` 的超时恰为 500ms，存在高负载随机超时风险。
2. **`screen_coordinate` 越界静默 clamp 引发误点**：KiCad 顶部菜单栏项角色为 `menu`（`bounds=[700,246,70,31]`），下拉菜单内隐藏同名项 `bounds=[0,0,0,0]`。模型误选隐藏项后屏幕坐标 `(0,0)` 被 `screenToImagePoint` clamp 到图片左上角 `(0,0)`，换算回屏幕落在窗口左上角 `(364,246)`（`文件 (F)` 菜单处），实际点开了错误的菜单。
3. **菜单/Electron/托盘边界提示不足**：
   - KiCad 下拉菜单打开后 `press_key` `Escape`（带/不带 `app_ref`）均无法关闭菜单；点击下拉框外的空白状态栏/面板区域可立即干净关闭。
   - Electron 应用（VS Code 树仅 2 个元素、Winc 为 0 个）运行中切换 AT-SPI `IsEnabled` 无法开启渲染进程树（仍可用截图+坐标/快捷键，`ctrl+shift+p` 与 Esc 均正常）。
   - `list_apps` 混入托盘进程（Telegram、LocalSend），未标识是否有可见窗口，且 `list_apps` 官方输出不含窗口标题，多窗口同类应用难区分。

### 30.2 规则与接口契约

- **规则 R1 — KWin D-Bus bridge 与常驻几何缓存**：
  - helper 启动时（除非 `ZCODE_CUA_KWIN_BRIDGE_DISABLE=1`）在**独立后台线程 + 独立 current_thread tokio runtime** 启动 `zbus` session bus 服务：接口 `org.zcode.CuaKwinBridge`，路径 `/org/zcode/CuaKwinBridge`，总线名默认 `org.zcode.CuaKwinBridge`（可用环境变量 `ZCODE_CUA_KWIN_BRIDGE_BUS` 覆盖以隔离测试实例）。
  - 接口方法：`set_geometries(json: String)`（宏映射为 `SetGeometries`）、`report_result(marker: String, lines_json: String)`（映射为 `ReportResult`）、`ping() -> String`（映射为 `Ping`）。
  - 常驻 KWin 脚本（路径 `$XDG_RUNTIME_DIR/zcode-cua-kwin-bridge[-suffix].js`，`pluginName` 固定且按总线名后缀区分）：
    - 通过 `loadScript(path, pluginName)` 幂等加载（先 `unloadScript(pluginName)` 清理同名旧脚本），`start()` 启动。
    - 监听 `workspace.windowAdded/windowRemoved/windowActivated/currentDesktopChanged/screensChanged` 及每个窗口的 `frameGeometryChanged/clientGeometryChanged/captionChanged/minimizedChanged/activeChanged`（全部用 `typeof` 检查后连接），信号回调仅置 `dirty = true`。
    - 常驻 50ms `QTimer` 存于**脚本全局作用域变量**（防止 QJSEngine GC 回收无引用定时器）：当 `dirty` 为 true 或距上次推送 ≥1000ms 时执行 `push()`。
    - `push()` 按 `workspace.stackingOrder` **倒序**（输出顺序即**从顶到底**，与 `list_windows` 约定一致）收集 `w.normalWindow` 窗口，字段顺序为 `[resourceClass, caption, pid, fx, fy, fw, fh, cx, cy, cw, ch, minimized01, active01, internalId]`，经 `JSON.stringify` 后通过 `callDBus` 推送给 `SetGeometries`。
  - `list_window_geometries()` 热路径直接读进程内 `RwLock` 缓存（`last_update` 3 秒内新鲜即返回克隆，空桌面空列表同样算新鲜）；过期时等待最多 350ms，仍过期则限流重载脚本（10s 内最多一次）再等 400ms；全部失败回退旧 `journalctl` 路径并 `reverse()` 为从顶到底。
  - 一次性 KWin 脚本（`activate_window_at` 等）在 bridge 可用时改用 IIFE 局部 `function print(s)` 捕获行并调用 `ReportResult(marker, JSON.stringify(lines))` 回传，不走 `journalctl`；加载时显式传 `pluginName`（`zcode_once_*`），结束时 `unloadScript(pluginName)` 卸载（旧代码 `unloadScript` 传数字 id 存在参数类型不符无法卸载隐患，一并修正）；超时 600ms 或 bridge 不可用回退旧 `journalctl` 实现。
  - helper 收到 `SIGTERM`/`SIGINT` 时通过专用信号等待线程调用 `unloadScript(pluginName)` 卸载常驻脚本后退出，不在 KWin 里残留后台脚本。

- **规则 R2 — `screen_coordinate` 越界 fail-closed**：
  - `screenToImagePoint(sx, sy, winBounds, imgW, imgH)`：当 `sx` 不在 `[winBounds[0], winBounds[0]+winBounds[2]]` 或 `sy` 不在 `[winBounds[1], winBounds[1]+winBounds[3]]` 内时返回 `null`（仅对窗口内点保留像素舍入范围保护），绝不把窗口外坐标 clamp 到边缘像素。
  - 插件 `left_click` 收到 `screen_coordinate` 时：无缓存帧返回 `ok:false, actionSent:false`；有缓存但坐标超出窗口矩形返回明确的越界拒绝消息（`ok:false, actionSent:false`，`isError:true`），**绝不调用官方 runtime 派发点击**。

- **规则 R3 — 可见窗口标识与边界经验入技能说明**：
  - helper `list_applications` 输出项新增 `has_visible_window`（KWin 可见几何窗口为 `true`，AT-SPI-only 托盘/隐藏进程为 `false`）与 `window_title`（KWin 项为窗口 caption，其余 `null`）。
  - 插件 `cua__list_apps` 合并官方 `list_apps` 与 helper `list_applications`（通过 `callHelperSocket` 直连，失败降级为 `hasVisibleWindow: true` 不影响原功能），每项输出 `{pid, name, active, hasVisibleWindow, windowTitle, ...原字段}`。
  - `SKILL.md` 与 `CUA_NAMESPACE.instructions` 增加简明规则：`hasVisibleWindow:false` 为托盘/隐藏进程（无可见窗口坐标）；GTK/wxWidgets 菜单 Esc 关不掉时点击下拉框外窗口空白区关闭，点顶部菜单栏只选 `bounds` 非零且与窗口顶部 `y` 对齐的 `menu` 角色项；Electron 应用树只有 0–2 个节点时直接用截图+`overlay_grid`+快捷键操作，不重试找索引。

### 30.3 验收场景

1. **性能与正确性**：`list_windows`/`application_info` 热路径延迟从 350–500ms 降至 <10ms（实测目标 <5ms）；连续与动态变化（新开/移动/关闭窗口后 1.5s 内）几何缓存与实际 KWin 窗口一致，从顶到底顺序正确。
2. **零误触**：`screen_coordinate` 传入 `(0,0)`（在窗口外）及隐藏子项 `bounds` 中心时返回 `ok:false` 且不产生鼠标点击，光标坐标不变。
3. **隔离测试不干扰生产**：契约测试使用独立 `ZCODE_CUA_KWIN_BRIDGE_BUS`，测试 helper 结束后 KWin 内不残留对应 `pluginName` 脚本。
4. **托盘标识**：真实桌面 `cua__list_apps` 对 Telegram/LocalSend 返回 `hasVisibleWindow: false`，对 VS Code/Winc/KiCad/VBox 返回 `true` 并附真实 `windowTitle`。

### 30.4 实机验收结果（2027-01-02 实测）

1. **性能**：生产 helper 平滑更新后（生产 server 未重启）：
   - `list_windows` 热查询 socket 往返 **6.2～7.0ms**（修复前 307～500ms）；
   - `application_info` socket 往返 **4.9～5.6ms**（修复前 350～501ms，不再逼近官方 500ms 超时）；
   - 契约测试隔离实例热路径 `list_windows`×2 + `application_info` 整批（含建连认证）实测 **24～31ms**。
2. **动态缓存新鲜度**：用临时 `xmessage` 窗口实测——已映射窗口进入缓存额外等待 **31ms**，窗口移动后新几何缓存收敛 **30ms**（信号驱动防抖推送），关闭窗口最迟 **~1.06s** 收敛（受 1s 心跳保底上界约束）。
3. **越界 fail-closed**：对 KiCad（窗口矩形 `[364, 246, 1248, 648]`）传 `screen_coordinate` `(0,0)` 与 `(-20,9999)`，两次均返回 `ok:false, actionSent:false` 及明确拒绝说明，测试前后光标位置均为 `(349, 885)` **完全未动**，KiCad 未弹出任何菜单。
4. **可见窗口标识**：真实桌面 `cua__list_apps` 返回 VS Code/Winc/KiCad/VBox×3 及 `plasmashell`（`桌面 @ QRect(...)`）`hasVisibleWindow: true` 且带正确 `windowTitle`；Telegram 与 LocalSend（托盘）`hasVisibleWindow: false`。
5. **脚本清理**：helper 收到 SIGTERM 时正确卸载常驻 KWin 脚本并删除 `/run/user/1000/zcode_cua_kwin_bridge.js`（新 helper 启动后立即重建）；契约测试使用独立总线名并在清理时同步 `unloadScript`，不残留 KWin 测试脚本。
6. **门禁**：`cargo test --offline --release` 30 项通过；`pnpm test:selfhost:cua` 四组全部通过；`pnpm typecheck` exit 0；`pnpm architecture:check --changed` 0 violations；`pnpm lint` 0 error（540 既有 warning）。

## 31. 操作路径解耦与性能提速：插件直连快路径 + helper 执行/截图底层优化（2027-01-02 规格）

### 31.1 实测瓶颈结论（spec 第 31 节设计依据）

实测数据（见 `/opt/helloworld/agentTmp/cua-perf-study-20270102/` 归档）证明：底层 portal 按键注入仅 0.6～1.4ms、KWin 几何缓存已 5～7ms，耗时几乎全部集中在中间包装层与观察链路：

1. **官方闭源 runtime 固定等待与连接放大**：每次 `rt.execute` 串行新建 3 个 socket 连接（`application_info` 显示上下文 + `capture_app` 等），每个新连接先花 ~10ms `authenticate`（helper 在读第一行前做 AT-SPI D-Bus 初始化）；`ActionSettler` `postActionMs=300ms` 在动作前后各睡一次，树未变化时再触发 `observationBaseMs=1000ms`（上限 5s）稳定性轮询。同负载 3 次按键+观察：插件默认路径 **3583ms**，helper 原生 `act_batch` + 一次观察 **210ms**。
2. **helper 内部可消除的固定开销**：`focus_app_for_input` 在目标窗口已聚焦时仍 `activate_window_by_pid` 并固定 `sleep(120ms)`（导致 `press_key_to_app` 150ms vs 纯 `press_key` 1ms）；原始坐标点击前每次执行 `activate_window_at` 一次性脚本；截图时无论是否被遮挡都跑 `raise_window_for_capture`/`restore_after_capture` 两次一次性脚本，且 `crop_png` 每次 spawn `gst-launch-1.0` 子进程写删 `/tmp` 两个临时文件做裁剪（额外 70～220ms）；`walk` 兄弟节点串行递归（180 元素 ~95ms）；`ensure_atspi_enabled` 每次调用都发 D-Bus `get_property`。
3. **重复快照计算**：helper `capture_app` 已返回 `snapshot_mode`（`full`/`delta`/`no_change`）、`changes`、`state_id` 与全量 `elements`，官方 runtime 再算一遍全量指纹 diff。

### 31.2 状态所有者与架构边界

- **状态所有者**：
  - 插件侧 `fast-runtime.mjs`（纯 `.mjs` 模块）持有两条常驻 Unix socket 连接（`action` 动作通道严格串行队列，`read` 观察通道独立互不阻塞；断线自动重连，但**已发出的请求绝不自动重放**）。插件侧持有按 `pid` 的最近一次观察缓存（`elements` 索引、`native` token、`bounds`、`pointerRect` 屏幕投影矩形、`imageWidth/imageHeight`）。会话结束（`session_shutdown`）或切换回官方模式时关闭连接。
  - 不在闭源包（`node-repl-host/server.js`）打任何补丁；保留环境变量 **`CUA_PI_OFFICIAL_RUNTIME=1`**：置为 `"1"` 时插件 `get_app_state`/`left_click`/`type_text`/`press_key` 全部回退原 `rt.execute` 路径（用于 A/B 对照和紧急回退）。
- **接口契约（保持对外工具 schema 与默认语义不变）**：
  - `get_app_state`：返回字段与第 29 节一致（含 `windowBounds`、`imageWidth`、`imageHeight`、`image`；`overlay_grid:true` 继续叠加在返回图片上，坐标直接读网格）。坐标投影以 helper `capture_app` 返回的 `pointer` 矩形（raster 对应的屏幕逻辑矩形，缺失回退 `window.bounds`）与图片像素尺寸做线性换算（与官方 `projectFramePixelToPointer` 公式一致）。
  - `left_click`：`target` 三种形式含义不变。`element` 索引从插件最近一次该 `pid`（未指定则最近一次）的观察缓存解析，先尝试 AT-SPI 原生 `element_perform_action`（`{native, action:"Press"}`，无需抢前台焦点）；若失败且响应 `details.action_sent !== true`（确认未发出鼠标事件）或元素无 native，回退到该元素非零 `bounds` 中心的屏幕坐标点击（`click` 带 `expected_pid` 遮挡保护）；索引不存在返回 `ok:false, actionSent:false` 并提示先观察。
  - `return_state` 语义与默认值：`compact`（默认）/`full`/`none` 不变；`compact`/`full` 在动作成功后由插件做极短自适应 settle（点击类 80ms、键盘/文本类 30ms）后通过 `read` 通道调一次 helper `capture_app`（`compact` 不带截图，`full` 带截图）构造紧凑状态；`treeText` 在 `snapshot_mode === "no_change"` 时只输出简短未变化提示，避免全树刷屏；`actionSent` 取动作返回的 `action_sent`，`effectEvidence` 由前后 `state_id`/`snapshot_mode` 推导。动作失败（`r.ok === false`）直接返回失败详情，不自动追加观察。
  - `act_batch`：新增可选 `return_state`（`"none"` 默认保持现有兼容、`"compact"`、`"full"`）与可选 `include_screenshot`；当 `return_state !== "none"` 且给了 `app_ref`（或解析出 pid）时，批执行结束后在同一次工具调用内附带返回 `elements`/`treeText`/`snapshotMode`（`full` 时含 `image`），减少一轮模型往返。
  - 安全边界：`left_click`/`type_text`/`press_key` 仍先过 `preflightStep`（退出快捷键拒绝等）；底层 `click` 保留 `expected_pid` 遮挡复核，`press_key_to_app`/`type_text_to_app` 保留焦点与 `user_takeover` Permit 保护；`screen_coordinate` 越界仍 fail-closed。

### 31.3 helper Rust 底层优化规则（方案 B）

1. **聚焦缓存免盲睡**：`focus_app_for_input` 先用内存 KWin 几何缓存判断该 `pid` 是否有 `focused && !minimized` 窗口：已聚焦直接返回 `Ok(pid)`（0ms sleep）；未聚焦才调 `activate_window_by_pid`，随后每 15ms 轮询缓存 `focused` 位，命中即提前返回（上限 150ms 到点放行，不破坏原容错）。原始坐标点击 `do_click_step` 若目标点已在当前最顶且已聚焦窗口内则跳过 `activate_window_at` 一次性脚本；`expected_pid` 遮挡恢复路径的固定 150ms sleep 改为缓存轮询提前命中（上限 200ms）。
2. **纯内存 PNG 裁剪与无遮挡免 raise**：`png = "0.18.1"`（离线 cache 已有），`crop_png` 改为进程内解码（统一转 8-bit RGBA）、按 margins `(l, t, r, b)` 精确裁剪（输出宽高严格 `W-l-r`、`H-t-b`）、编码 PNG 字节返回（零子进程、零临时文件）。`capture_app` 截图前检查 `all_geoms` 中位于目标窗口之上（从顶到底数组索引更小）的其他 pid 非最小化窗口 client 矩形是否与目标 client 矩形相交：完全无遮挡时跳过 `raise_window_for_capture` 与 `restore_after_capture`，有遮挡才走原抬升/恢复流程。
3. **`walk` 浅层有界并发保序**：`walk` 内部返回局部 `WalkCtx` 并由父层按子索引合并；在子节点数 > 1 时用同任务内 `poll_fn` 协作并发采集兄弟子树（子任务持独立局部 `WalkCtx`，不跨线程、不占用阻塞信号量，嵌套并发无死锁；每层批大小 8 限流），按原 `child_specs` 顺序合并到父 `WalkCtx` 并按 `MAX_ELEMENTS` 截断，保证元素索引顺序与旧串行实现一致。
4. **连接懒加载 AT-SPI 与权限缓存**：`handle_conn` 内按需（首次业务 dispatch 前）创建 `AccessibilityConnection` 并调一次 `ensure_atspi_enabled`；`authenticate`/`ping`/`broker_info` 不触发 D-Bus 初始化。`ensure_atspi_enabled` 增加 60s 进程级成功缓存，60s 内直接返回不发 D-Bus 查询。

### 31.4 验收场景

1. **单元与离线测试**：`crop_png` 纯内存裁剪尺寸与像素精确（编码→解码往返像素断言）；`walk` 并发合并顺序与索引一致性单测；插件离线契约测试覆盖直连快路径（假 helper socket）与 `CUA_PI_OFFICIAL_RUNTIME=1` 回退路径均通过；原线协议契约测试与 `test:selfhost:cua` 全绿。
2. **性能实测对比（同机真实桌面）**：单步 `press_key`/`left_click` `compact` 耗时从 ~800～1200ms 降至 <150ms；连续 3 次动作+观察总耗时从 ~3583ms 降至 <400ms；`press_key_to_app` 在窗口已聚焦时 <10ms；截图 `capture_app`（无遮挡）耗时显著下降且无临时文件产生；`authenticate` 热响应 <2ms。
3. **精度与安全回归**：真实窗口（KWrite 临时文件）中文输入、元素点击/坐标网格点击落点准确，退出快捷键拦截仍生效，`user_takeover` 物理输入抢占仍生效；`act_batch` 默认返回与新增末尾观察字段正确；`CUA_PI_OFFICIAL_RUNTIME=1` 路径正常工作。

### 31.5 实机验收结果（2027-01-02 实测）

1. **插件直连快路径（生产新 helper + 临时 KWrite 真实输入验收）**：
   - 元素 `left_click`（`return_state:"none"`）实测 **15ms**（原官方路径约 500～1200ms）；`press_key` `none` **1ms**；`coordinate` 点击 `none` <1～2ms。
   - `ctrl+s` 保存 + `compact` 元素树回传 **59ms**（原路径约 800～1300ms）；连续 3 次动作含中文的 compact 链路中中文因走 Klipper 剪贴板还原（固定 ~350ms 保护窗）单次 `type_text` compact 约 **440ms**（纯按键/快捷键 compact 为 59ms 量级）。
   - 重复 `get_app_state({include_screenshot:false})` 命中无变化仅 **21ms**，`snapshotMode:"no_change"`，返回 `treeText` 仅 **51 字符**。
   - **`act_batch` 4 步（Ctrl+End → Return → 中文输入 → Ctrl+S）+ `return_state:"compact"` 末尾紧凑树一次调用耗时 484ms**，`completedSteps=4` 且带完整 `elements`，磁盘文件精确落盘。
2. **精度与回归验证**：中文连续输入（`Alpha 中文一` / `Beta 中文二` / `Gamma 第三行`）落盘逐字正确无丢字重复；compact 无截图观察不覆盖上次截图投影缓存修复后，`coordinate` 图片像素点击精确定位到第 1 行字符间（实测文本插入位置精确）。`screen_coordinate` 越界拒绝、退出快捷键 `preflightStep` 拦截、`user_takeover` 物理输入抢占保护均保留。
3. **helper 底层优化实测**：新 socket `authenticate` 懒初始化响应 **0.06ms**（原 ~10ms）；已聚焦窗口 `press_key_to_app` **0.4ms**（原 150ms）；纯内存 `png` 裁剪 + 无遮挡免 raise 后截图额外开销从 70～220ms 降到 **~20ms**；KWin 窗口缓存桥未遮挡时跳过 raise/restore 不再抖动窗口 keepAbove。
4. **兼容与回退**：ZCode 闭源官方 runtime（`rt.execute` 直连新生产 helper）带截图 `get_app_state` **126ms**、纯按键 `return_state:none` **22ms** 且正常返回（ZCode 内电脑控制同步受益）；`CUA_PI_OFFICIAL_RUNTIME=1` 插件回退路径实测 `ok:true` 正常。
5. **门禁**：`cargo test --offline` 32 项通过（含新增 PNG 裁剪像素测试）；`pnpm test:selfhost:cua` 四组全部通过（离线契约同时覆盖默认快路径与官方回退路径）；`pnpm typecheck` exit 0；`pnpm lint` 0 error；`pnpm architecture:check --changed` 0 violations。
