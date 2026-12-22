import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectRestartBusy, probePidState } from "./restart-guard.mjs";
import {
  matchesProcessIdentity,
  normalizeExecutablePath,
  queryLiveProcess,
} from "./restart-helper.mjs";

const LOCK_STALE_MS = 120_000;
const HANDOFF_MAX_AGE_MS = 3_600_000;
const PLAIN_NODE_NAMES = new Set(["node", "node.exe", "node.cmd", "iojs", "iojs.exe"]);

function defaultStateDir(env = process.env, home = homedir()) {
  const dshHome =
    typeof env.DSH_HOME === "string" && env.DSH_HOME.trim()
      ? env.DSH_HOME.trim()
      : path.join(home, ".dsh");
  return path.join(dshHome, "vscode-connect-restart");
}

function defaultHelperPath() {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const bundled = path.join(currentDir, "restart-helper.cjs");
  if (existsSync(bundled)) return bundled;
  return path.join(currentDir, "restart-helper.mjs");
}

export function isPlainNodeExecutable(execPath, platform = process.platform) {
  if (typeof execPath !== "string" || !execPath.trim()) return true;
  const base = (platform === "win32" ? path.win32.basename(execPath) : path.posix.basename(execPath)).toLowerCase();
  return PLAIN_NODE_NAMES.has(base);
}

export function isDesktopRestartPlatformSupported(platform = process.platform) {
  return platform === "win32" || platform === "darwin";
}

