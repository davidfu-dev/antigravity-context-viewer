# VS Code 及多 IDE 移植路线图与 PR 协作规范 (#142)

本文档记录 `antigravity-context-viewer` 移植到 **VS Code**（并预留扩展至其他 IDE）的项目目标、三层架构设计、功能移植清单、上游 PR 拆分方案以及日常开发协作规矩，作为后续开发与向上游提 PR 的共同基线。

---

## 1. 项目目标与对应 Issue

- **上游对应 Issue**：`elviscjn-cjn/antigravity-context-viewer#142`（VS Code 中的 Antigravity 扩展插件支持）。
- **核心目标**：为 `antigravity-context-viewer` 新增**原生 VS Code 扩展（`.vsix`）**支持，同时兼容 **VS Code ≥ 1.90、Antigravity IDE、Cursor、Windsurf** 等 VS Code 衍生编辑器，在不修改任何宿主或扩展安装包（无 `app.asar` 改盘）的前提下，将原插件核心监控与看板体验完整带入 IDE。

---

## 2. PR 核心原则（硬性规矩）

为确保改动易于上游维护者审查（Review）且不引入桌面端回归风险，后续所有开发必须遵守以下四条原则：

1. **零破坏性**
   - 桌面端（`app.asar` 注入、`live` 热挂载、`watch` 守护、`recover` 自愈）与 `agy` CLI 现有行为 100% 保持不变；
   - 不顺手格式化或修改与本任务无关的现有代码与测试文件。
2. **单一事实来源（不维护两套重复代码）**
   - 直接复用现有纯 Node.js 核心模块：`meter-core.js`、`meter-collector.js`、`meter-accounts.js`、`meter-storage.js`、`local-api.js` 与 `src/renderer/*`；
   - 禁止把核心算法或看板 HTML/JS 复制一份放到扩展目录单独维护。
3. **延续零外部运行时依赖哲学**
   - 扩展运行时仅依赖 Node.js 内置模块与 VS Code 官方 Extension API（`vscode`）；
   - 构建/打包阶段仅在必要时使用官方 `@vscode/vsce` 等打包工具，不向核心运行时引入复杂第三方依赖。
4. **多 IDE 可扩展性**
   - 把数据采集/快照桥接与前端 `Transport` 彻底解耦，使未来移植到 **JetBrains（`JBCefBrowser`）**、Visual Studio 或其他 IDE 时只需编写极薄的宿主外壳。

---

## 3. 本地只读探测结论与三层目标架构

### 3.1 本地 VS Code 扩展探测结论（`google.google-antigravity-1.13.0`）

经实机只读探测，VS Code 中的官方 `google.google-antigravity` 扩展运行机制如下：

- 每个打开的 VS Code 窗口会拉起独立的后台 hub 进程：
  `agy.exe --hub --hub-port=<port> --app_data_dir=antigravity --add-dir=<workspace>`
- 该进程会在 `~/.gemini/antigravity/daemon/hub_<port>.json` 写入 `pid`、`httpsPort`、`httpPort`、`lsVersion` 与 `csrfToken`；
- 对话轨迹、上下文状态与用量账本与 Antigravity 桌面端共用 `~/.gemini/antigravity/` 目录（如 `conversations/` 与 `pricing_ledger_v1.json`）。

### 3.2 三层目标架构

1. **本地核心桥接层（新增 `ide-bridge.js` + 扩展 `meter-collector.js`）**
   - 复用现有轨迹采集、`language_server` 额度查询与账本统计逻辑；
   - 补齐对 VS Code `google.google-antigravity` 工作区 / `agy --hub` 进程的自动匹配与会话快照读取；
   - 同时支持 Extension Host 同进程直接调用，以及仅绑定 `127.0.0.1` 的本地 HTTP + SSE 接口（供多 IDE 复用）。
2. **渲染层通信抽象（轻改 `src/renderer/`）**
   - 从 `src/renderer/main.js` 中抽离统一的 `Transport` 适配层与 `hostCapabilities` 宿主能力开关：
     - **桌面端**：继续走原 Electron `preload` IPC，行为完全不变；
     - **VS Code Webview**：走 `vscode.postMessage`；
     - **独立浏览器 / JetBrains 等其他 IDE**：走 `127.0.0.1` HTTP + SSE。
   - 当 `hostCapabilities` 标识为标准 IDE Webview 时，自动跳过桌面端专属 DOM 注入锚点（顶栏圆环、原生设置侧栏、聊天输入框底栏等）。
3. **VS Code 扩展薄壳（新增 `ide/vscode/`）**
   - **底部 StatusBarItem**：常驻显示当前会话上下文占用比例 / Token、主模型 5h/7d 剩余额度与低额度告警，点击一键直达看板；
   - **侧边栏 WebviewView + 全屏 WebviewPanel**：直接加载复用 `src/renderer/` 构建出的原版看板，自动适配 VS Code 深浅色主题与原生快捷键命令。

---

## 4. 完整功能移植清单

### P0：首版 PR 必做（完整复刻原插件核心监控与看板体验）

