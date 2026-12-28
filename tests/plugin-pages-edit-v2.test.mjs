import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { observePluginPages } from "../src/plugin-pages.mjs";
import { startApiBridge } from "../src/bridge.mjs";

const BROKER = "/__vscode_dsh/plugin-page/v1";
const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const clone = value => JSON.parse(JSON.stringify(value));

function makeHost({ initial = 1_000_000, ttlMs = 1_000, version = "0.3.0-rc.5" } = {}) {
  let clock = initial;
  const now = () => clock;
  const id = "@fixture/cards";
  const rev = "123456abcdef";
  const routes = new Map();
  const graph = { release: { version }, entries: [{ id, rev,
    url: "plugins/??" + id + "/client.js&rev=" + rev, inject: ["@deepseek-ai/dsh-client-ui-layout"] }] };
  const fiber = { state: 2, uid: 7 };
  const entry = { options: { name: id }, disabled: false, fiber };
  const service = {};
  service.typertRemote = { service, namespace: "cards", serviceKey: "cards" };
  const provision = { name: "cards", value: service, ctx: { fiber } };
  fiber.provisions = new Set([provision]);
  let records = [{ id: "a", title: "First", token: "do-not-return" }];
  let nextId = 0;
  const allowed = new Set(["list", "create", "update", "setPinned", "delete"]);
  const behavior = { prepare: undefined, invoke: undefined };
  const stats = { prepareCalls: [], invokeCalls: [], requests: [] };
  const names = { list: [], create: ["input"], update: ["id", "patch"], setPinned: ["id", "pinned"], delete: ["id"] };
  function defaultPrepare(request) {
    const descriptor = gateway.resolveDescriptor(request.namespace, request.method, request.namespace + "/" + request.method);
    stats.requests.push(request);
    return { endpoint: request.namespace + "/" + request.method, descriptor,
      args: descriptor.parameters.map(param => request.args[param.wire]), receiver: service,
      invocation: { close() {} } };
  }
  function defaultInvoke(prepared) {
    const method = prepared.descriptor.method;
    const args = prepared.args;
    if (method === "list") return clone(records);
    if (method === "delete") { records = records.filter(item => item.id !== args[0]); return true; }
    if (method === "create") { const item = { id: "item-" + (++nextId), ...args[0] }; records.push(item); return item; }
    if (method === "setPinned") return { id: args[0], pinned: args[1] };
    return { id: args[0], ...args[1] };
  }
  const gateway = {
    resolveDescriptor(namespace, method, endpoint) {
      if (namespace !== "cards" || !allowed.has(method) || endpoint !== namespace + "/" + method) throw new Error("missing");
      return { id: "src:cards#" + endpoint, namespace, service: namespace, method,
        invocation: { kind: "direct" }, result: { mode: "src-json" },
        parameters: names[method].map(name => ({ name, wire: name, source: "json", codec: { mode: "src-json" } })) };
    },
    prepareInvocation(request) {
      stats.prepareCalls.push(request.method);
      return behavior.prepare ? behavior.prepare(request, () => defaultPrepare(request)) : defaultPrepare(request);
    },
    invokePrepared(prepared) {
      stats.invokeCalls.push(prepared.descriptor.method);
      return behavior.invoke ? behavior.invoke(prepared, () => defaultInvoke(prepared)) : defaultInvoke(prepared);
    },
  };
  const webServer = {
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path); },
    match(path) { return routes.get(path) ?? [...routes.values()].filter(route => route.kind === "prefix" && path.startsWith(route.path + "/")).sort((a, b) => b.path.length - a.path.length)[0]; },
  };
  routes.set("/plugins/", { kind: "prefix", path: "/plugins", resource() {} });
  let observe;
  const ctx = {
    get(key) {
      if (key === "webServer") return webServer;
      if (key === "clientModules") return { graphFor: () => graph };
      if (key === "loader") return { entries: () => [entry] };
      if (key === "typertGateway") return gateway;
    },
    on(key, handler) { assert.equal(key, "internal/get"); observe = handler; },
  };
  const pages = observePluginPages(ctx, { now, ttlMs });
  const peer = { principal: { kind: "owner" } };
  const headers = { "x-dsh-module": id, "x-dsh-revision": rev };
  async function request(method, requestHeaders, body, signal = new AbortController().signal) {
    const merged = { ...headers, ...requestHeaders };
    const input = { url: BROKER, method, headers: merged, signal };
    if (body !== undefined) {
      const bytes = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      merged["content-type"] ??= "application/json";
      merged["content-length"] = String(bytes.length);
      input[Symbol.asyncIterator] = async function* () { yield bytes; };
    }
    return pages(input, peer, signal);
  }
  const read = (extra = {}, signal) => request("GET", { "x-dsh-collection": "cards", "x-dsh-collection-mode": "edit-v2", ...extra }, undefined, signal);
  const write = (change, { grant, operationId = randomUUID(), extra = {}, signal } = {}) => request("POST", {
    "x-dsh-collection": "cards", "x-dsh-collection-mode": "edit-v2", "x-dsh-grant": grant, "x-dsh-operation-id": operationId, ...extra,
  }, change, signal);
  const register = (uid, route) => observe({ fiber: { uid } }, "webServer", null, () => webServer).register(route);
  return { ctx, pages, gateway, graph, entry, fiber, provision, service, webServer, register, request, read, write, allowed, behavior, stats, peer,
    advance(ms) { clock += ms; }, now, ttlMs, get records() { return records; },
    set records(value) { records = value; } };
}

