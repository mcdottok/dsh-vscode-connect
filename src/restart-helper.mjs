import { execFileSync, spawn } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_DELAY_BEFORE_STOP_MS = 1200;
const GRACEFUL_STOP_TIMEOUT_MS = 12_000;
const FORCE_STOP_TIMEOUT_MS = 6_000;
const HOST_EXIT_TIMEOUT_MS = 6_000;
const PORT_RELEASE_TIMEOUT_MS = 8_000;
const POLL_INTERVAL_MS = 250;
const RELAUNCH_STABILITY_MS = 1_500;
const RELAUNCH_MAX_ATTEMPTS = 3;
const RELAUNCH_BACKOFF_MS = 800;

export function normalizeExecutablePath(value, platform = process.platform) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  const resolved = platform === "win32" ? path.win32.normalize(trimmed) : path.posix.normalize(trimmed);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function tokenizeWindowsCommandLine(commandLine) {
  if (typeof commandLine !== "string") return [];
  const args = [];
  let current = "";
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    if (ch === '"') {
      let backslashes = 0;
      let j = i - 1;
      while (j >= 0 && commandLine[j] === "\\") {
        backslashes += 1;
        j -= 1;
      }
      if (backslashes > 0) {
        current = current.slice(0, -backslashes) + "\\".repeat(Math.floor(backslashes / 2));
      }
      if (backslashes % 2 === 1) {
        current += '"';
      } else if (inQuotes && commandLine[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      hasToken = true;
      continue;
    }
    if (!inQuotes && /\s/u.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) args.push(current);
  return args;
}

export function tokenizePosixCommandLine(commandLine) {
  if (typeof commandLine !== "string") return [];
  const trimmed = commandLine.trim();
  if (!trimmed) return [];
  const args = [];
  let current = "";
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        if (i + 1 < trimmed.length) {
          current += trimmed[i + 1];
          i += 1;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < trimmed.length) {
      current += trimmed[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) args.push(current);
  return args;
}

export function extractRelaunchArgs(commandLine, execPath, platform = process.platform) {
  if (typeof commandLine !== "string" || !commandLine.trim()) return [];
  if (platform === "win32") {
    const tokens = tokenizeWindowsCommandLine(commandLine);
    return tokens.length > 1 ? tokens.slice(1) : [];
  }
  // On macOS, `ps -o args=` outputs unquoted paths that may contain spaces
  // (e.g. "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --flag").
  const trimmed = commandLine.trim();
  if (typeof execPath === "string" && execPath.length > 0 && trimmed.startsWith(execPath)) {
    const rest = trimmed.slice(execPath.length);
    if (rest === "" || /^\s/u.test(rest)) {
      return tokenizePosixCommandLine(rest);
    }
  }
  const tokens = tokenizePosixCommandLine(trimmed);
  return tokens.length > 1 ? tokens.slice(1) : [];
}

export function buildCleanLaunchEnv(source = process.env, platform = process.platform) {
  const result = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const normalized = platform === "win32" ? key.toUpperCase() : key;
    if (normalized === "ELECTRON_RUN_AS_NODE") continue;
    result[key] = value;
  }
  return result;
}

export function matchesProcessIdentity(expected, actual, platform = process.platform) {
  if (!expected || !actual) return false;
  if (!Number.isSafeInteger(expected.pid) || expected.pid <= 0) return false;
  if (actual.pid !== expected.pid) return false;
  const expectedExe = normalizeExecutablePath(expected.execPath, platform);
  const actualExe = normalizeExecutablePath(actual.execPath, platform);
  if (!expectedExe || !actualExe || expectedExe !== actualExe) return false;
  if (expected.createdAt && actual.createdAt && expected.createdAt !== actual.createdAt) {
    return false;
  }
  return true;
}

export function probePidAlive(pid, killFn = process.kill) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "dead";
  try {
    killFn(pid, 0);
    return "alive";
  } catch (error) {
    const code = error && typeof error === "object" ? error.code : undefined;
    if (code === "ESRCH") return "dead";
    return "unknown";
  }
}

export function queryLiveProcess(pid, options = {}) {
  const platform = options.platform ?? process.platform;
  const execFile = options.execFileSync ?? execFileSync;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;

  try {
    if (platform === "win32") {
      const script =
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction Stop | Select-Object ProcessId, ParentProcessId, ExecutablePath, CommandLine, @{Name='CreationDate';Expression={if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }}}; if ($p) { $p | ConvertTo-Json -Compress }`;
      const raw = execFile(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
        { encoding: "utf8", timeout: 8000, windowsHide: true, maxBuffer: 256 * 1024 },
      ).trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const item = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!item || typeof item !== "object") return null;
      const parsedPid = Number(item.ProcessId);
      const parsedPpid = Number(item.ParentProcessId);
      const execPath = typeof item.ExecutablePath === "string" ? item.ExecutablePath.trim() : "";
      const commandLine = typeof item.CommandLine === "string" ? item.CommandLine : "";
      const createdAt = typeof item.CreationDate === "string" ? item.CreationDate.trim() : "";
      if (!Number.isSafeInteger(parsedPid) || parsedPid !== pid || !execPath) return null;
      return {
        pid: parsedPid,
        ppid: Number.isSafeInteger(parsedPpid) ? parsedPpid : 0,
        execPath,
        commandLine,
        createdAt,
      };
    }

    if (platform === "darwin") {
      const metaRaw = execFile(
        "ps",
        ["-p", String(pid), "-o", "pid=,ppid=,lstart="],
        { encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 },
      ).trim();
      if (!metaRaw) return null;
      const match = metaRaw.match(/^(\d+)\s+(\d+)\s+(.+)$/u);
      if (!match) return null;
      const parsedPid = Number(match[1]);
      const parsedPpid = Number(match[2]);
      const createdAt = match[3].trim();
      const comm = execFile(
        "ps",
        ["-p", String(pid), "-o", "comm="],
        { encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 },
      ).trim();
      const args = execFile(
        "ps",
        ["-p", String(pid), "-o", "args="],
        { encoding: "utf8", timeout: 5000, maxBuffer: 256 * 1024 },
      ).trim();
      if (!Number.isSafeInteger(parsedPid) || parsedPid !== pid || !comm) return null;
      return {
        pid: parsedPid,
        ppid: Number.isSafeInteger(parsedPpid) ? parsedPpid : 0,
        execPath: comm,
        commandLine: args,
        createdAt,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPidDead(pid, timeoutMs, probe = probePidAlive, wait = sleep) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = probe(pid);
    if (state === "dead") return "dead";
    if (state === "unknown") return "unknown";
    await wait(POLL_INTERVAL_MS);
  }
  return probe(pid);
}

/** Connect probe only — never bind the target port while waiting for release. */
export function isPortOpen(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function waitForPortRelease(host, port, timeoutMs, checkPort = isPortOpen, wait = sleep) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return true;
  if (host !== "127.0.0.1" && host !== "::1") return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await checkPort(host, port))) return true;
    await wait(POLL_INTERVAL_MS);
  }
  return !(await checkPort(host, port));
}

function requestGracefulStop(pid, platform, execFile, killFn) {
  if (platform === "win32") {
    // Deliberately omit /T and /F so Electron main shuts down its host gracefully and flushes sessions.
    execFile("taskkill.exe", ["/PID", String(pid)], { windowsHide: true, timeout: 5000, stdio: "ignore" });
    return;
  }
  killFn(pid, "SIGTERM");
}

function requestForceStop(pid, platform, execFile, killFn) {
  if (platform === "win32") {
    // Still omit /T so we never sweep unrelated processes.
    execFile("taskkill.exe", ["/F", "/PID", String(pid)], { windowsHide: true, timeout: 5000, stdio: "ignore" });
    return;
  }
  killFn(pid, "SIGKILL");
}

async function spawnRelaunchedDesktop(execPath, args, env, spawnFn, wait) {
  for (let attempt = 1; attempt <= RELAUNCH_MAX_ATTEMPTS; attempt++) {
    let exitedEarly = false;
    let spawnError = null;
    const child = spawnFn(execPath, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      env,
    });
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("exit", (code, signal) => {
      if (code !== 0 || signal !== null) exitedEarly = true;
    });
    await wait(RELAUNCH_STABILITY_MS);
    if (!spawnError && !exitedEarly && typeof child.pid === "number" && child.pid > 0) {
      child.unref?.();
      return { ok: true, attempts: attempt };
    }
    if (attempt < RELAUNCH_MAX_ATTEMPTS) {
      await wait(RELAUNCH_BACKOFF_MS);
    }
  }
  return { ok: false, reason: "relaunch-failed" };
}

function safeUnlink(filePath, unlinkFn = unlinkSync) {
  if (typeof filePath !== "string" || !filePath) return;
  try {
    unlinkFn(filePath);
  } catch {
    // Best-effort cleanup.
  }
}

export async function performDesktopRestart(handoff, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const query = deps.queryProcess ?? ((pid) => queryLiveProcess(pid, { platform }));
  const probePid = deps.probePid ?? probePidAlive;
  const execFile = deps.execFileSync ?? execFileSync;
  const killFn = deps.kill ?? process.kill;
  const spawnFn = deps.spawn ?? spawn;
  const checkPort = deps.isPortOpen ?? isPortOpen;
  const wait = deps.sleep ?? sleep;
  const env = deps.env ?? process.env;
  const unlinkFn = deps.unlink ?? unlinkSync;

  try {
    if (
      !handoff ||
      typeof handoff !== "object" ||
      !Number.isSafeInteger(handoff.mainPid) ||
      handoff.mainPid <= 1 ||
      typeof handoff.execPath !== "string" ||
      !handoff.execPath.trim()
    ) {
      return { ok: false, reason: "invalid-handoff" };
    }

    const delayMs =
      Number.isSafeInteger(handoff.delayBeforeStopMs) && handoff.delayBeforeStopMs >= 0
        ? Math.min(handoff.delayBeforeStopMs, 10_000)
        : DEFAULT_DELAY_BEFORE_STOP_MS;
    if (delayMs > 0) await wait(delayMs);

    const expected = {
      pid: handoff.mainPid,
      execPath: handoff.execPath,
      createdAt: typeof handoff.expectedCreatedAt === "string" ? handoff.expectedCreatedAt : "",
    };

    const liveBeforeStop = query(handoff.mainPid);
    if (!matchesProcessIdentity(expected, liveBeforeStop, platform)) {
      return { ok: false, reason: "identity-mismatch" };
    }

    const relaunchArgs = extractRelaunchArgs(
      liveBeforeStop.commandLine || handoff.commandLine || "",
      handoff.execPath,
      platform,
    );

    try {
      requestGracefulStop(handoff.mainPid, platform, execFile, killFn);
    } catch {
      // Fall through to liveness polling; process may already be exiting.
    }

    let state = await waitForPidDead(handoff.mainPid, GRACEFUL_STOP_TIMEOUT_MS, probePid, wait);
    if (state === "unknown") {
      return { ok: false, reason: "liveness-unknown" };
    }

    if (state === "alive") {
      // Re-verify process identity before escalating to force stop.
      const liveBeforeForce = query(handoff.mainPid);
      if (!matchesProcessIdentity(expected, liveBeforeForce, platform)) {
        return { ok: false, reason: "identity-mismatch-before-force" };
      }
      try {
        requestForceStop(handoff.mainPid, platform, execFile, killFn);
      } catch {
        // Fall through to final liveness check.
      }
      state = await waitForPidDead(handoff.mainPid, FORCE_STOP_TIMEOUT_MS, probePid, wait);
      if (state !== "dead") {
        return { ok: false, reason: "stop-failed" };
      }
    }

    if (Number.isSafeInteger(handoff.hostPid) && handoff.hostPid > 1 && handoff.hostPid !== handoff.mainPid) {
      await waitForPidDead(handoff.hostPid, HOST_EXIT_TIMEOUT_MS, probePid, wait);
    }

    if (handoff.host && handoff.port) {
      await waitForPortRelease(handoff.host, handoff.port, PORT_RELEASE_TIMEOUT_MS, checkPort, wait);
    }

    const cleanEnv = buildCleanLaunchEnv(env, platform);
    return await spawnRelaunchedDesktop(handoff.execPath, relaunchArgs, cleanEnv, spawnFn, wait);
  } finally {
    safeUnlink(handoff?.handoffPath, unlinkFn);
    safeUnlink(handoff?.lockPath, unlinkFn);
  }
}

const isEntrypoint = (() => {
  try {
    if (!process.argv[1]) return false;
    const selfPath = typeof __filename === "string" ? __filename : fileURLToPath(import.meta.url);
    return normalizeExecutablePath(path.resolve(process.argv[1])) === normalizeExecutablePath(path.resolve(selfPath));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  const handoffPath = process.argv[2];
  let handoff;
  try {
    if (!handoffPath) process.exit(1);
    handoff = JSON.parse(readFileSync(handoffPath, "utf8"));
    handoff.handoffPath = handoffPath;
  } catch {
    safeUnlink(handoffPath);
    process.exit(1);
  }
  void performDesktopRestart(handoff).then(
    (result) => {
      process.exit(result.ok ? 0 : 1);
    },
    () => {
      process.exit(1);
    },
  );
}
