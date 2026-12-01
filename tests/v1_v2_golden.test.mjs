import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  canonicalJson,
  computeEvidenceId,
  makeSolidPng,
  normalizeReviewers,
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

const GOLDEN_VECTORS = [
  {
    name: "v1Minimal",
    expectedId: "sha256:068843fdfc8e70848e65562a48bf162a9eed030482cebfca96ce546e7c84ca10",
    expectedJson:
      '{"after":{"argv_display":"node probe.mjs","exit_code":0,"mode":"snapshot","quotes":[{"end_byte":7,"line":1,"start_byte":0,"stream":"stdout","text":"PASS ok"}],"stderr_sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","stdout_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"before":null,"case_name":"golden vector check","overlay":[],"parent_oid":null,"schema_version":1,"scope":"core","tree_oid":"0123456789abcdef0123456789abcdef01234567","type":"feat","ui":null,"verification_mode":"snapshot"}',
    payload: {
      type: "feat",
      scope: "core",
      schema_version: 1,
      parent_oid: null,
      tree_oid: "0123456789abcdef0123456789abcdef01234567",
      verification_mode: "snapshot",
      case_name: "golden vector check",
      overlay: [],
      before: null,
      after: {
        argv_display: "node probe.mjs",
        exit_code: 0,
        mode: "snapshot",
        stdout_sha256: "a".repeat(64),
        stderr_sha256: "b".repeat(64),
        quotes: [{ stream: "stdout", line: 1, start_byte: 0, end_byte: 7, text: "PASS ok" }],
      },
      ui: null,
    },
  },
  {
    name: "v1FullUi",
    expectedId: "sha256:7236d2bd60f011a772ce152cfa8083923adf2105ad13888b02fcbffeab399bfe",
    expectedJson:
      '{"after":{"argv_display":"node tests/card.test.mjs","exit_code":0,"mode":"snapshot","quotes":[{"end_byte":24,"line":2,"start_byte":10,"stream":"stdout","text":"ok 1 - fits 390px"}],"stderr_sha256":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee","stdout_sha256":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"},"before":{"argv_display":"node tests/card.test.mjs","exit_code":1,"mode":"snapshot","quotes":[{"end_byte":28,"line":2,"start_byte":10,"stream":"stderr","text":"not ok 1 - overflow"}],"stderr_sha256":"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff","stdout_sha256":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"},"case_name":"card fits mobile viewport","overlay":[{"blob_oid":"1111111111111111111111111111111111111111","path":"tests/card.test.mjs"}],"parent_oid":"fedcba9876543210fedcba9876543210fedcba98","schema_version":1,"scope":"ui","tree_oid":"2222222222222222222222222222222222222222","type":"fix","ui":{"after_sha256":"2222222222222222222222222222222222222222222222222222222222222222","before_sha256":"1111111111111111111111111111111111111111111111111111111111111111","new_surface_reason":null,"route":"/card","theme":"default","viewport":"390x844"},"verification_mode":"snapshot"}',
    payload: {
      after: {
        argv_display: "node tests/card.test.mjs",
        exit_code: 0,
        mode: "snapshot",
        quotes: [{ end_byte: 24, line: 2, start_byte: 10, stream: "stdout", text: "ok 1 - fits 390px" }],
        stderr_sha256: "e".repeat(64),
        stdout_sha256: "c".repeat(64),
      },
      before: {
        argv_display: "node tests/card.test.mjs",
        exit_code: 1,
        mode: "snapshot",
        quotes: [{ end_byte: 28, line: 2, start_byte: 10, stream: "stderr", text: "not ok 1 - overflow" }],
        stderr_sha256: "f".repeat(64),
        stdout_sha256: "d".repeat(64),
      },
      case_name: "card fits mobile viewport",
      overlay: [{ blob_oid: "1111111111111111111111111111111111111111", path: "tests/card.test.mjs" }],
      parent_oid: "fedcba9876543210fedcba9876543210fedcba98",
      schema_version: 1,
      scope: "ui",
      tree_oid: "2222222222222222222222222222222222222222",
      type: "fix",
      ui: {
        after_sha256: "2".repeat(64),
        before_sha256: "1".repeat(64),
        new_surface_reason: null,
        route: "/card",
        theme: "default",
        viewport: "390x844",
      },
      verification_mode: "snapshot",
    },
  },
  {
    name: "v2Full",
    expectedId: "sha256:45d65d64bcaac60674003243f41657a8da6a95594ee5599920c16fd9263d2e14",
    expectedJson:
      '{"after":{"argv_display":"node tests/card.test.mjs","exit_code":0,"mode":"snapshot","quotes":[{"end_byte":24,"line":2,"start_byte":10,"stream":"stdout","text":"ok 1 - fits 390px"}],"stderr_sha256":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee","stdout_sha256":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"},"before":{"argv_display":"node tests/card.test.mjs","exit_code":1,"mode":"snapshot","quotes":[{"end_byte":28,"line":2,"start_byte":10,"stream":"stderr","text":"not ok 1 - overflow"}],"stderr_sha256":"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff","stdout_sha256":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"},"case_name":"card fits mobile viewport","overlay":[{"blob_oid":"1111111111111111111111111111111111111111","path":"tests/card.test.mjs"}],"parent_oid":"fedcba9876543210fedcba9876543210fedcba98","reviewers":[{"harness":"Antigravity CLI","model":"claude-opus-5-5-high"},{"harness":"Codex CLI","model":"gpt-6.2-astra (xhigh)"}],"schema_version":2,"scope":"ui","tree_oid":"2222222222222222222222222222222222222222","type":"fix","ui":{"after_sha256":"2222222222222222222222222222222222222222222222222222222222222222","before_sha256":"1111111111111111111111111111111111111111111111111111111111111111","new_surface_reason":null,"notes":"No horizontal overflow at 390px width","route":"/card","theme":"default","viewport":"390x844"},"verification_mode":"snapshot"}',
    payload: {
      after: {
        argv_display: "node tests/card.test.mjs",
        exit_code: 0,
        mode: "snapshot",
        quotes: [{ end_byte: 24, line: 2, start_byte: 10, stream: "stdout", text: "ok 1 - fits 390px" }],
        stderr_sha256: "e".repeat(64),
        stdout_sha256: "c".repeat(64),
      },
      before: {
        argv_display: "node tests/card.test.mjs",
        exit_code: 1,
        mode: "snapshot",
        quotes: [{ end_byte: 28, line: 2, start_byte: 10, stream: "stderr", text: "not ok 1 - overflow" }],
        stderr_sha256: "f".repeat(64),
        stdout_sha256: "d".repeat(64),
      },
      case_name: "card fits mobile viewport",
      overlay: [{ blob_oid: "1111111111111111111111111111111111111111", path: "tests/card.test.mjs" }],
      parent_oid: "fedcba9876543210fedcba9876543210fedcba98",
      reviewers: normalizeReviewers([
        "gpt-6.2-astra (xhigh) via Codex CLI",
        "claude-opus-5-5-high via Antigravity CLI",
      ]),
      schema_version: 2,
      scope: "ui",
      tree_oid: "2222222222222222222222222222222222222222",
      type: "fix",
      ui: {
        after_sha256: "2".repeat(64),
        before_sha256: "1".repeat(64),
        new_surface_reason: null,
        notes: "No horizontal overflow at 390px width",
        route: "/card",
        theme: "default",
        viewport: "390x844",
      },
      verification_mode: "snapshot",
    },
  },
  {
    name: "v2NoUiImpact",
    expectedId: "sha256:e2955823db5ffea764eb811b16d582dee993925f3b98bacee7d6b8fab15805b7",
    expectedJson:
      '{"after":{"argv_display":"node probe.mjs","exit_code":0,"mode":"snapshot","quotes":[{"end_byte":7,"line":1,"start_byte":0,"stream":"stdout","text":"PASS ok"}],"stderr_sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","stdout_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"before":null,"case_name":"golden vector check","no_ui_impact_reason":"Refactored internal CSS token comment only","overlay":[],"parent_oid":null,"schema_version":2,"scope":"core","tree_oid":"0123456789abcdef0123456789abcdef01234567","type":"feat","ui":null,"verification_mode":"snapshot"}',
    payload: {
      after: {
        argv_display: "node probe.mjs",
        exit_code: 0,
        mode: "snapshot",
        quotes: [{ end_byte: 7, line: 1, start_byte: 0, stream: "stdout", text: "PASS ok" }],
        stderr_sha256: "b".repeat(64),
        stdout_sha256: "a".repeat(64),
      },
      before: null,
      case_name: "golden vector check",
      no_ui_impact_reason: "Refactored internal CSS token comment only",
      overlay: [],
      parent_oid: null,
      schema_version: 2,
      scope: "core",
      tree_oid: "0123456789abcdef0123456789abcdef01234567",
      type: "feat",
      ui: null,
      verification_mode: "snapshot",
    },
  },
];

