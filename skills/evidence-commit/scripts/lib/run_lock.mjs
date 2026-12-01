/**
 * run_lock.mjs — Worktree-scoped exclusive lock for active-run state.json mutations.
 * Prevents lost updates under concurrent multi-agent CLI calls (S01).
 */

import fs from "node:fs";
import path from "node:path";

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.max(1, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means process exists under another permission boundary
    return err?.code === "EPERM";
  }
}

function acquireLock(runDir, { timeoutMs = 8000, staleMs = 30000 } = {}) {
  fs.mkdirSync(runDir, { recursive: true });
  const lockPath = path.join(runDir, ".state.lock");
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`, "utf8");
      } catch {
        // ignore best-effort owner metadata write
      }
      return { fd, lockPath };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;

      // Stale lock recovery only if lock file is old AND recorded PID is dead
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          const content = fs.readFileSync(lockPath, "utf8").trim();
          const pid = Number.parseInt(content.split(":")[0] || "", 10);
          if (!Number.isInteger(pid) || !isPidAlive(pid)) {
            fs.rmSync(lockPath, { force: true });
            continue;
          }
        }
      } catch {
        // lock vanished or unreadable during contention; retry
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for active-run lock (${lockPath}) after ${timeoutMs}ms; another proof_commit process may be mutating this run.`,
        );
      }
      sleepMs(15 + Math.floor(Math.random() * 25));
    }
  }
}

function releaseLock(handle) {
  try {
    fs.closeSync(handle.fd);
  } catch {
    // ignore close error
  }
  try {
    fs.rmSync(handle.lockPath, { force: true });
  } catch {
    // ignore unlink race
  }
}

export function withRunLockSync(runDir, fn, opts = {}) {
  const handle = acquireLock(runDir, opts);
  try {
    return fn();
  } finally {
    releaseLock(handle);
  }
}

export async function withRunLockAsync(runDir, fn, opts = {}) {
  const handle = acquireLock(runDir, opts);
  try {
    return await fn();
  } finally {
    releaseLock(handle);
  }
}
