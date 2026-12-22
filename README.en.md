<p align="center">
  <img src="https://raw.githubusercontent.com/mcdottok/dsh-vscode-connect/main/assets/vscode.png" alt="" width="96" height="96">
</p>

<h1 align="center">DSH VS Code Connect</h1>

<p align="center"><strong>Continue the same session in DSH Desktop and VS Code</strong></p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#connect-manually">Connect manually</a> ·
  <a href="https://marketplace.visualstudio.com/items?itemName=mcdottok.dsh-coding-for-vscode">VS Code Marketplace</a> ·
  <a href="https://github.com/mcdottok/vscode-dsh">Extension repo</a> ·
  <a href="README.md">简体中文</a>
</p>

Install this companion plugin in **DSH Desktop (DeepSeek Harness)** to pair with [DSH Coding For Vscode](https://marketplace.visualstudio.com/items?itemName=mcdottok.dsh-coding-for-vscode) in VS Code. Open the same workspace and session in both apps to continue discussions and review code in real time.

![The same session open in DSH Desktop and VS Code](docs/assets/demo-preview.jpg)

## Scope and platform support

| Item | Details |
| --- | --- |
| When you need it | Required only for **DSH Desktop mode**. Not needed if you use the standalone **DSH CLI mode** in VS Code. |
| Local Windows | Enabled by default after install. The VS Code extension discovers and connects to Desktop automatically, and can restart Desktop from VS Code with automatic reconnection. |
| macOS / Linux / Remote | Copy the connection address once from Desktop and paste it in VS Code to connect manually. macOS also supports triggering Desktop restart from VS Code. |

## Quick start

1. **Install and enable this plugin in DSH Desktop**
   Search for **dsh-vscode-connect** by **mcdottok** in the Desktop plugin marketplace, or open **Plugins → Add plugin** and enter `dsh-vscode-connect@latest`. Keep Desktop running (**VS Code connection** is on by default on a fresh install).

2. **Install DSH Coding For Vscode in VS Code**
   Install **DSH Coding For Vscode** (`mcdottok.dsh-coding-for-vscode`) from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=mcdottok.dsh-coding-for-vscode), or run:

   ```sh
   code --install-extension mcdottok.dsh-coding-for-vscode
   ```

   > [!NOTE]
   > The previous extension **DSH Coding Agent** (`mcdottok.dsh-coding-agent`) was removed from the Marketplace and has been republished as **DSH Coding For Vscode** (`mcdottok.dsh-coding-for-vscode`). If you installed the old version, uninstall it first before installing the new one. Your sessions remain in DSH.

3. **Connect and resume a session**
   Open and trust your project folder in VS Code, go to **Settings → Connection** in the DSH panel, choose **DSH Desktop**, and click **Connect to Desktop**. On the same Windows PC, discovery and connection run automatically; on other platforms or if automatic discovery fails, follow the manual steps below.

You can keep browser access disabled and stay in your current Desktop layout.

## Connect manually

1. In DSH Desktop, open **Settings → General → VS Code connection** and make sure the switch is on.
2. Click **Copy connection address** (keep it private because it contains credentials).
3. In the VS Code Command Palette, run **DSH: Connect to Desktop** and paste the address.

A saved manual address takes precedence over automatic discovery. Turning off **VS Code connection** in Desktop closes the dedicated connection and stops automatic discovery.

## Common questions

- **Does “ready” in Desktop mean I am already connected?**
  It means Desktop is ready to accept connections. Check the DSH panel in VS Code for the actual connection status.
- **What if I cannot connect or recover after a disconnect?**
  Verify that Desktop is running, both plugins are enabled, and **VS Code connection** is turned on in Desktop. If needed, copy a fresh address and connect manually again.
- **Do I need this plugin in DSH CLI mode?**
  No. **DSH CLI** mode starts a separate service and runs on its own. If another instance already holds a session, close it there, start a new session, or switch to **DSH Desktop** mode to resume the original one.

## Other installation methods and development

<details>
<summary>Install via npm, local .tgz, DSH CLI, or offline VSIX</summary>

### Install the connector plugin

- Also available on [npm](https://www.npmjs.com/package/dsh-vscode-connect), or download a `.tgz` from [GitHub Releases](https://github.com/mcdottok/dsh-vscode-connect/releases) to install from a local file in DSH. If your npm mirror has not synced yet, retry with the official registry.
- Install to the `web` profile via DSH CLI:

  ```sh
  dsh plugin --profile web add dsh-vscode-connect@latest
  ```

- Install to the `desktop` profile using **the CLI bundled with the target Desktop installation**:

  ```sh
  dsh plugin --profile desktop add dsh-vscode-connect@latest
  ```

### Install the VS Code extension offline

Download `dsh-coding-for-vscode-*.vsix` from [vscode-dsh Releases](https://github.com/mcdottok/vscode-dsh/releases) and choose **… → Install from VSIX…** in the VS Code Extensions view, or run:

```sh
code --install-extension "./dsh-coding-for-vscode-<version>.vsix"
```

</details>

<details>
<summary>Compatibility and local development</summary>

See [`engines.dsh` in `package.json`](package.json) for the supported DSH installation range. Desktop behavior on newer runtimes still needs verification.

```sh
npm ci --ignore-scripts
npm test
```

On Windows, run `.\build.cmd` to output the package into `artifacts/`. You can also run `npm run build`, create `artifacts/`, and run `npm pack --ignore-scripts --pack-destination artifacts`.

See the [changelog](CHANGELOG.md), [contributing guide](CONTRIBUTING.md), and [lifecycle checks](reviews/memory-lifecycle.md) for details.

</details>

## License

This independent community project uses the [MIT license](LICENSE). See the [third-party notices](THIRD_PARTY_NOTICES.txt) for DeepSeek-derived code and dependency attribution.