function readLockInfo(lockPath) {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

function isLockActive(lockPath, now, probePid) {
  if (!existsSync(lockPath)) return false;
  const info = readLockInfo(lockPath);
  if (info) {
    const pids = [info.helperPid, info.hostPid].filter((pid) => Number.isSafeInteger(pid) && pid > 0);
    if (pids.length > 0) {
      let anyAliveOrUnknown = false;
      for (const pid of pids) {
        const state = probePid(pid, false);
        if (state === "alive" || state === "unknown") {
          anyAliveOrUnknown = true;
          break;
        }
      }
      if (!anyAliveOrUnknown) return false;
    }
    const createdAt = typeof info.createdAt === "number" ? info.createdAt : 0;
    if (createdAt > 0 && now() - createdAt > LOCK_STALE_MS) return false;
    return true;
  }
  try {
    const mtimeMs = statSync(lockPath).mtimeMs;
    return now() - mtimeMs <= LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function acquireLock(lockPath, payload, now, probePid) {
  const writeExclusive = () => {
    writeFileSync(lockPath, JSON.stringify(payload), { flag: "wx", mode: 0o600 });
  };
  try {
    writeExclusive();
    return true;
  } catch (error) {
    if (!error || error.code !== "EEXIST") throw error;
    if (isLockActive(lockPath, now, probePid)) return false;
    try {
      unlinkSync(lockPath);
    } catch {
      return false;
    }
    try {
      writeExclusive();
      return true;
    } catch {
      return false;
    }
  }
}

function pruneOldHandoffs(stateDir, now) {
  try {
    for (const name of readdirSync(stateDir)) {
      if (!/^handoff-[a-f0-9-]+\.json$/u.test(name)) continue;
      const fullPath = path.join(stateDir, name);
      try {
        if (now() - statSync(fullPath).mtimeMs > HANDOFF_MAX_AGE_MS) unlinkSync(fullPath);
      } catch {
        // Ignore racing deletes.
      }
    }
  } catch {
    // Best-effort maintenance.
  }
}

export function createDesktopRestartController(ctx, webServer, options = {}) {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const hostPid = options.hostPid ?? process.pid;
  const mainPid = options.mainPid ?? process.ppid;
  const stateDir = options.stateDir ?? defaultStateDir();
  const helperPath = options.helperPath ?? defaultHelperPath();
  const queryProcess = options.queryProcess ?? ((pid) => queryLiveProcess(pid, { platform }));
  const probePid = options.probePid ?? probePidState;
  const spawnFn = options.spawn ?? spawn;
  const now = options.now ?? Date.now;
  const isStopped = options.isStopped ?? (() => false);
  const inspectBusy = options.inspectBusy ?? (() => inspectRestartBusy(ctx, options));

  const lockPath = path.join(stateDir, "restart.lock");
  let localInProgress = false;

  const isHostCandidateSupported = () =>
    isDesktopRestartPlatformSupported(platform) &&
    Number.isSafeInteger(mainPid) &&
    mainPid > 1 &&
    !isPlainNodeExecutable(execPath, platform);

  const verifyParentDesktopProcess = () => {
    if (!isHostCandidateSupported()) return null;
    const live = queryProcess(mainPid);
    if (!live) return null;
    const expected = { pid: mainPid, execPath };
    if (!matchesProcessIdentity(expected, live, platform)) return null;
    return live;
  };

  const status = () => {
    const busy = inspectBusy();
    const inProgress = localInProgress || isLockActive(lockPath, now, probePid);
    return {
      supported: isHostCandidateSupported(),
      platform,
      expectedRecovery: platform === "win32" ? "automatic" : "manual",
      inProgress,
      busy,
    };
  };

  const restart = ({ force = false } = {}) => {
    if (isStopped()) {
      return { ok: false, status: 503, code: "PLUGIN_DISPOSED" };
    }
    const busy = inspectBusy();
    if (localInProgress || isLockActive(lockPath, now, probePid)) {
      return { ok: false, status: 409, code: "RESTART_IN_PROGRESS", blocked: true, busy };
    }
    if (!isHostCandidateSupported()) {
      return { ok: false, status: 409, code: "RESTART_UNSUPPORTED_HOST", blocked: true, busy };
    }
    // Hard block: never kill Electron mid-plugin-install even when force=true.
    if (busy.blocked === true) {
      return { ok: false, status: 409, code: "PLUGIN_INSTALL_IN_PROGRESS", blocked: true, busy };
    }
    if (force !== true) {
      if (busy.active === true) {
        return { ok: false, status: 409, code: "TASKS_ACTIVE", blocked: false, busy };
      }
      if (busy.known !== true) {
        return { ok: false, status: 409, code: "BUSY_UNKNOWN", blocked: false, busy };
      }
    }

    const parentProcess = verifyParentDesktopProcess();
    if (!parentProcess) {
      return { ok: false, status: 409, code: "RESTART_UNSUPPORTED_HOST", blocked: true, busy };
    }

    if (!existsSync(helperPath)) {
      return { ok: false, status: 503, code: "RESTART_HELPER_UNAVAILABLE" };
    }

    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    pruneOldHandoffs(stateDir, now);

    const restartId = randomUUID();
    const lockPayload = { restartId, hostPid, helperPid: null, createdAt: now() };
    if (!acquireLock(lockPath, lockPayload, now, probePid)) {
      return { ok: false, status: 409, code: "RESTART_IN_PROGRESS", blocked: true, busy };
    }

    const handoffPath = path.join(stateDir, `handoff-${restartId}.json`);
    const handoff = {
      version: 1,
      restartId,
      mainPid,
      hostPid,
      execPath: normalizeExecutablePath(execPath, platform) ? execPath : parentProcess.execPath,
      expectedCreatedAt: parentProcess.createdAt || "",
      commandLine: parentProcess.commandLine || "",
      host: webServer?.host,
      port: webServer?.port,
      lockPath,
      delayBeforeStopMs: 1200,
      createdAt: now(),
    };

    try {
      localInProgress = true;
      writeFileSync(handoffPath, JSON.stringify(handoff), { mode: 0o600 });
      const child = spawnFn(execPath, [helperPath, handoffPath], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      });
      if (!child || !Number.isSafeInteger(child.pid) || child.pid <= 0) {
        throw new Error("Failed to spawn restart helper");
      }
      writeFileSync(
        lockPath,
        JSON.stringify({ ...lockPayload, helperPid: child.pid }),
        { mode: 0o600 },
      );
      child.unref?.();
      return {
        ok: true,
        accepted: true,
        restartId,
        expectedRecovery: platform === "win32" ? "automatic" : "manual",
      };
    } catch {
      localInProgress = false;
      try { unlinkSync(handoffPath); } catch { /* ignore */ }
      try { unlinkSync(lockPath); } catch { /* ignore */ }
      return { ok: false, status: 503, code: "RESTART_LAUNCH_FAILED" };
    }
  };

  return {
    capabilities: { restart: isHostCandidateSupported() },
    status,
    restart,
  };
}
