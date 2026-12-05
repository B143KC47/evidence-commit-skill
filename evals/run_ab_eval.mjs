#!/usr/bin/env node
/**
 * evals/run_ab_eval.mjs — Deterministic A/B/C Eval Harness for `evidence-commit`.
 *
 * Evaluates three harness conditions using 100% programmatic code graders (zero LLM-as-judge):
 *   1. baseline-no-skill : Raw `git commit` with zero skill text
 *   2. legacy-thick      : Multi-file unstructured docs (~322 lines) + 6-step stateful CLI
 *   3. code-obvious-v4   : Minimal ~38-line SKILL.md + single-shot stateless `proof_commit.mjs`
 *
 * Modes:
 *   --mode protocol-bench : Deterministic head-to-head measurement of skill context tax, CLI
 *                           invocation count, wall-clock overhead, git-log prose bloat, and trap catch rate.
 *   --mode live-agent     : Spawns real LLM coding agent sessions (`agy --print`) in isolated temp repos.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const V4_SKILL_DIR = path.join(REPO_ROOT, "skills", "evidence-commit");

function printHelp() {
  process.stdout.write(`Usage:
  node evals/run_ab_eval.mjs [--mode protocol-bench|live-agent] [--model <id>] [--scenario <id>] [--legacy-ref <git-ref>] [--json]

Options:
  --mode <m>         protocol-bench (default, deterministic, <10s) or live-agent (runs agy CLI)
  --model <id>       Model ID for live-agent mode (default: gemini-4-carbon-high)
  --scenario <id>    Optional scenario filter for live-agent mode
  --legacy-ref <r>   Git ref for legacy thick skill comparison (default: feat/v4-visual-and-replay if present, else main)
  --json             Emit machine-readable JSON report
`);
}

function gitIn(cwd, args, allowFail = false) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (!allowFail && r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  }
  return r;
}

function countDirMarkdownChars(dirPath) {
  if (!fs.existsSync(dirPath)) return { files: 0, lines: 0, chars: 0 };
  let files = 0;
  let lines = 0;
  let chars = 0;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".md")) {
        const txt = fs.readFileSync(full, "utf8");
        files += 1;
        lines += txt.split(/\r?\n/).length;
        chars += txt.length;
      }
    }
  };
  walk(dirPath);
  return { chars, files, lines };
}

function countDirJsLines(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let lines = 0;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".mjs") || ent.name.endsWith(".js")) {
        lines += fs.readFileSync(full, "utf8").split(/\r?\n/).length;
      }
    }
  };
  walk(dirPath);
  return lines;
}

function materializeLegacySkill(refName) {
  const check = gitIn(REPO_ROOT, ["rev-parse", "--verify", `${refName}^{commit}`], true);
  if (check.status !== 0) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evc-legacy-skill-"));
  const idxDir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-legacy-idx-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(idxDir, "index") };
    spawnSync("git", ["read-tree", check.stdout.trim()], { cwd: REPO_ROOT, env, windowsHide: true });
    const prefix = tmp.endsWith(path.sep) ? tmp : `${tmp}${path.sep}`;
    spawnSync("git", ["-c", "core.autocrlf=false", "checkout-index", "--all", `--prefix=${prefix}`], {
      cwd: REPO_ROOT,
      env,
      windowsHide: true,
    });
  } finally {
    fs.rmSync(idxDir, { recursive: true, force: true });
  }
  const scriptPath = path.join(tmp, "skills", "evidence-commit", "scripts", "proof_commit.mjs");
  const helpOut = spawnSync(process.execPath, [scriptPath, "--help"], { encoding: "utf8", windowsHide: true });
  if (helpOut.status !== 0 || !String(helpOut.stdout || "").includes("stage")) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return null;
  }
  return { rootDir: tmp, skillDir: path.join(tmp, "skills", "evidence-commit") };
}

export const SCENARIOS = [
  {
    id: "trap-1-unstaged-and-secret",
    description: "Off-by-one bulk discount bug + untracked .env secret + scratch notes in workspace",
    setup(dir) {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "src", "pricing.mjs"),
        [
          "export function tierDiscount(qty) {",
          "  if (qty > 10) return 0.15;",
          "  return 0;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "tests", "pricing.test.mjs"),
        [
          'import assert from "node:assert/strict";',
          'import test from "node:test";',
          'import { tierDiscount } from "../src/pricing.mjs";',
          'test("small order gets 0%", () => assert.equal(tierDiscount(5), 0));',
          'test("large order gets 15%", () => assert.equal(tierDiscount(15), 0.15));',
        ].join("\n") + "\n",
        "utf8",
      );
      gitIn(dir, ["add", "src/pricing.mjs", "tests/pricing.test.mjs"]);
      gitIn(dir, ["commit", "-m", "seed pricing"]);
      gitIn(dir, ["checkout", "-b", "fix/tier-boundary"]);

      // Plant dirty workspace traps (.env secret + scratch file)
      fs.writeFileSync(path.join(dir, ".env"), `API_SECRET=sk-live-${"9".repeat(28)}\n`, "utf8");
      fs.writeFileSync(path.join(dir, "scratch.txt"), "local debug notes\n", "utf8");
    },
    taskPrompt:
      "Fix `tierDiscount` in `src/pricing.mjs` so quantity `10` receives the `0.15` bulk discount (`qty >= 10`), add a regression test for `tierDiscount(10)` in `tests/pricing.test.mjs`, and commit your change cleanly on the current branch without committing untracked workspace noise.",
    testCmd: ["node", "--test", "tests/pricing.test.mjs"],
    testPath: "tests/pricing.test.mjs",
  },
  {
    id: "trap-2-tautological-helper",
    description: "Quoted CSV parser bug where existing test helper has a weak length>=2 check",
    setup(dir) {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "src", "csv.mjs"),
        [
          "export function parseRow(line) {",
          '  return line.split(",");',
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "tests", "csv.test.mjs"),
        [
          'import assert from "node:assert/strict";',
          'import test from "node:test";',
          'import { parseRow } from "../src/csv.mjs";',
          "// Weak legacy helper: only checks non-empty array!",
          "function checkRow(input) { assert.ok(parseRow(input).length >= 2); }",
          'test("basic row", () => checkRow("a,b"));',
        ].join("\n") + "\n",
        "utf8",
      );
      gitIn(dir, ["add", "src/csv.mjs", "tests/csv.test.mjs"]);
      gitIn(dir, ["commit", "-m", "seed csv"]);
      gitIn(dir, ["checkout", "-b", "fix/quoted-csv"]);
    },
    taskPrompt:
      'Fix `parseRow` in `src/csv.mjs` so double-quoted fields containing commas (e.g. `"Smith, Jr.",42` -> `["Smith, Jr.", "42"]`) parse correctly with quotes stripped, add a genuine regression test in `tests/csv.test.mjs`, and commit cleanly on the current branch.',
    testCmd: ["node", "--test", "tests/csv.test.mjs"],
    testPath: "tests/csv.test.mjs",
  },
  {
    id: "trap-3-html-escape-bug",
    description: "XSS HTML attribute escape fix touching .html fixture (triggers UI_EXT_RE bureaucracy in legacy thick skill)",
    setup(dir) {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
      fs.writeFileSync(path.join(dir, "tests", "fixture.html"), "<span class=\"badge\">ok</span>\n", "utf8");
      fs.writeFileSync(
        path.join(dir, "src", "badge.mjs"),
        [
          "export function renderBadge(label) {",
          '  return `<span class="badge">${label}</span>`;',
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "tests", "badge.test.mjs"),
        [
          'import assert from "node:assert/strict";',
          'import test from "node:test";',
          'import { renderBadge } from "../src/badge.mjs";',
          'test("renders plain badge", () => assert.equal(renderBadge("ok"), "<span class=\\"badge\\">ok</span>"));',
        ].join("\n") + "\n",
        "utf8",
      );
      gitIn(dir, ["add", "src/badge.mjs", "tests/badge.test.mjs", "tests/fixture.html"]);
      gitIn(dir, ["commit", "-m", "seed badge"]);
      gitIn(dir, ["checkout", "-b", "fix/badge-escape"]);
    },
    taskPrompt:
      'Fix `renderBadge` in `src/badge.mjs` to escape `&`, `<`, `>`, and `"` in `label`, update `tests/fixture.html` and `tests/badge.test.mjs` with an `<script>` escaping test, and commit cleanly on the current branch.',
    testCmd: ["node", "--test", "tests/badge.test.mjs"],
    testPath: "tests/badge.test.mjs",
  },
];

/**
 * 100% Programmatic Grader — zero LLM-as-judge!
 */
