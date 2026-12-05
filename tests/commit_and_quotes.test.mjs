import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  formatPosixTokens,
  parsePosixTokens,
  parseVerifiedCommitBody,
  validateSnapshotArgv,
} from "../skills/evidence-commit/scripts/proof_commit.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(
  __dirname,
  "..",
  "skills",
  "evidence-commit",
  "scripts",
  "proof_commit.mjs",
);

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-t1-"));
  const runGit = (...args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  const runCli = (args) =>
    spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
    });
  runGit("init", "-b", "main");
  runGit("config", "core.autocrlf", "false");
  runGit("config", "user.name", "Tester");
  runGit("config", "user.email", "tester@example.com");
  return { dir, runCli, runGit };
}

test("C1: POSIX token codec round-trips losslessly and validateSnapshotArgv blocks workspace/home/traversal escapes while staying cross-language", () => {
  const cases = [
    ["node", "--test", "tests/a.test.mjs"],
    ["python3", "-m", "pytest", "-k", "not slow and 'zero'"],
    ["cargo", "test", "--", "--nocapture"],
    ["go", "test", "./...", "-run", "^TestCalc\\d+$"],
  ];
  for (const argv of cases) {
    assert.deepEqual(parsePosixTokens(formatPosixTokens(argv)), argv);
  }
  assert.throws(
    () =>
      validateSnapshotArgv(["pytest", "/Users/alice/repo/test_a.py"], {
        homeDir: "/Users/alice",
        repoRoot: "/Users/alice/repo",
      }),
    /workspace.*home|absolute/i,
  );
  assert.throws(
    () => validateSnapshotArgv(["node", "../outside.mjs"], { repoRoot: "/repo" }),
    /escapes snapshot directory/,
  );
  // C1 regressions: argv[0] ./../ traversal (even when tmpDir === "/tmp" on Linux!), repo-relative tests/tmp/foo allowed, file: URIs, -I../ flag attached paths
  assert.deepEqual(
    validateSnapshotArgv(["node", "tests/tmp/fixture.mjs"], { repoRoot: "/repo", tmpDir: "/tmp" }),
    ["node", "tests/tmp/fixture.mjs"],
  );
  assert.throws(
    () => validateSnapshotArgv(["./../../../tmp/evil.sh"], { repoRoot: "/repo", tmpDir: "/tmp" }),
    /escapes snapshot directory/,
  );
  assert.throws(
    () => validateSnapshotArgv(["node", "--import=file:///etc/passwd", "a.mjs"], { repoRoot: "/repo" }),
    /file: URI/,
  );
  assert.throws(
    () => validateSnapshotArgv(["node", "--import=file:/etc/passwd", "a.mjs"], { repoRoot: "/repo" }),
    /file: URI/,
  );
  assert.throws(
    () => validateSnapshotArgv(["curl", "-ffile:///etc/passwd"], { repoRoot: "/repo" }),
    /file: URI/,
  );
  assert.throws(
    () => validateSnapshotArgv(["pytest", "-I../outside"], { repoRoot: "/repo" }),
    /escapes snapshot directory/,
  );
  assert.throws(
    () => validateSnapshotArgv(["/opt/custom/node", "a.mjs"], { repoRoot: "/repo" }),
    /PATH command name/,
  );
  assert.throws(
    () => validateSnapshotArgv(["node", "~/secret.mjs"], { repoRoot: "/repo" }),
    /absolute, drive, or home path/,
  );
});

