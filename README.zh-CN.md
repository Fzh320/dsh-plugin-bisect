# dsh-plugin-bisect (v0.4.5)

> **在 DSH 左下角一键开启防崩守护：崩溃时自动二分坏插件，勾选确认后一键重启 DSH。**

`dsh-plugin-bisect` 以 DSH 原生插件形态运行，在左下角侧边栏底部（`sidebar.footer.action`）添加一个轻量 **「守护: 关 / 开」** 开关，后台以纯 Node.js 并行启动会话级看门狗（`--watch`）。触发崩溃或被官方重置为 `[]` 时自动弹窗，在 `os.tmpdir()` 隔离沙箱中真实排查定位坏插件，并在定位后展示清晰的**勾选框 + 右侧状态（`正在运行` / `已禁用` / `核心保护`）**，由你勾选确认并保存后，可直接点击 **「重启 DSH」** 顺利恢复！

[English README](./README.md) · [官方 PR 草案](./docs/UPSTREAM_PR_PROPOSAL.md)

## 使用方案说明

### 方案 A（推荐 · 原生插件零感方案）

1. **安装为 DSH 插件（`dsh-plugin-bisect`）**：
   - 插件会在 DSH 客户端左下角（`sidebar.footer.action` 列表插槽）注册 **「守护: 关 / 开 / 异常」** 切换按钮（偏好开启但进程退出时会亮琥珀色提示，点击即可尝试重新拉起）。
   - 服务端遵循 Cordis 4 契约声明 `inject = ['connection']`，通过 `/api/dsh-bisect.status` 与 `/api/dsh-bisect.toggle` 联动。
2. **并行看门狗守护**：
   - 开启后，插件拉起进程守护看门狗（`node bin/dsh-plugin-bisect.mjs --watch --pid <dshPid>`），显式注入 `ELECTRON_RUN_AS_NODE=1`，随 DSH 启动而起、退出而灭。
   - 具有防僵尸机制（新会话接管时自动清理旧进程与占用端口），且在重启 DSH 或启动探针时自动剔除 `ELECTRON_RUN_AS_NODE`，避免窗口模式被破坏。
3. **三层极端情况防护与多问题插件定位**：
   - **第 1 层（日志点名快速通道 / 启动前秒退兜底）**：若崩溃日志点名了 1 个或多个插件，先联合测试并裁剪误报项；若还没开看门狗就 0.1 秒秒退，可用备用方案 B（`--setup` / `--guard`）恢复。
   - **第 2 层（多问题插件迭代二分）**：当存在 2 个及以上同时坏掉的插件时，禁用第 1 个后仍失败会自动继续在 `os.tmpdir()` 沙箱中执行前缀二分（最多定位 `maxCulprits=8` 个），并在结束时自动裁剪冲突对中的冗余禁用项。
   - **第 3 层（非插件崩溃 / 无法定性 / 写入失败兜底）**：禁用全部第三方插件仍崩溃时判定为 `baseline_failed`（提示非插件原因，不误禁用健康插件）；无探针且无日志点名时仍渲染完整勾选列表交给你判断；配置只读或权限失败时会明确显示红色错误横幅。
   - 弹窗内打勾旁显示 **`正在运行`**，取消打勾旁显示红点红字 **`已禁用`** 并**实时刷新 YAML diff**；点击 **「应用勾选」** 时才先创建时间戳备份再保存，并支持 **「重启 DSH」** 一键拉起。

### 方案 B（备用 · 桌面独立防崩启动器）

若不希望在主界面注入侧边栏按钮，或遇到看门狗未开启时的启动前秒退：
- Windows: 双击包内的 `DSH Guard Setup.cmd`（或终端运行 `npx dsh-plugin-bisect --setup`）
- macOS: 双击包内的 `DSH Guard Setup.command`
- Linux: 终端运行 `npx dsh-plugin-bisect --setup`（或 `--launcher-ui`）

打开本地配置向导，一键在桌面生成独立的「DSH Guard」防崩启动器快捷方式，原客户端快捷方式原样保留。

## 命令行工具（零第三方依赖 · Node.js >= 18）

```bash
# 通过命令行开启 / 关闭左下角防崩守护偏好
npx dsh-plugin-bisect --enable-guard
npx dsh-plugin-bisect --disable-guard

# 会话看门狗模式（可指定启动命令以支持一键「重启 DSH」与隔离探针）
npx dsh-plugin-bisect --watch --pid <dshPid> [--launch-cmd "<dsh启动命令>"]

# 桌面独立启动器向导
npx dsh-plugin-bisect --setup

# 包裹某次启动（自主检测退出码、超时、致命日志与健康探针）
npx dsh-plugin-bisect --guard --ui --health-url "http://127.0.0.1:3000/" --timeout-ms 15000 -- <你的 DSH 启动命令>

# 预览本地崩溃恢复弹窗（含勾选与「正在运行」状态演练，不改真实文件）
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

## 安全与免杀机制

- 全程以公开可读的纯 `.mjs` 脚本在用户本机 Node.js 运行时下直接运行（`process.execPath` + `windowsHide: true`），**无未签名 `.exe`、不写系统注册表自启项、不调用 `cmd`/`powershell` 危险命令、不做代码注入**，随宿主正常退出即刻关闭。

## 本地测试

```bash
npm test
```

## 开源协议

MIT

