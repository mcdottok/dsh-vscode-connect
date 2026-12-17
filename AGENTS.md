# 实现代理操作规范

本文件是 `dsh-vscode-connect`（DSH Desktop 连接插件）仓库的强制约束。本仓库面向 DSH Desktop 侧连接入口，扩展内打包的 editor companion 位于 `vscode-dsh` 仓库，改动前先确认职责归属。

## 模块入口

- `src/index.mjs`：插件入口与宿主集成
- `src/api.mjs`、`src/bridge.mjs`：专用 API 通道桥接与发送积压保护
- `src/pairing.mjs`、`src/automatic-discovery.mjs`：配对握手与 Windows 同机自动发现
- `src/client.jsx`、`src/style.css`：DSH Desktop「通用设置 → VS Code 连接」界面
- `src/vendor/`：第三方派生代码（修改时须保留 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) 署名）

## 硬红线

- 凭据与连接地址处理留在服务端，保留显式复制动作、loopback 认证、专用通道背压保护（发送上限、超时与取消回收）及资源清理；专用通道不可用时明确失败，不静默回退到未受保护的原生地址。
- 官方 `@deepseek-ai/*` 仅作 `devDependencies` 随包构建，生产 `dependencies` 仅保留 `ws`；更新 `engines.dsh` 兼容范围时须核对目标宿主版本边界，不把未验证的宿主版本写成已完成现场验收。
- 严禁提交真实连接地址、凭据、个人 profile、`dist/`、`artifacts/` 或 `.tgz`。
- 修改面向用户的安装、连接或设置说明时，同步中英文 [README.md](README.md)、[README.en.md](README.en.md) 与桌面端 UI 文案。

## 验证命令

| 场景 | 命令 |
| --- | --- |
| 日常修改服务端代码（快速、不触发构建） | `npm run test:server` |
| 涉及客户端/打包或用户要求完整测试/构建 | `npm test`（含 `npm run build`） |
| 生命周期与内存诊断（按需） | `npm run test:memory -- 1000` |
| 提交前空白与格式检查 | `git diff --check`（本仓未配置 Prettier 时保持既有代码风格） |

## 协作、交付与版本

- 修改前先运行 `git status --short --branch`，保留用户未提交内容与本地产物。
- 默认只快速修改代码并留在工作区，由用户自行在仓库根目录运行 `.\build.cmd` 编译打包；仅用户明确要求时才编译、打包、安装或运行全量 CI。
- 仅用户明确确认并要求后才 `commit`，按独立功能或修复拆分并写清说明，授权仅限当次改动；仅明确要求时才 `push` 或发布。
- 日常修改保留版本号，记录在 [CHANGELOG.md](CHANGELOG.md) 的「未发布」；仅确认发布或明确要求时升版本并同步清单、适用锁文件与更新日志。
