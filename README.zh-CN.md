<p align="center">
  <a href="https://github.com/Oliver649453661/checode">
    <img src="./assets/prod/che-black-web-icon-192x192.png" width="84" height="84" alt="CheCode logo" />
  </a>
</p>

<h1 align="center">CheCode</h1>

<p align="center">
  <strong>给 Windows 用户的诚意之作 —— 独立开源、零 C 盘污染的编程智能体控制工作台。</strong><br/>
  拒绝静默塞爆 C 盘 · 内置全量托管 CLI · 原生多账号隔离 · 自动代理继承 · Worktree 与 Diff 一站搞定
</p>

<p align="center">
  <a href="https://github.com/Oliver649453661/checode/releases/tag/v0.7.0"><img src="https://img.shields.io/badge/release-v0.7.0-111827?style=flat-square" alt="Release v0.7.0" /></a>
  <a href="https://github.com/Oliver649453661/checode/actions/workflows/windows-tests.yml"><img src="https://github.com/Oliver649453661/checode/actions/workflows/windows-tests.yml/badge.svg" alt="Windows Tests" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-4b5563?style=flat-square" alt="Platform" />
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong> ·
  <a href="https://github.com/Oliver649453661/checode/releases"><strong>下载 v0.7.0</strong></a> ·
  <a href="./docs/README.md">完整文档</a> ·
  <a href="./docs/user/install.md">安装说明</a> ·
  <a href="./docs/user/remote-access.md">远程访问</a>
</p>

<p align="center">
  <a href="https://github.com/Oliver649453661/checode">
    <img src="./.github/readme/hero.webp" width="100%" alt="CheCode 桌面端与移动端工作台界面" />
  </a>
</p>

---

## 为什么折腾一个 CheCode？

在 Windows 上同时用好几个 AI 编程工具，痛点真的太真实了：
C 盘本来就不大，装两个客户端动不动往 `AppData` 里默默堆出几个 G 缓存和日志；各家 CLI 版本、环境变量、代理设置互踩；多账号切换得来回倒腾配置文件；切个分支或跑几个并行任务还怕把主工作区弄脏。

**CheCode** 就是为了把这些别扭的地方一次性理顺而做的。它**不倒卖 Token、不强制绑云账号**，直接把你本机本来就登录好的 **Codex**、**Claude Code**、**Antigravity**、**Cursor**、**OpenCode**、**Grok Build**、**Kiro**、**Pi**、**Muse Code**、**fx** 以及任意 **[ACP](./docs/user/providers-acp.md)** 智能体收进同一个顺手、轻快的工作台里（桌面端 / Web 端 / 移动端全打通）。

## 核心特点

