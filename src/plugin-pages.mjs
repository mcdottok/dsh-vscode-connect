import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { supportsPluginPagesVersion } from "./dsh-semver.mjs";

const BROKER = "/__vscode_dsh/plugin-page/v1";
const MODULE = /^(?:@[a-z0-9_-]+\/)?[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/u;
const CLIENT = /^\/plugins\/\?\?([^?&]+)\/client\.js&rev=([a-f0-9]{12})$/u;
const PATH = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)*$/u;
const OPERATION = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const GRANT_TTL_MS = 5 * 60 * 1000;

// The body is deliberately opaque. Only the HTTP status crosses to the adapter.
function refusal(status, code) {
  return { type: "application/json", body: Buffer.from(JSON.stringify({ error: code })), status };
}

function preInvocationRefusal(error) {
  const code = error && typeof error === "object" ? error.code : undefined;
  if (code === "gateway/bad-request" || code === "gateway/arguments-invalid" || code === "gateway/input-invalid")
    return refusal(422, "validation");
  if (["gateway/method-unavailable", "gateway/definition-unavailable", "gateway/signature-invalid", "gateway/ambiguous-endpoint"].includes(code))
    return refusal(400, "unsupported");
  return refusal(403, "unavailable");
}

// One terminal outcome per mutation operation id, including ambiguous failures.
// Retrying an in-flight or settled key never dispatches its side effect again.
class MutationJournal {
  constructor(now, ttlMs) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.entries = new Map();
    this.pending = new Map();
  }
  prune() {
    const at = this.now();
    for (const [id, row] of this.entries) if (row.expiresAt <= at) this.entries.delete(id);
  }
  matches(row, scope, fingerprint, service) {
    return row.scope === scope && row.fingerprint === fingerprint && row.service === service;
  }
  async claim(id, scope, fingerprint, service) {
    this.prune();
    const done = this.entries.get(id);
    if (done) return this.matches(done, scope, fingerprint, service) ? { kind: "reply", reply: done.reply } : { kind: "conflict" };
    const active = this.pending.get(id);
    if (active) return this.matches(active, scope, fingerprint, service) ? { kind: "wait", promise: active.promise } : { kind: "conflict" };
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const job = { scope, fingerprint, service, promise, resolve };
    this.pending.set(id, job);
    return { kind: "lead", job };
  }
  settle(id, job, reply) {
    if (this.pending.get(id) === job) this.pending.delete(id);
    this.prune();
    this.entries.delete(id);
    this.entries.set(id, { scope: job.scope, fingerprint: job.fingerprint, service: job.service, reply,
      expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > 256) this.entries.delete(this.entries.keys().next().value);
    job.resolve(reply);
  }
  async run(id, scope, fingerprint, service, execute) {
    if (!id) return execute();
    const claim = await this.claim(id, scope, fingerprint, service);
    if (claim.kind === "reply") return claim.reply;
    if (claim.kind === "conflict") return refusal(409, "conflict");
    if (claim.kind === "wait") return await claim.promise;
    let reply;
    try {
      reply = await execute();
      // An absent or thrown reply can happen after dispatch. Preserve that
      // uncertainty for retries instead of allowing another side effect.
      if (!reply || typeof reply !== "object") reply = refusal(502, "outcome-unknown");
      return reply;
    } catch {
      reply = refusal(502, "outcome-unknown");
      return reply;
    } finally { this.settle(id, claim.job, reply); }
  }
}

function active(ctx, name, revision, peer) {
  if (typeof name !== "string" || name.length > 214 || !MODULE.test(name) ||
      typeof revision !== "string" || !/^[a-f0-9]{12}$/u.test(revision)) return;
  const graph = ctx.get("clientModules")?.graphFor?.(peer.principal);
  if (!supportsPluginPagesVersion(graph?.release?.version)) return;
  const modules = graph.entries.filter(row => row.id === name);
  const entries = [...ctx.get("loader").entries()].filter(row => row.options.name === name);
  const entry = entries[0];
  const row = modules[0];
  if (modules.length !== 1 || row.rev !== revision || !Array.isArray(row.inject) ||
      !row.inject.every(dep => typeof dep === "string") ||
      !row.inject.some(dep => /^@deepseek-ai\/dsh-client-ui-(?:layout|slots|plugin-manager)$/u.test(dep)) ||
      row.url !== "plugins/??" + name + "/client.js&rev=" + revision ||
      entries.length !== 1 || entry.disabled || entry.fiber?.state !== 2 ||
      typeof entry.fiber.uid !== "number") return;
  return entry.fiber.uid;
}

