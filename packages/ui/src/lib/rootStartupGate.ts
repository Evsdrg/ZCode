interface RootStartupGateState {
  isResolvingStartupAuthState: boolean;
  isResolvingProviderStartupState: boolean;
  isRestoring: boolean;
  isBootstrappingInitialWorkspace: boolean;
}

interface RootStartupLoadingVisibilityState extends RootStartupGateState {
  isDesktop: boolean | undefined;
  welcomeScreenOpen: boolean;
}

interface FallbackWorkspaceCreateState {
  isMounted: boolean;
  activeWorkspacePath: string | null;
}

interface ProviderStartupSyncState {
  providerFamilyDomainMigrationComplete: boolean;
  modelSelectionViewHydrated: boolean;
}

interface ProviderAvailabilityLoginEntryGuardState {
  isWebRemoteControlRoot: boolean;
}

interface ProviderStartupResolutionState {
  isWebRemoteControlRoot: boolean;
  providerStartupSyncPending: boolean;
  providerAvailabilityStartupCheckCompleted: boolean;
}

export function shouldBlockRootRender(state: RootStartupGateState): boolean {
  return (
    state.isResolvingStartupAuthState ||
    state.isResolvingProviderStartupState ||
    state.isRestoring ||
    state.isBootstrappingInitialWorkspace
  );
}

export function shouldShowRootStartupLoading(state: RootStartupLoadingVisibilityState): boolean {
  // 修复原因：登录入口是启动门禁的结果，不是可继续被门禁遮挡的后台状态。
  // 如果 WelcomeScreen 已经打开，继续返回启动 loading 会把未登录用户卡在黑屏 logo。
  return Boolean(state.isDesktop) && !state.welcomeScreenOpen && shouldBlockRootRender(state);
}

export function shouldEnableProviderAvailabilityLoginEntryGuard(
  state: ProviderAvailabilityLoginEntryGuardState,
): boolean {
  // 修复原因：手机 Web 远控只 attachment 到桌面已有 host，不能用本地空 provider
  // 快照触发登录页，否则断连/home-only 首页会被 WelcomeScreen 覆盖。
  return !state.isWebRemoteControlRoot;
}

export function shouldResolveProviderStartupState(state: ProviderStartupResolutionState): boolean {
  if (state.isWebRemoteControlRoot) {
    // 修复原因：Web 远控的 workspace tab 由 shared-host bridge 注入；
    // provider 可用性属于桌面 host 侧状态，不应阻断手机端 paired loading / workspace 注入。
    return false;
  }

  return state.providerStartupSyncPending || !state.providerAvailabilityStartupCheckCompleted;
}

export function shouldOpenFallbackWorkspaceAfterCreate(
  state: FallbackWorkspaceCreateState,
): boolean {
  return state.isMounted && !state.activeWorkspacePath;
}

export function isProviderStartupSyncPending(state: ProviderStartupSyncState): boolean {
  return !state.providerFamilyDomainMigrationComplete || !state.modelSelectionViewHydrated;
}

/**
 * 自部署 Web 与桌面共享、手机远控排除的壳层门控判定。
 *
 * 这些判定原先散落为 `isDesktop` 判断，导致普通 Web 被一并挡掉；集中为纯函数后，
 * `WorkspaceShellLayout` / `Root` 只消费结果，回归测试可直接锁定平台矩阵。
 */

/** 草稿态是否渲染统一 WorkspaceHeader：手机远控无 active task 时不渲染桌面 chrome。 */
export function shouldRenderWorkspaceHeader(params: {
  activeTaskId: string | null;
  isWebRemoteControlShell: boolean;
}): boolean {
  return params.activeTaskId !== null || !params.isWebRemoteControlShell;
}

/** 远程工作区重连是否保留已选会话：手机远控仍按 replayable 入口初始化草稿。 */
export function shouldRestoreRemoteWorkspaceSelection(params: {
  isWebRemoteControlRoot: boolean;
  restoreSelection?: boolean;
  selectedTask?: string | null;
}): boolean {
  return (
    !params.isWebRemoteControlRoot &&
    params.restoreSelection === true &&
    Boolean(params.selectedTask)
  );
}

/** 侧栏 pane 是否启用启动恢复与远端会话校验：手机远控保持关闭。 */
export function shouldEnablePaneSessionRestore(isWebRemoteControlShell: boolean): boolean {
  return !isWebRemoteControlShell;
}

/** 完成态 PPTX 是否自动打开预览：手机远控保持关闭。 */
export function shouldAutoOpenAssistantPptx(isWebRemoteControlShell: boolean): boolean {
  return !isWebRemoteControlShell;
}
