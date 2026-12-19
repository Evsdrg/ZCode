import { describe, expect, it } from "vitest";
import { normalizeSettingsPatch } from "../src/setting/normalizeSettingsPatch.js";

describe("normalizeSettingsPatch replyLanguage", () => {
  it("空串哨兵归一为 undefined，以便合并后从 setting.json 删除字段", () => {
    const cleared = normalizeSettingsPatch({ replyLanguage: "" });
    expect(Object.hasOwn(cleared, "replyLanguage")).toBe(true);
    expect(cleared.replyLanguage).toBeUndefined();

    const whitespace = normalizeSettingsPatch({ replyLanguage: "   " });
    expect(whitespace.replyLanguage).toBeUndefined();
  });

  it("非空值去掉首尾空格并保留", () => {
    expect(normalizeSettingsPatch({ replyLanguage: " English " }).replyLanguage).toBe("English");
  });
});
