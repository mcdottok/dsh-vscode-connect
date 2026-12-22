import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";

const MAX_LIST_ITEMS = 5;
const MAX_LABEL_CHARS = 80;

function sanitizeLabel(value) {
  if (typeof value !== "string") return "";
  let cleaned = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    cleaned += code < 0x20 || code === 0x7f ? " " : ch;
  }
  return cleaned.replace(/\s+/gu, " ").trim().slice(0, MAX_LABEL_CHARS);
}

/** Tri-state PID liveness probe: "alive" | "dead" | "unknown". */
export function probePidState(pid, grouped = false, killFn = process.kill, platform = process.platform) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "dead";
  const targets = grouped && platform !== "win32" ? [-pid, pid] : [pid];
  let sawUnknown = false;
  for (const target of targets) {
    try {
      killFn(target, 0);
      return "alive";
    } catch (error) {
      const code = error && typeof error === "object" ? error.code : undefined;
      if (code === "ESRCH") continue;
      if (code === "EPERM" || code === "EACCES") {
        sawUnknown = true;
        continue;
      }
      sawUnknown = true;
    }
  }
  return sawUnknown ? "unknown" : "dead";
}

function isValidProfileDir(candidate, exists = existsSync) {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return null;
  try {
    if (!exists(trimmed)) return null;
    if (
      exists(path.join(trimmed, ".plugin-manager")) ||
      exists(path.join(trimmed, "package.json")) ||
      exists(path.join(trimmed, "cordis.yml")) ||
      exists(path.join(trimmed, "cordis.json"))
    )
      return trimmed;
  } catch {
    return null;
  }
  return null;
}

export function resolveProfileDir(options = {}) {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  const home = options.home ?? homedir();
  const exists = options.exists ?? existsSync;
  const dshHome = typeof env.DSH_HOME === "string" && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : path.join(home, ".dsh");
  const candidates = [
    env.DSH_PROFILE_DIR,
    argv[3],
    path.join(dshHome, "profiles", "desktop"),
  ];
  for (const candidate of candidates) {
    const valid = isValidProfileDir(candidate, exists);
    if (valid !== null) return valid;
  }
  return null;
}

/**
 * Inspect whether a plugin installation/update or HMR transaction is currently
 * modifying the profile. A confirmed live install is a hard block (even with
 * force=true) to avoid corrupting profile packages.
 */
export function inspectPluginInstall(ctx, options = {}) {
  const exists = options.exists ?? existsSync;
  const readFile = options.readFile ?? readFileSync;
  const probePid = options.probePid ?? probePidState;

  try {
    const hmr = ctx?.get?.("hmr");
    if (hmr?.executing instanceof AsyncLocalStorage && hmr.executing.getStore() === true) {
      return { known: true, installing: true, blocked: true, installState: "running" };
    }
  } catch {
    // Ignore optional service lookup failure.
  }

  const profileDir = options.profileDir !== undefined ? options.profileDir : resolveProfileDir(options);
  if (!profileDir) {
    return { known: false, installing: false, blocked: false, installState: "idle" };
  }

  const recordPath = path.join(profileDir, ".plugin-manager", "run.json");
  let existsRecord = false;
  try {
    existsRecord = exists(recordPath);
  } catch {
    return { known: false, installing: false, blocked: false, installState: "idle" };
  }
  if (!existsRecord) {
    return { known: true, installing: false, blocked: false, installState: "idle" };
  }

  let pid = null;
  let grouped = false;
  try {
    const parsed = JSON.parse(readFile(recordPath, "utf8"));
    if (Number.isSafeInteger(parsed?.pid) && parsed.pid > 0) pid = parsed.pid;
    grouped = parsed?.grouped === true;
  } catch {
    // Unreadable or partial run.json: cannot prove idle, require confirmation.
    return { known: true, installing: true, blocked: false, installState: "unknown" };
  }
  if (pid === null) {
    return { known: true, installing: true, blocked: false, installState: "unknown" };
  }

  const state = probePid(pid, grouped);
  if (state === "dead") {
    // Stale crash residue; the installer process is already gone.
    return { known: true, installing: false, blocked: false, installState: "idle" };
  }
  // Both "alive" and "unknown" (e.g. EPERM) fail safe and block restart.
  return { known: true, installing: true, blocked: true, installState: "running" };
}

