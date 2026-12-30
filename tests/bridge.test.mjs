import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket from "ws";
import { createServer, request as httpRequest } from "node:http";
import { observePluginPages } from "../src/plugin-pages.mjs";
import { startApiBridge, nativeApiAvailable } from "../src/bridge.mjs";

function fixture() {
  let enabled = true;
  let disposed = 0;
  const calls = [];
  const streams = [];
  const peers = [];
  const connection = {
    createSharedFetchHandler: () => ({
      requestBodyMode: () => "buffered",
      fetch: async (request, peer) => {
        calls.push({ url: request.url, cookie: request.headers.get("cookie"), principal: peer.principal });
        if (new URL(request.url).pathname === "/api/wait") {
          await new Promise(resolve => request.signal.addEventListener("abort", resolve, { once: true }));
          return new Response(null, { status: 204 });
        }
        return Response.json({ echo: await request.json() });
      },
    }),
    createPeer: ({ principal }) => {
      const lifetime = new AbortController();
      const effects = new Set();
      const peer = {
        principal, signal: lifetime.signal,
        ctx: { effect: (fn) => { const close = fn(); effects.add(close); return () => { effects.delete(close); close(); }; } },
        dispose: async () => { disposed++; lifetime.abort(); for (const close of effects) close(); effects.clear(); },
      };
      peers.push(peer);
      return peer;
    },
  };
  const gateway = { wireStream: {
    async *open(endpoint, payload, uplink, peer, signal) {
      streams.push({ endpoint, peer, signal });
      if (endpoint === "fixture/fail") throw new Error("fixture failure");
      if (endpoint === "fixture/echo") {
        for await (const item of uplink) yield item;
      } else {
        yield payload;
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      }
    },
    failure: () => ({ code: "fixture/failure", message: "stream failed", details: {} }),
  } };
  return { connection, gateway, calls, streams, peers, enabled: () => enabled, disable: () => { enabled = false; }, disposed: () => disposed };
}

async function login(bridge) {
  const url = new URL(bridge.address.launchUrl);
  const response = await fetch(url, { redirect: "manual" });
  assert.equal(response.status, 303);
  const cookie = response.headers.get("set-cookie").split(";", 1)[0];
  assert.match(cookie, /^dsh-auth-vscode-[a-f0-9]+=[A-Za-z0-9_-]+$/);
  await response.body?.cancel();
  return { base: url.origin, cookie };
}

function websocket(base, cookie) {
  return new WebSocket(base.replace("http:", "ws:") + "/api/remote.mux", { headers: { Cookie: cookie } });
}
function rawStatus(url, headers) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { headers, agent: false }, response => { response.resume(); resolve(response.statusCode); });
    request.on("error", reject); request.end();
  });
}
function inbox(socket) {
  const messages = [];
  const waiting = [];
  socket.on("message", data => { const value = JSON.parse(data.toString()); const next = waiting.shift(); if (next) next(value); else messages.push(value); });
  return () => messages.length ? Promise.resolve(messages.shift()) : new Promise(resolve => waiting.push(resolve));
}

test("independent API authenticates owners and enforces Host/Origin without desktop renderer credentials", async () => {
  const f = fixture();
  let waterfall = 0;
  const bridge = await startApiBridge(f.connection, f.gateway, f.enabled, async (_req, _res, next) => { waterfall++; await next(); });
  try {
    const { base, cookie } = await login(bridge);
    assert.equal((await fetch(base + "/api")).status, 401);
    assert.equal((await fetch(base + "/?token=wrong", { redirect: "manual" })).status, 401);
    assert.equal((await fetch(bridge.address.launchUrl, { redirect: "manual", headers: { Origin: "https://foreign.example" } })).status, 403);
    assert.equal(await rawStatus(base + "/api", { Cookie: cookie, Host: "foreign.example" }), 403);
    const response = await fetch(base + "/api/fixture.call", { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: '{"value":"fixture"}' });
    assert.deepEqual(await response.json(), { echo: { value: "fixture" } });
    assert.equal(f.calls[0].cookie, null);
    assert.deepEqual(f.calls[0].principal, { kind: "owner" });
    assert.equal(waterfall, 1);
    assert.equal((await fetch(base + "/index.html", { headers: { Cookie: cookie } })).status, 404);
    f.disable(); bridge.enforceSwitch();
    assert.equal(await rawStatus(base + "/api", { Cookie: cookie }), 403);
    assert.ok(f.disposed() >= 1);
  } finally { await bridge.close(); }
});