function json(reply) {
  assert.ok(reply, "expected a reply");
  assert.equal(reply.type, "application/json");
  assert.ok(reply.status === undefined || reply.status === 200);
  return JSON.parse(reply.body);
}
function accepted(reply) {
  assert.ok(reply, "expected a reply");
  assert.ok(reply.status === undefined || reply.status === 200, "unexpected refusal: " + reply.status);
  return reply;
}
function refusal(reply, status, code) {
  assert.ok(reply, "expected a refusal");
  assert.equal(reply.type, "application/json");
  assert.equal(reply.status, status);
  assert.deepEqual(JSON.parse(reply.body), { error: code });
}
const update = (title = "Second") => ({ operation: "update", id: "a", fields: { title } });

test("edit-v2 lists available operations and renews a bounded grant without renewing it on writes", async () => {
  const host = makeHost({ initial: 100_000, ttlMs: 500 });
  const first = json(accepted(await host.read()));
  assert.deepEqual(Object.keys(first).sort(), ["expiresAt", "grant", "items", "operations"]);
  assert.deepEqual(first.items, [{ id: "a", title: "First" }]);
  assert.deepEqual(first.operations, ["create", "update", "setPinned", "delete"]);
  assert.match(first.grant, UUID_V4);
  assert.equal(first.expiresAt, 100_500);
  assert.equal(JSON.stringify(first).includes("do-not-return"), false);
  assert.deepEqual(host.stats.prepareCalls, ["list"]);
  host.advance(100);
  const renewed = json(accepted(await host.read()));
  assert.equal(renewed.grant, first.grant);
  assert.equal(renewed.expiresAt, 100_600);
  assert.deepEqual(renewed.items, first.items);
  assert.deepEqual(renewed.operations, first.operations);
  const written = accepted(await host.write(update(), { grant: renewed.grant, operationId: randomUUID() }));
  assert.deepEqual(json(written), { value: { id: "a", title: "Second" } });
  const rotated = json(accepted(await host.read()));
  assert.equal(rotated.grant, first.grant, "a successful write must not extend the host grant lifetime");
  assert.equal(rotated.expiresAt, 100_600);
  host.advance(500);
  const next = json(accepted(await host.read()));
  assert.match(next.grant, UUID_V4);
  assert.notEqual(next.grant, first.grant);
  assert.equal(next.expiresAt, 101_100);
  refusal(await host.write(update(), { grant: first.grant, operationId: randomUUID() }), 403, "unavailable");
});