async function source(ctx, req, peer, signal) {
  const match = CLIENT.exec(req.url);
  if (!match || req.method !== "GET") return;
  const [, name, revision] = match;
  const format = req.headers["x-dsh-page-source"];
  if (format !== undefined && format !== "parts-v1") return;
  const limit = (format === "parts-v1" ? 3 : 1) * 1024 * 1024;
  const uid = active(ctx, name, revision, peer);
  const web = ctx.get("webServer");
  const route = web?.match("/plugins/");
  if (uid === undefined || route?.path !== "/plugins" || route.kind !== "prefix" ||
      typeof route.resource !== "function") return;
  // readResource stays inside this DSH. Never send bridge credentials to the module service.
  const result = await web.readResource(new Request(new URL(req.url, "http://localhost"), { signal }), peer);
  const reader = result.body?.getReader();
  if (!reader) return;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    if (result.status !== 200 || result.redirected ||
        result.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/javascript") return;
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) return;
      chunks.push(value);
    }
    signal.throwIfAborted();
    if (!size || active(ctx, name, revision, peer) !== uid || web.match("/plugins/") !== route) return;
    return { type: "text/javascript", body: Buffer.concat(chunks) };
  } finally {
    signal.removeEventListener("abort", cancel);
    try { await reader.cancel(); } finally { reader.releaseLock(); }
  }
}

function validJson(bytes) {
  let nodes = 0;
  function valid(value, depth) {
    if (depth > 16 || ++nodes > 12000) return false;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value === "string") return value.length <= 65536 &&
      !/(?:\b(?:file:|[a-z]:[\\/]|bearer\s+|https?:\/\/(?:localhost|127\.|\[::1\]))|^[/\\]|<\s*script\b|(?:javascript|data):)/iu.test(value);
    return !value || typeof value !== "object" || Object.entries(value).every(([key, child]) =>
      key.length <= 128 && !/(?:__proto__|constructor|prototype|authorization|cookie|token|password|secret|api[-_]?key|endpoint|stacktrace)/iu.test(key) &&
      valid(child, depth + 1));
  }
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return !!value && typeof value === "object" && valid(value, 0);
  } catch { return false; }
}

// GET status documents often mix business data, machine paths and credential
// metadata. Remove those fields here, before any bytes reach the editor.
// Writes and the projected result still go through the strict JSON validator.
function publicRead(bytes) {
  let nodes = 0;
  function project(value, depth) {
    if (++nodes > 12000 || depth > 16 || (typeof value === "number" && !Number.isFinite(value)))
      throw new Error("Invalid document");
    if (typeof value === "string") {
      if (value.length > 65536) throw new Error("Invalid string");
      if (/(?:^[/\\]|\b(?:[a-z]:[\\/]|file:)|https?:\/\/[^\s/]*@)/iu.test(value)) return "";
    }
    if (!value || typeof value !== "object") return value;
    for (const [key, child] of Object.entries(value)) {
      if (key.length > 128 || /(?:__proto__|constructor|prototype)/iu.test(key)) throw new Error("Invalid field");
      const item = project(child, depth + 1);
      if (/^credentials?$/iu.test(key)) {
        if (!item || typeof item !== "object" || Array.isArray(item)) delete value[key];
        else value[key] = { ref: "", configured: item.configured === true, writable: false };
        continue;
      }
      if (/(?:authorization|cookie|token|password|secret|api[-_]?key|endpoint|stacktrace|username|credentialRef|webhook|proxy)|^(?:url|baseURL|effectiveBaseURL|ref|dataFile|dataDir|configFile|remotePath|autoError)$/iu.test(key)) {
        if (typeof child === "string" && /^(?:ref|webhookURL|baseURL|effectiveBaseURL|proxy)$/iu.test(key)) value[key] = "";
        else delete value[key];
      } else value[key] = item;
    }
    return value;
  }
  try {
    const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const populated = raw && typeof raw === "object" && Object.keys(raw).length > 0;
    const value = project(raw, 0);
    if (populated && !Object.keys(value).length) return;
    const result = Buffer.from(JSON.stringify(value));
    if (result.length <= 262144 && validJson(result)) return { type: "application/json", body: result };
  } catch { return; }
}