function pageHost(ready = true) {
  let observe;
  const id = "@fixture/activity";
  const rev = "123456abcdef";
  const url = "plugins/??" + id + "/client.js&rev=" + rev;
  const module = { id, rev, url, inject: ["@deepseek-ai/dsh-client-ui-layout"] };
  const graph = { release: { version: "0.3.0-rc.5" }, entries: [module] };
  const entry = { options: { name: id }, disabled: false, fiber: { state: 2, uid: 7 } };
  const routes = new Map();
  const webServer = {
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
    match(path) {
      return routes.get(path) ?? [...routes.values()].filter(route =>
        route.kind === "prefix" && path.startsWith(route.path + "/")).sort((a, b) => b.path.length - a.path.length)[0];
    },
    async readResource(request, peer) {
      assert.equal(request.headers.has("cookie"), false);
      assert.equal(new URL(request.url).pathname + new URL(request.url).search, "/" + url);
      assert.equal(peer.principal.kind, "owner");
      return new Response("register()", { headers: { "content-type": "text/javascript", "set-cookie": "ignored" } });
    },
  };
  routes.set("/plugins/", { kind: "prefix", path: "/plugins", resource() {} });
  const ctx = {
    get(key) {
      if (!ready) return undefined;
      if (key === "webServer") return webServer;
      return key === "clientModules" ? { graphFor: () => graph } : { entries: () => [entry] };
    },
    on(key, handler) { assert.equal(key, "internal/get"); observe = handler; },
  };
  const pages = observePluginPages(ctx);
  const register = (uid, route) => observe({ fiber: { uid } }, "webServer", null, () => webServer).register(route);
  return { ctx, pages, register, graph, entry, webServer, activate() { ready = true; }, path: "/" + url,
    headers: { "x-dsh-module": id, "x-dsh-revision": rev, "x-dsh-path": "/activity/state" } };
}

test("registrations before the module graph is ready are checked against the live graph", async () => {
  const host = pageHost(false);
  const peer = { principal: { kind: "owner" } };
  const request = { url: "/__vscode_dsh/plugin-page/v1", headers: host.headers, method: "GET" };
  const signal = new AbortController().signal;
  const remove = host.register(7, { kind: "prefix", path: "/activity", handler() {} });
  assert.equal(await host.pages(request, peer, signal), undefined);
  host.activate();
  host.graph.release.version = "unknown";
  assert.equal(await host.pages(request, peer, signal), undefined);
  host.graph.release.version = "0.3.0-rc.5";
  assert.match((await host.pages(request, peer, signal)).body, /^[a-f0-9-]{36}$/);
  remove();
  assert.equal(await host.pages(request, peer, signal), undefined);
});

test("page routes and sources accept compatible releases and reject older or malformed ones per request", async () => {
  const host = pageHost();
  const peer = { principal: { kind: "owner" } };
  const source = { url: host.path, method: "GET", headers: {} };
  const request = { url: "/__vscode_dsh/plugin-page/v1", headers: host.headers, method: "GET" };
  const signal = new AbortController().signal;
  const supported = ["0.3.0-rc.5", "0.3.0-rc.6", "0.3.0", "0.4.0-alpha.1", "0.4.0-rc.1", "0.4.0-rc.1+sha.abc", "0.4.0-rc.2", "0.4.0", "0.4.1-alpha.1", "0.4.1", "1.0.0"];
  for (const version of supported) {
    host.graph.release.version = version;
    const remove = host.register(7, { kind: "prefix", path: "/activity", handler() {} });
    assert.equal((await host.pages(source, peer, signal))?.body.toString(), "register()", version);
    assert.match((await host.pages(request, peer, signal))?.body, /^[a-f0-9-]{36}$/, version);
    remove();
    assert.equal(await host.pages(request, peer, signal), undefined, version);
  }
  host.graph.release.version = "0.4.0-rc.1";
  const remove = host.register(7, { kind: "prefix", path: "/activity", handler() {} });
  assert.match((await host.pages(request, peer, signal)).body, /^[a-f0-9-]{36}$/);
  for (const version of ["0.3.0-rc.4", "0.3.0-beta.99", "0.4.0-rc.01", "unknown", ""]) {
    host.graph.release.version = version;
    assert.equal(await host.pages(source, peer, signal), undefined, version);
    assert.equal(await host.pages(request, peer, signal), undefined, version);
  }
  remove();
});

