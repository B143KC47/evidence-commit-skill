import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { validateV3Payload } from "../skills/evidence-commit/scripts/lib/canonical.mjs";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evcommit-v3p-"));
  const runGit = (...args) => {
    const res = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  const runCli = (args, envExtra = {}) =>
    spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd: dir,
      env: { ...process.env, ...envExtra },
      encoding: "utf8",
      windowsHide: true,
    });
  runGit("init", "-b", "main");
  runGit("config", "user.name", "Prov Author");
  runGit("config", "user.email", "prov@example.com");
  return { dir, runCli, runGit };
}

test("R01, R02, R03, R04, R05, V06: record-review parent/tree binding, same-model separation, and multi-role trailers hold", () => {
  const { dir, runCli, runGit } = makeTempRepo();
  try {
    fs.writeFileSync(path.join(dir, "app.mjs"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "ok.probe.mjs"), 'console.log("ok 1 - check");\n', "utf8");
    runGit("add", "app.mjs", "ok.probe.mjs");
    runGit("commit", "-m", "seed parent P1");
    const parent1 = runGit("rev-parse", "HEAD");

    // Stage tree T1
    fs.writeFileSync(path.join(dir, "app.mjs"), "export const v = 2;\n", "utf8");
    assert.equal(runCli(["stage", "--files", "app.mjs"]).status, 0);
    const tree1 = runGit("write-tree");

    assert.equal(runCli(["init", "--case", "review target binding"]).status, 0);
    assert.equal(runCli(["record", "--phase", "after", "--", "node", "ok.probe.mjs"]).status, 0);

    // inspect --run exposes frozen parent/tree for reviewers
    const runInfo = JSON.parse(runCli(["inspect", "--run"]).stdout);
    assert.equal(runInfo.parent_oid, parent1);
    assert.equal(runInfo.tree_oid, tree1);

    // R01: reviewer reviewed a different tree T_other -> rejected at record-review
    const staleTreeRes = runCli([
      "record-review",
      "--by",
      "claude-opus-5-5-high via Antigravity CLI",
      "--tree",
      "f".repeat(40),
      "--parent",
      parent1,
    ]);
    assert.notEqual(staleTreeRes.status, 0);
    assert.match(staleTreeRes.stderr, /STALE_REVIEW_TARGET/);

    // R03: same tree T1 under a different parent P_other -> rejected at record-review
    const staleParentRes = runCli([
      "record-review",
      "--by",
      "claude-opus-5-5-high via Antigravity CLI",
      "--tree",
      tree1,
      "--parent",
      "e".repeat(40),
    ]);
    assert.notEqual(staleParentRes.status, 0);
    assert.match(staleParentRes.stderr, /STALE_REVIEW_TARGET/);

    // M2: same model/harness via plain commit --reviewed-by (without record-review --context separate_session) -> rejected!
    const rejectUnboundSameModel = runCli([
      "verify",
      "--type",
      "feat",
      "--title",
      "test unbound same-model guard",
      "--why",
      "Ensure same-model review via plain --reviewed-by is also blocked without separate_session.",
      "--implemented-by",
      "gemini-4-neon-xhigh via Antigravity",
      "--reviewed-by",
      "gemini-4-neon-xhigh via Antigravity",
    ]);
    assert.notEqual(rejectUnboundSameModel.status, 0);
    assert.match(rejectUnboundSameModel.stderr, /--context separate_session/);

    // R05: same model/harness as implementer without --context separate_session -> rejected at verify/commit
    const recSameModel = runCli([
      "record-review",
      "--by",
      "gemini-4-neon-xhigh via Antigravity",
      "--tree",
      tree1,
      "--parent",
      parent1,
    ]);
    assert.equal(recSameModel.status, 0, recSameModel.stderr);

    const rejectSameModel = runCli([
      "verify",
      "--type",
      "feat",
      "--title",
      "test same-model guard",
      "--why",
      "Ensure same-model review requires explicit separate_session context when matching implementer.",
      "--implemented-by",
      "gemini-4-neon-xhigh via Antigravity",
    ]);
    assert.notEqual(rejectSameModel.status, 0);
    assert.match(rejectSameModel.stderr, /--context separate_session/);

    // Clear and re-record WITH --context separate_session -> accepted!
    assert.equal(runCli(["record-review", "--clear"]).status, 0);
    assert.equal(
      runCli([
        "record-review",
        "--by",
        "gemini-4-neon-xhigh via Antigravity",
        "--tree",
        tree1,
        "--parent",
        parent1,
        "--context",
        "separate_session",
      ]).status,
      0,
    );

    // R04: duplicate identity supplied through both record-review and commit --reviewed-by -> rejected!
    const dupBoth = runCli([
      "verify",
      "--type",
      "feat",
      "--title",
      "duplicate review mechanism",
      "--why",
      "Reject supplying identical reviewer via both record-review and commit --reviewed-by.",
      "--reviewed-by",
      "gemini-4-neon-xhigh via Antigravity",
    ]);
    assert.notEqual(dupBoth.status, 0);
    assert.match(dupBoth.stderr, /Duplicate contributor/);

    // V06: reordered --planned-by inputs produce identical Evidence-ID
    const vOrderA = runCli([
      "verify",
      "--type",
      "feat",
      "--title",
      "canonical contributor ordering",
      "--why",
      "Verify contributor role lists canonicalize identically regardless of CLI argument order.",
      "--planned-by",
      "gpt-6-pro via ChatGPT Web",
      "--planned-by",
      "gemini-4-neon-xhigh via Antigravity",
      "--implemented-by",
      "gemini-4-neon-xhigh via Antigravity",
      "--reviewed-by",
      "gpt-6.2-astra (xhigh) via Codex CLI",
    ]);
    assert.equal(vOrderA.status, 0, vOrderA.stderr);
    const idA = /evidence_id=(sha256:[0-9a-f]{64})/.exec(vOrderA.stdout)?.[1];

    const vOrderB = runCli([
      "verify",
      "--type",
      "feat",
      "--title",
      "canonical contributor ordering",
      "--why",
      "Verify contributor role lists canonicalize identically regardless of CLI argument order.",
      "--planned-by",
      "gemini-4-neon-xhigh via Antigravity",
      "--planned-by",
      "gpt-6-pro via ChatGPT Web",
      "--implemented-by",
      "gemini-4-neon-xhigh via Antigravity",
      "--reviewed-by",
      "gpt-6.2-astra (xhigh) via Codex CLI",
    ]);
    assert.equal(vOrderB.status, 0, vOrderB.stderr);
    const idB = /evidence_id=(sha256:[0-9a-f]{64})/.exec(vOrderB.stdout)?.[1];
    assert.equal(idA, idB, "Reordered contributor inputs must produce identical Evidence-ID");

    // R02: mutating staged tree AFTER record-review MUST fail closed at commit!
    fs.writeFileSync(path.join(dir, "app.mjs"), "export const v = 3;\n", "utf8");
    assert.equal(runCli(["stage", "--files", "app.mjs"]).status, 0);
    const driftRes = runCli([
      "verify",
      "--type",
      "feat",
      "--title",
      "post-review mutation blocked",
      "--why",
      "Editing staged tree after record-review must fail closed.",
    ]);
    assert.notEqual(driftRes.status, 0);
    assert.match(driftRes.stderr, /Staged tree .* does not match|STALE_REVIEW_TARGET/);

    // Restore exact tree1 -> commit succeeds cleanly with all 3 trailers + R04 unbound legacy reviewer preserved!
    fs.writeFileSync(path.join(dir, "app.mjs"), "export const v = 2;\n", "utf8");
    assert.equal(runCli(["stage", "--files", "app.mjs"]).status, 0);
    const cRes = runCli([
      "commit",
      "--type",
      "feat",
      "--scope",
      "provenance",
      "--title",
      "record multi-role provenance with target-bound review",
      "--why",
      "Verify AI-Planned-By, AI-Implemented-By, and target-bound vs unbound AI-Reviewed-By entries.",
      "--planned-by",
      "gpt-6-pro via ChatGPT Web",
      "--planned-by",
      "gemini-4-neon-xhigh via Antigravity",
      "--implemented-by",
      "gemini-4-neon-xhigh via Antigravity",
      "--reviewed-by",
      "gpt-6.2-astra (xhigh) via Codex CLI",
    ]);
    assert.equal(cRes.status, 0, cRes.stderr);

    const rawCommit = runGit("cat-file", "commit", "HEAD");
    assert.match(rawCommit, /^Evidence-Schema: 3$/m);
    assert.match(rawCommit, /^AI-Planned-By: gemini-4-neon-xhigh via Antigravity$/m);
    assert.match(rawCommit, /^AI-Planned-By: gpt-6-pro via ChatGPT Web$/m);
    assert.match(rawCommit, /^AI-Implemented-By: gemini-4-neon-xhigh via Antigravity$/m);
    assert.match(rawCommit, /^AI-Reviewed-By: gemini-4-neon-xhigh via Antigravity$/m);
    assert.match(rawCommit, /^AI-Reviewed-By: gpt-6\.2-astra \(xhigh\) via Codex CLI$/m);

    const manifest = JSON.parse(runCli(["inspect", "HEAD"]).stdout);
    assert.equal(manifest.schema_version, 3);
    assert.equal(manifest.reviewers, undefined);
    const boundRev = manifest.contributors.review.find((r) => r.model === "gemini-4-neon-xhigh");
    const unboundRev = manifest.contributors.review.find((r) => r.model === "gpt-6.2-astra (xhigh)");
    assert.equal(boundRev.reviewed_tree_oid, tree1);
    assert.equal(boundRev.reviewed_parent_oid, parent1);
    assert.equal(boundRev.review_context, "separate_session");
    // R04: legacy commit --reviewed-by MUST NOT synthesize reviewed_tree_oid!
    assert.equal(unboundRev.reviewed_tree_oid, undefined);
    assert.equal(unboundRev.reviewed_parent_oid, undefined);
    // M1: validateV3Payload rejects forged reviewed_tree_oid or reviewed_parent_oid not matching commit parent/tree
    const baseV3 = {
      after: manifest.after,
      before: manifest.before,
      case_name: manifest.case_name,
      contributors: manifest.contributors,
      overlay: manifest.overlay,
      parent_oid: manifest.parent_oid,
      schema_version: 3,
      scope: manifest.scope,
      tree_oid: manifest.tree_oid,
      type: manifest.type,
      ui: manifest.ui,
      verification_mode: manifest.verification_mode,
    };
    validateV3Payload(baseV3);
    assert.throws(
      () =>
        validateV3Payload({
          ...baseV3,
          contributors: {
            ...baseV3.contributors,
            review: [
              {
                harness: "Antigravity CLI",
                model: "claude-opus-5-5-high",
                reviewed_parent_oid: parent1,
                reviewed_tree_oid: "9".repeat(40),
              },
            ],
          },
        }),
      /reviewed target .* does not match commit/,
    );
    assert.throws(
      () =>
        validateV3Payload({
          ...baseV3,
          contributors: {
            ...baseV3.contributors,
            review: [
              {
                harness: "Antigravity CLI",
                model: "claude-opus-5-5-high",
                reviewed_parent_oid: "8".repeat(40),
                reviewed_tree_oid: tree1,
              },
            ],
          },
        }),
      /reviewed target .* does not match commit/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("R06: publish-pr binds branch review to base/head comparison and invalidates when base branch advances", () => {
  const { dir, runCli, runGit } = makeTempRepo();
  const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), "evcommit-r06-mock-"));
  try {
    fs.writeFileSync(path.join(dir, "base.txt"), "base1\n", "utf8");
    fs.writeFileSync(path.join(dir, "ok.probe.mjs"), 'console.log("ok 1 - pr");\n', "utf8");
    runGit("add", "base.txt", "ok.probe.mjs");
    runGit("commit", "-m", "base commit 1");
    const base1 = runGit("rev-parse", "HEAD");

    runGit("checkout", "-b", "feat/pr-prov");
    fs.writeFileSync(path.join(dir, "feat.mjs"), "export const x = 1;\n", "utf8");
    assert.equal(runCli(["stage", "--files", "feat.mjs"]).status, 0);
    assert.equal(runCli(["init", "--case", "pr provenance"]).status, 0);
    assert.equal(runCli(["record", "--phase", "after", "--", "node", "ok.probe.mjs"]).status, 0);
    assert.equal(
      runCli([
        "commit",
        "--type",
        "feat",
        "--title",
        "add feat module",
        "--why",
        "Verify branch-level multi-role provenance and base-advance invalidation.",
        "--implemented-by",
        "gemini-4-neon-xhigh via Antigravity",
      ]).status,
      0,
    );
    const headOid = runGit("rev-parse", "HEAD");

    const stateFile = path.join(mockDir, "pr.json");
    const mockGh = path.join(mockDir, "mock_gh.mjs");
    fs.writeFileSync(
      mockGh,
      [
        'import fs from "node:fs";',
        `const stateFile = ${JSON.stringify(stateFile)};`,
        `const headOid = ${JSON.stringify(headOid)};`,
        "const baseOidFile = stateFile + '.base';",
        "const args = process.argv.slice(2);",
        'if (args[0] === "--version") { console.log("gh version 2.106.0"); process.exit(0); }',
        'if (args[0] === "pr" && args[1] === "list") {',
        "  const pr = fs.existsSync(stateFile) ? [JSON.parse(fs.readFileSync(stateFile, 'utf8'))] : [];",
        "  console.log(JSON.stringify(pr)); process.exit(0);",
        "}",
        'if (args[0] === "pr" && args[1] === "view") {',
        "  console.log(fs.readFileSync(stateFile, 'utf8')); process.exit(0);",
        "}",
        'if (args[0] === "pr" && (args[1] === "create" || args[1] === "edit")) {',
        '  const bf = args[args.indexOf("--body-file") + 1];',
        "  const body = fs.readFileSync(bf, 'utf8');",
        "  const baseOid = fs.readFileSync(baseOidFile, 'utf8').trim();",
        "  const pr = { number: 12, url: 'https://github.com/octo/repo/pull/12', body, headRefOid: headOid, baseRefOid: baseOid, baseRefName: 'main', headRefName: 'feat/pr-prov', state: 'OPEN', isCrossRepository: false, headRepositoryOwner: { login: 'octo' }, headRepository: { name: 'repo' } };",
        "  fs.writeFileSync(stateFile, JSON.stringify(pr));",
        "  console.log(pr.url); process.exit(0);",
        "}",
        "process.exit(1);",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(`${stateFile}.base`, base1, "utf8");

    // Reject conflicting --clear-contributors + --planned-by
    const conflictClear = runCli([
      "publish-pr",
      "--base",
      "main",
      "--repo",
      "octo/repo",
      "--skip-push-check",
      "--clear-contributors",
      "--planned-by",
      "gpt-6-pro via ChatGPT Web",
      "--gh-bin",
      mockGh,
    ]);
    assert.notEqual(conflictClear.status, 0);

    // Reject stale --reviewed-base
    const badBaseTarget = runCli([
      "publish-pr",
      "--base",
      "main",
      "--repo",
      "octo/repo",
      "--skip-push-check",
      "--reviewed-by",
      "claude-opus-5-5-high via Antigravity CLI",
      "--reviewed-base",
      "a".repeat(40),
      "--reviewed-head",
      headOid,
      "--gh-bin",
      mockGh,
    ]);
    assert.notEqual(badBaseTarget.status, 0);
    assert.match(badBaseTarget.stderr, /STALE_PR_REVIEW_TARGET/);

    // M3: First publish with an UNBOUND branch reviewer (no --reviewed-base/--reviewed-head)
    const pubUnbound = runCli([
      "publish-pr",
      "--base",
      "main",
      "--repo",
      "octo/repo",
      "--skip-push-check",
      "--reviewed-by",
      "gpt-6.2-astra (xhigh) via Codex CLI",
      "--gh-bin",
      mockGh,
    ]);
    assert.equal(pubUnbound.status, 0, pubUnbound.stderr);
    const prUnbound = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.match(prUnbound.body, /`gpt-6\.2-astra \(xhigh\)` via `Codex CLI` _\(self-attested\)_/);
    assert.doesNotMatch(prUnbound.body, /base\/head comparison/);

    // Publish with exact base1..headOid review target + Branch AI-Planned-By ->
    // MUST NOT retroactively stamp base/head comparison onto the earlier unbound reviewer (M3)!
    const pub1 = runCli([
      "publish-pr",
      "--base",
      "main",
      "--repo",
      "octo/repo",
      "--skip-push-check",
      "--planned-by",
      "gpt-6-pro via ChatGPT Web",
      "--planned-by",
      "gemini-4-neon-xhigh via Antigravity",
      "--reviewed-by",
      "claude-opus-5-5-high via Antigravity CLI",
      "--reviewed-base",
      base1,
      "--reviewed-head",
      headOid,
      "--gh-bin",
      mockGh,
    ]);
    assert.equal(pub1.status, 0, pub1.stderr);
    const pr1 = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.match(pr1.body, /Branch AI-Planned-By:.*`gpt-6-pro` via `ChatGPT Web`/);
    assert.match(
      pr1.body,
      /`claude-opus-5-5-high` via `Antigravity CLI` _\(self-attested; base\/head comparison/,
    );
    assert.match(pr1.body, /`gpt-6\.2-astra \(xhigh\)` via `Codex CLI` _\(self-attested\)_/);

    // R06: Advance main branch to base2 while feat/pr-prov HEAD stays unchanged!
    runGit("checkout", "main");
    fs.writeFileSync(path.join(dir, "base.txt"), "base2\n", "utf8");
    runGit("add", "base.txt");
    runGit("commit", "-m", "advance main to base2");
    const base2 = runGit("rev-parse", "HEAD");
    runGit("checkout", "feat/pr-prov");
    fs.writeFileSync(`${stateFile}.base`, base2, "utf8");

    // Re-publishing WITHOUT fresh review must invalidate stale base1 comparison attribution!
    const pub2 = runCli([
      "publish-pr",
      "--base",
      "main",
      "--repo",
      "octo/repo",
      "--skip-push-check",
      "--gh-bin",
      mockGh,
    ]);
    assert.equal(pub2.status, 0, pub2.stderr);
    const pr2 = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.doesNotMatch(
      pr2.body,
      /Branch AI-Reviewed-By:/,
      "Advancing base branch must invalidate stale branch comparison review",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(mockDir, { recursive: true, force: true });
  }
});