// Gate on direct SRC signatures before preparation. A lookup or context resolver
// could itself perform privileged work, even if the call were never dispatched.
const signatures = {
  list: [], create: ["input"], update: ["id", "patch"], setPinned: ["id", "pinned"], delete: ["id"],
};
function matchesDescriptor(descriptor, namespace, method) {
  const names = signatures[method];
  return descriptor?.id === "src:" + namespace + "#" + namespace + "/" + method &&
    descriptor.service === namespace && descriptor.namespace === namespace && descriptor.method === method &&
    descriptor.invocation?.kind === "direct" && descriptor.implementation === undefined &&
    descriptor.mode === undefined && descriptor.cancellation === undefined && descriptor.uplink === undefined &&
    descriptor.result?.mode === "src-json" && Array.isArray(descriptor.parameters) &&
    descriptor.parameters.length === names.length && names.every((name, index) => {
      const param = descriptor.parameters[index];
      return param?.name === name && param.wire === name && param.source === "json" &&
        param.codec?.mode === "src-json" && param.lookup === undefined;
    });
}

function supported(gateway, namespace, method) {
  try {
    const descriptor = gateway.resolveDescriptor(namespace, method, namespace + "/" + method);
    return matchesDescriptor(descriptor, namespace, method);
  } catch { return false; }
}