test("edit-v2 projects each mutation and replays only the same operation scope and body", async () => {
  const host = makeHost();
  const { grant, operations } = json(accepted(await host.read()));
  assert.deepEqual(operations, ["create", "update", "setPinned", "delete"]);
  const change = update();
  const operationId = randomUUID();
  const first = accepted(await host.write(change, { grant, operationId }));
  assert.equal(first.status, undefined);
  assert.deepEqual(json(first), { value: { id: "a", title: "Second" } });
  assert.deepEqual(host.stats.requests.at(-1).args, { id: "a", patch: { title: "Second" } });
  assert.deepEqual(host.stats.invokeCalls, ["list", "update"]);
  const replay = accepted(await host.write(clone(change), { grant, operationId }));
  assert.deepEqual(replay, first);
  assert.deepEqual(host.stats.prepareCalls, ["list", "update"]);
  assert.deepEqual(host.stats.invokeCalls, ["list", "update"]);
  refusal(await host.write(update("Different"), { grant, operationId }), 409, "conflict");
  refusal(await host.write({ operation: "delete", id: "a" }, { grant, operationId }), 409, "conflict");
  assert.deepEqual(host.stats.prepareCalls, ["list", "update"]);
  const create = { operation: "create", fields: { title: "Created", completed: false } };
  const createdId = randomUUID();
  const created = accepted(await host.write(create, { grant, operationId: createdId }));
  assert.deepEqual(json(created), { value: { id: "item-1", title: "Created", completed: false } });
  assert.deepEqual(accepted(await host.write(create, { grant, operationId: createdId })), created);
  assert.equal(host.records.length, 2);
  const pinnedId = randomUUID();
  const pin = { operation: "setPinned", id: "a", pinned: true };
  assert.deepEqual(json(accepted(await host.write(pin, { grant, operationId: pinnedId }))), { value: { id: "a", pinned: true } });
  const deleteId = randomUUID();
  const remove = { operation: "delete", id: "a" };
  assert.deepEqual(json(accepted(await host.write(remove, { grant, operationId: deleteId }))), { value: true });
  assert.equal(accepted(await host.write(remove, { grant, operationId: deleteId })).body.toString(), JSON.stringify({ value: true }));
  assert.equal(host.records.length, 1, "a replayed deletion does not run again");
  assert.equal(host.stats.prepareCalls.filter(method => method === "delete").length, 1);
  assert.equal(host.stats.prepareCalls.filter(method => method === "setPinned").length, 1);
  const another = randomUUID();
  accepted(await host.write(update("Fresh intent"), { grant, operationId: another }));
  assert.equal(host.stats.prepareCalls.filter(method => method === "update").length, 2);
});

test("edit-v2 shares one in-flight mutation, conflicts concurrent variants and forgets it after its TTL", async () => {
  const host = makeHost({ initial: 50_000, ttlMs: 500 });
  const { grant } = json(accepted(await host.read()));
  let release, entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  host.behavior.invoke = async (prepared, fallback) => {
    if (prepared.descriptor.method !== "update") return fallback();
    entered();
    await gate;
    return { id: prepared.args[0], ...prepared.args[1] };
  };
  const operationId = randomUUID();
  const change = update("Shared");
  const first = host.write(change, { grant, operationId });
  const second = host.write(clone(change), { grant, operationId });
  await enteredPromise;
  await new Promise(resolve => setImmediate(resolve));
  const conflicting = host.write(update("Concurrent variant"), { grant, operationId });
  refusal(await conflicting, 409, "conflict");
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(accepted(a), accepted(b));
  assert.deepEqual(json(a), { value: { id: "a", title: "Shared" } });
  assert.equal(host.stats.prepareCalls.filter(method => method === "update").length, 1);
  assert.equal(host.stats.invokeCalls.filter(method => method === "update").length, 1);
  host.advance(499);
  assert.deepEqual(accepted(await host.write(change, { grant, operationId })), accepted(a));
  assert.equal(host.stats.prepareCalls.filter(method => method === "update").length, 1);
  host.advance(1);
  const { grant: nextGrant } = json(accepted(await host.read()));
  assert.notEqual(nextGrant, grant);
  assert.deepEqual(json(accepted(await host.write(change, { grant: nextGrant, operationId }))), json(a));
  assert.equal(host.stats.prepareCalls.filter(method => method === "update").length, 2, "expired idempotency records do not suppress a fresh intent");
});

