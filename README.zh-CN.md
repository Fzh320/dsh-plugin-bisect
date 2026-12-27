# dsh-plugin-bisect (v0.5.2-2)

> **显式同意后才开启的防崩溃守护：接管并关闭原生错误弹窗，在隔离环境中自动排查问题插件，恢复健康前保持恢复窗口可用，恢复后约 4 秒无异常自动关闭并一键应用并重启 DSH。**

`dsh-plugin-bisect` 以 DSH 原生插件形态运行，在左下角侧边栏底部（`sidebar.footer.action`）提供轻量 **「守护: 开 / 关」（支持自动识别与设置内切换 中文 / English）** 开关（按钮旁有 **齿轮设置按钮**，可打开设置窗口调整守护、开机自启与语言）。**首次使用不会静默开启任何守护或开机自启**：会弹出一次性明确同意窗口，其中「开启防崩守护」默认勾选、「随系统启动」默认不勾且依赖守护；点「暂不开启」会持久化拒绝，当前同意版本内不再重复询问。升级时检测到 v0.4.8 的旧静默开机自启会先清掉旧自启项，再重新征求同意。

[English README](./README.md) · [官方 PR 草案](./docs/UPSTREAM_PR_PROPOSAL.md)

## 使用方案说明

### 方案 A（推荐 · 原生插件）

1. **安装为 DSH 插件（`dsh-plugin-bisect`）**：
   - **npm 包尚未发布**（在 npm 上返回 404）。请从 GitHub Release 下载 `dsh-plugin-bisect-v0.5.2-2.zip`，解压后把 `dsh-plugin-bisect` 文件夹放到当前 DSH profile 的 `node_modules/dsh-plugin-bisect`（或通过 DSH 插件管理器以本地插件方式安装），重启 DSH 并在插件管理里确认 `dsh-plugin-bisect` 已启用。
   - 需要 Node.js >= 18，以及 Cordis 服务端契约包含 `inject = ['connection']` 的较新 DSH 版本（插件基于 DSH 0.2.x 开发与测试，其他版本未验证）。
   - 首次加载弹出显式同意窗口：**开启防崩守护**（默认勾选）与 **随系统启动**（默认不勾，依赖守护）。选择 **暂不开启** 会记住拒绝并保持全部关闭；尚未表态前点击左下角开关或设置按钮会重新打开同意窗口。
   - 服务端遵循 Cordis 4 契约声明 `inject = ['connection']`，提供 `/api/dsh-bisect.status`、`/api/dsh-bisect.toggle`、`/api/dsh-bisect.consent`、`/api/dsh-bisect.ack-notice` 与 `/api/dsh-bisect.open-setup` 接口。
2. **持久看门狗、主机心跳与原生报错接管**：
   - 用户同意或开启守护后立即拉起持久会话看门狗（`--watch`）和常驻后台守护（`--watch-daemon`），注入 `ELECTRON_RUN_AS_NODE=1` 并在窗口标题栏嵌入 `16/24/32/48/64/128/256` 多尺寸高清晰护盾图标。常驻守护在 DSH 关闭后仍然存活（跨 DSH 重启持续观察），只有关闭守护或执行清理时才停止；开机自启只控制登录后是否自动拉起，不再限制当前会话的常驻守护。
   - DSH 主机进程退出后，会话看门狗会继续观察崩溃日志最多 10 秒，确认没有延迟写出的崩溃日志后才判为正常退出，避免 Electron 晚几秒写日志时漏报。
   - 插件按 profile 写入主机心跳 `bisect-host-<profile>.json`（约每 1.2 秒；超过 6 秒视为过期；正常退出写入退出标记），旧 `bisect-host.json` 仍作为兼容回退读取。恢复窗口只有在同一 profile 连续健康约 4 秒（或守护被关闭）后才自动关闭。
   - 检测到崩溃且存在有效重启路径时，自动温和关闭 DSH 原生红色报错弹窗，弹出屏幕居中 `600×500` 的卡片式恢复窗口；恢复尚未完成时窗口被误关会自动唤醒。
3. **恢复窗口生命周期与安全清理**：
   - Windows 上若 DSH 自带的 Electron 运行时可用，恢复窗口使用无边框 Electron 窗口与页面自绘标题栏（最小化/关闭按钮）；Electron 不可用时自动回退到 Edge/Chrome `--app` 窗口。
   - 每个恢复窗口使用 `os.tmpdir()` 下唯一的 `--user-data-dir`，并记录 PID + 启动时间。关闭时先等待页面通过 `/api/heartbeat` 收到 `autoClosed` 后自己关闭窗口；只有握手超时后才终止已核对身份的自家窗口子进程，绝不按 `chrome.exe` 名字杀浏览器。
   - 若回退到默认浏览器，不跟踪子进程，只依赖页面自行关闭。