/**
 * Inspect active sessions (generating / running tools), queued follow-up inputs,
 * and running/stopping background jobs across the DSH host.
 */
export function inspectActiveTasks(ctx) {
  const unknown = {
    known: false,
    active: false,
    turns: 0,
    queued: 0,
    jobs: 0,
    sessions: [],
    jobNames: [],
  };
  try {
    const agents = typeof ctx?.get === "function" ? ctx.get("agents") : undefined;
    const jobs = typeof ctx?.get === "function" ? ctx.get("jobs") : undefined;
    if (!agents || !jobs || typeof agents.list !== "function" || typeof jobs.list !== "function") {
      return unknown;
    }
    const live = agents.list();
    if (!Array.isArray(live)) return unknown;

    let titles;
    try {
      titles = typeof ctx.get === "function" ? ctx.get("sessionTitle") : undefined;
    } catch {
      titles = undefined;
    }
    const readTitle = (agent) => {
      try {
        if (!titles || typeof titles.get !== "function") return "";
        const snapshot = titles.get(agent?.session);
        return sanitizeLabel(snapshot?.title);
      } catch {
        return "";
      }
    };

    let turns = 0;
    let queued = 0;
    const sessions = [];
    const seenSessionIds = new Set();

    for (const agent of live) {
      if (agent?.status === "running") {
        turns += 1;
        let id = "";
        try {
          if (typeof agent?.id === "string") id = agent.id;
          else if (typeof agent?.session?.id === "string") id = agent.session.id;
        } catch {
          id = "";
        }
        const title = readTitle(agent);
        if (sessions.length < MAX_LIST_ITEMS) {
          const dedupeKey = id || title;
          if (!dedupeKey || !seenSessionIds.has(dedupeKey)) {
            if (dedupeKey) seenSessionIds.add(dedupeKey);
            sessions.push({ id: id.slice(0, 128), title });
          }
        }
      }
      const inbox = agent?.inbox;
      const nextTurn = Array.isArray(inbox?.nextTurn) ? inbox.nextTurn.length : 0;
      const nextStep = Array.isArray(inbox?.nextStep) ? inbox.nextStep.length : 0;
      if (nextTurn > 0 || nextStep > 0) queued += 1;
    }

    let runningJobs = 0;
    const jobNames = [];
    const seenJobIds = new Set();

    for (const caller of [undefined, ...live]) {
      const list = jobs.list(caller?.id);
      if (!Array.isArray(list)) {
        return {
          known: false,
          active: turns > 0 || queued > 0 || runningJobs > 0,
          turns,
          queued,
          jobs: runningJobs,
          sessions,
          jobNames,
        };
      }
      for (const job of list) {
        if (job?.status !== "running" && job?.status !== "stopping") continue;
        const jobId = typeof job?.id === "string" && job.id ? job.id : null;
        if (jobId !== null) {
          if (seenJobIds.has(jobId)) continue;
          seenJobIds.add(jobId);
        }
        runningJobs += 1;
        const label = sanitizeLabel(job?.label);
        if (label && jobNames.length < MAX_LIST_ITEMS && !jobNames.includes(label)) {
          jobNames.push(label);
        }
      }
    }

    return {
      known: true,
      active: turns > 0 || queued > 0 || runningJobs > 0,
      turns,
      queued,
      jobs: runningJobs,
      sessions,
      jobNames,
    };
  } catch {
    return unknown;
  }
}

export function inspectRestartBusy(ctx, options = {}) {
  const install = inspectPluginInstall(ctx, options);
  const tasks = inspectActiveTasks(ctx);
  const blocked = install.blocked === true;
  const active = blocked || install.installing === true || tasks.active === true;
  return {
    known: tasks.known,
    blocked,
    active,
    installing: install.installing,
    installState: install.installState,
    turns: tasks.turns,
    queued: tasks.queued,
    jobs: tasks.jobs,
    sessions: tasks.sessions,
    jobNames: tasks.jobNames,
  };
}