test("page scripts require an authenticated owner, an active layout module and the exact revision", async () => {
  const f = fixture();
  const host = pageHost();
  const bridge = await startApiBridge(f.connection, f.gateway, f.enabled, undefined, { pages: host.pages });
  try {
    const { base, cookie } = await login(bridge);
    const read = (path, headers = {}) => fetch(base + path, { headers: { cookie, ...headers }, redirect: "error" });
    assert.equal((await fetch(base + host.path)).status, 401);
    const result = await read(host.path);
    assert.equal(await result.text(), "register()");
    assert.equal(result.headers.get("set-cookie"), null);
    assert.equal(result.headers.get("content-type"), "text/javascript");
    const original = host.webServer.readResource;
    const sized = size => { host.webServer.readResource = async () =>
      new Response("x".repeat(size), { headers: { "content-type": "text/javascript" } }); };
    const parts = { "x-dsh-page-source": "parts-v1" };
    sized(3 * 1024 * 1024);
    assert.equal((await read(host.path, { "x-dsh-page-source": "other" })).status, 403);
    assert.equal((await (await read(host.path, parts)).text()).length, 3 * 1024 * 1024);
    sized(3 * 1024 * 1024 + 1);
    assert.equal((await read(host.path, parts)).status, 403);
    host.webServer.readResource = original;
    assert.equal((await read(host.path, { origin: base })).status, 403);
    assert.equal((await read(host.path, { "sec-fetch-site": "same-origin" })).status, 403);
    for (const path of [host.path + "&map=1", host.path.replace("abcdef", "abcdee"), "/plugins/??demo/client.js", "/plugins/index.html", "/activity/state"])
      assert.notEqual((await read(path)).status, 200);
    host.entry.disabled = true;
    assert.equal((await read(host.path)).status, 403);
    host.entry.disabled = false;
    host.graph.entries.push(host.graph.entries[0]);
    assert.equal((await read(host.path)).status, 403);
    host.graph.entries.pop();
    host.graph.release.version = "unknown";
    assert.equal((await read(host.path)).status, 403);
    host.graph.release.version = "0.3.0-rc.5";
    for (const response of [
      new Response("not a script"),
      new Response(null, { status: 302, headers: { location: "/other" } }),
      new Response("x".repeat(1048577), { headers: { "content-type": "text/javascript" } }),
    ]) {
      host.webServer.readResource = async () => response;
      assert.equal((await read(host.path)).status, 403);
      assert.equal(response.body?.locked ?? false, false);
    }
    assert.equal(f.calls.length, 0);
  } finally { await bridge.close(); }
});

test("page grants bind the current handler and fiber, filter JSON and never pass credentials", async () => {
  const f = fixture();
  const host = pageHost();
  const bridge = await startApiBridge(f.connection, f.gateway, f.enabled, undefined, { pages: host.pages });
  try {
    const { base, cookie } = await login(bridge);
    const send = (headers = {}, body) => fetch(base + "/__vscode_dsh/plugin-page/v1", {
      method: body === undefined ? "GET" : "POST", body,
      headers: { cookie, ...host.headers, "content-type": "application/json", ...headers },
    });
    const calls = [];
    const route = { kind: "prefix", path: "/activity", async handler(req, res) {
      let value = "";
      for await (const chunk of req) value += chunk.toString();
      calls.push({ headers: Object.keys(req.headers).sort(), value, path: req.url });
      res.setHeader("set-cookie", "ignored");
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    } };
    const removeEarly = host.webServer.register(route);
    assert.equal((await send()).status, 403);
    removeEarly();
    const release = host.register(7, route);
    const proof = { "x-dsh-grant": await (await send()).text() };
    assert.match(proof["x-dsh-grant"], /^[a-f0-9-]{36}$/);
    const result = await send(proof, '{"name":"sample"}');
    assert.equal(result.headers.has("set-cookie"), false);
    assert.deepEqual(await result.json(), { ok: true });
    assert.deepEqual(calls, [{ headers: ["content-length", "content-type", "host"], value: '{"name":"sample"}', path: "/activity/state" }]);
    for (const body of ["not JSON", '{"secret":"hidden"}', "[".repeat(20) + "]".repeat(20), " ".repeat(65537)])
      assert.equal((await send(proof, body)).status, 403);
    for (const path of ["/api/session", "/activity/../other", "/activity/foo%2fbar", "https://outside.test"])
      assert.equal((await send({ ...proof, "x-dsh-path": path })).status, 403);
    const removeShadow = host.register(9, { ...route, kind: "exact", path: "/activity/state" });
    assert.equal((await send(proof)).status, 403);
    removeShadow();
    host.entry.fiber.uid++;
    assert.equal((await send(proof)).status, 403);
    host.entry.fiber.uid--;
    release();
    host.register(7, route);
    assert.equal((await send(proof)).status, 403);
    assert.equal(calls.length, 1);
    assert.equal(f.calls.length, 0);
  } finally { await bridge.close(); }
});

