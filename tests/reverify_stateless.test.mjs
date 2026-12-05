import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(
  __dirname,
  "..",
  "skills",
  "evidence-commit",
  "scripts",
  "proof_commit.mjs",
);

test("R1: Stateless reverify & --plan replay Red->Green and Output-flip commits on a fresh clone and reject unverified, tampered, and flaky commits", () => {
  const originDir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-orig-"));
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-clone-"));
  const flakeMarker = path.join(os.tmpdir(), `evc-flake-${process.pid}-${Date.now()}`);

  const gitIn = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const cliIn = (cwd, args) =>
    spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
    });

  try {
    gitIn(originDir, "init", "-b", "main");
    gitIn(originDir, "config", "core.autocrlf", "false");
    gitIn(originDir, "config", "user.name", "Replay Author");
    gitIn(originDir, "config", "user.email", "replay@example.com");

    fs.writeFileSync(path.join(originDir, "calc.mjs"), "export const double = (x) => x + x + 1;\n", "utf8");
    gitIn(originDir, "add", "calc.mjs");
    gitIn(originDir, "commit", "-m", "seed");
    gitIn(originDir, "checkout", "-b", "feat/stack");

    // Commit 1: Red -> Green bugfix with --overlay (explicitly test Node 22 `--test-reporter=tap` YAML duration_ms resilience!)
    fs.mkdirSync(path.join(originDir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(originDir, "tests", "calc.test.mjs"),
      'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { double } from "../calc.mjs";\ntest("doubles 4 to 8", () => assert.equal(double(4), 8));\n',
      "utf8",
    );
    fs.writeFileSync(path.join(originDir, "calc.mjs"), "export const double = (x) => x * 2;\n", "utf8");
    gitIn(originDir, "add", "calc.mjs", "tests/calc.test.mjs");
    assert.equal(
      cliIn(originDir, [
        "commit",
        "-m",
        "fix(calc): multiply by 2 instead of off-by-one",
        "--overlay",
        "tests/calc.test.mjs",
        "--quote",
        "T:calc.mjs@x * 2",
        "--",
        "node",
        "--test",
        "--test-reporter=tap",
        "tests/calc.test.mjs",
      ]).status,
      0,
    );

    // Commit 2: Output-flip (`--diff-output`, Before exit 0 -> After exit 0)
    fs.writeFileSync(path.join(originDir, "banner.mjs"), 'console.log("version=2");\n', "utf8");
    gitIn(originDir, "add", "banner.mjs");
    assert.equal(
      cliIn(originDir, ["commit", "-m", "feat: add banner", "--", "node", "banner.mjs"]).status,
      0,
    );
    fs.writeFileSync(path.join(originDir, "banner.mjs"), 'console.log("version=3");\n', "utf8");
    gitIn(originDir, "add", "banner.mjs");
    assert.equal(
      cliIn(originDir, [
        "commit",
        "-m",
        "feat: bump banner version",
        "--diff-output",
        "--",
        "node",
        "banner.mjs",
      ]).status,
      0,
    );

    // Clone into a fresh directory (proving 100% zero local state dependency!)
    spawnSync("git", ["clone", originDir, cloneDir], { encoding: "utf8", windowsHide: true });

    const planRes = cliIn(cloneDir, ["reverify", "--plan", "--base", "origin/main", "--head", "HEAD"]);
    assert.equal(planRes.status, 0, planRes.stderr);
    const plan = JSON.parse(planRes.stdout);
    assert.equal(plan.all_replayable, true);
    assert.equal(plan.total_commits, 3);
    assert.equal(plan.groups.length, 1);
    assert.equal(plan.groups[0].platform, process.platform);

    const replayRes = cliIn(cloneDir, ["reverify", "--base", "origin/main", "--head", "HEAD", "--json"]);
    assert.equal(replayRes.status, 0, replayRes.stderr);
    const summary = JSON.parse(replayRes.stdout);
    assert.equal(summary.passed, true);
    assert.equal(summary.replayed_ok_commits, 3);

    // Unverified raw git commit MUST fail --require all!
    gitIn(cloneDir, "config", "user.name", "Cloner");
    gitIn(cloneDir, "config", "user.email", "cloner@example.com");
    fs.writeFileSync(path.join(cloneDir, "raw.txt"), "bypass\n", "utf8");
    gitIn(cloneDir, "add", "raw.txt");
    gitIn(cloneDir, "commit", "-m", "chore: raw commit without proof");
    const rawFail = cliIn(cloneDir, ["reverify", "--base", "origin/main", "--head", "HEAD", "--json"]);
    assert.notEqual(rawFail.status, 0);
    assert.equal(JSON.parse(rawFail.stdout).results.at(-1).status, "no_evidence");
    gitIn(cloneDir, "reset", "--hard", "HEAD~1");

    // Flaky commit (fails attempt 1 in replay, passes attempt 2) MUST be classified as `flaky` and fail gate!
    const markerName = path.basename(flakeMarker);
    fs.writeFileSync(
      path.join(cloneDir, "flake_probe.mjs"),
      [
        'import fs from "node:fs";',
        'import os from "node:os";',
        'import path from "node:path";',
        `const f = path.join(os.tmpdir(), ${JSON.stringify(markerName)});`,
        "const count = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;",
        "fs.writeFileSync(f, String(count));",
        'console.log("flake-check ok");',
        // Attempt 1 (during commit) -> pass; Attempt 2 (replay try 1) -> fail; Attempt 3 (replay retry) -> pass!
        "process.exit(count === 2 ? 1 : 0);",
      ].join("\n"),
      "utf8",
    );
    gitIn(cloneDir, "add", "flake_probe.mjs");
    assert.equal(
      cliIn(cloneDir, ["commit", "-m", "test: add flaky probe", "--", "node", "flake_probe.mjs"]).status,
      0,
    );
    const flakeRes = cliIn(cloneDir, ["reverify", "--base", "HEAD~1", "--head", "HEAD", "--json"]);
    assert.notEqual(flakeRes.status, 0);
    const flakeJson = JSON.parse(flakeRes.stdout);
    assert.equal(flakeJson.passed, false);
    assert.equal(flakeJson.results[0].status, "flaky");
    gitIn(cloneDir, "reset", "--hard", "HEAD~1");

    // C2 regression: forged selfhosted runner platform or malformed Verified block MUST fail `reverify --plan`!
    fs.writeFileSync(path.join(cloneDir, "spoof.txt"), "x\n", "utf8");
    gitIn(cloneDir, "add", "spoof.txt");
    gitIn(
      cloneDir,
      "commit",
      "-m",
      "fix: spoof runner\n\nVerified (snapshot, selfhosted):\n  after (exit 0): 'node' '-v'\n    | v22.0.0",
    );
    const badPlan = cliIn(cloneDir, ["reverify", "--plan", "--base", "origin/main", "--head", "HEAD"]);
    assert.notEqual(badPlan.status, 0, "Malformed/unknown platform Verified block must fail --plan!");
    const badPlanObj = JSON.parse(badPlan.stdout);
    assert.equal(badPlanObj.has_blocking_errors, true);
    assert.equal(badPlanObj.commits.at(-1).status, "unparseable_verified_block");
  } finally {
    fs.rmSync(originDir, { recursive: true, force: true });
    fs.rmSync(cloneDir, { recursive: true, force: true });
    fs.rmSync(flakeMarker, { force: true });
  }
});