4. **三层极端情况防护、插件角色识别与多问题插件定位**：
   - **第 1 层（日志点名快速通道 / 启动前秒退兜底）**：若崩溃日志点名了 1 个或多个插件，先联合测试并裁剪误报项；搭配开机自启守护或方案 B 可捕获插件加载前的秒退。
   - **第 2 层（多问题插件迭代二分）**：存在多个故障插件时，自动在 `os.tmpdir()` 沙箱迭代前缀二分（最多 `maxCulprits=8` 个），并在结束时裁剪冲突对中的冗余禁用项。
   - **第 3 层（非插件崩溃 / 角色标注 / 写入兜底）**：列表内直观标注 **`⚠ 出错插件`**、**`🔒 核心保护 · 不可关闭`**、**`系统内置`** 与 **`原已禁用`**；点击 **「应用勾选」** 先创建时间戳备份再保存，并支持 **「应用并重启」** 一键拉起。

### 方案 B（备用 · 桌面独立设置与防崩启动器）

如需调整开关与开机自启设置、切换语言或在桌面创建独立防崩启动器：
- Windows: 双击包内的 `DSH Guard Setup.cmd`（或终端运行 `node "<解压目录>/bin/dsh-plugin-bisect.mjs" --setup`）
- macOS: 双击包内的 `DSH Guard Setup.command`
- Linux: 终端运行 `node "<解压目录>/bin/dsh-plugin-bisect.mjs" --setup`（或 `--launcher-ui`）

可在本地配置向导中随时开启/关闭「防崩守护」「开机自启守护」、切换界面语言（自动 / 中文 / English）或创建「DSH Guard」桌面快捷方式（首次同意需先在主界面弹窗确认）。

## 一键清理与卸载

不需要单独写卸载程序。在解压后的插件目录（或 git 仓库目录）运行：

```bash
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --cleanup
# 等价别名
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --uninstall
```

清理会：仅停止通过命令行与启动时间核对过的自家看门狗（核对不了身份或停止失败则跳过并记录）、按 `dsh-bisect-ui-window` 标记关闭自家恢复窗口（同样检查停止结果）、移除带标记的开机自启与桌面启动器、删除 `bisect-guard.json`、`bisect-host-<profile>.json`、旧版 `bisect-host.json`、`bisect-watchdog.log` 以及临时目录里的 `dsh-bisect-*`。**不会删除你的文件、DSH profile 或 DSH 数据。**

要彻底移除插件：先在 DSH 插件管理里移除本插件（停止注入前端 UI），再跑一次清理以停掉看门狗和开机自启；若是从 zip 安装，最后删除解压出来的插件目录即可。

## 命令行工具（零第三方依赖 · Node.js >= 18）

npm 包**尚未发布**（npm 返回 404），所以目前 `npx dsh-plugin-bisect` 不可用。请使用 Release zip 或 git 仓库，按下面方式运行：

```bash
# 通过命令行开启 / 关闭防崩溃守护偏好（开启即视为同意）
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --enable-guard
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --disable-guard

# 会话看门狗或开机常驻守护进程模式
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --watch --pid <dshPid> [--pid-started-at <ms>] [--launch-cmd "<dsh启动命令>"]
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --watch-daemon

# 打开本地设置向导（守护设置 / 开机自启 / 语言 / 清理；首次同意在主界面弹窗完成）
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --setup

# 停止看门狗、关闭恢复窗口、移除自启/启动器、清理状态与临时目录
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --cleanup
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --uninstall

# 包裹某次启动（自主检测退出码、超时、致命日志与健康探针）
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --guard --ui --health-url "http://127.0.0.1:3000/" --timeout-ms 15000 -- <你的 DSH 启动命令>

# 预览本地崩溃恢复弹窗（含故障标签、系统内置与核心保护演示，不改真实文件）
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --preview-ui

# 只读体检当前 profile、备份、bundle 插件与最近崩溃日志
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --doctor

# 一键恢复最近一次备份
node "<解压目录>/bin/dsh-plugin-bisect.mjs" --restore
```