test("edit-v2 refuses expired or rebound grants without dispatch and only offers supported operations", async () => {
  const host = makeHost({ initial: 20_000, ttlMs: 400 });
  const first = json(accepted(await host.read()));
  refusal(await host.write(update(), { grant: "wrong", operationId: randomUUID() }), 403, "unavailable");
  host.advance(100);
  const renewed = json(accepted(await host.read()));
  assert.equal(renewed.grant, first.grant);
  assert.equal(renewed.expiresAt, 20_500);
  host.advance(400);
  const calls = host.stats.prepareCalls.length;
  refusal(await host.write(update(), { grant: first.grant, operationId: randomUUID() }), 410, "expired");
  assert.equal(host.stats.prepareCalls.length, calls);
  const rotated = json(accepted(await host.read()));
  assert.notEqual(rotated.grant, first.grant);
  refusal(await host.write(update(), { grant: first.grant, operationId: randomUUID() }), 403, "unavailable");
  assert.equal(host.stats.prepareCalls.length, calls + 1, "only the list invokes the gateway after rotation");
  accepted(await host.write(update("Rotated"), { grant: rotated.grant, operationId: randomUUID() }));
  host.fiber.uid = 8;
  refusal(await host.write(update(), { grant: rotated.grant, operationId: randomUUID() }), 403, "unavailable");
  host.entry.disabled = true;
  refusal(await host.read(), 403, "unavailable");
  host.entry.disabled = false;
  const rebound = json(accepted(await host.read()));
  assert.notEqual(rebound.grant, rotated.grant);
  accepted(await host.write(update("Rebound"), { grant: rebound.grant, operationId: randomUUID() }));
  host.allowed.delete("setPinned");
  const limited = json(accepted(await host.read()));
  assert.deepEqual(limited.operations, ["create", "update", "delete"]);
  const prepared = host.stats.prepareCalls.length;
  refusal(await host.write({ operation: "setPinned", id: "a", pinned: false }, { grant: limited.grant, operationId: randomUUID() }), 400, "unsupported");
  refusal(await host.write({ operation: "execute", id: "a" }, { grant: limited.grant, operationId: randomUUID() }), 422, "validation");
  refusal(await host.write(update(), { grant: limited.grant, operationId: "not-a-uuid" }), 422, "validation");
  host.allowed.delete("list");
  refusal(await host.read(), 400, "unsupported");
  assert.equal(host.stats.prepareCalls.length, prepared);
  host.allowed.add("list");
  host.allowed.add("setPinned");
  host.allowed.delete("create");
  host.allowed.delete("update");
  host.allowed.delete("setPinned");
  host.allowed.delete("delete");
  const readonly = json(accepted(await host.read()));
  assert.deepEqual(readonly.operations, []);
  refusal(await host.write(update(), { grant: readonly.grant, operationId: randomUUID() }), 400, "unsupported");
});

test("edit-v2 maps preparation failures to stable codes without leaking diagnostics and caches each outcome", async () => {
  const host = makeHost();
  const { grant } = json(accepted(await host.read()));
  const cases = [
    ["gateway/bad-request", 422, "validation"],
    ["gateway/arguments-invalid", 422, "validation"],
    ["gateway/input-invalid", 422, "validation"],
    ["gateway/method-unavailable", 400, "unsupported"],
    ["gateway/definition-unavailable", 400, "unsupported"],
    ["gateway/signature-invalid", 400, "unsupported"],
    ["gateway/ambiguous-endpoint", 400, "unsupported"],
    ["gateway/internal-detail", 403, "unavailable"],
    [undefined, 403, "unavailable"],
  ];
  for (const [code, status, label] of cases) {
    host.behavior.prepare = () => { throw Object.assign(new Error("private upstream diagnostic"), { code }); };
    const reply = await host.write(update(), { grant, operationId: randomUUID() });
    refusal(reply, status, label);
    assert.equal(reply.body.includes("private"), false);
  }
  host.behavior.prepare = () => { throw Object.assign(new Error("private"), { code: "gateway/arguments-invalid" }); };
  const cachedId = randomUUID();
  const before = host.stats.prepareCalls.length;
  const first = await host.write(update(), { grant, operationId: cachedId });
  refusal(first, 422, "validation");
  refusal(await host.write(update(), { grant, operationId: cachedId }), 422, "validation");
  assert.equal(host.stats.prepareCalls.length, before + 1);
  host.behavior.prepare = undefined;
  accepted(await host.write(update(), { grant, operationId: randomUUID() }));
  const badId = randomUUID();
  host.behavior.invoke = () => { throw Object.assign(new Error("private"), { code: "gateway/bad-request" }); };
  let invoked = host.stats.invokeCalls.length;
  refusal(await host.write(update(), { grant, operationId: badId }), 422, "validation");
  refusal(await host.write(update(), { grant, operationId: badId }), 422, "validation");
  assert.equal(host.stats.invokeCalls.length, invoked + 1);
  const droppedId = randomUUID();
  host.behavior.invoke = () => { throw new Error("private transport detail"); };
  invoked = host.stats.invokeCalls.length;
  refusal(await host.write(update(), { grant, operationId: droppedId }), 502, "outcome-unknown");
  refusal(await host.write(update(), { grant, operationId: droppedId }), 502, "outcome-unknown");
  assert.equal(host.stats.invokeCalls.length, invoked + 1, "an ambiguous failure is terminal for that operation id");
  host.behavior.invoke = undefined;
  accepted(await host.write(update("New attempt"), { grant, operationId: randomUUID() }));
});

