import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  parseStrictJson,
  runLeanCheck,
  validateComparatorConfig,
} from "../skills/evidence-commit-lean/scripts/verify_lean.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERIFY_LEAN_PATH = path.resolve(
  __dirname,
  "..",
  "skills",
  "evidence-commit-lean",
  "scripts",
  "verify_lean.mjs",
);

function makeMinimalLeanDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-lean-test-"));
  fs.writeFileSync(path.join(dir, "lean-toolchain"), "leanprover/lean4:v4.36.0\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "lake-manifest.json"),
    '{"version":"1.1.0","packagesDir":".lake/packages","packages":[],"name":"demo","lakeDir":".lake"}\n',
    "utf8",
  );
  const configPath = path.join(dir, "comparator.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        challenge_module: "Challenge",
        definition_names: [],
        permitted_axioms: ["propext", "Quot.sound", "Classical.choice"],
        solution_module: "Solution",
        theorem_names: ["add_zero_demo"],
      },
      null,
      2,
    ),
    "utf8",
  );
  return { configPath, dir };
}

test("L03, L04, L06, L07: strict comparator config, axiom allowlist, proof_scope, and --solution-from-export guards hold", () => {
  // Duplicate JSON keys rejected
  assert.throws(
    () => parseStrictJson('{"permitted_axioms":[],"permitted_axioms":["sorryAx"]}'),
    /duplicate key/,
  );

  // L03: unauthorized axioms (sorryAx, Lean.ofReduceBool, custom axioms) rejected
  for (const badAx of ["sorryAx", "Lean.ofReduceBool", "Lean.trustCompiler", "MyCustomAxiom"]) {
    assert.throws(
      () =>
        validateComparatorConfig({
          challenge_module: "Challenge",
          permitted_axioms: ["propext", badAx],
          solution_module: "Solution",
          theorem_names: ["foo"],
        }),
      /Unauthorized axiom/,
    );
  }

  // Empty or duplicate theorem_names rejected
  assert.throws(
    () =>
      validateComparatorConfig({
        challenge_module: "Challenge",
        permitted_axioms: ["propext"],
        solution_module: "Solution",
        theorem_names: [],
      }),
    /non-empty `theorem_names`/,
  );
  assert.throws(
    () =>
      validateComparatorConfig({
        challenge_module: "Challenge",
        permitted_axioms: ["propext"],
        solution_module: "Solution",
        theorem_names: ["t1", "t1"],
      }),
    /duplicate theorem name/,
  );

  // L04: candidate-supplied --solution-from-export is unconditionally rejected at CLI boundary
  const solExportRes = spawnSync(
    process.execPath,
    [VERIFY_LEAN_PATH, "check", "--solution-from-export", "fake.ndjson"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(solExportRes.status, 2);
  assert.match(solExportRes.stderr, /--solution-from-export.*disallowed/);

  // L07: unrestricted "implementation" scope is rejected
  const { configPath, dir } = makeMinimalLeanDir();
  try {
    assert.throws(
      () =>
        runLeanCheck({
          config: configPath,
          "project-dir": dir,
          "proof-scope": "implementation",
        }),
      /unrestricted "implementation" is disallowed/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L05: unavailable Bubblewrap fails closed in authoritative mode and never silently drops sandbox", () => {
  const { configPath, dir } = makeMinimalLeanDir();
  const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-lean-mock-"));
  try {
    const mockLake = path.join(mockDir, "mock_lake.mjs");
    fs.writeFileSync(
      mockLake,
      [
        "const args = process.argv.slice(2);",
        "const mode = process.env.MOCK_LAKE_MODE || 'accept';",
        "console.log('MOCK_LAKE_ARGS=' + args.join(' '));",
        "if (mode === 'reject') { console.error('theorem mismatch'); process.exit(1); }",
        "if (mode === 'error') { console.error('could not start'); process.exit(2); }",
        "process.exit(0);",
      ].join("\n"),
      "utf8",
    );

    const noBwrap = () => ({ available: false, reason: "bwrap missing in test" });
    const okBwrap = () => ({ available: true, reason: null });

    // Authoritative + no bwrap -> exit 2, result=unavailable (never falls back!)
    const authUnavailable = runLeanCheck(
      {
        config: configPath,
        "lake-bin": mockLake,
        mode: "authoritative",
        "project-dir": dir,
        "proof-scope": "mathematical_model",
      },
      { preflightFn: noBwrap },
    );
    assert.equal(authUnavailable.exitCode, 2);
    assert.equal(authUnavailable.receipt.result, "unavailable");
    assert.equal(authUnavailable.receipt.sandbox, "none");

    // Authoritative + --allow-inadvisable-no-sandbox -> hard error
    assert.throws(
      () =>
        runLeanCheck(
          {
            "allow-inadvisable-no-sandbox": true,
            config: configPath,
            "lake-bin": mockLake,
            mode: "authoritative",
            "project-dir": dir,
            "proof-scope": "mathematical_model",
          },
          { preflightFn: noBwrap },
        ),
      /forbidden in `--mode authoritative`/,
    );

    // Diagnostic + no bwrap WITHOUT explicit opt-in -> exit 2, unavailable
    const diagNoOptIn = runLeanCheck(
      {
        config: configPath,
        "lake-bin": mockLake,
        mode: "diagnostic",
        "project-dir": dir,
        "proof-scope": "mathematical_model",
      },
      { preflightFn: noBwrap },
    );
    assert.equal(diagNoOptIn.exitCode, 2);
    assert.equal(diagNoOptIn.receipt.result, "unavailable");

    // Diagnostic + explicit --allow-inadvisable-no-sandbox -> diagnostic_pass (NEVER accepted!)
    const diagPass = runLeanCheck(
      {
        "allow-inadvisable-no-sandbox": true,
        config: configPath,
        "lake-bin": mockLake,
        mode: "diagnostic",
        "project-dir": dir,
        "proof-scope": "lean_definition",
      },
      { preflightFn: noBwrap },
    );
    assert.equal(diagPass.exitCode, 0);
    assert.equal(diagPass.receipt.result, "diagnostic_pass");
    assert.equal(diagPass.receipt.sandbox, "none");
    assert.match(diagPass.stdout, /--inadvisably-no-sandbox/);

    // Authoritative + working bwrap + --paranoid -> accepted (exit 0), NEVER passes --inadvisably-no-sandbox
    const authAccept = runLeanCheck(
      {
        config: configPath,
        "lake-bin": mockLake,
        mode: "authoritative",
        paranoid: true,
        "project-dir": dir,
        "proof-scope": "implementation_refinement",
      },
      { preflightFn: okBwrap },
    );
    assert.equal(authAccept.exitCode, 0);
    assert.equal(authAccept.receipt.result, "accepted");
    assert.equal(authAccept.receipt.sandbox, "bubblewrap");
    assert.equal(authAccept.receipt.checker_policy, "comparator-paranoid");
    assert.match(authAccept.stdout, /--paranoid/);
    assert.doesNotMatch(authAccept.stdout, /--inadvisably-no-sandbox/);

    // Authoritative rejection -> exit 1, result=rejected
    process.env.MOCK_LAKE_MODE = "reject";
    try {
      const authReject = runLeanCheck(
        {
          config: configPath,
          "lake-bin": mockLake,
          mode: "authoritative",
          "project-dir": dir,
          "proof-scope": "mathematical_model",
        },
        { preflightFn: okBwrap },
      );
      assert.equal(authReject.exitCode, 1);
      assert.equal(authReject.receipt.result, "rejected");
    } finally {
      delete process.env.MOCK_LAKE_MODE;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(mockDir, { recursive: true, force: true });
  }
});

// Check if real Lean >= 4.35 with `lake comparator` is available locally
const HAS_REAL_LAKE_COMPARATOR = (() => {
  const r = spawnSync("lake", ["comparator", "--help"], {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
  });
  return r.status === 0 && /Judge a solution against a challenge/.test(r.stdout || "");
})();

test(
  "L01 & L03 (live Lean 4.36+): real lake comparator accepts valid proof and rejects statement substitution and sorry",
  { skip: !HAS_REAL_LAKE_COMPARATOR },
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-lean-live-"));
    try {
      const leanVer = spawnSync("lean", ["--version"], { encoding: "utf8", windowsHide: true }).stdout;
      const verMatch = /version (\d+\.\d+\.\d+)/.exec(leanVer);
      assert.ok(verMatch, `Could not parse local lean --version: ${leanVer}`);
      const toolchain = `leanprover/lean4:v${verMatch[1]}`;

      fs.writeFileSync(path.join(dir, "lean-toolchain"), `${toolchain}\n`, "utf8");
      fs.writeFileSync(
        path.join(dir, "lakefile.toml"),
        [
          'name = "evc_demo"',
          'version = "0.1.0"',
          'defaultTargets = ["Challenge", "Solution"]',
          "",
          "[[lean_lib]]",
          'name = "Challenge"',
          "",
          "[[lean_lib]]",
          'name = "Solution"',
        ].join("\n") + "\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "lake-manifest.json"),
        '{"version":"1.1.0","packagesDir":".lake/packages","packages":[],"name":"evc_demo","lakeDir":".lake"}\n',
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "Challenge.lean"),
        "theorem add_zero_demo (n : Nat) : n + 0 = n := by sorry\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "Solution.lean"),
        "theorem add_zero_demo (n : Nat) : n + 0 = n := by simp\n",
        "utf8",
      );
      const configPath = path.join(dir, "comparator.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify(
          {
            challenge_module: "Challenge",
            definition_names: [],
            permitted_axioms: ["propext", "Quot.sound", "Classical.choice"],
            solution_module: "Solution",
            theorem_names: ["add_zero_demo"],
          },
          null,
          2,
        ),
        "utf8",
      );

      // 1. Valid proof passes in diagnostic mode (explicit --allow-inadvisable-no-sandbox on Windows/non-bwrap)
      const receiptPath = path.join(dir, "receipt.json");
      const validRes = spawnSync(
        process.execPath,
        [
          VERIFY_LEAN_PATH,
          "check",
          "--config",
          configPath,
          "--project-dir",
          dir,
          "--proof-scope",
          "mathematical_model",
          "--mode",
          "diagnostic",
          "--allow-inadvisable-no-sandbox",
          "--output-receipt",
          receiptPath,
        ],
        { encoding: "utf8", timeout: 120000, windowsHide: true },
      );
      assert.equal(validRes.status, 0, `Expected valid Lean proof pass:\n${validRes.stdout}\n${validRes.stderr}`);
      assert.match(validRes.stdout, /LEAN_VERIFY_RESULT result=diagnostic_pass/);
      const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
      assert.equal(receipt.result, "diagnostic_pass");
      assert.equal(receipt.proof_scope, "mathematical_model");

      // 2. L01: Statement substitution (proves n = n instead of n + 0 = n) -> MUST fail (exit 1)!
      fs.writeFileSync(
        path.join(dir, "Solution.lean"),
        "theorem add_zero_demo (n : Nat) : n = n := by rfl\n",
        "utf8",
      );
      const stmtCheatRes = spawnSync(
        process.execPath,
        [
          VERIFY_LEAN_PATH,
          "check",
          "--config",
          configPath,
          "--project-dir",
          dir,
          "--proof-scope",
          "mathematical_model",
          "--mode",
          "diagnostic",
          "--allow-inadvisable-no-sandbox",
        ],
        { encoding: "utf8", timeout: 120000, windowsHide: true },
      );
      assert.equal(stmtCheatRes.status, 1, `Statement substitution must fail:\n${stmtCheatRes.stdout}\n${stmtCheatRes.stderr}`);
      assert.match(stmtCheatRes.stdout, /LEAN_VERIFY_RESULT result=diagnostic_fail/);

      // 3. L03: `sorry` cheat -> MUST fail (exit 1)!
      fs.writeFileSync(
        path.join(dir, "Solution.lean"),
        "theorem add_zero_demo (n : Nat) : n + 0 = n := by sorry\n",
        "utf8",
      );
      const sorryCheatRes = spawnSync(
        process.execPath,
        [
          VERIFY_LEAN_PATH,
          "check",
          "--config",
          configPath,
          "--project-dir",
          dir,
          "--proof-scope",
          "mathematical_model",
          "--mode",
          "diagnostic",
          "--allow-inadvisable-no-sandbox",
        ],
        { encoding: "utf8", timeout: 120000, windowsHide: true },
      );
      assert.equal(sorryCheatRes.status, 1, `sorry cheat must fail:\n${sorryCheatRes.stdout}\n${sorryCheatRes.stderr}`);
      assert.match(sorryCheatRes.stdout, /LEAN_VERIFY_RESULT result=diagnostic_fail/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