## 跨平台说明

- **Windows**：完整实现并在 v0.5.0 做过真机验证（`.cmd` 自启、Startup 目录、PowerShell 进程启动时间/命令行校验、高 DPI 独立窗口）；v0.5.1+ 的改动由单元测试与 Windows CI 覆盖，未重新做真机桌面走查。`.cmd` 快捷方式里的 Node 需要写绝对路径。
- **macOS**：已实现 LaunchAgent `.plist`、`.command` 启动器和 POSIX `ps` 身份校验；恢复窗口优先找已安装的 Chromium 系浏览器用 `--app`，否则回退默认浏览器。相关分支用平台参数覆盖做了单元测试，但尚未在真实 macOS 机器验证。
- **Linux**：已实现 `.desktop` 自启、`ps` / `/proc` 身份校验及同样的 Chromium `--app` / 浏览器回退逻辑；单元测试与 CI 在 Ubuntu 上运行，但尚未在真实 Linux 桌面验证。
- CI 在 Ubuntu（Node 18/20/22）与 Windows（Node 22）上运行单元测试。
- `bisect-guard.json` 设置文件按 `DSH_HOME` 共享（跨进程锁 + 原子替换防止丢失更新），主机心跳按 profile 隔离（`bisect-host-<profile>.json`）。
- 无原生编译产物、无第三方运行时依赖；要求 Node.js >= 18 且能拿到 DSH 启动命令。

## 手工测试方案（未自动执行）

1. 用 `bisect-test` profile 打开 DSH，确认首次出现同意弹窗：**开启防崩守护**已勾选，**随系统启动**未勾选，且此时没有自启文件/看门狗进程。
2. 点 **暂不开启**，重启 DSH，确认不再重复弹窗且守护保持关闭。
3. 点击左下角守护按钮旁的齿轮打开设置窗口，只开启守护、不开自启，确认左下角开关变开且无 Startup 项；再开启自启，确认带标记的自启项出现。
4. 触发演示崩溃插件，确认原生错误弹窗被替换、恢复窗口打开且临时目录出现唯一的 `dsh-bisect-ui-window-*` profile；DSH 不健康期间窗口保持打开。
5. 禁用故障插件或让 DSH 正常启动，确认恢复窗口在连续约 4 秒健康心跳后才自动关闭。
6. 执行 `--cleanup`，确认看门狗与恢复窗口被停止、自启项消失、`bisect-guard.json`/`bisect-host.json`/`bisect-watchdog.log` 及 `dsh-bisect-*` 临时目录被清理，而用户文件与 DSH profile 未被改动。
7. 模拟 v0.4.8 旧配置（含静默自启），确认迁移会移除旧自启并再次询问同意。

## 环境变量优先级支持

- `DSH_PROFILE_DIR`: 若指定，最高优先级直接采用该目录作为配置 Profile 目录。
- `DSH_PROFILE`: 优先解析指定的 Profile 名称（如 `desktop`、`clean`），其次降级寻找 `web` -> `default` -> 字母序首个目录。
- `DSH_LAUNCH_CMD`: 指定自检或重启 DSH 时调用的可执行命令。
- `DSH_HOME`: 指定 DSH 根目录（默认 `~/.dsh`）。

## 安全与透明原则

- **必须显式同意**：首次运行不会自动开启守护或开机自启；只有明确同意才启用，拒绝会被持久化记住。
- 全程以纯 `.mjs` 脚本在本机 Node.js 运行时下运行（`process.execPath` + `windowsHide: true`），开机自启仅在用户启动目录（`Startup` / `LaunchAgents` / `~/.config/autostart`）写入带显式标记的可读脚本，可在终端运行 `node "<解压目录>/bin/dsh-plugin-bisect.mjs" --cleanup` 清理。
- 进程控制前先校验命令行/标记与 PID 启动时间，避免误杀其他进程或用户浏览器；身份无法核对或停止失败时跳过并记录。
- 恢复配置写入前重新解析 YAML 校验，使用临时文件 + fsync + 重试 rename 原子替换，绝不为覆盖旧文件先删除旧备份。
- 本地 HTTP 服务校验 Host 仅允许 loopback，拒绝超限或非法 JSON 请求体（413/400），动作接口要求每次启动随机生成的 token。
- 只在 Windows 做过真机桌面走查；macOS/Linux 未在真实机器验证，不宣称三平台实测。

## 本地测试

```bash
npm test
```

## 开源协议

MIT
