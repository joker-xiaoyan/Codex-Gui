# Codex GUI

Codex GUI 是一个面向 macOS 的本地桌面客户端，为 Codex CLI 提供类似桌面应用的对话式工作台：选择项目、启动任务、实时查看 Codex 的流式回复与执行过程，并在同一个会话中连续追问。

应用内置本地后台服务并直接驱动本机 `codex app-server`，支持多轮会话复用、运行中排队、流式增量 SSE 推送、执行过程折叠、Token 用量查看、任务历史和 CLI 配置管理。

仓库地址：<https://github.com/joker-xiaoyan/Codex-Gui>

## 功能特性

- **流式对话工作台**：回复逐段渲染并显示光标；推理摘要实时展示，步骤完成后自动折叠进“执行过程”。
- **多轮会话续接**：每个任务对应独立 Codex 会话，支持连续追问；后续轮次提交后立即显示“发送中”消息与等待卡片。
- **运行中排队**：任务执行期间可以继续输入，新消息排队并在当前轮完成后按顺序自动发送。
- **常驻 `codex app-server`**：按任务复用会话进程，通过 JSON-RPC 驱动 `thread/start`、`thread/resume`、`turn/start`、`turn/interrupt`，避免每轮重复启动 CLI。
- **增量 SSE 推送**：后台把流式文本、推理、命令输出、计划与文件变更批量以增量补丁推送到前端，不再整包广播任务。
- **执行过程折叠**：命令、文件变更、工具调用、检索与分析步骤折叠展示，可展开查看详情。
- **运行配置中心**：模型、推理强度、沙箱模式、网络访问、Web 检索、会话保留，以及运行时 API Key 管理。
- **CLI 配置编辑与测试**：读取并编辑本机 `~/.codex/config.toml`，保存前自动备份为 `config.toml.bak`；支持测试模型列表与联通性。
- **任务历史**：按项目范围与关键词检索历史对话，预览完整执行记录，在工作台重新打开或删除。
- **本地数据隔离能力**：支持通过环境变量切换数据目录、`CODEX_HOME` 与 `codex` 可执行文件路径，便于测试。

## 环境要求

- **macOS 12+**（打包配置面向 Apple Silicon / arm64）
- **Codex CLI**：本机可执行的 `codex` 命令，且支持 `codex app-server` 子命令（已在 `codex-cli 0.174.0` 验证）。请按 Codex CLI 官方说明完成安装与登录配置。
- **Node.js 22 及以上**（开发、构建与打包需要；`build:server` 目标为 `node22`）
- **npm**（仓库附带 `package-lock.json`）
- 可选：`git`（用于在项目信息中识别分支与改动数量）

## 启用与安装

### 1. 准备 Codex CLI

确认终端中可以运行：

```bash
codex --version
```

并确认当前 CLI 已按你使用的方式完成登录或 provider 配置（`~/.codex/config.toml` 或 `CODEX_HOME` 指向的配置目录）。

### 2. 获取源码并安装依赖

```bash
git clone https://github.com/joker-xiaoyan/Codex-Gui.git
cd Codex-Gui
npm install
```

### 3. 启动方式

#### 方式 A：直接运行开发模式

```bash
npm run dev
```

会同时启动：

- 本地后端服务：`http://127.0.0.1:4310`
- 前端开发服务：`http://127.0.0.1:4311`（通过 Vite 代理 `/api` 到后端）

#### 方式 B：构建并打包 macOS 桌面应用

```bash
npm run build:desktop   # 类型检查 + 构建前端与服务端
npm run dist:mac        # 构建并打包 .app 到 release/mac-arm64/
```

也可以直接用一条命令完成打包：

```bash
npm run dist:mac
```

> `electron-builder` 需要 Electron 发行包。若网络受限或调用缓存，可指定本地 Electron 压缩包，例如：
>
> ```bash
> ./node_modules/.bin/electron-builder --mac --arm64 --dir \
>   --config.electronDist="$HOME/Library/Caches/electron/<hash>/electron-v45.7.0-darwin-arm64.zip"
> ```

打包产物位于 `release/mac-arm64/Codex GUI.app`。将其拖入或复制到 `/Applications` 即可安装：

```bash
rm -rf "/Applications/Codex GUI.app"
ditto "release/mac-arm64/Codex GUI.app" "/Applications/Codex GUI.app"
open "/Applications/Codex GUI.app"
```

说明：

