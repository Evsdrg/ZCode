import type { ISettingService } from "@zcode/services";

export interface ReplyLanguageSettingService {
  settingService: ISettingService;
  /** Host 的 resolveReplyLanguage 端口：同步返回最近一次成功写入的实时值。 */
  resolveReplyLanguage: () => string | null;
}

/**
 * 自部署 server 同时承担 Desktop Main 的回复语言实时值 owner 职责：
 * - 启动时从 setting.json 读取初值；
 * - settingService.update 成功后再更新内存，写失败不改变实时值；
 * - 与 Desktop Main 相同，只认 replyLanguage 字段，空值表示清除。
 */
export function createReplyLanguageSettingService(
  base: ISettingService,
  initialReplyLanguage: string | null,
): ReplyLanguageSettingService {
  let current = initialReplyLanguage?.trim() || null;
  const settingService: ISettingService = {
    get: () => base.get(),
    update: async (patch, expectedAccountSettings) => {
      await base.update(patch, expectedAccountSettings);
      if (Object.hasOwn(patch, "replyLanguage")) {
        current = patch.replyLanguage?.trim() || null;
      }
    },
    updateDataBaseDir: (dataBaseDir) => base.updateDataBaseDir(dataBaseDir),
    getUserInstructions: () => base.getUserInstructions(),
    saveUserInstructions: (content) => base.saveUserInstructions(content),
  };
  return {
    settingService,
    resolveReplyLanguage: () => current,
  };
}