function changeArgs(change) {
  if (!change || typeof change !== "object" || Array.isArray(change)) return;
  const { operation, fields, id, pinned } = change;
  const count = Object.keys(change).length;
  if (operation !== "create" && (typeof id !== "string" || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/u.test(id) ||
      /^(?:constructor|prototype|__proto__)$/iu.test(id))) return;
  if (operation === "delete" && count === 2) return { id };
  if (operation === "setPinned" && count === 3 && typeof pinned === "boolean") return { id, pinned };
  if ((operation !== "create" && operation !== "update") || count !== (operation === "create" ? 2 : 3) ||
      !fields || typeof fields !== "object" || Array.isArray(fields) || !Object.keys(fields).length) return;
  for (const [key, value] of Object.entries(fields)) {
    if (["pinned", "completed", "archived"].includes(key)) {
      if (typeof value !== "boolean") return;
    } else if (key === "color") {
      if (typeof value !== "string" || !/^#?[a-zA-Z0-9_-]{1,32}$/u.test(value)) return;
    } else if (!["title", "name", "text", "content", "description"].includes(key) || typeof value !== "string") return;
  }
  return operation === "create" ? { input: fields } : { id, patch: fields };
}

async function readBody(req, signal) {
  const length = Number(req.headers["content-length"]);
  if (!Number.isSafeInteger(length) || length < 1 || length > 65536 ||
      req.headers["content-type"] !== "application/json") return;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    signal.throwIfAborted();
    size += chunk.length;
    if (size > length) return;
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  if (size === length && validJson(body)) return body;
}

// The receipt remains between the editor Host and this exact live provision.
async function collection(ctx, name, revision, namespace, peer, signal, grants, edit, grant, change, operationId, journal, now, ttlMs) {
  const typed = edit === "edit-v2";
  if (typeof namespace !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(namespace) ||
      /^(?:constructor|prototype|then)$/iu.test(namespace)) return typed ? refusal(400, "unsupported") : undefined;
  const uid = active(ctx, name, revision, peer);
  if (uid === undefined) return typed ? refusal(403, "unavailable") : undefined;
  const binding = () => {
    const entry = [...ctx.get("loader").entries()].find(row => row.fiber?.uid === uid);
    const matches = [...(entry?.fiber?.provisions ?? [])].filter(provision =>
      provision.name === namespace && provision.ctx?.fiber?.uid === uid &&
      provision.value && provision.value.typertRemote?.service === provision.value &&
      provision.value.typertRemote.namespace === namespace && provision.value.typertRemote.serviceKey === namespace);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const owner = binding();
  const gateway = ctx.get("typertGateway");
  if (!owner || typeof gateway?.prepareInvocation !== "function" || typeof gateway.invokePrepared !== "function") return typed ? refusal(403, "unavailable") : undefined;
  const method = change ? change.operation : "list";
  const args = change ? changeArgs(change) : {};
  if (!args) return typed ? refusal(422, "validation") : undefined;
  const previous = grants.get(owner);
  const bound = previous?.uid === uid && previous.revision === revision && previous.service === owner.value
    ? previous : undefined;
  const permission = bound && bound.expiresAt > now() ? bound : undefined;
  // Only the recognised receipt that actually aged out is "expired". A forged,
  // rotated or rebound receipt is simply unavailable for editing.
  if (change && (!permission || permission.grant !== grant)) {
    if (!typed) return undefined;
    return bound && bound.grant === grant ? refusal(410, "expired") : refusal(403, "unavailable");
  }
  if ((change || typed) && (!supported(gateway, namespace, "list") || (change && !supported(gateway, namespace, method)))) return typed ? refusal(400, "unsupported") : undefined;
  const service = owner.value;
  const incomplete = () => typed ? refusal(change ? 502 : 403, change ? "outcome-unknown" : "unavailable") : undefined;
  const identity = [uid, revision, namespace, method].join("\0");
  const fingerprint = JSON.stringify(args);
  return journal.run(change && typed ? operationId : undefined, identity, fingerprint, owner.value, async () => {
  signal.throwIfAborted();
  const endpoint = namespace + "/" + method;
  const request = { peer, namespace, method, args, signal };
  let prepared;
  try { prepared = await gateway.prepareInvocation(request, new AbortController()); } catch (error) {
    if (signal.aborted || !typed) throw error;
    return preInvocationRefusal(error);
  }
  const live = () => !signal.aborted && active(ctx, name, revision, peer) === uid &&
    binding() === owner && owner.value === service;
  let admitted = false;
  try {
    const descriptor = prepared.descriptor;
    admitted = live() && prepared.endpoint === endpoint && matchesDescriptor(descriptor, namespace, method) &&
      Array.isArray(prepared.args) && prepared.args.length === descriptor.parameters.length &&
      prepared.args.every((item, index) => item === args[descriptor.parameters[index].wire]) &&
      prepared.receiver?.typertRemote?.service === owner.value;
    if (!admitted) return typed ? refusal(400, "unsupported") : undefined;
  } finally {
    if (!admitted) await prepared.invocation.close();
  }
  let result;
  try { result = await gateway.invokePrepared(prepared); } catch (error) {
    if (signal.aborted || !typed) throw error;
    if (error?.code === "gateway/bad-request") return refusal(422, "validation");
    return refusal(change ? 502 : 503, change ? "outcome-unknown" : "unavailable");
  }
  if (!live()) return incomplete();
  if (change) {
    if (method === "delete" ? typeof result !== "boolean" :
        !result || typeof result !== "object" || Array.isArray(result) || typeof result.id !== "string" ||
        (method !== "create" && result.id !== change.id)) return incomplete();
  } else if (!Array.isArray(result) || result.length > 12000) return incomplete();
  const items = change ? { value: result } : result;
  // Bound the list before serializing it. Do not invoke arbitrary toJSON hooks.
  let nodes = 0, budget = 262144;
  function fits(value, depth) {
    if (++nodes > 12000 || depth > 16 || --budget < 0) return false;
    if (typeof value === "string") return value.length <= 65536 && (budget -= Buffer.byteLength(value)) >= 0;
    if (value === null || typeof value === "boolean" || typeof value === "undefined") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object" || typeof value.toJSON === "function") return false;
    if (Array.isArray(value)) return value.length <= 12000 && value.every(item => fits(item, depth + 1));
    for (const key of Object.keys(value)) {
      if (key.length > 128 || (budget -= Buffer.byteLength(key)) < 0 || !fits(value[key], depth + 1)) return false;
    }
    return true;
  }
  if (!fits(items, 0)) return incomplete();
  const bytes = Buffer.from(JSON.stringify(items));
  if (bytes.length > 262144 || !live()) return incomplete();
  const reply = publicRead(bytes);
  if (!reply) return incomplete();
  if (change || !edit || !supported(gateway, namespace, "list")) return reply;
  const operations = Object.keys(signatures).filter(key => key !== "list" && supported(gateway, namespace, key));
  if ((!operations.length && !typed) || !live()) return reply;
  const receipt = permission?.grant ?? randomUUID();
  const expiresAt = now() + ttlMs;
  const envelope = typed ? { items: JSON.parse(reply.body), operations, grant: receipt, expiresAt }
    : { items: JSON.parse(reply.body), operations, grant: receipt };
  const body = Buffer.from(JSON.stringify(envelope));
  if (body.length > 262144) return typed ? refusal(403, "unavailable") : reply;
  grants.set(owner, { grant: receipt, uid, revision, service, expiresAt });
  return { type: reply.type, body };
  });
}

// Only the small Node JSON handler contract. No client socket, raw headers or response cookies.
async function invoke(route, method, path, body, peer, signal, typed = false) {
  const input = Readable.from(body ? [body] : []);
  const marker = path.startsWith("/api/") ? { ["x-dsh-" + route.path.split("/")[3]]: "1" } : {};
  Object.assign(input, { url: path, method, signal, headers: {
    ...marker, host: "127.0.0.1", "content-type": "application/json", "content-length": String(body?.length ?? 0),
  } });
  const chunks = [];
  let size = 0;
  let type;
  const output = new Writable({
    write(chunk, _encoding, done) {
      size += chunk.length;
      if (size > 262144) return done(new Error("Response too large"));
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  output.statusCode = 200;
  output.setHeader = (key, value) => {
    if (key.toLowerCase() === "content-type") type = value;
    return output;
  };
  output.writeHead = (status, headers) => {
    output.statusCode = status;
    for (const [key, value] of Object.entries(headers ?? {})) output.setHeader(key, value);
    return output;
  };
  const complete = finished(output, { signal, cleanup: true });
  try {
    // No await between checking the final route owner and entering its handler.
    const run = async () => route.handler(input, output, peer);
    try { await Promise.all([complete, run()]); } catch (error) {
      if (signal.aborted || !typed || method !== "POST") throw error;
      // A handler can fail after committing. Do not present that as a clean refusal.
      return refusal(502, "outcome-unknown");
    }
    if (output.statusCode !== 200) {
      if (!typed || method !== "POST") return;
      if (output.statusCode === 400 || output.statusCode === 422) return refusal(output.statusCode, "validation");
      if (output.statusCode === 409) return refusal(409, "conflict");
      // Only a recognized argument refusal is proof that a mutation did not run.
      // Unexpected statuses after entering the handler remain ambiguous.
      return refusal(method === "POST" ? 502 : 403, method === "POST" ? "outcome-unknown" : "unavailable");
    }
    if (typeof type !== "string" || type.split(";")[0].trim().toLowerCase() !== "application/json")
      return typed && method === "POST" ? refusal(502, "outcome-unknown") : undefined;
    const bytes = Buffer.concat(chunks);
    if (method === "GET") return publicRead(bytes);
    if (validJson(bytes)) return { type: "application/json", body: bytes };
    return typed ? refusal(502, "outcome-unknown") : undefined;
  } finally {
    input.destroy();
    output.destroy();
  }
}

export function observePluginPages(ctx, { now = Date.now, ttlMs = GRANT_TTL_MS } = {}) {
  // Capture registrations before webServer wakes its consumers. The module graph
  // can appear later. Only active() can authorize a particular runtime and revision.
  if (typeof ctx.on !== "function" || typeof ctx.get !== "function") return;
  const owners = new WeakMap();
  const grants = new WeakMap();
  const journal = new MutationJournal(now, ttlMs);
  ctx.on("internal/get", (scope, key, _error, next) => {
    const value = next();
    if (key !== "webServer" || typeof value?.register !== "function" || typeof value.match !== "function") return value;
    return new Proxy(value, {
      get(target, prop, receiver) {
        if (prop !== "register") return Reflect.get(target, prop, receiver);
        return route => {
          const dispose = target.register(route);
          const uid = scope.fiber?.uid;
          if (typeof uid !== "number" || typeof route.handler !== "function") return dispose;
          const owner = { uid, handler: route.handler, grant: randomUUID() };
          owners.set(route, owner);
          return () => {
            if (owners.get(route) === owner) owners.delete(route);
            dispose();
          };
        };
      },
    });
  });
  return async (req, peer, signal) => {
    signal.throwIfAborted();
    if (peer.principal?.kind !== "owner" || req.headers["transfer-encoding"] !== undefined ||
        req.headers["content-encoding"] !== undefined ||
        (req.method === "GET" && Number(req.headers["content-length"] ?? 0) !== 0)) return;
    if (req.url !== BROKER) return source(ctx, req, peer, signal);
    const name = req.headers["x-dsh-module"];
    const revision = req.headers["x-dsh-revision"];
    const path = req.headers["x-dsh-path"];
    const grant = req.headers["x-dsh-grant"];
    const namespace = req.headers["x-dsh-collection"];
    const mode = req.headers["x-dsh-collection-mode"];
    if (namespace !== undefined) {
      const typed = mode === "edit-v2";
      const edit = mode === "edit-v1" || typed;
      if (path !== undefined || (mode !== undefined && !edit)) return typed ? refusal(400, "unsupported") : undefined;
      const header = req.headers["x-dsh-operation-id"];
      const operationId = typeof header === "string" && OPERATION.test(header) ? header : undefined;
      if (typed && req.method === "POST" && !operationId) return refusal(422, "validation");
      let change;
      if (req.method === "POST" && edit && typeof grant === "string") {
        const body = await readBody(req, signal);
        if (!body) return typed ? refusal(422, "validation") : undefined;
        change = JSON.parse(body);
      } else if (req.method !== "GET" || grant !== undefined) return typed ? refusal(400, "unsupported") : undefined;
      return collection(ctx, name, revision, namespace, peer, signal, grants, mode, grant, change, operationId, journal, now, ttlMs);
    }
    if (mode !== undefined) return;
    if (typeof path !== "string" || path.length > 256 || !PATH.test(path) ||
        /^\/(?:plugins|auth|__vscode_dsh)(?:\/|$)/iu.test(path) ||
        (/^\/api(?:\/|$)/iu.test(path) && (req.method !== "GET" ||
          !/^\/api\/[a-z0-9_-]+\/[a-z0-9_-]+\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/u.test(path))) ||
        !["GET", "POST"].includes(req.method)) return;
    let body;
    if (req.method === "POST") {
      if (!grant) return;
      body = await readBody(req, signal);
      if (!body) return;
    }
    signal.throwIfAborted();
    const uid = active(ctx, name, revision, peer);
    const route = ctx.get("webServer")?.match(path);
    const owner = route && owners.get(route);
    if (uid === undefined || !owner || owner.uid !== uid || owner.handler !== route.handler ||
        (route.auth !== undefined && route.auth !== "required")) return;
    if (path.startsWith("/api/") && (route.kind !== "prefix" || route.auth !== "required" ||
        route.path !== path.split("/").slice(0, 4).join("/"))) return;
    if (grant === undefined && req.method === "GET") return { type: "text/plain", body: owner.grant };
    if (grant !== owner.grant || req.headers["content-type"] !== "application/json") return;
    const header = req.headers["x-dsh-operation-id"];
    const operationId = req.method === "POST" && typeof header === "string" && OPERATION.test(header) ? header : undefined;
    const reply = operationId
      ? await journal.run(operationId, [uid, revision, path].join("\0"), "POST\0" + body.toString("utf8"), owner,
          () => invoke(route, req.method, path, body, peer, signal, true))
      : await invoke(route, req.method, path, body, peer, signal);
    signal.throwIfAborted();
    if (active(ctx, name, revision, peer) !== uid || ctx.get("webServer")?.match(path) !== route ||
        owners.get(route) !== owner || route.handler !== owner.handler) return;
    return reply;
  };
}