- [ ] **VS Code 扩展会话与工作区匹配实时采集**：自动识别当前 VS Code 窗口对应的 `agy --hub` / `language_server`、活跃会话与当前模型（不改写扩展文件，更新不失效）。
- [ ] **底部状态栏常驻指示器**：当前会话上下文占比 / Token、剩余额度摘要、低额度高亮告警、点击快速打开或聚焦看板。
- [ ] **完整复用三语言与深浅色主题看板**（简中 / 繁中 / English）：
  - [ ] 上下文监控（已用 / 剩余 Token、按模型保存自定义上下文预算偏好）
  - [ ] 会话明细（输入 / 输出 / 思考 / 工具调用 Token 构成拆解、可读取附件估算、Execution Trace）
  - [ ] 生成速度监控（输出速度、首字延迟 TTFT、生成耗时、基于本地历史的速度对比趋势）
  - [ ] 模型额度与共享额度池（5 小时 / 每周剩余额度、重置倒计时、手动刷新、低额度提醒）
  - [ ] 历史用量与活跃热力图（与桌面端 / CLI 共用 `pricing_ledger_v1.json` 口径）
  - [ ] API 费用参考与订阅套餐对比
  - [ ] 跨会话洞察（Cross-Session Insights）与插件设置持久化
- [ ] **工程化、构建与测试**：新增 `npm run build:vscode` 构建脚本、对应 `node --test` 单元测试及中英文 README 说明。

### P1：调研后决定纳入首版或拆后续 PR

- [ ] **多账号额度监控与切号联动**：多账号额度池展示可直接复用 `meter-accounts.js`；是否在 VS Code 中支持自动切号需先实测 `google.google-antigravity` 扩展的凭据刷新与窗口重载边界后决定。
- [ ] **融合独立本地看板（`node cli.js ui`）**：让 `cli.js ui` 复用同一套 `ide-bridge` 与渲染层，方便 JetBrains / Zed / 纯浏览器场景直接消费。

### 明确不移植的功能（VS Code 扩展沙箱边界）

以下功能属于 Electron 桌面端专用机制，标准 VS Code 扩展 API 不支持且无需迁移，将在 PR 说明中明确列出边界：

- `app.asar` 改盘注入 / CDP 热挂载 / 宿主更新自愈（VS Code 扩展天然持久化，无 `app.asar` 改写需求）；
- 客户端界面汉化（VS Code 官方已提供中文语言包扩展）；
- 跨扩展侵入式修改官方 Antigravity 聊天输入框 DOM（如底栏按钮、内联下一句预测、桌面原生设置页合并）；
- 免 TUN 宿主进程全局代理劫持（VS Code 原生提供 `http.proxy` 设置）与客户端二进制内核补丁。

---

## 5. 两阶段 PR 拆分与 Git 协作规矩

### 5.1 两阶段 PR 拆分方案

1. **PR #1：`refactor/ide-bridge-and-transport`**（纯基础设施与解耦，桌面端零行为变化）
   - 抽离 `src/renderer/` 的 `Transport` 通信层与 `hostCapabilities`；
   - 新增通用本地桥接模块 `ide-bridge.js`（并补齐 VS Code `agy --hub` 探测支持）；
   - 补充对应单元测试与本设计路线图文档。
2. **PR #2：`feat/vscode-extension`**（基于 PR #1，纯新增 VS Code 扩展，关联 `Closes #142`）
   - 新增 `ide/vscode/` 扩展工程（StatusBar、WebviewView、WebviewPanel、主题联动与命令）；
   - 新增 `npm run build:vscode` / `.vsix` 打包流程与扩展层单测；
   - 更新中英文 README 并附上 VS Code 实机运行截图。

### 5.2 本地开发与提交流程规矩

- **保护 `main` 分支**：绝不在 `main` 分支直接开发或 commit，`main` 只用于同步 `upstream/main`；所有开发均在独立功能分支完成。
- **严禁误推上游**：本地只向 `origin`（个人 Fork `davidfu-dev/antigravity-context-viewer`）推送分支；仅在确认完成并通过验证后才发起面向 `upstream` 的 PR。
- **先整体跑通、再分批提 PR**：本地可先完成 PR #1 后切出 PR #2 做端到端实机联调，确认接口无需大改后，先提交 PR #1，待合并后再提交 PR #2。
- **提交前测试与构建规矩**：
  - 修改 `src/renderer/` 后必跑 `npm.cmd run build:renderer`（Windows PowerShell 下使用 `npm.cmd`）；
  - 提交前跑完整测试与 `npm.cmd run format:check`，不提交 `.vsix`、临时截图、本地配置等产物；
  - 说明环境差异：上游 CI 使用 Node.js `22`；在本机 Node.js `v26.13.1` 实测未改动上游基线时，`meter-v085-fixes.test.js` 第 3 项代理隧道测试因 Node 26 严格拒绝 `tls.connect` 将 IP `127.0.0.1` 传入 `options.servername`（`ERR_INVALID_ARG_VALUE`）而失败并导致进程挂起，该问题属于上游既有环境兼容问题，不与本分支改动混淆。
- **宿主进程安全红线**：在 Antigravity 会话内进行开发与调试时，**严禁强杀 `Antigravity.exe`**。