test("edit-v2 treats malformed, oversized or post-dispatch-lost mutation replies as ambiguous and never repeats them", async () => {
  const host = makeHost();
  const { grant } = json(accepted(await host.read()));
  const invalid = [
    () => undefined,
    () => ({ title: "Missing id" }),
    prepared => ({ id: "different", ...prepared.args[1] }),
    () => ({ id: "a", title: "x".repeat(280_000) }),
  ];
  for (const reply of invalid) {
    host.behavior.invoke = async prepared => reply(prepared);
    const operationId = randomUUID();
    const before = host.stats.invokeCalls.length;
    refusal(await host.write(update(), { grant, operationId }), 502, "outcome-unknown");
    refusal(await host.write(update(), { grant, operationId }), 502, "outcome-unknown");
    assert.equal(host.stats.invokeCalls.length, before + 1);
  }
  host.behavior.invoke = async (_prepared, fallback) => { host.fiber.provisions.clear(); return fallback(); };
  const lostId = randomUUID();
  const before = host.stats.invokeCalls.length;
  refusal(await host.write(update(), { grant, operationId: lostId }), 502, "outcome-unknown");
  host.fiber.provisions.add(host.provision);
  refusal(await host.write(update(), { grant, operationId: lostId }), 502, "outcome-unknown");
  assert.equal(host.stats.invokeCalls.length, before + 1, "a reply after the provision disappeared cannot be retried as a new write");
  host.behavior.invoke = undefined;
  assert.deepEqual(json(accepted(await host.write(update("Recovered"), { grant, operationId: randomUUID() }))), { value: { id: "a", title: "Recovered" } });
  host.behavior.invoke = () => "not-a-boolean";
  const deleteId = randomUUID();
  const deletions = host.stats.invokeCalls.length;
  refusal(await host.write({ operation: "delete", id: "a" }, { grant, operationId: deleteId }), 502, "outcome-unknown");
  refusal(await host.write({ operation: "delete", id: "a" }, { grant, operationId: deleteId }), 502, "outcome-unknown");
  assert.equal(host.stats.invokeCalls.length, deletions + 1, "an invalid deletion result is not replayed as a successful deletion");
});

test("edit-v2 reads and confirmed writes follow compatible runtime releases per request", async () => {
  const host = makeHost({ version: "0.4.0-rc.1+sha.abc" });
  const listed = json(accepted(await host.read()));
  assert.deepEqual(listed.items, [{ id: "a", title: "First" }]);
  assert.match(listed.grant, UUID_V4);
  assert.deepEqual(json(accepted(await host.write(update("Updated"), { grant: listed.grant }))), { value: { id: "a", title: "Updated" } });
  for (const version of ["0.3.0-rc.4", "0.3.0-beta.99", "0.4.0-rc.01", "unknown", ""]) {
    host.graph.release.version = version;
    refusal(await host.read(), 403, "unavailable");
    refusal(await host.write(update("Refused"), { grant: listed.grant }), 403, "unavailable");
  }
});

test("edit-v2 reads report unavailable results but remain retryable", async () => {
  const host = makeHost();
  json(accepted(await host.read()));
  host.behavior.invoke = () => { throw new Error("private list failure"); };
  refusal(await host.read(), 503, "unavailable");
  host.behavior.invoke = () => ({ items: [] });
  refusal(await host.read(), 403, "unavailable");
  host.behavior.invoke = () => [{ id: "a", title: "x".repeat(280_000) }];
  refusal(await host.read(), 403, "unavailable");
  host.behavior.invoke = undefined;
  assert.deepEqual(json(accepted(await host.read())).items, [{ id: "a", title: "First" }]);
});

async function openedRoute(host, state) {
  const release = host.register(7, { kind: "prefix", path: "/activity", handler: async (req, res) => {
    let incoming = "";
    for await (const chunk of req) incoming += chunk.toString();
    state.invoked++;
    state.body = incoming;
    if (state.pause) return await new Promise(() => {});
    if (state.afterWrite) { res.writeHead(200, { "content-type": "application/json" }).end("{\"ok\":true}"); throw new Error("private failure after commit"); }
    res.writeHead(state.status ?? 200, { "content-type": state.type ?? "application/json" });
    res.end(state.text ?? (state.status === undefined ? "{\"ok\":true}" : "{}"));
  } });
  const receipt = await host.request("GET", { "x-dsh-path": "/activity/state" });
  assert.equal(receipt.type, "text/plain");
  assert.match(receipt.body, /^[a-f0-9-]{36}$/);
  return { release, grant: receipt.body };
}
const routePost = (host, grant, body, operationId = randomUUID(), extra = {}, signal) => host.request("POST", {
  "x-dsh-path": "/activity/state", "x-dsh-grant": grant, "x-dsh-operation-id": operationId, ...extra,
}, body, signal);