test("page state removes private fields and permits only owned nested API reads", async () => {
  const host = pageHost();
  const peer = { principal: { kind: "owner" } };
  const signal = new AbortController().signal;
  const path = "/api/vendor/example";
  const call = (extra = {}, method = "GET") => host.pages({
    url: "/__vscode_dsh/plugin-page/v1", method,
    headers: { ...host.headers, "x-dsh-path": path + "/state", ...extra },
  }, peer, signal);
  let calls = 0;
  const route = { kind: "prefix", path, auth: "required", handler(req, res) {
    calls++;
    assert.equal(req.headers["x-dsh-example"], "1");
    assert.equal(req.headers.cookie, undefined);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, config: { dataFile: "C:\\private", folder: "/home/private",
      hasPassword: true, passwordStoredIn: "file", credentialRef: "hidden", username: "hidden",
      webhookURL: "hidden", tokenRef: "hidden", configured: true } }));
  } };
  const release = host.register(7, route);
  const proof = { "x-dsh-grant": (await call()).body, "content-type": "application/json" };
  const result = await call(proof);
  assert.deepEqual(JSON.parse(result.body), { ok: true, config: { folder: "", webhookURL: "", configured: true } });
  assert.equal(await call(proof, "POST"), undefined);
  const shadow = host.register(8, { ...route, kind: "exact", path: path + "/state" });
  assert.equal(await call(proof), undefined);
  shadow();
  release();
  host.register(7, { ...route, auth: undefined });
  assert.equal(await call(), undefined);
  assert.equal(calls, 1);
});

test("only lists a matching live fiber's own direct zero-argument collection", async () => {
  const host = pageHost();
  const peer = { principal: { kind: "owner" } };
  const signal = new AbortController().signal;
  const { "x-dsh-path": _path, ...headers } = host.headers;
  const read = (namespace = "items", extra = {}) => host.pages({
    url: "/__vscode_dsh/plugin-page/v1", method: "GET",
    headers: { ...headers, "x-dsh-collection": namespace, ...extra },
  }, peer, signal);
  const service = {};
  service.typertRemote = { service, namespace: "items", serviceKey: "items" };
  const fiber = host.entry.fiber;
  const provision = { name: "items", value: service, ctx: { fiber } };
  fiber.provisions = new Set([provision]);
  let calls = 0, closed = 0;
  const descriptor = { id: "src:items#items/list", namespace: "items", service: "items",
    method: "list", invocation: { kind: "direct" }, result: { mode: "src-json" }, parameters: [] };
  const prepared = { descriptor, endpoint: "items/list", receiver: service, args: [],
    invocation: { close() { closed++; } } };
  const gateway = {
    prepareInvocation(request) {
      assert.deepEqual(request, { namespace: "items", method: "list", args: {}, signal, peer });
      return prepared;
    },
    invokePrepared() { calls++; return [{ text: "ok", workspace: "C:\\private" }]; },
  };
  const get = host.ctx.get;
  host.ctx.get = key => key === "typertGateway" ? gateway : get(key);
  for (const namespace of ["other", "constructor", "items/execute"]) assert.equal(await read(namespace), undefined);
  assert.equal(await read("items", { "x-dsh-path": "/state" }), undefined);
  prepared.receiver = { typertRemote: { service: {} } };
  assert.equal(await read(), undefined);
  prepared.receiver = service;
  descriptor.implementation = "other";
  assert.equal(await read(), undefined);
  delete descriptor.implementation;
  assert.equal(closed, 2);
  assert.deepEqual(JSON.parse((await read()).body), [{ text: "ok", workspace: "" }]);
  assert.equal(calls, 1);
  gateway.invokePrepared = () => { fiber.provisions.clear(); return []; };
  assert.equal(await read(), undefined);
});

