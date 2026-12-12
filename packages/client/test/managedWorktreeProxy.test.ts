import { describe, expect, it } from "vitest";
import { Event, type IMessagePassingProtocol } from "@zcode/rpc";
import { connectViaProtocol } from "@zcode/client";

/**
 * worktree 代理创建契约（docs/specs/selfhost-worktrees.md）。
 *
 * `RemoteServiceAccess` 的两个 worktree getter 是**可选**代理：代理对象由本地构造，
 * 不能证明远端注册了频道，因此只在 server-info 显式声明 `managedWorktrees` 时创建。
 * 未声明时保持 `undefined`，UI 按可选能力消费（设置页显示"设备不支持"）。
 */
const inertProtocol: IMessagePassingProtocol = {
  send: () => {},
  onMessage: Event.None,
  drain: () => Promise.resolve(),
};

describe("connectViaProtocol 的 managedWorktrees 代理", () => {
  it("声明能力时创建 worktree 与 inventory 两个代理", () => {
    const services = connectViaProtocol(inertProtocol, { managedWorktrees: true });
    expect(services.managedWorktreeService).toBeDefined();
    expect(services.managedWorktreeInventoryService).toBeDefined();
  });

  it("未声明能力时两个代理都不创建", () => {
    const services = connectViaProtocol(inertProtocol);
    expect(services.managedWorktreeService).toBeUndefined();
    expect(services.managedWorktreeInventoryService).toBeUndefined();
  });

  it("能力位不会泄漏进 RemoteServiceAccess 的其它开关", () => {
    // managedWorktrees 是 server-info 的单一能力位，只展开成两个 worktree 代理，
    // 不能顺带打开 host-native / relay 等无关代理。
    const services = connectViaProtocol(inertProtocol, { managedWorktrees: true });
    expect(services.hostNativeService).toBeUndefined();
    expect(services.webRemoteControlRelayService).toBeUndefined();
  });
});