test("ordinary typed POSTs are idempotent and map only definite argument refusals to validation", async () => {
  const host = makeHost();
  const state = { invoked: 0, pause: false, afterWrite: false };
  const { release, grant } = await openedRoute(host, state);
  try {
    const operationId = randomUUID();
    const first = accepted(await routePost(host, grant, { title: "one" }, operationId));
    assert.deepEqual(JSON.parse(first.body), { ok: true });
    assert.equal(state.body, "{\"title\":\"one\"}");
    assert.equal(state.invoked, 1);
    assert.deepEqual(accepted(await routePost(host, grant, { title: "one" }, operationId)), first);
    assert.equal(state.invoked, 1);
    refusal(await routePost(host, grant, { title: "two" }, operationId), 409, "conflict");
    assert.equal(state.invoked, 1);
    for (const [status, label] of [[400, "validation"], [422, "validation"], [409, "conflict"], [410, "outcome-unknown"], [401, "outcome-unknown"],
      [403, "outcome-unknown"], [404, "outcome-unknown"], [429, "outcome-unknown"], [201, "outcome-unknown"], [302, "outcome-unknown"], [500, "outcome-unknown"], [503, "outcome-unknown"]]) {
      state.status = status;
      state.text = "{\"private\":\"hidden\"}";
      const before = state.invoked;
      const id = randomUUID();
      refusal(await routePost(host, grant, { title: "status" }, id), status === 400 || status === 422 ? status : status === 409 ? 409 : 502, label);
      refusal(await routePost(host, grant, { title: "status" }, id), status === 400 || status === 422 ? status : status === 409 ? 409 : 502, label);
      assert.equal(state.invoked, before + 1, "a refused or ambiguous operation id is not dispatched again");
    }
    state.status = undefined; state.text = undefined;
    state.afterWrite = true;
    const afterId = randomUUID();
    let before = state.invoked;
    refusal(await routePost(host, grant, { title: "after" }, afterId), 502, "outcome-unknown");
    refusal(await routePost(host, grant, { title: "after" }, afterId), 502, "outcome-unknown");
    assert.equal(state.invoked, before + 1);
    state.afterWrite = false;
    state.type = "text/plain"; state.text = "{\"ok\":true}";
    refusal(await routePost(host, grant, { title: "mime" }), 502, "outcome-unknown");
    state.type = "application/json"; state.text = "{not json";
    refusal(await routePost(host, grant, { title: "invalid" }), 502, "outcome-unknown");
    state.text = "{}";
    state.pause = true;
    const controller = new AbortController();
    const pendingId = randomUUID();
    before = state.invoked;
    const pending = routePost(host, grant, { title: "pending" }, pendingId, {}, controller.signal);
    while (state.invoked === before) await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    state.pause = false;
    refusal(await routePost(host, grant, { title: "pending" }, pendingId), 502, "outcome-unknown");
    assert.equal(state.invoked, before + 1, "a caller-aborted dispatched mutation stays terminal for retry");
    accepted(await routePost(host, grant, { title: "fresh" }, randomUUID()));
    assert.equal(state.invoked, before + 2);
  } finally { release(); }
});

test("the bridge preserves typed refusal statuses and still emits successful page replies", async () => {
  const carrier = {
    createSharedFetchHandler: () => ({}),
    createPeer: ({ principal }) => ({ principal, signal: new AbortController().signal, ctx: { effect() { return () => {}; } }, dispose: async () => {} }),
  };
  const bridge = await startApiBridge(carrier, { wireStream: {} }, () => true, undefined, {
    pages: async (_req, _peer, _signal) => ({ status: 410, type: "application/json", body: Buffer.from(JSON.stringify({ error: "expired" })) }),
  });
  try {
    const launch = new URL(bridge.address.launchUrl);
    const login = await fetch(launch, { redirect: "manual" });
    assert.equal(login.status, 303);
    const cookie = login.headers.get("set-cookie").split(";", 1)[0];
    const response = await fetch(launch.origin + BROKER, { headers: { Cookie: cookie } });
    assert.equal(response.status, 410);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { error: "expired" });
  } finally { await bridge.close(); }
});
