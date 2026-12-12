import { describe, expect, it } from "vitest";
import {
  createSettingsPageConfig,
  isSettingsSectionAvailable,
  type SettingsSectionId,
} from "@/settings/settingsPageConfig.js";

/**
 * 设置分区可见性契约（docs/specs/selfhost-worktrees.md、docs/specs/selfhost-browser-capability-gates.md）。
 *
 * `DESKTOP_ONLY_SETTINGS_SECTIONS` 是分区可见性的唯一所有者。自部署 Web 不传 `isDesktop`，
 * 因此 worktrees 必须从该集合移除；remoteDevices / dataSync / shares 仍依赖 Electron
 * 主进程的 Source Server 管理与设备连接，保持桌面限定。
 */
describe("设置分区平台可见性", () => {
  const visibleInWeb = (section: SettingsSectionId) => isSettingsSectionAvailable(section, false);
  const visibleInDesktop = (section: SettingsSectionId) => isSettingsSectionAvailable(section, true);

  it("worktrees 在自部署 Web 可见（服务装配在 createLocalServices）", () => {
    expect(visibleInWeb("worktrees")).toBe(true);
    expect(visibleInDesktop("worktrees")).toBe(true);
  });

  it("remoteDevices / dataSync / shares 仍为桌面限定", () => {
    for (const section of ["remoteDevices", "dataSync", "shares"] as const) {
      expect(visibleInWeb(section), `${section} 不应在 Web 出现`).toBe(false);
      expect(visibleInDesktop(section), `${section} 应在桌面出现`).toBe(true);
    }
  });

  it("worktrees 分区进入 dataAndStats 分组，紧跟 projects", () => {
    const { settingsSections, settingsSectionGroups } = createSettingsPageConfig();
    const ids = settingsSections.map((section) => section.id);
    expect(ids).toContain("worktrees");
    expect(ids.indexOf("worktrees")).toBe(ids.indexOf("projects") + 1);

    const group = settingsSectionGroups.find((item) => item.id === "dataAndStats");
    const groupIds = group?.sections.map((section) => section.id) ?? [];
    expect(groupIds).toContain("projects");
    expect(groupIds).toContain("worktrees");
  });
});