test("page calls discard stale and unsafe replies and abort pending work", async () => {
  const host = pageHost();
  const peer = { principal: { kind: "owner" } };
  const request = { url: "/__vscode_dsh/plugin-page/v1", headers: host.headers, method: "GET" };
  const open = async (handler, signal = new AbortController().signal) => {
    const release = host.register(7, { kind: "prefix", path: "/activity", handler });
    const receipt = await host.pages(request, peer, signal);
    const headers = { ...host.headers, "content-type": "application/json", "x-dsh-grant": receipt.body };
    try { return await host.pages({ ...request, headers }, peer, signal); }
    finally { release(); }
  };
  for (const [code, type, text] of [
    [302, "application/json", "{}"],
    [200, "text/html", "{}"],
    [200, "application/json", '{"token":"ignored"}'],
    [200, "application/json", "invalid"],
  ]) assert.equal(await open((_req, res) => res.writeHead(code, { "content-type": type }).end(text)), undefined);
  await assert.rejects(open((_req, res) => res.end("x".repeat(262145))), /too large/);
  await assert.rejects(open(() => { throw new Error("fixture"); }), /fixture/);
  const controller = new AbortController();
  let stream;
  const pending = open((req) => { stream = req; controller.abort(); }, controller.signal);
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(stream.destroyed, true);
  assert.equal(await open((_req, res) => {
    host.entry.disabled = true;
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  }), undefined);
});

test("shared Gateway mux carries concurrent streams, uplink/end, cancellation and failures", async () => {
  const f = fixture();
  const bridge = await startApiBridge(f.connection, f.gateway, f.enabled);
  try {
    const { base, cookie } = await login(bridge);
    const socket = websocket(base, cookie);
    const next = inbox(socket);
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "open", streamId: "watch", endpoint: "fixture/watch", payload: { marker: "fixture" } }));
    assert.deepEqual(await next(), { type: "item", streamId: "watch", value: { marker: "fixture" } });
    socket.send(JSON.stringify({ type: "open", streamId: "echo", endpoint: "fixture/echo", payload: {} }));
    socket.send(JSON.stringify({ type: "item", streamId: "echo", value: { text: "fixture" } }));
    socket.send(JSON.stringify({ type: "end", streamId: "echo" }));
    assert.deepEqual(await next(), { type: "item", streamId: "echo", value: { text: "fixture" } });
    assert.deepEqual(await next(), { type: "end", streamId: "echo" });
    socket.send(JSON.stringify({ type: "open", streamId: "fail", endpoint: "fixture/fail", payload: {} }));
    assert.equal((await next()).error.code, "fixture/failure");
    socket.send(JSON.stringify({ type: "cancel", streamId: "watch" }));
    await new Promise(resolve => f.streams[0].signal.addEventListener("abort", resolve, { once: true }));
    assert.equal(f.streams[0].signal.aborted, true);
    const closed = once(socket, "close");
    f.disable(); bridge.enforceSwitch();
    await closed;
  } finally { await bridge.close(); }
});

test("restart creates a fresh endpoint credential; disabled native API selects the bridge", async () => {
  const f = fixture();
  const first = await startApiBridge(f.connection, f.gateway, f.enabled);
  const old = first.address.launchUrl;
  await first.close();
  const second = await startApiBridge(f.connection, f.gateway, f.enabled);
  try {
    assert.notEqual(new URL(old).searchParams.get("token"), new URL(second.address.launchUrl).searchParams.get("token"));
    const server = { host: "127.0.0.1", port: 41234, protocol: "http:" };
    const requests = [];
    assert.equal(await nativeApiAvailable(server, async (url, options) => { requests.push(options); return new Response(null, { status: 401 }); }), true);
    assert.equal(await nativeApiAvailable(server, async () => new Response(null, { status: 403 })), false);
    assert.equal(await nativeApiAvailable({ ...server, host: "remote.example" }), false);
    assert.equal(requests[0].headers, undefined);
    assert.equal(requests[0].redirect, "error");
  } finally { await second.close(); }
});

