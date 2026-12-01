/**
 * run_lock.mjs — Worktree-scoped exclusive lock for active-run state.json mutations.
 * Prevents lost updates under concurrent multi-agent CLI calls (S01).
 */

import crypto from "node:crypto";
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
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, `${token}\n`, "utf8");
      } catch {
        // ignore best-effort owner metadata write
      }
      return { fd, lockPath, token };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;

      // Stale lock recovery: claim atomically via rename before unlinking so two waiters never unlink a fresh lock
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          const content = fs.readFileSync(lockPath, "utf8").trim();
          const pid = Number.parseInt(content.split(":")[0] || "", 10);
          if (!Number.isInteger(pid) || !isPidAlive(pid)) {
            const staleClaim = `${lockPath}.stale-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
            fs.renameSync(lockPath, staleClaim);
            fs.rmSync(staleClaim, { force: true });
            continue;
          }
        }
      } catch {
        // lock vanished or another waiter claimed it; retry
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
    const current = fs.readFileSync(handle.lockPath, "utf8").trim();
    if (current === handle.token) {
      fs.rmSync(handle.lockPath, { force: true });
    }
  } catch {
    // lock already gone or unowned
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
