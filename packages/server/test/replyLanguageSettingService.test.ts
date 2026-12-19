import { describe, expect, it, vi } from "vitest";
import type { AppSettings } from "@zcode/shared";
import type { ISettingService } from "@zcode/services";
import { createReplyLanguageSettingService } from "../src/replyLanguageSettingService.js";

function createBaseService() {
  const update = vi.fn(async (_patch: Partial<AppSettings>) => {});
  const get = vi.fn(async () => ({ replyLanguage: "简体中文" }) as AppSettings);
  const updateDataBaseDir = vi.fn(async (_dir: string | undefined) => {});
  const getUserInstructions = vi.fn(async () => ({
    content: "",
    filePath: "/tmp/AGENTS.md",
  }));
  const saveUserInstructions = vi.fn(async (_content: string) => ({
    filePath: "/tmp/AGENTS.md",
  }));
  const base = {
    get,
    update,
    updateDataBaseDir,
    getUserInstructions,
    saveUserInstructions,
  } as unknown as ISettingService;
  return { base, get, update, updateDataBaseDir, getUserInstructions, saveUserInstructions };
}

describe("createReplyLanguageSettingService", () => {
  it("启动初值取自 setting.json 读取结果，并去掉首尾空格", () => {
    const { base } = createBaseService();
    const tracker = createReplyLanguageSettingService(base, " English ");
    expect(tracker.resolveReplyLanguage()).toBe("English");
  });

  it("空初值归一为 null", () => {
    const { base } = createBaseService();
    expect(createReplyLanguageSettingService(base, "   ").resolveReplyLanguage()).toBeNull();
    expect(createReplyLanguageSettingService(base, null).resolveReplyLanguage()).toBeNull();
  });

  it("replyLanguage 写入成功后更新实时值，空值表示清除", async () => {
    const { base, update } = createBaseService();
    const tracker = createReplyLanguageSettingService(base, "简体中文");

    await tracker.settingService.update({ replyLanguage: " English " });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0]).toEqual({ replyLanguage: " English " });
    expect(tracker.resolveReplyLanguage()).toBe("English");

    await tracker.settingService.update({ replyLanguage: undefined });
    expect(tracker.resolveReplyLanguage()).toBeNull();

    await tracker.settingService.update({ replyLanguage: "Français" });
    await tracker.settingService.update({ replyLanguage: "" });
    expect(tracker.resolveReplyLanguage()).toBeNull();

    await tracker.settingService.update({ replyLanguage: "日本語" });
    await tracker.settingService.update({ memoryEnabled: true });
    expect(tracker.resolveReplyLanguage()).toBe("日本語");
  });

  it("底层写入失败时不更新实时值", async () => {
    const { base, update } = createBaseService();
    const tracker = createReplyLanguageSettingService(base, "简体中文");
    update.mockRejectedValueOnce(new Error("write failed"));

    await expect(
      tracker.settingService.update({ replyLanguage: "English" }),
    ).rejects.toThrow("write failed");
    expect(tracker.resolveReplyLanguage()).toBe("简体中文");
  });

  it("其余设置服务方法原样透传", async () => {
    const { base, get, updateDataBaseDir, getUserInstructions, saveUserInstructions } =
      createBaseService();
    const tracker = createReplyLanguageSettingService(base, null);

    await tracker.settingService.get();
    await tracker.settingService.updateDataBaseDir("/data");
    await tracker.settingService.getUserInstructions();
    await tracker.settingService.saveUserInstructions("instructions");

    expect(get).toHaveBeenCalledTimes(1);
    expect(updateDataBaseDir).toHaveBeenCalledWith("/data");
    expect(getUserInstructions).toHaveBeenCalledTimes(1);
    expect(saveUserInstructions).toHaveBeenCalledWith("instructions");
  });
});