test("V01: frozen historical v1 and v2 canonical JSON bytes and Evidence-ID digests remain byte-identical", () => {
  for (const vec of GOLDEN_VECTORS) {
    assert.equal(canonicalJson(vec.payload), vec.expectedJson, `${vec.name} canonical JSON drifted`);
    assert.equal(computeEvidenceId(vec.payload), vec.expectedId, `${vec.name} Evidence-ID drifted`);
  }
});

test("V01b: end-to-end v1 and v2 commits omit Evidence-Schema trailer and remain backwards-compatible", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evcommit-golden-"));
  const runGit = (...args) => {
    const res = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  const runCli = (args) =>
    spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
    });

  try {
    runGit("init", "-b", "main");
    runGit("config", "user.name", "Golden Author");
    runGit("config", "user.email", "golden@example.com");

    // 1. Create a v1 commit (no reviewers, no ui.notes, no no-ui-impact)
    fs.writeFileSync(path.join(dir, "calc.mjs"), "export const add = (a, b) => a + b;\n", "utf8");
    fs.writeFileSync(
      path.join(dir, "calc.test.mjs"),
      'import { add } from "./calc.mjs";\nconsole.log("add-ok=" + (add(1, 2) === 3));\n',
      "utf8",
    );
    assert.equal(runCli(["stage", "--files", "calc.mjs", "calc.test.mjs"]).status, 0);
    assert.equal(runCli(["init", "--case", "v1 pure add"]).status, 0);
    assert.equal(runCli(["record", "--phase", "after", "--", "node", "calc.test.mjs"]).status, 0);
    const v1Commit = runCli([
      "commit",
      "--type",
      "feat",
      "--scope",
      "math",
      "--title",
      "add pure addition helper",
      "--why",
      "Establish frozen v1 commit compatibility fixture without v2 or v3 fields.",
    ]);
    assert.equal(v1Commit.status, 0, v1Commit.stderr);
    const v1Manifest = JSON.parse(runCli(["inspect", "HEAD"]).stdout);
    assert.equal(v1Manifest.schema_version, 1);
    assert.equal(v1Manifest.reviewers, undefined);
    const v1Raw = runGit("cat-file", "commit", "HEAD");
    assert.doesNotMatch(v1Raw, /^Evidence-Schema:/m);

    // 2. Create a v2 commit (reviewers + ui.notes, no v3 fields)
    fs.writeFileSync(path.join(dir, "panel.html"), "<div>v2</div>\n", "utf8");
    const afterPng = path.join(dir, "after.png");
    fs.writeFileSync(afterPng, makeSolidPng(2, 2, [46, 160, 67, 255]));
    assert.equal(runCli(["stage", "--files", "panel.html"]).status, 0);
    assert.equal(runCli(["init", "--case", "v2 panel surface"]).status, 0);
    assert.equal(runCli(["record", "--phase", "after", "--", "node", "calc.test.mjs"]).status, 0);
    assert.equal(
      runCli([
        "attach-ui",
        "--after",
        afterPng,
        "--route",
        "/panel",
        "--viewport",
        "1280x720",
        "--new-surface-reason",
        "First render of panel fixture",
        "--notes",
        "Panel renders cleanly at 1280x720",
      ]).status,
      0,
    );
    fs.unlinkSync(afterPng);
    const v2Commit = runCli([
      "commit",
      "--type",
      "ui",
      "--scope",
      "panel",
      "--title",
      "render panel surface fixture",
      "--why",
      "Establish frozen v2 commit compatibility fixture with reviewers and ui.notes.",
      "--reviewed-by",
      "claude-opus-5-5-high via Antigravity CLI",
    ]);
    assert.equal(v2Commit.status, 0, v2Commit.stderr);
    const v2Manifest = JSON.parse(runCli(["inspect", "HEAD"]).stdout);
    assert.equal(v2Manifest.schema_version, 2);
    assert.equal(typeof v2Manifest.ui.after_sha256, "string");
    assert.equal(v2Manifest.ui.notes, "Panel renders cleanly at 1280x720");
    assert.deepEqual(v2Manifest.reviewers, [
      { harness: "Antigravity CLI", model: "claude-opus-5-5-high" },
    ]);
    const v2Raw = runGit("cat-file", "commit", "HEAD");
    assert.doesNotMatch(v2Raw, /^Evidence-Schema:/m);
    assert.match(v2Raw, /^AI-Reviewed-By: claude-opus-5-5-high via Antigravity CLI$/m);
    assert.match(v2Raw, /^UI-Evidence: route=\/panel viewport=1280x720 before=none\(/m);

    // M4: Historical v2 commit whose Why: prose starts a line with "Code-Quote:" or "AI-Planned-By:"
    // (which were NOT reserved in v2!) MUST still re-verify cleanly when scoped strictly to the trailer block.
    const oldOid = runGit("rev-parse", "HEAD");
    const oldMsg = runGit("log", "-1", "--format=%B", "HEAD");
    const legacyWhy =
      "Establish frozen v2 commit compatibility fixture with reviewers and ui.notes.\nCode-Quote: legacy prose line\nAI-Planned-By: legacy prose line";
    const amendedMsg = oldMsg.replace(
      "Establish frozen v2 commit compatibility fixture with reviewers and ui.notes.",
      legacyWhy,
    );
    const msgFile = path.join(dir, ".git", "legacy-v2-msg.txt");
    fs.writeFileSync(msgFile, amendedMsg, "utf8");
    runGit("commit", "--amend", "-F", msgFile);
    fs.unlinkSync(msgFile);
    const newOid = runGit("rev-parse", "HEAD");
    const mapPathOld = path.join(dir, ".git", "proof-commit", "commits", `${oldOid}.json`);
    const mapData = JSON.parse(fs.readFileSync(mapPathOld, "utf8"));
    const bundleManifestPath = path.join(
      dir,
      ".git",
      "proof-commit",
      "bundles",
      mapData.evidence_id.replace(/^sha256:/, ""),
      "manifest.json",
    );
    const bundleManifest = JSON.parse(fs.readFileSync(bundleManifestPath, "utf8"));
    bundleManifest.why = legacyWhy;
    fs.writeFileSync(bundleManifestPath, `${JSON.stringify(bundleManifest, null, 2)}\n`, "utf8");
    fs.writeFileSync(
      path.join(dir, ".git", "proof-commit", "commits", `${newOid}.json`),
      `${JSON.stringify({ ...mapData, commit_oid: newOid }, null, 2)}\n`,
      "utf8",
    );
    const reverifyLegacyV2 = runCli(["inspect", "HEAD"]);
    assert.equal(
      reverifyLegacyV2.status,
      0,
      `Historical v2 commit with v3-like text inside Why: must still verify:\n${reverifyLegacyV2.stderr}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
