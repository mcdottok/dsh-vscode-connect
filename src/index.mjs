import { AsyncLocalStorage } from "node:async_hooks";
import z from "@deepseek-ai/schemastery";
import { CONNECT_PATH, createConnectHandler } from "./api.mjs";
import { loadPairingKey, startPairingServer } from "./pairing.mjs";
import { startApiBridge } from "./bridge.mjs";
import { observePluginPages } from "./plugin-pages.mjs";
import { startAutomaticDiscovery } from "./automatic-discovery.mjs";
import { createDesktopRestartController } from "./restart.mjs";

export const name = "vscode-connect";
export const inject = [];
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
});
const ENTRY = "vscode-connect";

// A listener inherits the async context of listen(), including the transaction
// that loaded this plugin. Only detach new listener lifetimes, never an actual
// host operation. DSH's optional HMR service has no public detached-start API.
function startListeners(ctx, start) {
  const transaction = ctx.get?.("hmr")?.executing;
  if (transaction instanceof AsyncLocalStorage && transaction.getStore() === true)
    return transaction.exit(start);
  return start();
}

export function apply(ctx, config) {
  // Other webServer consumers may precede us in the profile. Observe before
  // Cordis starts them, then wait for all services before opening a listener.
  let pages;
  try { pages = observePluginPages(ctx); }
  catch { ctx.logger?.warn("Plugin page routing is unavailable in this runtime."); }
  ctx.inject(["webServer", "connection", "settings", "credentials", "typertGateway"],
    inner => startConnect(inner, config, pages));
}

function startConnect(ctx, config, pages) {
  let stopped = false;
  let bridge;
  let runtimeVersion;
  const ready = ctx.typertGateway?.wireStream && ctx.effect
    ? startListeners(ctx, () => startApiBridge(ctx.connection, ctx.typertGateway, () => config.enabled.get() === true,
        (req, res, next) => ctx.waterfall("connection/request", req, res, next),
        { webServer: ctx.webServer, pages })).then(async (value) => {
        if (stopped) { await value.close(); throw new Error("Plugin disposed"); }
        bridge = value;
        return value;
      })
    : undefined;
  void ready?.catch(() => {});
  const address = async () => {
    if (stopped) throw new Error("Plugin disposed");
    // Every issued address must use our bounded mux. Selecting the native
    // carrier here bypasses its pending-byte cap and stalled-write deadline.
    const value = await ready;
    if (!value || stopped) throw new Error("Local API unavailable");
    return value.address;
  };
  ctx.effect?.(() => async () => {
    stopped = true;
    if (bridge) await bridge.close();
    else await ready?.catch(() => {}); // A late listener closes itself before disposal finishes.
  });
  let pairing;
  let automatic;
  if (process.platform === "win32" && ctx.credentials && ctx.effect) {
    let close;
    ctx.effect(() => async () => { stopped = true; close?.(); await automatic?.close(); });
    pairing = startListeners(ctx, () => loadPairingKey(ctx.credentials).then((key) => {
      if (stopped) throw new Error("Plugin disposed");
      close = startPairingServer(key, async () => {
        const target = await address();
        const { host, port, protocol } = target;
        if (host !== "127.0.0.1" || protocol !== "http:" || !Number.isSafeInteger(port) || port < 1 || port > 65535)
          throw new Error("Local listener unavailable");
        if (!target.launchUrl) throw new Error("Local listener unavailable");
        return target.launchUrl;
      }, () => config.enabled.get() === true);
      automatic = startAutomaticDiscovery(key, () => config.enabled.get() === true);
      return { version: 1, key };
    }));
    void pairing.catch(() => {});
  }
  const read = () => {
    const form = ctx.settings
      .describe({ redactSecrets: true })
      .find((row) => row.ns === ENTRY);
    if (!form) throw new Error("Connection settings unavailable");
    return { enabled: config.enabled.get() === true, revision: form.revision };
  };
  const desktopRestart = createDesktopRestartController(ctx, ctx.webServer, {
    isStopped: () => stopped,
  });
  // Native Connection enforces authentication, owner principal and Host/Origin trust.
  // Registrations belong to this fiber and disappear when the plugin is disabled.
  ctx.connection.fetch.register({
    path: CONNECT_PATH,
    methods: ["GET", "POST", "PATCH"],
    requestBody: "buffered",
    fetch: createConnectHandler(ctx.connection, ctx.webServer, {
      read,
      readRuntimeVersion: () => (runtimeVersion ??= import("@deepseek-ai/dsh-app-boot")
        .then(({ getDshRuntimeVersion }) => getDshRuntimeVersion())
        .catch(() => undefined)),
      capabilities: desktopRestart.capabilities,
      address,
      pair: async () => {
        if (!pairing) throw new Error("Pairing unavailable");
        return pairing;
      },
      restartStatus: () => desktopRestart.status(),
      restart: (options) => desktopRestart.restart(options),
      update: async (enabled, revision) => {
        await ctx.settings.update(ENTRY, { enabled }, revision);
        bridge?.enforceSwitch();
        await automatic?.refresh();
        return read();
      },
    }),
  });
}
