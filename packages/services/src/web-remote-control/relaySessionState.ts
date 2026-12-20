import type {
  WebRemoteControlMobileDeviceInfo,
  WebRemoteControlMobileTaskView,
  WebRemoteControlMobileViewState,
} from "@zcode/shared";

/**
 * 自部署 relay 会话内的手机侧状态。
 *
 * 所有权归 `createWebRemoteControlRelayService`，桥/控制路由只读写同一份状态：
 * - `mobileViewState` / `mobileDeviceInfo` 来自 `mobile-view-state-update`，用于 bootstrap 与列表投影；
 * - `mobileTaskViewEpoch` 在每次 transport 进入 paired 时重新生成，供手机任务视图发布器播种；
 * - `terminalClientSessionId` / `terminalOwnerId` 对应官方桌面 `terminalOwner` 的单页认领语义；
 * - `lastWorkspaceListSignature` 用于 `workspace-list-updated` 推送去重。
 */
export interface RelaySessionState {
  mobileViewState?: WebRemoteControlMobileViewState;
  mobileDeviceInfo?: WebRemoteControlMobileDeviceInfo;
  mobileTaskViewEpoch?: string;
  mobileTaskViewSeq?: number;
  mobileTaskView?: WebRemoteControlMobileTaskView | null;
  terminalClientSessionId?: string;
  terminalOwnerId?: string;
  lastWorkspaceListSignature?: string;
}

export function createRelaySessionState(): RelaySessionState {
  return {};
}

export function resetRelayMobileSessionState(state: RelaySessionState): void {
  state.mobileViewState = undefined;
  state.mobileDeviceInfo = undefined;
  state.mobileTaskViewEpoch = undefined;
  state.mobileTaskViewSeq = undefined;
  state.mobileTaskView = undefined;
  state.terminalClientSessionId = undefined;
  state.terminalOwnerId = undefined;
  state.lastWorkspaceListSignature = undefined;
}

export function clearRelayMobileTaskView(state: RelaySessionState): void {
  state.mobileTaskViewEpoch = undefined;
  state.mobileTaskViewSeq = undefined;
  state.mobileTaskView = undefined;
}