test("OAuth callback forwards unauthenticated GET to native webServer without leaking cookies or native origin", async () => {
  const f = fixture();
  const forwarded = [];
  const webServer = { host: "127.0.0.1", port: 41235, protocol: "http:" };
  const nativeOrigin = `${webServer.protocol}//${webServer.host}:${webServer.port}`;
  const bridge = await startApiBridge(f.connection, f.gateway, f.enabled, undefined, {
    webServer,
    fetcher: async (url, options) => {
      forwarded.push({ url, options });
      return new Response("<html>signed in</html>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "dsh-native=secret; HttpOnly",
          location: `${nativeOrigin}/secret`,
        },
      });
    },
  });
  try {
    const base = new URL(bridge.address.launchUrl).origin;
    const response = await fetch(`${base}/oauth/callback?code=abc&state=xyz`, {
      headers: {
        Cookie: "dsh-auth-vscode-fake=1",
        Authorization: "Bearer secret",
        "Accept-Language": "zh-CN",
      },
      redirect: "manual",
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "<html>signed in</html>");
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("location"), null);
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].url, `${nativeOrigin}/oauth/callback?code=abc&state=xyz`);
    assert.equal(forwarded[0].options.method, "GET");
    assert.equal(forwarded[0].options.redirect, "manual");
    assert.equal(forwarded[0].options.headers.cookie, undefined);
    assert.equal(forwarded[0].options.headers.authorization, undefined);
    assert.equal(forwarded[0].options.headers["accept-language"], "zh-CN");
    // Only GET is exempt from session auth; Host/Origin and enabled switch still apply.
    assert.equal((await fetch(`${base}/oauth/callback?code=abc`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/oauth/callback?code=abc`, { headers: { Origin: `${webServer.protocol}//foreign.example` } })).status, 403);
    assert.equal(await rawStatus(`${base}/oauth/callback?code=abc`, { Host: "foreign.example" }), 403);
    f.disable(); bridge.enforceSwitch();
    assert.equal(await rawStatus(`${base}/oauth/callback?code=abc`, {}), 403);
  } finally { await bridge.close(); }
});

test("browser callback reaches a real native loopback handler without a bridge cookie", async () => {
  const native = createServer((req, res) => {
    res.writeHead(req.url === "/oauth/callback?code=a%2Bb&state=xyz" && !req.headers.cookie ? 200 : 400);
    res.end("callback handled");
  });
  native.listen(0, "127.0.0.1");
  await once(native, "listening");
  const f = fixture();
  let bridge;
  try {
    bridge = await startApiBridge(f.connection, f.gateway, f.enabled, undefined, {
      webServer: { host: "127.0.0.1", protocol: "http:", port: native.address().port },
    });
    const base = new URL(bridge.address.launchUrl).origin;
    const response = await fetch(base + "/oauth/callback?code=a%2Bb&state=xyz");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "callback handled");
    assert.equal((await fetch(base + "/api")).status, 401);
  } finally {
    await bridge?.close();
    native.close();
    native.closeAllConnections();
  }
});

test("native HTTPS and IPv6 stay on loopback", async () => {
  const f = fixture();
  const bridge = await startApiBridge(f.connection, f.gateway, f.enabled, undefined, {
    webServer: { host: "::1", protocol: "https:", port: 41235 },
    fetcher: async (url) => new Response(null, { status: url === "https://[::1]:41235/oauth/callback" ? 204 : 400 }),
  });
  try {
    assert.equal((await fetch(new URL("/oauth/callback", bridge.address.launchUrl))).status, 204);
  } finally { await bridge.close(); }
});

test("OAuth callback fails with 503 when native webServer is unavailable or non-loopback", async () => {
  const f = fixture();
  const bridge = await startApiBridge(f.connection, f.gateway, f.enabled, undefined, {
    webServer: { host: "remote.example", port: 41235, protocol: "http:" },
  });
  try {
    const base = new URL(bridge.address.launchUrl).origin;
    assert.equal((await fetch(`${base}/oauth/callback?code=abc`)).status, 503);
  } finally { await bridge.close(); }
});