- **彻底的零 C 盘洁癖（Zero-C `DataHome`）**：Windows 默认直接落盘到你的数据盘（如 `D:\Checode\` 或 `E:\Checode\`），程序本体 `app\`、用户数据 `userdata\`、工具 `tools\` 与托管 CLI `providers\` 各自归位。以后覆盖升级只替换 `app\`，所有历史对话、配置和工具毫发无损。
- **内置全量托管 CLI + 闲时自动更新**：不用自己到处找安装包、配 `PATH` 踩坑。在设置页点一下就能自动下载、校验 SHA-256 并安装对应 CLI；闲置时还会自动在后台静默检查更新，且带活跃会话门控，绝不会在干活到一半时把对话掐断。
- **原生多账号隔离 & 自动代理继承**：
  - 支持同一工具挂多个账号各自隔离（Codex 原生应用内 OAuth + 自动影子目录，恢复和分叉会话完整保留 `model_reasoning_effort` 推理档位）。
  - Antigravity 额度改为事件驱动刷新 + 冷却合并 + 临时日志随用随清，不再疯狂攒日志文件或闲置空转。
  - 启动时自动直读 Windows 系统代理，也支持给单个实例单独指定代理，互不串味。
- **Git Worktree、无侵入快照与侧边对话**：每个任务可以跑在独立 Worktree 里互不干扰；自动用隐藏 Ref 留快照（`refs/checode/checkpoints/*`），看 Diff、一键回滚都很安心；临时想问个岔开的问题直接拉出侧边对话，不污染主线上下文。
- **实打实抠出来的流畅度**：流式 Markdown 代码围栏感知分块（避免长代码输出越打越卡）、Git 批量清理快照 Ref、SQLite 覆盖索引与热路径精简、V8 预编译字节码缓存，以及中文输入法（IME）全链路防误触。
- **局域网 / Tailscale 直连远程访问 + 原生中英双语**：手机和远端机器通过局域网或 Tailscale 直接配对审批，零云账号依赖（也附带可选自托管 [Relay](./infra/relay/README.md)）；内置完整中英双语界面，遥测默认全关。

## 快速开始

### 只想直接用 —— Windows 免折腾

去 [GitHub Releases](https://github.com/Oliver649453661/checode/releases/tag/v0.7.0) 下载最新安装包，选一个非 C 盘目录装好就能直接用：

| 安装包文件                                                                                                             | 大小       | SHA-256 校验值                                                     |
| :--------------------------------------------------------------------------------------------------------------------- | :--------- | :----------------------------------------------------------------- |
| [`Che-Code-0.7.0-x64.exe`](https://github.com/Oliver649453661/checode/releases/download/v0.7.0/Che-Code-0.7.0-x64.exe) | 237.89 MiB | `0BF880CF585FDA0883BC99496EB5EB8AC054BA9670DEDEA74C30294883535BD5` |

> 已有旧版直接覆盖安装到同一目录即可，只更新 `app\`，原有数据与配置全部保留。

### 想改代码 / 本地二次开发 / 自己打包

需要 Node.js >= 24 与 pnpm >= 12：

```bash
git clone https://github.com/Oliver649453661/checode.git
cd checode
pnpm install --frozen-lockfile

# 启动开发模式（服务端 + Web）
pnpm dev

# 构建桌面端 + 服务端 + Web 产物
pnpm build:desktop

# 直接运行构建好的本地服务与 Web 界面
node apps/server/dist/bin.mjs
```

本地直接打出 Windows x64 安装包：

```bash
pnpm dist:desktop:win:x64
```

## 仓库目录一览

| 目录                                                   | 干嘛用的                                                                                                            |
| :----------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------ |
| [`apps/desktop`](./apps/desktop)                       | Electron 桌面壳、Windows 托盘/角标、启动前 `DataHome` 重定向及 NSIS/DMG/Linux 打包                                  |
| [`apps/server`](./apps/server)                         | Effect v4 HTTP/WebSocket 服务端、SQLite 事件溯源编排（`orchestration-v2`）、Git Worktree/快照、MCP 服务与 `che` CLI |
| [`apps/web`](./apps/web)                               | React 19 + Vite 前端工作台（流式 Markdown、虚拟时间线、内联 Diff、内置终端、设置与中英双语）                        |
| [`apps/mobile`](./apps/mobile)                         | Expo / React Native 移动端与原生终端/Diff 模块                                                                      |
| [`packages/contracts`](./packages/contracts)           | 前后端共享的 Effect `Schema` 协议与 RPC 权限范围                                                                    |
| [`packages/client-runtime`](./packages/client-runtime) | 共享连接管理、DPoP 认证与客户端 Atom 状态投影层                                                                     |
| [`packages/shared`](./packages/shared)                 | 跨包底座（`DataHome`、`nodeSqliteClient`、`SpawnCli`、`shell`、主题等）                                             |
| [`packages/provider-*`](./packages)                    | 事务性托管 CLI 安装器（`provider-setup`）与各智能体驱动适配器                                                       |
| [`packages/source-control-*`](./packages)              | GitHub / GitLab / Bitbucket / Azure DevOps / Forgejo 托管平台集成                                                   |
| [`native/resource-monitor`](./native/resource-monitor) | Rust 写的轻量资源监控 sidecar                                                                                       |
| [`infra/relay`](./infra/relay)                         | 可选的自托管 Cloudflare Worker 远程中继                                                                             |
| [`docs`](./docs/README.md)                             | 使用说明、架构设计文档与开发运维手册                                                                                |
| [`scripts`](./scripts)                                 | 构建、打包、独立性审计、文案对齐与发布校验脚本                                                                      |

## 文档、反馈与开源协议

- 详细使用与架构文档都在 [docs/README.md](./docs/README.md)。
- 用起来碰到 Bug 或顺手想补个小修复，欢迎直接提 Issue / PR，参考 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [AGENTS.md](./AGENTS.md)；安全问题请按 [SECURITY.md](./SECURITY.md) 私下反馈。
- 源代码遵循 [MIT License](./LICENSE) 开源；**CheCode** 与 **cheche** 的品牌名称与图标规范见 [TRADEMARK.md](./TRADEMARK.md)。
