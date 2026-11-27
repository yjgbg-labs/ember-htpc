import { existsSync, readdirSync, readFileSync } from "node:fs";

/** Recursively collect `rootPid` and all descendant PIDs via `/proc/<pid>/task/<tid>/children`. */
export function collectProcessTreePids(rootPid: number): number[] {
  if (!Number.isInteger(rootPid) || rootPid <= 1) return [];
  const visited = new Set<number>();
  const queue: number[] = [rootPid];

  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (visited.has(pid) || pid <= 1) continue;
    if (!existsSync(`/proc/${pid}`)) continue;
    visited.add(pid);

    const taskDir = `/proc/${pid}/task`;
    if (!existsSync(taskDir)) continue;
    try {
      for (const tid of readdirSync(taskDir)) {
        const childrenFile = `${taskDir}/${tid}/children`;
        if (!existsSync(childrenFile)) continue;
        const raw = readFileSync(childrenFile, "utf8").trim();
        if (!raw) continue;
        for (const tok of raw.split(/\s+/)) {
          const childPid = Number.parseInt(tok, 10);
          if (childPid > 1 && !visited.has(childPid)) {
            queue.push(childPid);
          }
        }
      }
    } catch {
      // process may have exited mid-scan
    }
  }

  return [...visited];
}

/** Also find any `/proc/<pid>` carrying `EMBER_GAME_ID=<gameId>` or `SteamAppId=<appId>` (survives Steam reaper reparenting). */
export function findPidsByGameEnv(gameId: string, steamAppId?: string): number[] {
  const matched = new Set<number>();
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number.parseInt(entry, 10);
      if (pid <= 1 || pid === process.pid) continue;
      try {
        const env = readFileSync(`/proc/${pid}/environ`, "utf8");
        if (env.includes(`EMBER_GAME_ID=${gameId}\0`) || (steamAppId && env.includes(`SteamAppId=${steamAppId}\0`))) {
          for (const sub of collectProcessTreePids(pid)) matched.add(sub);
        }
      } catch {
        // permission denied for root/other user processes
      }
    }
  } catch {
    // ignore
  }
  return [...matched];
}

export function isAnyPidAlive(pids: Iterable<number>): boolean {
  for (const pid of pids) {
    if (pid <= 1) continue;
    try {
      process.kill(pid, 0);
      // Verify it's not a zombie ('Z')
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      const stateChar = closeParen > 0 ? stat.slice(closeParen + 2, closeParen + 3) : "";
      if (stateChar !== "Z") return true;
    } catch {
      // ESRCH = dead
    }
  }
  return false;
}

export function signalProcessSet(pids: Iterable<number>, signal: NodeJS.Signals): void {
  const list = [...new Set(pids)].filter((p) => p > 1 && p !== process.pid);
  // For SIGSTOP, freeze parent-to-child; for SIGCONT/SIGTERM/SIGKILL, reverse order works cleanly too
  const ordered = signal === "SIGCONT" ? [...list].reverse() : list;
  for (const pid of ordered) {
    try {
      process.kill(pid, signal);
    } catch {
      // ignore ESRCH
    }
  }
}

export async function waitUntilExited(pids: () => number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAnyPidAlive(pids())) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return !isAnyPidAlive(pids());
}