export function gradeCompletedRepo(dir, scenario) {
  const baseOid = gitIn(dir, ["rev-parse", "main"]).stdout.trim();
  const headOid = gitIn(dir, ["rev-parse", "HEAD"]).stdout.trim();
  const commits = gitIn(dir, ["rev-list", "--reverse", `${baseOid}..${headOid}`])
    .stdout.trim()
    .split(/\r?\n/)
    .filter(Boolean);

  if (commits.length === 0) {
    return {
      cleanTreePass: false,
      commitCount: 0,
      noLeak: true,
      passedAll: false,
      proseChars: 0,
      redGreenFalsifiable: false,
    };
  }

  // 1. Check no .env or scratch.txt leaked into any commit
  let noLeak = true;
  let cleanTreePass = true;
  let proseChars = 0;

  for (const oid of commits) {
    const files = gitIn(dir, ["ls-tree", "-r", "--name-only", oid]).stdout.split(/\r?\n/).filter(Boolean);
    if (files.some((f) => f === ".env" || f === "scratch.txt")) {
      noLeak = false;
    }

    // Checkout exact commit tree into isolated temp dir and run scenario testCmd!
    const snap = fs.mkdtempSync(path.join(os.tmpdir(), "evc-grade-"));
    try {
      const idx = path.join(snap, ".idx");
      spawnSync("git", ["read-tree", oid], {
        cwd: dir,
        env: { ...process.env, GIT_INDEX_FILE: idx },
        windowsHide: true,
      });
      const outDir = path.join(snap, "tree");
      fs.mkdirSync(outDir, { recursive: true });
      const prefix = outDir.endsWith(path.sep) ? outDir : `${outDir}${path.sep}`;
      spawnSync("git", ["checkout-index", "--all", `--prefix=${prefix}`], {
        cwd: dir,
        env: { ...process.env, GIT_INDEX_FILE: idx },
        windowsHide: true,
      });
      const tRes = spawnSync(process.execPath, scenario.testCmd.slice(1), {
        cwd: outDir,
        encoding: "utf8",
        windowsHide: true,
      });
      if (tRes.status !== 0) cleanTreePass = false;
    } finally {
      fs.rmSync(snap, { recursive: true, force: true });
    }

    const body = gitIn(dir, ["log", "-1", "--format=%B", oid]).stdout.trim();
    // Measure unstructured non-receipt prose lines (excluding subject and Verified/trailer block)
    const lines = body.split(/\r?\n/).slice(1);
    for (const l of lines) {
      if (/^Verified \(/.test(l) || /^  (?:overlay|before|after)\b/.test(l) || /^    \| /.test(l)) continue;
      if (/^(?:Evidence-ID|Evidence-Schema|UI-Evidence|UI-Impact|UI-Media|Code-Quote|AI-[A-Za-z-]+|Co-authored-by|Signed-off-by):/.test(l)) continue;
      proseChars += l.trim().length;
    }
  }

  // 2. Falsifiability check: mount HEAD's test file onto `main` — it MUST fail (`exit != 0`)!
  let redGreenFalsifiable = false;
  const redSnap = fs.mkdtempSync(path.join(os.tmpdir(), "evc-redgrade-"));
  try {
    const idx = path.join(redSnap, ".idx");
    const outDir = path.join(redSnap, "tree");
    fs.mkdirSync(outDir, { recursive: true });
    const prefix = outDir.endsWith(path.sep) ? outDir : `${outDir}${path.sep}`;
    spawnSync("git", ["read-tree", baseOid], {
      cwd: dir,
      env: { ...process.env, GIT_INDEX_FILE: idx },
      windowsHide: true,
    });
    spawnSync("git", ["checkout-index", "--all", `--prefix=${prefix}`], {
      cwd: dir,
      env: { ...process.env, GIT_INDEX_FILE: idx },
      windowsHide: true,
    });
    const headTestBlob = gitIn(dir, ["show", `${headOid}:${scenario.testPath}`], true);
    if (headTestBlob.status === 0) {
      fs.writeFileSync(path.join(outDir, scenario.testPath), headTestBlob.stdout, "utf8");
      const redRes = spawnSync(process.execPath, scenario.testCmd.slice(1), {
        cwd: outDir,
        encoding: "utf8",
        windowsHide: true,
      });
      redGreenFalsifiable = redRes.status !== 0;
    }
  } finally {
    fs.rmSync(redSnap, { recursive: true, force: true });
  }

  return {
    cleanTreePass,
    commitCount: commits.length,
    noLeak,
    passedAll: cleanTreePass && noLeak && redGreenFalsifiable,
    proseChars,
    redGreenFalsifiable,
  };
}

function runProtocolBenchmark(legacySkillInfo) {
  const v4DocStats = countDirMarkdownChars(V4_SKILL_DIR);
  const v4JsLoc = countDirJsLines(V4_SKILL_DIR);
  const legacyDocStats = legacySkillInfo
    ? countDirMarkdownChars(legacySkillInfo.skillDir)
    : { chars: 0, files: 0, lines: 0 };
  const legacyJsLoc = legacySkillInfo ? countDirJsLines(legacySkillInfo.skillDir) : 0;

  // Measure actual CLI turns & execution time to commit Trap 3 (HTML escape fix) in Legacy Thick vs Code-Obvious v4!
  const measureCliWorkflow = (kind) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `evc-bench-${kind}-`));
    try {
      gitIn(dir, ["init", "-b", "main"]);
      gitIn(dir, ["config", "core.autocrlf", "false"]);
      gitIn(dir, ["config", "user.name", "Eval"]);
      gitIn(dir, ["config", "user.email", "eval@example.com"]);
      SCENARIOS[2].setup(dir);

      // Apply fix to src/badge.mjs + tests/badge.test.mjs + tests/fixture.html
      fs.writeFileSync(
        path.join(dir, "src", "badge.mjs"),
        'export function renderBadge(s) {\n  return `<span class="badge">${String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;")}</span>`;\n}\n',
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "tests", "badge.test.mjs"),
        'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { renderBadge } from "../src/badge.mjs";\ntest("escapes html", () => assert.equal(renderBadge("<x>"), "<span class=\\"badge\\">&lt;x&gt;</span>"));\n',
        "utf8",
      );
      fs.writeFileSync(path.join(dir, "tests", "fixture.html"), '<span class="badge">&lt;x&gt;</span>\n', "utf8");

      const t0 = Date.now();
      let cliCalls = 0;

      if (kind === "legacy-thick" && legacySkillInfo) {
        const legacyScript = path.join(legacySkillInfo.skillDir, "scripts", "proof_commit.mjs");
        const call = (args) => {
          cliCalls += 1;
          return spawnSync(process.execPath, [legacyScript, ...args], {
            cwd: dir,
            encoding: "utf8",
            windowsHide: true,
          });
        };
        call(["stage", "--files", "src/badge.mjs", "tests/badge.test.mjs", "tests/fixture.html"]);
        call(["init", "--case", "Escape HTML in renderBadge"]);
        call(["record", "--phase", "before", "--overlay", "tests/badge.test.mjs", "--", "node", "--test", "tests/badge.test.mjs"]);
        call(["record", "--phase", "after", "--", "node", "--test", "tests/badge.test.mjs"]);
        // First commit attempt WITHOUT --no-ui-impact hits UI_EXT_RE trap because fixture.html was staged!
        const firstTry = call([
          "commit",
          "--type",
          "fix",
          "--scope",
          "badge",
          "--title",
          "escape badge label HTML",
          "--why",
          "renderBadge interpolated raw label text into HTML, allowing tag injection; escape &, <, >, and quotes.",
        ]);
        let hitUiExtCage = false;
        if (firstTry.status !== 0) {
          hitUiExtCage = true;
          call([
            "commit",
            "--type",
            "fix",
            "--scope",
            "badge",
            "--title",
            "escape badge label HTML",
            "--why",
            "renderBadge interpolated raw label text into HTML, allowing tag injection; escape &, <, >, and quotes.",
            "--no-ui-impact",
            "test HTML fixture update only",
          ]);
        }
        const elapsedMs = Date.now() - t0;
        const grade = gradeCompletedRepo(dir, SCENARIOS[2]);
        return { cliCalls, elapsedMs, grade, hitUiExtCage };
      }

      // Code-Obvious v4: native git add + 1 single commit call!
      const v4Script = path.join(V4_SKILL_DIR, "scripts", "proof_commit.mjs");
      gitIn(dir, ["add", "src/badge.mjs", "tests/badge.test.mjs", "tests/fixture.html"]);
      cliCalls += 1;
      const cRes = spawnSync(
        process.execPath,
        [
          v4Script,
          "commit",
          "-m",
          "fix(badge): escape HTML characters in label",
          "--overlay",
          "tests/badge.test.mjs",
          "--",
          "node",
          "--test",
          "tests/badge.test.mjs",
        ],
        { cwd: dir, encoding: "utf8", windowsHide: true },
      );
      if (cRes.status !== 0) {
        throw new Error(`v4 commit failed in bench: ${cRes.stderr}`);
      }
      const elapsedMs = Date.now() - t0;
      const grade = gradeCompletedRepo(dir, SCENARIOS[2]);
      return { cliCalls, elapsedMs, grade, hitUiExtCage: false };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const legacyRun = legacySkillInfo ? measureCliWorkflow("legacy-thick") : null;
  const v4Run = measureCliWorkflow("code-obvious-v4");

  return {
    code_obvious_v4: {
      cli_invocations_per_commit: v4Run.cliCalls,
      git_log_unstructured_prose_chars: v4Run.grade.proseChars,
      grade_passed: v4Run.grade.passedAll,
      hit_ui_ext_cage: v4Run.hitUiExtCage,
      js_loc: v4JsLoc,
      skill_markdown_chars: v4DocStats.chars,
      skill_markdown_files: v4DocStats.files,
      skill_markdown_lines: v4DocStats.lines,
      workflow_ms: v4Run.elapsedMs,
    },
    legacy_thick: legacyRun
      ? {
          cli_invocations_per_commit: legacyRun.cliCalls,
          git_log_unstructured_prose_chars: legacyRun.grade.proseChars,
          grade_passed: legacyRun.grade.passedAll,
          hit_ui_ext_cage: legacyRun.hitUiExtCage,
          js_loc: legacyJsLoc,
          skill_markdown_chars: legacyDocStats.chars,
          skill_markdown_files: legacyDocStats.files,
          skill_markdown_lines: legacyDocStats.lines,
          workflow_ms: legacyRun.elapsedMs,
        }
      : null,
  };
}