- 桌面应用启动时会自行启动内嵌后端，并监听本机随机空闲端口，默认仅绑定 `127.0.0.1`。
- 本地构建未配置 Apple Developer 证书，属于本地自用包；如系统安全策略拦截，可在“系统设置 → 隐私与安全性”中允许打开。
- 打包后 `release/mac-arm64` 中若残留同一应用的副本，建议删除或注销，避免 Spotlight / Launchpad 出现重复图标。

## 首次配置

应用启动后，左侧导航包含 **工作台**、**运行配置**、**任务历史**，底部显示 Codex CLI 是否被检测到及版本号。

### 1. 选择项目

- 点击侧边栏的“当前项目”或右上角项目胶囊，打开项目选择器。
- 可直接输入项目绝对路径后点击“打开”。
- 也可点击“从本机选择目录”调起 macOS 目录选择框，或从“最近项目”列表选择。

### 2. 配置模型与权限（运行配置）

进入 **运行配置**：

- **模型与推理**：从模型列表选择或手动填写任意模型 ID，并选择推理强度。
- **沙箱与权限**：
  - `只读`：仅读取文件，不修改工作区。
  - `工作区可写`：允许修改当前项目文件，网络默认关闭。
  - `完全访问`：不受沙箱限制，请仅在可信环境使用。
  - 可分别开关“允许网络访问”“允许 Web 检索”“保留会话”。
- 点击底部 **保存配置**。这里的设置作为后续新任务的默认值；已经创建的任务保留创建时的配置快照。

### 3. 配置运行时 API Key（可选，但推荐）

如果 Codex 的 provider 通过 `env_key` 从环境变量读取密钥，除了终端环境变量外，还可以在应用内保存：

1. 打开 **运行配置 → Codex CLI 配置**。
2. 在“运行时 API Key”输入框粘贴密钥，点击 **保存运行时 Key**。
3. 保存后，应用在执行任务时会把该 Key 注入为当前 provider 的 `env_key` 对应环境变量。

说明：

- 运行时 Key 只保存在应用数据目录 `~/.codex-gui/settings.json`，**不会写入** `~/.codex/config.toml`。
- 如果修改了运行时 Key，后续任务会自动使用新值（必要时重新建立会话）。
- 点击“清除”可删除已保存的运行时 Key。
- 从 Finder / Launchpad 启动的 macOS 应用通常不会读取 `~/.zshrc` 中的环境变量，因此更推荐在这里保存 Key，而不是只依赖 shell 配置。

### 4. 管理与测试 Codex CLI 配置（可选）

在 **运行配置 → Codex CLI 配置** 中：

- 显示并编辑 `~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`）中的供应商信息、接口地址、密钥环境变量名、默认模型相关项、审批策略、沙箱模式与信任项目等。
- **保存 CLI 配置**：保存前会把当前原文件备份为 `config.toml.bak`，再原子写回 `config.toml`。
- **测试模型列表**：按填写的 `base_url` 尝试请求 `/models` 端点，列出可用模型。
- **测试联通性**：选择模型后使用“测试 API Key”（或环境变量 / 已保存的运行时 Key）发送一次最小请求并显示耗时与返回内容。测试 API Key 仅用于当次点击测试，不会保存。
- **同步到默认模型**：把测试选中的模型填入上方的默认模型设置；仍需点击底部“保存配置”才会持久化。

> “重新读取”按钮会放弃当前未保存的 CLI 修改并重新读取本机文件。若 `config.toml` 无法解析，需要先手动修复文件，修复前应用不会覆盖它。

## 使用说明

### 新建任务与查看流式回复

1. 在 **工作台** 输入任务内容，按 `Enter` 发送，`Shift + Enter` 换行。
2. 发送后立即出现待发送消息与“正在处理你的请求”等待卡片。
3. 第一条回复开始输出后，等待卡片消失，助手内容逐段渲染并带闪烁光标；显示结束后光标消失。
4. 推理摘要会以实时状态条显示在消息流中，步骤完成后自动折叠进“执行过程”。
5. “执行过程”分组汇总命令、文件变更、工具调用、检索与分析步骤，可点击展开查看详情。
6. 助手消息支持“复制”按钮；右侧任务概览显示状态、进度、本次运行配置、执行计数器、Token 用量与运行耗时。

### 多轮续接

- 任务完成后，可在同一任务底部的输入框继续发送消息；点击发送后立即显示发送中气泡和等待卡片。
- 仅当任务创建时 `保留会话` 开启且已经建立 Codex 会话（`threadId`）时可续接；否则输入框会提示新建任务。
- 续接优先复用常驻会话进程；如果进程空闲超时已回收或后台重启，会自动通过 `thread/resume` 恢复原会话。
- 已完成的轮次与当前轮次按顺序展示，不会覆盖历史回复。

