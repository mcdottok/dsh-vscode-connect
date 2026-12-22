<p align="center">
  <img src="https://raw.githubusercontent.com/mcdottok/dsh-vscode-connect/main/assets/vscode.png" alt="" width="96" height="96">
</p>

<h1 align="center">DSH VS Code Connect</h1>

<p align="center"><strong>在 DSH Desktop 和 VS Code 之间接续同一会话</strong></p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#手动连接">手动连接</a> ·
  <a href="https://marketplace.visualstudio.com/items?itemName=mcdottok.dsh-coding-for-vscode">VS Code 扩展商城</a> ·
  <a href="https://github.com/mcdottok/vscode-dsh">VS Code 扩展仓库</a> ·
  <a href="README.en.md">English</a>
</p>

这是安装在 **DSH Desktop（DeepSeek Harness）** 里的配套连接插件。与 VS Code 扩展 [DSH Coding For Vscode](https://marketplace.visualstudio.com/items?itemName=mcdottok.dsh-coding-for-vscode) 配合使用，让你在桌面端和编辑器中打开同一工作区与会话，实时接续讨论和审阅代码。

![DSH Desktop 与 VS Code 接续同一会话](docs/assets/demo-preview.jpg)

## 适用范围与平台支持

| 项目 | 说明 |
| --- | --- |
| 适用模式 | 仅 **DSH Desktop 模式**需要安装本插件。若只用扩展的 **DSH CLI 模式**独立运行，无需安装。 |
| Windows 同机 | 安装后默认开启连接入口，扩展会自动发现并连接桌面端，无需复制地址；支持从 VS Code 一键重启桌面端并自动恢复连接。 |
| macOS / Linux / 远程 | 首次连接时从桌面端复制一次连接地址，到 VS Code 中粘贴即可；macOS 支持从 VS Code 触发桌面端重启。 |

## 快速开始

1. **在 DSH Desktop 安装并启用本插件**
   在桌面端插件市场搜索 **dsh-vscode-connect**（作者 **mcdottok**）安装并启用；也可打开 **插件 → 添加插件**，输入 `dsh-vscode-connect@latest`。安装后保持桌面端运行（首次安装默认开启 **VS Code 连接**）。

2. **在 VS Code 安装 DSH Coding For Vscode**
   前往 [VS Code 扩展商城](https://marketplace.visualstudio.com/items?itemName=mcdottok.dsh-coding-for-vscode) 安装 **DSH Coding For Vscode**（`mcdottok.dsh-coding-for-vscode`），或执行：

   ```sh
   code --install-extension mcdottok.dsh-coding-for-vscode
   ```

   > [!NOTE]
   > 原扩展 **DSH Coding Agent**（`mcdottok.dsh-coding-agent`）此前被商城下架，现已更名为 **DSH Coding For Vscode**（`mcdottok.dsh-coding-for-vscode`）重新上架。如曾安装旧版，请先在 VS Code 中卸载旧扩展，再安装新版。原有会话保留在 DSH 中不受影响。

3. **连接桌面端并接续会话**
   在 VS Code 打开并信任项目文件夹，进入 DSH 面板的 **设置 → 连接**，选择 **DSH Desktop** 并点击 **连接桌面端**。Windows 同机将自动发现并连接；其他平台或自动连接失败时，按下方步骤手动连接。

连接时无需开启桌面端的浏览器访问，也无需切换桌面布局。

## 手动连接

1. 在 DSH Desktop 打开 **设置 → 通用设置 → VS Code 连接**，确认开关已开启。
2. 点击 **复制连接地址**（地址包含凭据，请勿分享给他人）。
3. 在 VS Code 命令面板执行 **DSH: 连接桌面端**，粘贴连接地址。

已保存的手动配置优先于自动发现；关闭桌面端的 **VS Code 连接** 会断开专用连接并停止自动发现。

## 常见问题

- **桌面端显示「已就绪」，代表已经连上了吗？**
  「已就绪」表示桌面端可以接受连接。实际连接状态请在 VS Code 的 DSH 面板查看。
- **连不上或断线后无法恢复怎么办？**
  确认桌面端正在运行、两端插件均已启用，且桌面端 **VS Code 连接** 开关处于开启状态；必要时重新复制最新地址走一次手动连接。
- **使用 DSH CLI 模式需要装这个插件吗？**
  不需要。**DSH CLI** 模式会启动独立服务，可单独使用；但如果同一会话已被另一个实例占用，请在原实例关闭会话、新建会话，或切换为 **DSH Desktop** 模式接续原会话。

## 其他安装方式与开发

<details>
<summary>使用 npm、本地 .tgz、DSH CLI 或离线 VSIX 安装</summary>

### 安装连接插件

- 也可直接从 [npm](https://www.npmjs.com/package/dsh-vscode-connect) 安装，或从 [GitHub Releases](https://github.com/mcdottok/dsh-vscode-connect/releases) 下载 `.tgz` 后在 DSH 中选择本地文件安装。若 npm 镜像尚未同步，请切换到官方源重试。
- 使用 DSH CLI 安装到 `web` profile：

  ```sh
  dsh plugin --profile web add dsh-vscode-connect@latest
  ```

- 使用**目标桌面端随附的 DSH CLI** 安装到 `desktop` profile：

  ```sh
  dsh plugin --profile desktop add dsh-vscode-connect@latest
  ```

### 离线安装 VS Code 扩展

从 [vscode-dsh Releases](https://github.com/mcdottok/vscode-dsh/releases) 下载 `dsh-coding-for-vscode-*.vsix`，在 VS Code 扩展视图选择 **… → 从 VSIX 安装…**，或执行：

```sh
code --install-extension "./dsh-coding-for-vscode-<version>.vsix"
```

</details>

<details>
<summary>兼容性与本地开发</summary>

DSH 兼容范围见 [`package.json` 的 `engines.dsh`](package.json)；较新的内核版本仍需验证实际桌面交互。

```sh
npm ci --ignore-scripts
npm test
```

Windows 可运行 `.\build.cmd` 将安装包输出到 `artifacts/`；也可运行 `npm run build`，创建 `artifacts/` 后执行 `npm pack --ignore-scripts --pack-destination artifacts`。

更多见[更新日志](CHANGELOG.md)、[贡献指南](CONTRIBUTING.md)和[生命周期检查记录](reviews/memory-lifecycle.md)。

</details>

## 许可证

本项目由社区独立维护，采用 [MIT 许可证](LICENSE)。DeepSeek 派生代码及依赖署名见[第三方声明](THIRD_PARTY_NOTICES.txt)。