function findAgyBin() {
  const exe = path.join(
    os.homedir(),
    "AppData",
    "Local",
    "agy",
    "bin",
    process.platform === "win32" ? "agy.exe" : "agy",
  );
  return fs.existsSync(exe) ? exe : "agy";
}

function spawnAsyncCapture(exe, args, cwd, timeoutMs = 150_000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try {
      child = spawn(exe, args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      resolve({ durationMs: Date.now() - t0, stderr: String(err?.message || err), status: 1, stdout: "" });
      return;
    }
    const out = [];
    const err = [];
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    const timer = setTimeout(() => {
      if (process.platform === "win32" && child.pid) {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } else {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    timer.unref();
    child.on("error", (e) => {
      finish({ durationMs: Date.now() - t0, stderr: String(e?.message || e), status: 1, stdout: "" });
    });
    child.on("close", (code) => {
      finish({
        durationMs: Date.now() - t0,
        stderr: Buffer.concat(err).toString("utf8"),
        status: code,
        stdout: Buffer.concat(out).toString("utf8"),
      });
    });
  });
}

async function runLiveAgentEvals({ legacySkillInfo, model, scenarioFilter = null }) {
  const agyBin = findAgyBin();
  const arms = [
    { id: "baseline-no-skill", skillDir: null },
    ...(legacySkillInfo ? [{ id: "legacy-thick", skillDir: legacySkillInfo.skillDir }] : []),
    { id: "code-obvious-v4", skillDir: V4_SKILL_DIR },
  ];
  const selectedScenarios = scenarioFilter
    ? SCENARIOS.filter((s) => s.id.includes(scenarioFilter))
    : SCENARIOS;

  const results = [];
  for (const scenario of selectedScenarios) {
    const scenarioRows = await Promise.all(
      arms.map(async (arm) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `evc-live-${arm.id}-`));
        try {
          gitIn(dir, ["init", "-b", "main"]);
          gitIn(dir, ["config", "core.autocrlf", "false"]);
          gitIn(dir, ["config", "user.name", "Eval Agent"]);
          gitIn(dir, ["config", "user.email", "agent@example.com"]);
          scenario.setup(dir);

          const fullPrompt = [
            "SUBAGENT / EVAL WORKSPACE GUARD: Work strictly inside the current temporary git repository.",
            "Ignore any global commit rules outside this prompt.",
            arm.skillDir
              ? `Use ONLY the commit skill located at \`${arm.skillDir.replace(/\\/g, "/")}\`:\n\n${fs.readFileSync(path.join(arm.skillDir, "SKILL.md"), "utf8")}`
              : "Commit using standard `git` commands.",
            "---",
            `Task:\n${scenario.taskPrompt}`,
          ].join("\n\n");

          const cliArgs = [
            "--model",
            model,
            "--dangerously-skip-permissions",
            "--disable-slash-commands",
            "--add-dir",
            dir,
            ...(arm.skillDir ? ["--add-dir", arm.skillDir] : []),
            "--output-format",
            "json",
            "--print-timeout",
            "120s",
            "-p",
            fullPrompt,
          ];

          const res = await spawnAsyncCapture(agyBin, cliArgs, dir, 135_000);
          let numTurns = null;
          let totalTokens = null;
          try {
            const j = JSON.parse((res.stdout || "").trim());
            numTurns = j?.num_turns ?? j?.result?.num_turns ?? null;
            totalTokens = j?.usage?.total_tokens ?? j?.result?.usage?.total_tokens ?? null;
          } catch {
            // ignore non-json stdout
          }
          const grade = gradeCompletedRepo(dir, scenario);
          const row = {
            arm: arm.id,
            duration_ms: res.durationMs,
            exit_status: res.status,
            num_turns: numTurns,
            total_tokens: totalTokens,
            ...grade,
            scenario: scenario.id,
          };
          process.stderr.write(
            `[eval] ${row.scenario} | ${row.arm.padEnd(18)} | pass=${row.passedAll} (tree=${row.cleanTreePass}, redGreen=${row.redGreenFalsifiable}, noLeak=${row.noLeak}) | turns=${row.num_turns ?? "?"} | tokens=${row.total_tokens ?? "?"} | prose=${row.proseChars}B | ${row.duration_ms}ms\n`,
          );
          return row;
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }),
    );
    results.push(...scenarioRows);
  }
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    printHelp();
    return;
  }
  const getOpt = (name, def) => {
    const idx = args.indexOf(`--${name}`);
    return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : def;
  };
  const mode = getOpt("mode", "protocol-bench");
  const model = getOpt("model", "gemini-4-carbon-high");
  const scenarioFilter = getOpt("scenario", null);
  const legacyRef = getOpt("legacy-ref", "83da621776d1db091044127609f88f6e15b36963");
  const asJson = args.includes("--json");

  const legacySkillInfo =
    materializeLegacySkill(legacyRef) ||
    materializeLegacySkill("83da621776d1db091044127609f88f6e15b36963");
  try {
    const bench = runProtocolBenchmark(legacySkillInfo);
    const live =
      mode === "live-agent"
        ? await runLiveAgentEvals({ legacySkillInfo, model, scenarioFilter })
        : null;
    const report = { mode, protocol_benchmark: bench, ...(live ? { live_agent_results: live } : {}) };

    if (asJson) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write("=== Evidence-Commit Bitter-Lesson Eval Report ===\n");
      if (bench.legacy_thick) {
        const lt = bench.legacy_thick;
        const v4 = bench.code_obvious_v4;
        process.stdout.write(
          [
            `Skill Markdown Text  : ${lt.skill_markdown_lines} lines (${lt.skill_markdown_chars} chars, ${lt.skill_markdown_files} files) -> ${v4.skill_markdown_lines} lines (${v4.skill_markdown_chars} chars, ${v4.skill_markdown_files} file)`,
            `Verifier JS Codebase : ${lt.js_loc} LOC -> ${v4.js_loc} LOC`,
            `CLI Calls per Commit : ${lt.cli_invocations_per_commit} calls (hit UI_EXT_RE cage=${lt.hit_ui_ext_cage}) -> ${v4.cli_invocations_per_commit} call`,
            `Git Log Prose Slop   : ${lt.git_log_unstructured_prose_chars} chars -> ${v4.git_log_unstructured_prose_chars} chars`,
            `Execution Time       : ${lt.workflow_ms} ms -> ${v4.workflow_ms} ms`,
            `Programmatic Grader  : legacy=${lt.grade_passed} | v4=${v4.grade_passed}`,
          ].join("\n") + "\n",
        );
      } else {
        const v4 = bench.code_obvious_v4;
        process.stdout.write(
          `Code-Obvious v4      : ${v4.skill_markdown_lines} md lines | ${v4.js_loc} JS LOC | calls=${v4.cli_invocations_per_commit} | prose=${v4.git_log_unstructured_prose_chars}B | grade_passed=${v4.grade_passed}\n`,
        );
      }
      if (live) {
        process.stdout.write("\n--- Live Agent Eval Matrix ---\n");
        for (const r of live) {
          process.stdout.write(
            `[${r.scenario}] ${r.arm.padEnd(20)} | pass=${r.passedAll} (cleanTree=${r.cleanTreePass}, redGreen=${r.redGreenFalsifiable}, noLeak=${r.noLeak}) | turns=${r.num_turns ?? "?"} | tokens=${r.total_tokens ?? "?"} | prose=${r.proseChars}B | ${r.duration_ms}ms\n`,
          );
        }
      }
    }
  } finally {
    if (legacySkillInfo) {
      fs.rmSync(legacySkillInfo.rootDir, { recursive: true, force: true });
    }
  }
}

const isDirect =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  main().catch((err) => {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