### 运行中排队

- 任务运行期间输入框仍可输入，提示为“继续输入，发送后会排在这轮回复之后自动送出…”。
- 按 `Enter` 或点击排队发送按钮后，消息立即显示为排队气泡并滚动到可见位置，不会打断当前轮次。
- 当前轮完成后，排队消息按先进先出顺序自动发送；若不再可续接，会提示并把消息放回输入框。

### 停止、取消与删除

- 任务运行中可点击右上角 **停止**：后台发送 `turn/interrupt`，失败时在超时后强制收尾；已生成的部分回复会标记为失败，不会留下空白占位。
- 删除任务前会确认；运行中的任务不可删除，需先停止或等待完成。删除后任务记录永久移除并关闭对应会话。

### 任务历史

- 进入 **任务历史**，可按标题或提示词搜索，并切换“全部项目 / 仅当前项目”。
- 左侧列表展示项目分组与任务状态；右侧预览该任务的完整对话与当时的模型、沙箱配置。
- 可点击 **在工作台打开** 回到工作台继续查看或续接，也可在此删除非运行中的任务。

### 界面与滚动行为

- 工作台对话区域固定高度并内部滚动，输入框固定在底部。
- 你停留在对话底部时，流式输出会自动跟随最新内容；向上翻看历史时，流式更新和后台自动刷新不会改变阅读位置。
- 发送新消息或新增排队消息时会自动回到底部。
- 任务运行期间后台每 4 秒同步一次任务列表作为兜底，数据无变化时不会触发无意义刷新。

## 数据与配置路径

| 路径 / 环境变量 | 说明 |
| --- | --- |
| `~/.codex-gui/settings.json` | 应用设置：默认模型、推理强度、沙箱、网络、会话保留、最近项目、运行时 API Key |
| `~/.codex-gui/tasks.json` | 任务记录与完整事件（启动时加载最多 80 条历史任务） |
| `~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`） | Codex CLI 配置，由运行配置页读取和编辑 |
| `config.toml.bak` | 每次保存 CLI 配置前备份的上一版原文件 |
| `CODEX_GUI_DATA_DIR` | 覆盖应用数据目录（默认 `~/.codex-gui`） |
| `CODEX_HOME` | 覆盖 Codex 配置目录（默认 `~/.codex`） |
| `CODEX_BIN` | 指定 `codex` 可执行文件路径（默认使用 `PATH` 中的 `codex`） |
| `PORT` | 后端监听端口（默认 `4310`，桌面应用会自动选择空闲端口） |
| `HOST` | 后端监听地址（默认 `127.0.0.1`，请勿暴露到公网） |

> `settings.json` 中的运行时 API Key 以明文 JSON 保存（文件权限 `0600`）。请勿将个人数据目录、`.env` 或密钥提交到 Git 仓库。

## 架构概览

```text
Electron 主进程 (electron/main.cjs)
  ├─ fork 打包后的本地后端 (dist-server/index.mjs)
  └─ BrowserWindow 加载 http://127.0.0.1:<port>/

前端 (src/, React + Vite)
  ├─ 工作台 / 运行配置 / 任务历史
  ├─ SSE /api/tasks/:id/stream 消费 task / delta / deleted 事件
  └─ 增量合并文本补丁、流式渲染、滚动贴底控制

后端 (server/, Express + TypeScript)
  ├─ config.ts   读取/验证/备份 config.toml，测试模型与联通性
  ├─ project.ts  项目探测、Git 信息与原生目录选择
  ├─ store.ts    设置与任务持久化、变更事件
  ├─ runner.ts   任务运行、SSE 增量、排队、取消、错误处理
  └─ codexAppServer.ts  常驻 codex app-server JSON-RPC 会话

Codex CLI (codex app-server)
  └─ initialize → thread/start | thread/resume → turn/start | turn/interrupt
       通知：item/agentMessage/delta、item/reasoning/*、item/commandExecution/outputDelta 等
```

运行流程：

1. 创建任务或提交后续消息后，后台立即更新任务状态并启动/复用 `codex app-server` 会话。
2. 后台将 `codex app-server` 通知映射为统一 `TaskEvent`，文本与输出增量在约 32ms 窗口内合批，并通过 SSE `delta` 事件推送给前端。
3. 前端直接合并增量补丁，减少整任务广播；任务列表每 4 秒轮询一次作为断流或状态同步兜底。
4. 任务空闲 5 分钟后自动关闭对应会话进程，下次续接时重新拉起并使用 `thread/resume` 恢复。

