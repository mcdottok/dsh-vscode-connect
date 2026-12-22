import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { inspectActiveTasks, inspectPluginInstall, inspectRestartBusy, probePidState } from "../src/restart-guard.mjs";
import {
  buildCleanLaunchEnv,
  extractRelaunchArgs,
  matchesProcessIdentity,
  performDesktopRestart,
  tokenizeWindowsCommandLine,
} from "../src/restart-helper.mjs";
import { createDesktopRestartController } from "../src/restart.mjs";
import { createConnectHandler, CONNECT_PATH } from "../src/api.mjs";

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

test("inspectPluginInstall hard-blocks on live run.json and ignores stale crash residue", () => {
  const dir = makeTempDir("dsh-connect-profile-");
  try {
    mkdirSync(path.join(dir, ".plugin-manager"), { recursive: true });
    const runFile = path.join(dir, ".plugin-manager", "run.json");
    writeFileSync(runFile, JSON.stringify({ pid: 4242, grouped: false }));

    const alive = inspectPluginInstall(undefined, {
      profileDir: dir,
      probePid: () => "alive",
    });
    assert.deepEqual(alive, { known: true, installing: true, blocked: true, installState: "running" });

    const eperm = inspectPluginInstall(undefined, {
      profileDir: dir,
      probePid: () => "unknown",
    });
    assert.deepEqual(eperm, { known: true, installing: true, blocked: true, installState: "running" });

    const stale = inspectPluginInstall(undefined, {
      profileDir: dir,
      probePid: () => "dead",
    });
    assert.deepEqual(stale, { known: true, installing: false, blocked: false, installState: "idle" });

    writeFileSync(runFile, "{broken-json");
    const corrupt = inspectPluginInstall(undefined, {
      profileDir: dir,
      probePid: () => "dead",
    });
    assert.deepEqual(corrupt, { known: true, installing: true, blocked: false, installState: "unknown" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectPluginInstall hard-blocks when HMR transaction is executing", () => {
  const als = new AsyncLocalStorage();
  const ctx = { get: (name) => (name === "hmr" ? { executing: als } : undefined) };
  const result = als.run(true, () => inspectPluginInstall(ctx, { profileDir: null }));
  assert.deepEqual(result, { known: true, installing: true, blocked: true, installState: "running" });
});

test("inspectActiveTasks counts turns, queued messages, deduplicated jobs, and sanitizes labels", () => {
  const sessionA = { id: "s1" };
  const sessionB = { id: "s2" };
  const liveAgents = [
    { id: "s1", status: "running", session: sessionA, inbox: { nextTurn: ["hi"], nextStep: [] } },
    { id: "s2", status: "idle", session: sessionB, inbox: { nextTurn: [], nextStep: ["step"] } },
  ];
  const ctx = {
    get: (name) => {
      if (name === "agents") return { list: () => liveAgents };
      if (name === "sessionTitle") {
        return {
          get: (session) => (session === sessionA ? { title: "Fix\n\tAuth Flow" } : { title: "" }),
        };
      }
      if (name === "jobs") {
        return {
          list: (callerId) => {
            const globalJob = { id: "j-global", status: "running", label: "Build\r\nProject" };
            if (!callerId) return [globalJob];
            if (callerId === "s1") return [globalJob, { id: "j-s1", status: "stopping", label: "Test Suite" }];
            return [{ id: "j-done", status: "completed", label: "Done" }];
          },
        };
      }
      return undefined;
    },
  };
  const tasks = inspectActiveTasks(ctx);
  assert.equal(tasks.known, true);
  assert.equal(tasks.active, true);
  assert.equal(tasks.turns, 1);
  assert.equal(tasks.queued, 2);
  assert.equal(tasks.jobs, 2);
  assert.deepEqual(tasks.sessions, [{ id: "s1", title: "Fix Auth Flow" }]);
  assert.deepEqual(tasks.jobNames, ["Build Project", "Test Suite"]);

  const unknown = inspectActiveTasks({ get: () => undefined });
  assert.equal(unknown.known, false);
  assert.equal(unknown.active, false);
});

test("probePidState distinguishes alive, dead, and unknown (EPERM)", () => {
  assert.equal(probePidState(100, false, () => {}), "alive");
  assert.equal(
    probePidState(100, false, () => {
      const err = new Error("missing");
      err.code = "ESRCH";
      throw err;
    }),
    "dead",
  );
  assert.equal(
    probePidState(100, false, () => {
      const err = new Error("denied");
      err.code = "EPERM";
      throw err;
    }),
    "unknown",
  );
});

test("command line tokenization, relaunch args, clean env, and identity verification", () => {
  assert.deepEqual(
    tokenizeWindowsCommandLine('"C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe" --flag "a b"'),
    ["C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe", "--flag", "a b"],
  );
  assert.deepEqual(
    extractRelaunchArgs(
      '"C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe" --profile desktop',
      "C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe",
      "win32",
    ),
    ["--profile", "desktop"],
  );
  assert.deepEqual(
    extractRelaunchArgs(
      "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --user-data-dir=/tmp/a",
      "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
      "darwin",
    ),
    ["--user-data-dir=/tmp/a"],
  );

  const clean = buildCleanLaunchEnv({ PATH: "/bin", ELECTRON_RUN_AS_NODE: "1", electron_run_as_node: "1" }, "win32");
  assert.deepEqual(clean, { PATH: "/bin" });

  assert.equal(
    matchesProcessIdentity(
      { pid: 10, execPath: "C:\\App\\DeepSeek Harness.exe", createdAt: "2026-12-22T00:00:00Z" },
      { pid: 10, execPath: "c:\\app\\deepseek harness.exe", createdAt: "2026-12-22T00:00:00Z" },
      "win32",
    ),
    true,
  );
  assert.equal(
    matchesProcessIdentity(
      { pid: 10, execPath: "C:\\App\\DeepSeek Harness.exe", createdAt: "2026-12-22T00:00:00Z" },
      { pid: 10, execPath: "C:\\App\\DeepSeek Harness.exe", createdAt: "2026-12-22T01:00:00Z" },
      "win32",
    ),
    false,
  );
});

test("performDesktopRestart fails closed on identity mismatch and relaunches cleanly on graceful stop", async () => {
  let killed = false;
  const unlinked = [];
  const mismatch = await performDesktopRestart(
    {
      mainPid: 200,
      hostPid: 201,
      execPath: "C:\\App\\DeepSeek Harness.exe",
      expectedCreatedAt: "2026-12-22T00:00:00Z",
      delayBeforeStopMs: 0,
      handoffPath: "h.json",
      lockPath: "l.lock",
    },
    {
      platform: "win32",
      queryProcess: () => ({ pid: 200, execPath: "C:\\Windows\\notepad.exe", createdAt: "2026-12-22T00:00:00Z" }),
      execFileSync: () => {
        killed = true;
      },
      unlink: (p) => unlinked.push(p),
      sleep: async () => {},
    },
  );
  assert.deepEqual(mismatch, { ok: false, reason: "identity-mismatch" });
  assert.equal(killed, false);
  assert.deepEqual(unlinked, ["h.json", "l.lock"]);

  const calls = [];
  let mainAlive = true;
  let hostAlive = true;
  let spawned = null;
  const ok = await performDesktopRestart(
    {
      mainPid: 300,
      hostPid: 301,
      execPath: "C:\\App\\DeepSeek Harness.exe",
      expectedCreatedAt: "2026-12-22T00:00:00Z",
      host: "127.0.0.1",
      port: 43123,
      delayBeforeStopMs: 0,
      handoffPath: "h2.json",
      lockPath: "l2.lock",
    },
    {
      platform: "win32",
      env: { PATH: "C:\\Windows", ELECTRON_RUN_AS_NODE: "1" },
      queryProcess: () => ({
        pid: 300,
        execPath: "C:\\App\\DeepSeek Harness.exe",
        commandLine: '"C:\\App\\DeepSeek Harness.exe" --foo',
        createdAt: "2026-12-22T00:00:00Z",
      }),
      execFileSync: (exe, args) => {
        calls.push([exe, args]);
        mainAlive = false;
        hostAlive = false;
      },
      probePid: (pid) => {
        if (pid === 300) return mainAlive ? "alive" : "dead";
        if (pid === 301) return hostAlive ? "alive" : "dead";
        return "dead";
      },
      isPortOpen: async () => false,
      spawn: (exe, args, opts) => {
        spawned = { exe, args, opts };
        const child = new EventEmitter();
        child.pid = 999;
        child.unref = () => {
          spawned.unreffed = true;
        };
        return child;
      },
      unlink: () => {},
      sleep: async () => {},
    },
  );
  assert.equal(ok.ok, true);
  assert.deepEqual(calls, [["taskkill.exe", ["/PID", "300"]]]);
  assert.equal(spawned.exe, "C:\\App\\DeepSeek Harness.exe");
  assert.deepEqual(spawned.args, ["--foo"]);
  assert.equal(Object.hasOwn(spawned.opts.env, "ELECTRON_RUN_AS_NODE"), false);
  assert.equal(spawned.unreffed, true);
});

test("createDesktopRestartController enforces busy/install/unknown guards, mutex lock, and spawns helper", () => {
  const stateDir = makeTempDir("dsh-connect-restart-");
  const helperPath = path.join(stateDir, "helper.cjs");
  writeFileSync(helperPath, "// stub");
  try {
    let busy = {
      known: true,
      blocked: true,
      active: true,
      installing: true,
      installState: "running",
      turns: 0,
      queued: 0,
      jobs: 0,
      sessions: [],
      jobNames: [],
    };
    const spawned = [];
    const controller = createDesktopRestartController(
      {},
      { host: "127.0.0.1", port: 41234 },
      {
        platform: "win32",
        execPath: "C:\\App\\DeepSeek Harness.exe",
        hostPid: 500,
        mainPid: 400,
        stateDir,
        helperPath,
        inspectBusy: () => busy,
        queryProcess: (pid) => ({
          pid,
          execPath: "C:\\App\\DeepSeek Harness.exe",
          createdAt: "2026-12-22T00:00:00Z",
          commandLine: '"C:\\App\\DeepSeek Harness.exe"',
        }),
        probePid: () => "alive",
        spawn: (exe, args, opts) => {
          spawned.push({ exe, args, opts });
          return { pid: 777, unref() {} };
        },
      },
    );

    // 1. Live plugin install is a hard block even with force=true.
    const blocked = controller.restart({ force: true });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "PLUGIN_INSTALL_IN_PROGRESS");
    assert.equal(blocked.blocked, true);

    // 2. Active tasks block normal restart, allow force=true.
    busy = {
      known: true,
      blocked: false,
      active: true,
      installing: false,
      installState: "idle",
      turns: 1,
      queued: 0,
      jobs: 0,
      sessions: [{ id: "s1", title: "Work" }],
      jobNames: [],
    };
    const active = controller.restart({ force: false });
    assert.equal(active.ok, false);
    assert.equal(active.code, "TASKS_ACTIVE");
    assert.equal(active.blocked, false);

    // 3. Unknown task state blocks normal restart, allows force=true.
    busy = {
      known: false,
      blocked: false,
      active: false,
      installing: false,
      installState: "idle",
      turns: 0,
      queued: 0,
      jobs: 0,
      sessions: [],
      jobNames: [],
    };
    const unknown = controller.restart({ force: false });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, "BUSY_UNKNOWN");

    // 4. Force restart succeeds and locks out concurrent requests.
    const accepted = controller.restart({ force: true });
    assert.equal(accepted.ok, true);
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.expectedRecovery, "automatic");
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].opts.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(existsSync(path.join(stateDir, "restart.lock")), true);

    const second = controller.restart({ force: true });
    assert.equal(second.ok, false);
    assert.equal(second.code, "RESTART_IN_PROGRESS");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("createConnectHandler routes restart-status and restart actions with auth and enable checks", async () => {
  const server = { host: "127.0.0.1", port: 41234, protocol: "http:" };
  let enabled = false;
  let lastForce = null;
  const busy = inspectRestartBusy({ get: () => undefined }, { profileDir: null });
  const handler = createConnectHandler({}, server, {
    read: () => ({ enabled, revision: 0 }),
    capabilities: { restart: true },
    restartStatus: () => ({ supported: true, platform: "win32", expectedRecovery: "automatic", inProgress: false, busy }),
    restart: ({ force }) => {
      lastForce = force;
      if (!force) return { ok: false, status: 409, code: "TASKS_ACTIVE", blocked: false, busy };
      return { ok: true, accepted: true, restartId: "r-1", expectedRecovery: "automatic" };
    },
  });
  const post = (body) =>
    handler(
      new Request(`http://127.0.0.1:41234${CONNECT_PATH}`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
    );

  // Disabled switch rejects restart actions and hides capabilities on GET.
  assert.equal((await post({ action: "restart-status" })).status, 403);
  assert.equal((await post({ action: "restart" })).status, 403);
  assert.deepEqual(await (await handler(new Request(`http://127.0.0.1:41234${CONNECT_PATH}`))).json(), {
    available: true,
    enabled: false,
    revision: 0,
  });

  enabled = true;
  const statusRes = await handler(new Request(`http://127.0.0.1:41234${CONNECT_PATH}`));
  assert.deepEqual(await statusRes.json(), {
    available: true,
    enabled: true,
    revision: 0,
    capabilities: { restart: true },
  });

  const checkRes = await post({ action: "restart-status" });
  assert.equal(checkRes.status, 200);
  assert.equal((await checkRes.json()).supported, true);

  const conflictRes = await post({ action: "restart" });
  assert.equal(conflictRes.status, 409);
  assert.equal(lastForce, false);
  assert.equal((await conflictRes.json()).code, "TASKS_ACTIVE");

  const okRes = await post({ action: "restart", force: true });
  assert.equal(okRes.status, 202);
  assert.equal(lastForce, true);
  assert.deepEqual(await okRes.json(), {
    accepted: true,
    restartId: "r-1",
    expectedRecovery: "automatic",
  });

  assert.equal((await post({ action: "restart", force: "yes" })).status, 400);
  assert.equal((await post({ action: "restart", force: true, extra: 1 })).status, 400);
});
