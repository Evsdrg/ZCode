# 自部署 Web 的 SSH 工作区

状态：已实现并部署；SSH 目标无需预登记。

范围：已认证的自部署 Web 连接 SSH 设备，在目标 Source Server 上浏览目录、创建单根项目并发起任务。复用项目及连接向导；不启用手机 `/remote/v4`、WSL、Docker、设备数据同步。不恢复临时 stdio server 或 `/api/connect-remote`。

## 所有者与顺序

```text
浏览器显式连接 → 自部署 Host 管理 SSH 线路 → 目标 Source Server 守护进程
               ├─ 本地只登记设备成员与项目入口
               └─ 远端 project/file/task/agent 为事实所有者
浏览器 attachment → 绑定的 sourceServerId + remoteSessionId + workspaceIdentity
               → 远端 replayable 连接 → 远端 CLI
```

SSH 是到达设备的线路；别名、IP 和目录名都不是 Source 身份。已有 Source 通过 `server-info.serverId` 核对；身份变化不自动接管。浏览器不持有 SSH 宿主句柄、ingress token 或 host capability。浏览器的 Source RPC 必须走 `/ws`（web-remote-replayable），不能转接 `/ws/host`（trusted-host-relay）。浏览器 attachment 应独立关闭，不能关闭共享的物理线路，也不能复用另一个浏览器的订阅。旧 generation 不得写回新连接。未注册完整能力时仍隐藏 UI，禁止以本地 services 兜底远端操作。

### 首次连接的两种授权不可混同

- 目标未安装 Source Server 时沿用桌面向导的显式安装确认。部署使用受信虚拟组网：用户可直接填写任意 SSH 主机、端口、用户名和服务端私钥路径，不要求管理员预登记。首次握手自动记录主机公钥指纹；同一主机/端口后续连接必须匹配该指纹，且在发送 SSH 登录材料前校验。
- 桌面的 Provider Provisioning 首连屏障会把个人 Provider 配置、白名单账号凭据写入目标并重新加密，后续配置或登录态变化也会再次同步。这不是 SSH 登录本身，也不是用户打开文件夹的隐含授权。采用桌面语义：每台设备首次单独确认后，Host 通过独立 `/ws/host` 用官方 Source/Target 和 Environment Coordinator 下发。仅 `applied` / `already-applied` 通过首连屏障；失败不发布项目服务或浏览器 attachment。后续本机配置变化触发同 lane 串行同步，离线不发送，重连按最新快照重新同步。浏览器只接收脱敏结果。授权绑定 SSH 固定公钥、实际 Source ID、成员实例和 SSH 用户，不以显示名、IP 或路径代替；设备更换、删除再添加必须重获授权。取消确认不读、不发。

只要部署已启用鉴权，自部署 Host 就声明 SSH 工作区能力；`ZCODE_SSH_WORKSPACE_ROUTES` 不再作为启用条件或连接白名单。Host 在 `ssh-workspace/host-keys/` 私有目录按主机/端口记录首次观察到的 SSH 公钥，使用文件锁和原子发布避免并发首连覆盖；已有记录不一致时拒绝握手。浏览器不能指定预期指纹或覆盖既有记录。

```text
已鉴权浏览器提交 SSH 目标
  → Host 读取已有公钥记录
  → SSH 握手：首见自动记录 / 已有必须匹配
  → SSH 用户认证
  → 读取并固定 Source 身份
  → 首次设备凭据同步确认 → 首轮同步成功
  → 发布工作区 attachment
```

Source Server 在安装时随机生成 installationId；Host 首次通过已认证的 SSH 线路读取实际 Source ID 并一次登记，后续连接拒绝静默换代。浏览器同源请求提交一次性凭据同步确认，Host 校验绑定、有效期和当前连接后才登记授权。设备数据同步页不在本次范围。

### 重连与归属