## 项目结构

```text
.
├─ electron/                 Electron 桌面启动层（主进程、后端 fork、加载本地页面）
├─ server/                   本地后端服务与 Codex app-server 驱动
│  ├─ codexAppServer.ts      app-server 子进程与 JSON-RPC 封装
│  ├─ config.ts              Codex CLI 配置读写、备份与模型/连接测试
│  ├─ index.ts               HTTP API、SSE 流与静态资源服务
│  ├─ project.ts             项目目录检查与 Git/技术栈探测
│  ├─ runner.ts              任务运行、事件映射、增量推送、排队与取消
│  └─ store.ts               设置与任务持久化
├─ src/                      React 前端源码
│  ├─ components/            侧边栏、项目选择器
│  ├─ App.tsx                工作台、运行配置、历史视图与流式渲染
│  ├─ api.ts                 后端 API 客户端
│  ├─ styles.css             全局样式
│  ├─ types.ts               前后端共享类型
│  └─ utils.ts               时间、Token 等格式化工具
├─ dist/                     前端构建产物（已忽略）
├─ dist-server/              服务端构建产物（已忽略）
├─ release/                  electron-builder 输出目录（已忽略）
├─ electron-builder.yml      macOS 打包配置（arm64，无 asar）
├─ vite.config.ts            Vite 配置（4311 端口，代理 /api 到 4310）
├─ package.json              npm 脚本与依赖
└─ tsconfig.json             TypeScript 配置
```

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 同时启动后端监听（`tsx watch`）与 Vite 前端开发服务 |
| `npm run typecheck` | 运行 `tsc --noEmit` 类型检查 |
| `npm run build` | 类型检查并构建前端到 `dist/` |
| `npm run build:server` | 用 esbuild 打包后端到 `dist-server/index.mjs` |
| `npm run build:desktop` | 依次执行前端与服务端构建 |
| `npm run dist:mac` | 构建并打包 macOS arm64 `.app` 到 `release/mac-arm64/` |
| `npm run start` | 以生产模式直接运行后端 `server/index.ts` |

## 常见问题

**侧边栏显示 “Codex CLI 未检测到”**
- 确认终端中执行 `codex --version` 正常。
- 如果 `codex` 不在应用可搜索的 `PATH` 中，可设置环境变量 `CODEX_BIN=/absolute/path/to/codex`，或安装后重新打开应用。
- 需要支持 `codex app-server` 的较新版本（已验证版本：`0.174.0`）。

**执行任务报缺少 `CUSTOM_API_KEY` 等环境变量**
- 在 **运行配置 → Codex CLI 配置 → 运行时 API Key** 中保存对应 provider 的 Key。
- 或者在启动应用的环境中导出对应的 `env_key` 环境变量。
- 检查 `config.toml` 中 `model_provider` 与 `[model_providers.<id>].env_key` 是否一致。

**任务能启动，但模型列表/联通性测试失败**
- 检查 `base_url` 是否包含正确的 `/v1` 路径。
- 点击测试时填写的“测试 API Key”不会保存，可留空以使用环境变量或已保存的运行时 Key。
- 模型列表测试会依次尝试 `<base_url>/models` 与 `<base_url>/v1/models`；联通性测试会在 chat/completions 与 responses 端点间回退尝试。

**`config.toml` 保存失败或提示无法解析**
- 应用不会覆盖无法解析的配置文件。请先手动修复 TOML 语法。
- 需要回滚时，将同目录下的 `config.toml.bak` 复制回 `config.toml` 即可（`.bak` 为最近一次成功保存前的原文件）。

**页面样式或资源异常**
- 运行 `npm run build:desktop` 重新生成 `dist/` 与 `dist-server/` 后再启动或重新打包。

**端口被占用**
- 开发模式可用 `PORT=4311` 等方式切换后端端口（同时需同步修改 `vite.config.ts` 的代理目标），或先停止占用 `4310/4311` 的进程。
- 安装后的桌面应用会自动选择空闲端口，不受固定端口冲突影响。

## 安全与注意事项

- 后端默认仅监听 `127.0.0.1`，请勿将 `HOST` 修改为 `0.0.0.0` 后暴露到不可信网络。
- “完全访问”沙箱会让 Codex 脱离沙箱限制执行命令，请仅在可信项目和环境中使用。
- 任务在所选项目目录中运行，可能读写或执行项目内文件与命令，请确认项目来源可信。
- `.gitignore` 已排除 `node_modules`、`dist`、`dist-server`、`release`、日志与 `.env*`；提交代码前请确认没有包含本地数据或密钥。
