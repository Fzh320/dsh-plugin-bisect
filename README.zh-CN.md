# dsh-plugin-bisect (v0.4.8)

> **首次使用默认开启防崩与开机自启守护：崩溃时接管并关闭原生错误弹窗，在隔离环境中自动排查问题插件，处理未完成期间误关可自动唤醒，恢复后自动关闭并一键重启 DSH。**

`dsh-plugin-bisect` 以 DSH 原生插件形态运行，在左下角侧边栏底部（`sidebar.footer.action`）提供轻量 **「守护: 开 / 关」（支持自动识别与设置内切换 中文 / English）** 开关。首次使用时默认开启防崩守护及开机自启守护（`--watch-daemon`）并弹出一次性提示条，可随时点击「去设置」关闭；崩溃发生时自动接管原生报错窗口，区分 **`⚠ 出错插件`**、**`🔒 核心保护`**、**`系统内置`** 与 **`原已禁用`** 状态，排查或应用勾选完成后自动关闭恢复窗口。

[English README](./README.md) · [官方 PR 草案](./docs/UPSTREAM_PR_PROPOSAL.md)

## 使用方案说明

### 方案 A（推荐 · 原生插件零感方案）

1. **安装为 DSH 插件（`dsh-plugin-bisect`）**：
   - 首次加载自动初始化配置并默认开启「防崩守护」与「开机自启守护」，在左下角按钮上方显示一次性提醒气泡（「已默认开启防崩与开机自启守护」，提供「去设置」与「知道了」按钮）。
   - 服务端遵循 Cordis 4 契约声明 `inject = ['connection']`，提供 `/api/dsh-bisect.status`、`/api/dsh-bisect.toggle`、`/api/dsh-bisect.ack-notice` 与 `/api/dsh-bisect.open-setup` 接口。
2. **持久看门狗、原生报错接管与高分屏图标**：
   - 守护开启后会拉起持久看门狗（`--watch`）及开机自启守护进程（`--watch-daemon`），注入 `ELECTRON_RUN_AS_NODE=1` 并在窗口标题栏嵌入 `32/64/128` 多尺寸高清晰护盾图标。
   - 检测到崩溃且存在有效重启路径时，自动温和关闭 DSH 原生红色报错弹窗，弹出屏幕居中 `600×500` 的卡片式恢复窗口；若恢复尚未完成时窗口被意外关闭，看门狗会在进程/故障仍在时重新唤醒，进程恢复健康或关闭守护则自动退出窗口。
3. **三层极端情况防护、插件角色识别与多问题插件定位**：
   - **第 1 层（日志点名快速通道 / 启动前秒退兜底）**：若崩溃日志点名了 1 个或多个插件，先联合测试并裁剪误报项；搭配开机自启守护或方案 B 可捕获插件加载前的秒退。
   - **第 2 层（多问题插件迭代二分）**：存在多个故障插件时，自动在 `os.tmpdir()` 沙箱迭代前缀二分（最多 `maxCulprits=8` 个），并在结束时裁剪冲突对中的冗余禁用项。
   - **第 3 层（非插件崩溃 / 角色标注 / 写入兜底）**：列表内直观标注 **`⚠ 出错插件`**（淡红底高亮与状态提示）、**`🔒 核心保护 · 不可关闭`**（强制勾选锁定）、**`系统内置`** 与 **`原已禁用`**；点击 **「应用勾选」** 先创建时间戳备份再保存，并支持 **「重启 DSH」** 一键拉起。

### 方案 B（备用 · 桌面独立设置与防崩启动器）

如需调整开关与开机自启设置、切换语言或在桌面创建独立防崩启动器：
- Windows: 双击包内的 `DSH Guard Setup.cmd`（或终端运行 `npx dsh-plugin-bisect --setup`）
- macOS: 双击包内的 `DSH Guard Setup.command`
- Linux: 终端运行 `npx dsh-plugin-bisect --setup`（或 `--launcher-ui`）

可在本地配置向导中随时开启/关闭「防崩守护」、「开机自启守护」、切换界面语言（自动 / 中文 / English）或创建「DSH Guard」桌面快捷方式。

## 命令行工具（零第三方依赖 · Node.js >= 18）

```bash
# 通过命令行开启 / 关闭左下角防崩守护偏好
npx dsh-plugin-bisect --enable-guard
npx dsh-plugin-bisect --disable-guard

# 会话看门狗或开机常驻守护进程模式
npx dsh-plugin-bisect --watch --pid <dshPid> [--launch-cmd "<dsh启动命令>"]
npx dsh-plugin-bisect --watch-daemon

# 打开本地设置向导（守护 / 开机自启 / 语言 / 桌面快捷方式）
npx dsh-plugin-bisect --setup

# 包裹某次启动（自主检测退出码、超时、致命日志与健康探针）
npx dsh-plugin-bisect --guard --ui --health-url "http://127.0.0.1:3000/" --timeout-ms 15000 -- <你的 DSH 启动命令>

# 预览本地崩溃恢复弹窗（含故障标签、系统内置与核心保护演示，不改真实文件）
npx dsh-plugin-bisect --preview-ui

# 只读体检当前 profile、备份、bundle 插件与最近崩溃日志
npx dsh-plugin-bisect --doctor

# 一键恢复最近一次备份
npx dsh-plugin-bisect --restore
```

## 环境变量优先级支持

- `DSH_PROFILE_DIR`: 若指定，最高优先级直接采用该目录作为配置 Profile 目录。
- `DSH_PROFILE`: 优先解析指定的 Profile 名称（如 `desktop`、`clean`），其次降级寻找 `web` -> `default` -> 字母序首个目录。
- `DSH_LAUNCH_CMD`: 指定自检或重启 DSH 时调用的可执行命令。
- `DSH_HOME`: 指定 DSH 根目录（默认 `~/.dsh`）。

## 安全与透明原则

- 全程以纯 `.mjs` 脚本在用户本机 Node.js 运行时下运行（`process.execPath` + `windowsHide: true`），开机自启仅在用户启动目录（`Startup` / `LaunchAgents` / `~/.config/autostart`）写入显式标记的可读脚本，支持在设置界面一键移除。

## 本地测试

```bash
npm test
```

## 开源协议

MIT