远端目录 bind 成功时更新同一 attachment 的 scope，不替换其 RPC 客户端。项目、当前 tab 与恢复记录都以已识别 Source 的稳定 identity 为准。SSH 登录凭据仅在连接及设备授权成功后由控制端加密保存；重连仅对既存成员、已登记的 Source 和固定 SSH 公钥回读。凭据键由控制端按上述身份生成，不接受浏览器或目录记录指定的键。删除成员清理其凭据，新成员不能复用。断线时停止远端操作，不回落到控制端同路径。

## 隔离验收（不使用生产 SSH 条目或账号）

`mise exec -- pnpm test:selfhost:ssh-attachment` 启动回环 SSH、Source Core HTTP 和临时项目库。覆盖公钥不匹配时的认证次数、Source 身份校验、独立 attachment、首次公钥记录和变更拒绝、目录读取、项目保存及 `prepareSession` 的目录身份登记。不代替浏览器、真实 CLI 任务和断线恢复验收。

1. 临时 SSH 服务、Host、Source 使用独立身份及 HOME；两台机器的同名目录各放不同标记。在基础传输验收中验证 `/api/server-info` 与 `/ws` 都经过同一 SSH 隧道，且 `/api/rpc-host-capability`、`/ws/host` 调用数均为零；首连无需预登记；相同主机/端口换公钥时在密码认证前拒绝，已登记 Source 换身份也拒绝。
2. 在普通 Web 选择 SSH 主机，文件浏览器读到远端标记；保存后远端有项目，控制端只有入口。在该项目创建任务，远端 CLI 启动，控制端同路径不产生会话或文件。
3. 中断并恢复测试线路：旧 attachment 不再可用，不能退回本机；同一 Source 恢复原项目，换身份拒绝自动恢复。另一个浏览器连接不继承旧订阅。
4. 取消安装不写远端；未授权 Provider 分发时目标凭据与个人配置保持原值。用合成 Source/Target 计数验证拒绝/过期、首连失败、换设备、成功和后续配置更新。未鉴权部署、手机远控均不显示新入口；已鉴权部署无需设置线路文件。

### 本次实测结果

- 在仅有回环网络的命名空间，使用生产参数构建的 Web 和 server、独立的控制端/目标端 HOME、测试 SSH 登录与合成模型凭据。普通浏览器从新建项目选择 SSH 设备，授权后看到只在目标端存在的目录。SQLite 核对：目标端实际项目 1、缓存入口 0；控制端实际项目 0、缓存入口 1。
- 从浏览器发送唯一标记，目标端闭源 CLI 创建 1 个带 `remote:server:` 身份的会话，控制端该任务为 0。主动关闭 SSH 后页面禁用发送；点重连不要求再次输入密码或确认分发，继续发送的第二个标记在目标 CLI 库仍归属原会话，控制端为 0。测试不联网，不代表完成云模型推理。
- `test:selfhost:ssh-attachment` 覆盖同名绝对路径分别读到本地和远端标记、换身份拒绝、独立 attachment、重启 Host 后恢复登录，以及无安装授权时只执行一次只读探测。`test:selfhost:ssh-provisioning` 验证分发屏障、更新、撤销旧连接、登录材料与账号 RPC 存储隔离。
- 移除线路白名单后的专项回归：临时随机 SSH 端口没有任何预登记记录，仍通过实际 SSH 工厂、Source HTTP/RPC、WebSocket attachment 读到目标目录，并在重建 Host 后取回登录材料；已有公钥不匹配时密码认证次数不增加。并发不同首见公钥只能记录其中一个，记录权限为 `0600`，新 Store 可读回。
- 独立 HOME 的 server 构建验收：完全未设置 `ZCODE_SSH_WORKSPACE_ROUTES` 时声明 `sshWorkspace: true`；无鉴权请求为 401，已鉴权的新目标进入凭据检查，不再出现线路白名单错误。

首次从发行 CDN 下载并安装 Source 未做实机验收。
