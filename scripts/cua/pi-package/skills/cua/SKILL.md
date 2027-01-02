---
name: cua
description: 本机 Linux 桌面控制技能。当用户要求操作桌面应用（点击按钮、输入文字、按键、读界面元素、连续执行 GUI 任务、在屏幕上画箭头/方框标注）时使用。提供 `cua` 命名空间工具，适合在 `codemode` 脚本里编排成批调用。
---

# 本机桌面控制（cua）

本扩展在 pi 内注册了 `cua` 命名空间工具（仅 `codemode` 脚本可调用，不在主模型工具表）。无需先用 `read` 读取本文件之外的内容，工具签名可直接用 `api("cua")` 查看（配置 `codemode.inlineBudget` 后也会内联在提示词里）：

- `tools.cua__list_apps({})`（或 `tools.cua.list_apps({})`）→ `{ ok, apps }`（每项含 `pid`、`name`、`hasVisibleWindow`（`false` 表示缩在系统托盘/隐藏，无可见窗口坐标）、`windowTitle`）
- `get_app_state({ app_ref: {pid}, include_screenshot?, overlay_grid? })` → `{ ok, snapshotMode, elementCount, elements, treeText, image, windowBounds, imageWidth, imageHeight }`（`overlay_grid:true` 会在返回图片上叠加像素坐标网格，不在真实桌面显示）
- `left_click({ target, app_ref?, strategy?, return_state? })` → `target` 支持 `{type:"element", index}`、`{type:"coordinate", x, y}`（**图片像素坐标**，范围 `0..imageWidth-1`，默认 `strategy:"event"`）、`{type:"screen_coordinate", x, y}`（**屏幕逻辑坐标**，如 `bounds` 中心，自动换算为图片坐标）
- `type_text({ text, app_ref?, return_state? })` → 同上（支持中文）
- `press_key({ text, app_ref?, return_state?, allow_quit? })` → 同上（`ctrl+q`/`alt+f4` 默认拒绝，返回 `ok:false` 而不抛异常）
- `act_batch({ steps, app_ref?, return_state? })` → `{ ok, completedSteps, totalSteps, steps, errorCode, errorMessage }`（传 `return_state: "compact"` 或 `"full"` 可在批结束后同一次调用直接带回末尾 `elements`/`treeText`，`full` 还含 `image`，省去再单独调 `get_app_state`）
- `ink({ cmd, ... })` → 本地画屏标注（`box`/`arrow`/`label`/`clear`），鼠标穿透

## 编排规则（在 codemode 脚本内）

1. **多步合并**：把一个任务的多步动作写在同一个脚本里连续 `await` 调用后再 `return` 摘要，不要每做一步就结束脚本再起新脚本。
2. **不倾倒元素树**：在脚本里用 JS `.filter()` / `.find()` 选元素索引，只把选中的 index、`ok` 和必要文本返回给模型。
3. **截图**：`if (s.image) image(s.image)` 把截图交给模型看，绝不要 `return` 整个 `image` 对象（base64 巨大）。
4. **动作后状态直达**：动作工具默认 `return_state: "compact"` 自带紧凑复观察，直接检查 `r.ok` / `r.effectEvidence` 即可；简单按键可用 `return_state: "none"` 省去树遍历。
5. **确定的操作串**优先用 `act_batch({ app_ref: {pid}, steps: [...] })`，一次调用跑完多步；步骤文本字段名是 `text`（如 `{op:"type_text", text:"你好"}`、`{op:"press_key", text:"ctrl+s"}`）。
6. **安全**：默认禁止退出应用快捷键；`act_batch` 的 `errorCode === "user_takeover"` 表示用户物理键鼠接管了桌面，不要立即盲目重放整批动作。
7. **虚拟机等纯视觉画面（如 VirtualBox 客户机）**：客户机内部在宿主机 AT-SPI 里只是一块画布，没有内部元素索引。先 `get_app_state({ app_ref: {pid}, overlay_grid: true })` 并 `image(s.image)` 看图读网格数字，再用 `left_click` 的 `{type:"coordinate", x, y}`（图片像素坐标）点击。**注意两点**：① 若虚拟机窗口原本未被激活，在 VirtualBox 里第一次坐标点击常被「聚焦虚拟机窗口」消费掉，点开始菜单/按钮没反应时先再点一次；② 图片坐标点击必须在同一次会话内先做带截图的 `get_app_state`（插件默认同进程常驻 runtime，按常规顺序调用即可）；键盘快捷键走焦点窗口，宿主全局快捷键（如 `Alt+F2`）会被宿主机拦截。
8. **菜单操作**：点顶部菜单栏时只选 `role === "menu"`、`bounds` 非零且 `bounds[1]` 与窗口顶部 `y` 接近的项（避开 `bounds=[0,0,0,0]` 的未展开子项——`screen_coordinate` 对窗口外坐标会直接拒绝而不点击）。注意 GTK/wxWidgets 应用（如 KiCad）下拉菜单打开时按 `Escape` 可能关不掉，**优先点击菜单下拉框外的窗口空白区域**（如远离菜单的空白面板/状态栏，不要点菜单项本身）关闭。
9. **Electron 与托盘应用**：Electron 应用（如 VS Code、Winc）若 `elements` 只有 0～2 个节点（只有 `application`/`frame`），说明渲染进程无障碍树未启用（运行时切 AT-SPI 开关无效），直接用截图 + `overlay_grid` 坐标点击或快捷键（如 `ctrl+shift+p`）操作，不要反复重读树找索引。`hasVisibleWindow: false` 的托盘进程需先让用户/操作从托盘恢复窗口。
