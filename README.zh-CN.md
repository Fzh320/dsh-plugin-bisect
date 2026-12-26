# dsh-plugin-bisect

> **DSH 更新崩溃时只禁用坏插件，保住其余插件与配置。**

DSH 更新后因插件导致启动崩溃时，`dsh-plugin-bisect` 自动二分定位并**只禁用那 1 个问题插件**，保留其余插件与 `cordis.patch.yml` 配置；支持从官方 `.bak-*` 备份救回，并可一键还原。

[English README](./README.md) · [官方 PR 草案](./docs/UPSTREAM_PR_PROPOSAL.md)

## 推荐使用方式（不改主程序、不碰原快捷方式）

1. **作为普通 DSH 插件安装**：
   - 包含标准 `cordis.patch.yml` 与 `./plugin` 入口（`apply(ctx, config)`）。
   - 加载时**不会**擅自修改任何快捷方式或 DSH 主程序。
   - 仅在你主动点击确认时，额外生成一个独立的 **DSH 防崩启动入口**（Windows `DSH Guard.cmd` / macOS `DSH Guard.command` / Linux `dsh-guard.desktop`），以后双击它即可平时无感启动、崩溃自动自检。
2. **命令行直接使用（要求 Node.js >= 18，零第三方依赖）**：

```bash
# 1. 一键在桌面生成独立防崩启动入口（推荐）
npx dsh-plugin-bisect --install-launcher --launch-cmd "dsh web"

# 2. 安全移除本工具生成的防崩启动入口（不会误删其他文件）
npx dsh-plugin-bisect --remove-launcher

# 3. 直接包裹启动命令（--ui 在崩溃时弹出本地恢复窗口，全自主检测退出码、超时、致命日志与健康探针）
npx dsh-plugin-bisect --guard --ui --health-url "http://127.0.0.1:3000/" --timeout-ms 15000 -- <你的 DSH 启动命令>

# 3b. 单独预览本地崩溃恢复弹窗 UI（模拟数据，不改任何真实文件）
npx dsh-plugin-bisect --preview-ui

# 3c. 只读检查当前配置、备份、bundle 插件与最近崩溃日志（不启动 DSH）
npx dsh-plugin-bisect --doctor

# 4. 从官方重置留下的 cordis.patch.yml.bak-* 救回健康插件
npx dsh-plugin-bisect --check "<自检命令>" --from-bak

# 5. 一键恢复最近一次备份
npx dsh-plugin-bisect --restore
```

## 默认全自主异常检测（无需人工盯屏）

- **进程崩溃 / 非零退出码**或异常信号中断。
- **启动卡死 / 超时**（`--timeout-ms`，默认 `15000`）。
- **即使退出码为 `0` 也能捕获致命日志特征**：如 `dsh desktop host exited with 1: ...`、`ERR_MODULE_NOT_FOUND`、`TypeError:`、`SyntaxError:`、`ReferenceError:`、`UnhandledPromiseRejection`、`Failed to load plugin`、`ChunkLoadError`、`Hydration failed`、`ErrorBoundary`，并实时监听 `electron-userdata/logs/crash-*-host.log`，在桌面宿主弹窗卡住前秒级中止探针进入下一步二分。
- **可选 HTTP 健康探针**（`--health-url`，内置 `fetch` 零依赖）：自动验证本地页面返回 `2xx`、内容非空且不含崩溃标记。

人工两键查验（`正常` / `还是坏`）**仅作为备用兜底**，只在自动检测无法复现纯视觉故障时才使用。

## 安全机制

- **严格自愿开启**：装上插件不会自动改写任何系统文件或启动项。
- **标记校验防误删**：创建与移除启动入口时都会校验 `dsh-plugin-bisect-launcher` 标记，绝不会覆盖或删除用户的无关文件。
- **隔离排查**：二分测试全在 `os.tmpdir()` 临时副本里执行，不会弄乱你的真实 `$DSH_HOME`。
- **先备份再修改、保护核心组件**：写入前自动生成 `cordis.patch.yml.bak-<时间戳>`，绝不禁用 `@deepseek-ai/dsh-web-app`、`@deepseek-ai/dsh-base` 等核心入口。
- **无损编辑 YAML 与报告脱敏**：保留注释、换行符与个人覆盖设置，自动隐藏本地路径与 API 密钥。

## 不做什么（Non-goals）

- **不做完整插件管理器**：不包含安装、卸载、市场搜索或升级功能（避免与官方 `dsh-plugin-manager` 及社区插件管理器重复）。
- **不做重型包体审计或依赖拓扑图**。
- **不把官方 reset 行为说成绝对**：本项目针对的是某些版本或恢复流程中将 `cordis.patch.yml` 移至 `.bak-*` 并重置为 `[]` 的场景。

## 下一步：真实 DSH 端到端演示清单

1. 在测试 profile 中放入一个会启动报错的坏插件。
2. 通过 `dsh-plugin-bisect --guard -- <DSH启动命令>` 触发崩溃。
3. 验证只禁用那 1 个坏插件，其余健康插件与覆盖配置原样保留。
4. 演练 `.bak-*` 救回（`--from-bak`）与 `--restore` 一键还原。
5. 录制简短 GIF 演示并附上一份脱敏故障报告，放到 README 首屏和 GitHub Release。

## 本地测试

```bash
npm test
```

## 开源协议

MIT