test("collection writes require negotiation, direct JSON, the original provision and a bounded edit", async () => {
  const host = pageHost();
  const peer = { principal: { kind: "owner" } };
  const controller = new AbortController();
  const { signal } = controller;
  const { "x-dsh-path": _path, ...base } = host.headers;
  const headers = { ...base, "x-dsh-collection": "cards", "x-dsh-collection-mode": "edit-v1" };
  const url = "/__vscode_dsh/plugin-page/v1";
  const service = {};
  service.typertRemote = { service, namespace: "cards", serviceKey: "cards" };
  const fiber = host.entry.fiber;
  const provision = { name: "cards", value: service, ctx: { fiber } };
  fiber.provisions = new Set([provision]);
  let calls = 0, prepared = 0, closed = 0, receiver = service, source = "json";
  const gateway = {
    resolveDescriptor(namespace, method, endpoint) {
      const names = { list: [], create: ["input"], update: ["id", "patch"], delete: ["id"] }[method];
      if (!names) throw new Error("missing");
      return { id: "src:cards#" + endpoint, namespace, service: namespace, method,
        invocation: { kind: "direct" }, result: { mode: "src-json" },
        parameters: names.map(name => ({ name, wire: name, source, codec: { mode: "src-json" } })) };
    },
    prepareInvocation(request) {
      prepared++;
      const { namespace, method, args } = request;
      const endpoint = namespace + "/" + method;
      return { endpoint, descriptor: this.resolveDescriptor(namespace, method, endpoint),
        args: Object.values(args), receiver, invocation: { close() { closed++; } } };
    },
    invokePrepared({ args, descriptor }) {
      if (descriptor.method === "list") return [{ id: "a" }];
      calls++;
      if (descriptor.method === "delete") return true;
      return { id: "a", ...args.at(-1), token: "redacted" };
    },
  };
  const get = host.ctx.get;
  host.ctx.get = key => key === "typertGateway" ? gateway : get(key);
  const read = await host.pages({ url, method: "GET", headers }, peer, signal);
  const { grant, operations } = JSON.parse(read.body);
  assert.deepEqual(operations, ["create", "update", "delete"]);
  const write = (change, extra = {}) => {
    const bytes = Buffer.from(JSON.stringify(change));
    return host.pages({ url, method: "POST", headers: { ...headers, "content-type": "application/json",
      "content-length": String(bytes.length), "x-dsh-grant": grant, ...extra },
      async *[Symbol.asyncIterator]() { yield bytes; },
    }, peer, signal);
  };
  const change = { operation: "update", id: "a", fields: { name: "new", completed: true } };
  assert.deepEqual(JSON.parse((await write(change)).body), { value: { id: "a", ...change.fields } });
  assert.deepEqual(JSON.parse((await write({ operation: "delete", id: "a" })).body), { value: true });
  for (const extra of [{ "x-dsh-grant": "wrong" }, { "x-dsh-collection-mode": undefined },
    { "x-dsh-path": "/other" }, { "content-length": "65537" }, { "content-type": "text/html" },
    { "x-dsh-revision": "000000000000" }]) assert.equal(await write(change, extra), undefined);
  for (const bad of [{ operation: "execute", id: "a" }, { ...change, id: "/file" }, { ...change, method: "other" },
    ...[{ workspace: "here" }, { lane: {} }, { token: "x" }, { name: "x".repeat(65536) },
      { name: "file:///invalid" }, { completed: 1 }].map(fields => ({ ...change, fields }))])
    assert.equal(await write(bad), undefined);
  source = "lookup";
  assert.equal(await write(change), undefined);
  assert.equal(prepared, 3);
  source = "json";
  receiver = { typertRemote: { service: {} } };
  assert.equal(await write(change), undefined);
  assert.equal(closed, 1);
  receiver = service;
  fiber.provisions = new Set([{ ...provision }]);
  assert.equal(await write(change), undefined);
  controller.abort();
  await assert.rejects(write(change), { name: "AbortError" });
  assert.equal(calls, 2);
});
