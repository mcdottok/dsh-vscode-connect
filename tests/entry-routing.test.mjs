import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import WebSocket from "ws";
import { apply } from "../src/index.mjs";

async function fixture(failBridge = false, hmr) {
  let nativeRequests = 0;
  let nativeCredentials = 0;
  let signIn;
  const native = createServer((_request, response) => {
    nativeRequests++;
    response.writeHead(401).end();
  });
  await new Promise(resolve => native.listen(0, "127.0.0.1", resolve));
  const effects = [];
  let route;
  const ctx = {
    inject(_services, enter) { enter(this); },
    get: name => name === "hmr" ? hmr : undefined,
    webServer: { host: "127.0.0.1", port: native.address().port, protocol: "http:" },
    effect: fn => { effects.push(fn()); },
    settings: { describe: () => [{ ns: "vscode-connect", revision: 0 }] },
    waterfall: (_event, _request, _response, next) => next(),
    typertGateway: { wireStream: {
      open: async function* () { if (hmr) yield await hmr.probe(); },
      failure: () => ({ code: "fixture", message: "fixture", details: {} }),
    } },
    connection: {
      createPeer: () => ({ ctx: { effect: fn => fn() }, signal: new AbortController().signal, dispose: () => {} }),
      authenticatedUrl: () => { nativeCredentials++; return `http://127.0.0.1:${native.address().port}/?token=fixture-native`; },
      fetch: { register: value => { route = value; } },
      createSharedFetchHandler: () => {
        hmr?.onCreate();
        if (failBridge) throw new Error("fixture bridge unavailable");
        return {
          requestBodyMode: () => "buffered",
          fetch: async request => {
            if (hmr) return Response.json(await hmr.probe());
            if (new URL(request.url).pathname === "/api/account/startSignIn") {
              const body = await request.text();
              signIn = { message: JSON.parse(body), length: request.headers.get("content-length"), bytes: Buffer.byteLength(body) };
              // Desktop's login window only admits callbacks on the shell's own origin.
              if (signIn.message.payload.args.callbackOrigin !== `http://127.0.0.1:${native.address().port}`)
                return new Response(null, { status: 400 });
            }
            return Response.json({ ok: true });
          },
        };
      },
    },
  };
  apply(ctx, { enabled: { get: () => true } });
  return {
    nativePort: native.address().port,
    signIn: () => signIn,
    copy: () => route.fetch(new Request(`http://127.0.0.1:${native.address().port}${route.path}`, { method: "POST" })),
    nativeRequests: () => nativeRequests,
    nativeCredentials: () => nativeCredentials,
    close: async () => {
      for (const cleanup of effects.reverse()) await cleanup();
      await new Promise(resolve => native.close(resolve));
    },
  };
}

test("hot activation isolates later HTTP and mux operations without clearing other host context", { timeout: 5000 }, async () => {
  const executing = new AsyncLocalStorage();
  const other = new AsyncLocalStorage();
  const hmr = {
    executing,
    onCreate() {
      assert.equal(other.getStore(), "fixture");
      assert.equal(executing.getStore(), undefined);
    },
    async probe() {
      if (executing.getStore()) throw new Error("HMR transactions cannot be nested");
      return executing.run(true, async () => {
        await Promise.resolve();
        return { active: executing.getStore() };
      });
    },
  };
  const f = await other.run("fixture", () => executing.run(true, async () => {
    const plugin = await fixture(false, hmr);
    assert.equal(executing.getStore(), true);
    await assert.rejects(hmr.probe(), /cannot be nested/);
    return plugin;
  }));
  let socket;
  try {
    const { url } = await (await f.copy()).json();
    const login = await fetch(url, { redirect: "manual" });
    const cookie = login.headers.get("set-cookie").split(";", 1)[0];
    await login.body?.cancel();
    const base = new URL(url).origin;
    const expected = { active: true };
    socket = new WebSocket(base.replace("http:", "ws:") + "/api/remote.mux", { headers: { Cookie: cookie } });
    await once(socket, "open");
    const message = once(socket, "message");
    socket.send(JSON.stringify({ type: "open", streamId: "test", endpoint: "fixture/probe", payload: {} }));
    const [frame] = await message;
    assert.deepEqual(JSON.parse(frame.toString()), { type: "item", streamId: "test", value: expected });
    for (const action of ["update", "enable", "remove"]) {
      const response = await fetch(base + "/api/" + action, { method: "POST", headers: { Cookie: cookie }, body: "{}" });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), expected);
    }
  } finally { socket?.terminate(); await f.close(); }
});

test("Copy selects the bounded carrier even when the native API is available", async () => {
  const f = await fixture();
  try {
    const response = await f.copy();
    assert.equal(response.status, 200);
    const { url } = await response.json();
    const target = new URL(url);
    assert.notEqual(Number(target.port), f.nativePort);
    const login = await fetch(url, { redirect: "manual" });
    assert.equal(login.status, 303);
    assert.match(login.headers.get("set-cookie"), /^dsh-auth-vscode-/);
    await login.body?.cancel();
    assert.equal(f.nativeRequests(), 0);
    assert.equal(f.nativeCredentials(), 0);
  } finally { await f.close(); }
});

test("Desktop login registers the shell origin while the authenticated RPC stays on the dedicated carrier", async () => {
  const f = await fixture();
  try {
    const { url } = await (await f.copy()).json();
    const login = await fetch(url, { redirect: "manual" });
    const cookie = login.headers.get("set-cookie").split(";", 1)[0];
    await login.body?.cancel();
    const base = new URL(url).origin;
    const message = {
      type: "client-request", rpcId: "test-login", method: "account/startSignIn",
      payload: { args: { client: { locale: "zh-CN" }, callbackOrigin: base, loginSource: "desktop" } },
    };
    const post = (value, auth = true) => fetch(base + "/api/account/startSignIn", {
      method: "POST", headers: { "content-type": "application/json", ...(auth ? { Cookie: cookie } : {}) },
      body: JSON.stringify(value, null, 2),
    });
    assert.equal((await post(message, false)).status, 401);
    assert.equal(f.signIn(), undefined);
    const response = await post(message);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    message.payload.args.callbackOrigin = `http://127.0.0.1:${f.nativePort}`;
    assert.deepEqual(f.signIn().message, message);
    assert.equal(Number(f.signIn().length), f.signIn().bytes);
    assert.equal(f.nativeRequests(), 0);
    assert.equal(f.nativeCredentials(), 0);
    message.payload.args.callbackOrigin = "http://127.0.0.1:1234";
    assert.equal((await post(message)).status, 400);
  } finally { await f.close(); }
});

test("an unavailable bounded carrier fails visibly instead of issuing an unbounded native address", async () => {
  const f = await fixture(true);
  try {
    const response = await f.copy();
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: "CONNECTION_ADDRESS_UNAVAILABLE" });
    assert.equal(f.nativeRequests(), 0);
    assert.equal(f.nativeCredentials(), 0);
  } finally { await f.close(); }
});
