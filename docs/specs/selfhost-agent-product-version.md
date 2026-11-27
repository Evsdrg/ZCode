# 自部署 Host 向 Agent 传递产品版本

状态：已修复并通过隔离验收，未部署。

## 问题与范围

官方 Desktop Main 通过 `ZCODE_APP_VERSION` 向 Host 和 Agent 传递实际产品版本；自部署 HTTP 入口缺少该步骤，已安装 Agent 会把内部 CLI 版本 `0.17.1` 当作产品版本写入 `X-ZCode-App-Version` 与 `User-Agent`。

本修复只恢复产品版本元数据的既有契约。不修改赠送套餐的签名策略、验证码判定、账号凭据、模型请求体或远端客户端限制。不承诺修复后赠送套餐的 `3012` 一定消失；需要生效后的实际请求对照。

## 所有者和启动顺序

- 产品版本唯一来源为 HTTP Server 构建注入的 `@zcode/shared` 公共常量 `ZCODE_VERSION`，与 Server 对外声明的版本保持一致。
- HTTP 入口在初始化持久化数据、services、调度器和 Agent 前，将 `process.env[ZCODE_APP_VERSION_ENV]` 设置为上述版本；沿用 Desktop Main 覆盖继承环境同名值的规则，不能让历史 shell 版本或 CLI 内部版本成为产品版本权威。
- `ZCodeAgentProcessManager` 继续按既有环境继承链启动子进程；不新增 services 参数、配置文件或第二条版本写入路径。
- Agent 继续使用既有 `buildCliZCodeSourceHeaders` 的环境优先级生成来源头，不改 CLI 版本本身。

```text
HTTP Server 构建版本 ZCODE_VERSION
  → main() 初始化产品环境 ZCODE_APP_VERSION
  → 创建 services / Agent process manager
  → 既有 spawn 环境继承
  → Agent buildCliZCodeSourceHeaders
  → X-ZCode-App-Version / User-Agent
```

## 可重复工程验收

使用已构建的隔离 Server、独立 HOME/ZCODE_DESKTOP_HOME_DIR、临时数据库和回环端口，通过真实 WebSocket/RPC 的 `prepareStorage` 控制面入口触发 Agent 启动。使用只记录启动环境的测试 Agent，不登录账号、不发送模型请求。

运行 `ZCODE_TEST_SERVER_ENTRY=/absolute/staged/dist/entry-http.js pnpm test:selfhost:product-version`，显式传入待验收产物，不自动构建或覆盖生产 dist。

验收场景：

1. HTTP Host 启动环境缺少 `ZCODE_APP_VERSION`，实际创建的 Agent 子进程仍收到 Server 构建产品版本。
2. 启动环境预置错误旧版本时，Agent 收到当前 Server 产品版本，旧值不会继续传播。
3. 把子进程捕获的环境传入当前 CLI 来源头构造器，以不同的测试 CLI 内部版本作 fallback；生成的产品版本头及 User-Agent 必须等于 Server 产品版本。
4. 用临时 HOME、ZCODE_DESKTOP_HOME_DIR、XDG 路径与凭据密钥隔离测试；测试进程写入 PID/端口/HOME 记录，清理只针对本次精确 PID，不触碰生产进程。

## 本次验证结果

- 修复前的隔离旧产物：两项验收均失败，分别捕获到缺失值和旧 shell 值，确认检查覆盖真实 spawn 边界。
- 修复后的生产参数隔离构建：同样两项验收全部通过，Agent 收到产品构建版本，来源头构造器优先使用该版本而非测试 CLI fallback。
- `pnpm typecheck`、`pnpm lint`（0 error、553 warning）、`pnpm architecture:check --changed` 通过；`pnpm test:selfhost` 为 456 passed、4 skipped。
- 没有修改或覆盖生产 Server/Web dist，没有重启生产服务。未向赠送套餐发送验证请求，不能把环境继承检查当作远端 3012 已解除。

Server 仅构建到隔离目录；生产部署和服务重启需要另行放行。