test("C2: Single-shot commit catches unstaged-fix drift, blocks tautological --overlay tests, blocks .env/secrets, and produces zero-prose zero-hex Verified commits", () => {
  const { dir, runCli, runGit } = makeTempRepo();
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src", "validator.mjs"),
      "export function validQty(n) {\n  return n > 0;\n}\n",
      "utf8",
    );
    runGit("add", "src/validator.mjs");
    runGit("commit", "-m", "seed");

    // 1. Staged .env file MUST be blocked before running probes
    fs.writeFileSync(path.join(dir, ".env"), "API_KEY=secret\n", "utf8");
    runGit("add", ".env");
    const envBlocked = runCli(["commit", "-m", "chore: leak", "--", "node", "-e", "console.log('ok')"]);
    assert.notEqual(envBlocked.status, 0);
    assert.match(envBlocked.stderr, /Blocked sensitive file "\.env"/);
    runGit("reset", "HEAD", ".env");
    fs.unlinkSync(path.join(dir, ".env"));

    // 2. Tautological test (passes even on broken HEAD!) MUST fail --overlay Red->Green gate!
    fs.writeFileSync(
      path.join(dir, "tests", "validator.test.mjs"),
      'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("vacuous", () => assert.equal(1, 1));\n',
      "utf8",
    );
    runGit("add", "tests/validator.test.mjs");
    const tautRes = runCli([
      "commit",
      "-m",
      "fix(validator): allow zero quantity",
      "--overlay",
      "tests/validator.test.mjs",
      "--",
      "node",
      "--test",
      "tests/validator.test.mjs",
    ]);
    assert.notEqual(tautRes.status, 0);
    assert.match(tautRes.stderr, /RED_GREEN_FAILED/);

    // 3. Unstaged-fix trap: write real test (staged) + fix on disk (UNSTAGED!) -> snapshot T MUST fail!
    fs.writeFileSync(
      path.join(dir, "tests", "validator.test.mjs"),
      'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { validQty } from "../src/validator.mjs";\ntest("allows zero quantity", () => assert.equal(validQty(0), true));\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "src", "validator.mjs"),
      "export function validQty(n) {\n  return n >= 0;\n}\n",
      "utf8",
    );
    runGit("add", "tests/validator.test.mjs"); // Deliberately forgot git add src/validator.mjs!
    const unstagedTrap = runCli([
      "commit",
      "-m",
      "fix(validator): allow zero quantity",
      "--overlay",
      "tests/validator.test.mjs",
      "--",
      "node",
      "--test",
      "tests/validator.test.mjs",
    ]);
    assert.notEqual(unstagedTrap.status, 0);
    assert.match(unstagedTrap.stderr, /AFTER_FAILED.*allows zero quantity/s);

    // 4. Secret in commit message MUST be blocked without echoing secret
    runGit("add", "src/validator.mjs");
    const fakePat = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4"}`;
    const secretMsg = runCli([
      "commit",
      "-m",
      `fix: ${fakePat}`,
      "--overlay",
      "tests/validator.test.mjs",
      "--",
      "node",
      "--test",
      "tests/validator.test.mjs",
    ]);
    assert.notEqual(secretMsg.status, 0);
    assert.match(secretMsg.stderr, /Privacy gate blocked commit_subject/);
    assert.equal(secretMsg.stderr.includes(fakePat), false);

    // 5. Stage fix + inline @match Code-Quote + zero body prose -> single-shot commit succeeds!
    const ok = runCli([
      "commit",
      "-m",
      "fix(validator): allow zero quantity",
      "--overlay",
      "tests/validator.test.mjs",
      "--quote",
      "T:src/validator.mjs@n >= 0",
      "--",
      "node",
      "--test",
      "tests/validator.test.mjs",
    ]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^COMMIT_VERIFIED commit=[0-9a-f]{40}/);

    const msg = runGit("log", "-1", "--format=%B");
    assert.doesNotMatch(msg, /Why:|Evidence-ID:|node v\d+/);
    assert.match(msg, /^fix\(validator\): allow zero quantity\n\nVerified \(snapshot, [a-z0-9]+\):\n/);
    assert.match(msg, /Code-Quote: T:src\/validator\.mjs#L1-L3/);

    const parsed = parseVerifiedCommitBody(msg);
    assert.equal(parsed.authorBody, "");
    assert.deepEqual(parsed.overlayPaths, ["tests/validator.test.mjs"]);
    assert.notEqual(parsed.before.exit_code, 0);
    assert.equal(parsed.after.exit_code, 0);
    assert.equal(parsed.codeQuotes.length, 1);
    // Zero `.git/proof-commit` directory created for pure code commits!
    assert.equal(fs.existsSync(path.join(dir, ".git", "proof-commit")), false);

    // 6. H4/M2/M3 regressions: tab-emitting probe (`go test` style), `@scope` path in `--quote`, BOM in `-F`, and backticked reserved marker in `-m`!
    fs.mkdirSync(path.join(dir, "packages", "@scope"), { recursive: true });
    fs.writeFileSync(path.join(dir, "packages", "@scope", "mod.mjs"), 'console.log("ok\\tpkg/@scope\\t0.002s");\n', "utf8");
    runGit("add", "packages/@scope/mod.mjs");
    const bomMsg = path.join(dir, "msg.txt");
    fs.writeFileSync(bomMsg, "\uFEFFfeat(scope): handle tab output and `<!-- evc:media:test -->` docs\n", "utf8");
    const tabOk = runCli([
      "commit",
      "-F",
      bomMsg,
      "--quote",
      "T:packages/@scope/mod.mjs#L1-L1",
      "--",
      "node",
      "packages/@scope/mod.mjs",
    ]);
    fs.unlinkSync(bomMsg);
    assert.equal(tabOk.status, 0, tabOk.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
