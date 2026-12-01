import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  computeEvidenceId,
  decodeCodeQuotePath,
  encodeCodeQuotePath,
  parseCodeQuoteTrailer,
  parseJsonRejectDuplicateKeys,
  splitSourceLinesExact,
  validateQuoteNote,
  validateV3Payload,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evcommit-v3q-"));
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
  runGit("config", "user.name", "V3 Author");
  runGit("config", "user.email", "v3@example.com");
  runGit("config", "core.autocrlf", "false");
  return { dir, runCli, runGit };
}

test("V03 & Q03 & Q04: duplicate JSON keys, percent-encoding, CRLF/BOM line offsets, and note validation hold", () => {
  // V03: duplicate JSON object keys rejected at any depth
  assert.throws(
    () => parseJsonRejectDuplicateKeys('{"schema_version":1,"schema_version":3}'),
    /duplicate JSON object key/,
  );
  assert.throws(
    () => parseJsonRejectDuplicateKeys('{"nested":{"a":1,"a":2}}'),
    /duplicate JSON object key/,
  );
  assert.deepEqual(parseJsonRejectDuplicateKeys('{"a":1,"b":[2,{"c":true}]}'), {
    a: 1,
    b: [2, { c: true }],
  });

  // Q03: canonical uppercase UTF-8 percent-encoding round-trip for #, %, spaces, colons
  const tricky = "src/my #1 file%20:v2.mjs";
  const encoded = encodeCodeQuotePath(tricky);
  assert.equal(encoded, "src/my%20%231%20file%2520%3Av2.mjs");
  assert.equal(decodeCodeQuotePath(encoded), tricky);
  assert.throws(() => decodeCodeQuotePath("src/my%20%231%20file%2520%3av2.mjs"), /uppercase hex/);
  assert.throws(() => decodeCodeQuotePath("src/%41.mjs"), /non-canonical escape/);
  assert.deepEqual(parseCodeQuoteTrailer(`T:${encoded}#L2-L5`), {
    end_line: 5,
    path: tricky,
    ref: "T",
    start_line: 2,
  });

  // Q04: exact LF line indexing preserving CRLF, BOM, and final unterminated lines (no phantom EOF line)
  assert.deepEqual(splitSourceLinesExact(Buffer.alloc(0)), []);
  assert.deepEqual(splitSourceLinesExact(Buffer.from("abc", "utf8")), [
    { end_byte: 3, line: 1, start_byte: 0 },
  ]);
  assert.deepEqual(splitSourceLinesExact(Buffer.from("abc\n", "utf8")), [
    { end_byte: 4, line: 1, start_byte: 0 },
  ]);
  assert.deepEqual(splitSourceLinesExact(Buffer.from("abc\n\n", "utf8")), [
    { end_byte: 4, line: 1, start_byte: 0 },
    { end_byte: 5, line: 2, start_byte: 4 },
  ]);
  const bomCrlf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("abc\r\ndef", "utf8")]);
  assert.deepEqual(splitSourceLinesExact(bomCrlf), [
    { end_byte: 8, line: 1, start_byte: 0 }, // 3-byte BOM + "abc\r\n"
    { end_byte: 11, line: 2, start_byte: 8 }, // "def"
  ]);

  // Note contract: reject empty, leading/trailing spaces, unpaired surrogates, control chars
  assert.equal(validateQuoteNote("Caller assumes non-null"), "Caller assumes non-null");
  assert.throws(() => validateQuoteNote(""), /cannot be empty/);
  assert.throws(() => validateQuoteNote(" leading"), /leading or trailing/);
  assert.throws(() => validateQuoteNote("trailing "), /leading or trailing/);
  assert.throws(() => validateQuoteNote("bad\uD800surrogate"), /unpaired UTF-16/);
});

test("Q01, Q02, Q03, Q04, Q05, Q06, V04, V05, S02: tree-bound quote-code extracts frozen Git blobs strictly", () => {
  const { dir, runCli, runGit } = makeTempRepo();
  try {
    // Seed commit P with CRLF + BOM + tricky filename + binary file
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    const trickyRel = "src/my #1 parser%v1.mjs";
    const parentContent = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("export function parse(x) {\r\n  return x > 0 ? x : null;\r\n}\r\n", "utf8"),
    ]);
    fs.writeFileSync(path.join(dir, trickyRel), parentContent);
    fs.writeFileSync(path.join(dir, "src", "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    fs.writeFileSync(path.join(dir, "src", "badutf8.txt"), Buffer.from([0xff, 0xfe, 0x41]));
    fs.writeFileSync(path.join(dir, "probe.mjs"), 'console.log("ok 1 - baseline");\n', "utf8");
    runGit("add", trickyRel, "src/bin.dat", "src/badutf8.txt", "probe.mjs");
    runGit("commit", "-m", "seed parent P");
    const parentOid = runGit("rev-parse", "HEAD");
    const parentBlobOid = runGit("rev-parse", `HEAD:${trickyRel}`);

    // Q02: install a git replace ref pointing parentBlobOid to a fake blob — quote-code MUST bypass it!
    const fakeBlobOid = spawnSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: dir,
      encoding: "utf8",
      input: "export function parse(x) {\n  return 999999;\n}\n",
      windowsHide: true,
    }).stdout.trim();
    runGit("replace", parentBlobOid, fakeBlobOid);

    // Modify trickyRel in staged tree T, THEN overwrite working tree with different unstaged text (Q01)
    fs.writeFileSync(
      path.join(dir, trickyRel),
      "export function parse(x) {\n  return x >= 0 ? x : null;\n}\n",
      "utf8",
    );
    assert.equal(runCli(["stage", "--files", trickyRel]).status, 0);
    const stagedTree = runGit("write-tree");

    // Mutate working tree ONLY (not staged!)
    fs.writeFileSync(
      path.join(dir, trickyRel),
      "export function parse(x) {\n  return 'UNSTAGED_MUTATION';\n}\n",
      "utf8",
    );

    assert.equal(runCli(["init", "--case", "quote frozen blob"]).status, 0);
    assert.equal(runCli(["record", "--phase", "after", "--", "node", "probe.mjs"]).status, 0);

    // Q05: binary & invalid UTF-8 rejected
    const binRes = runCli(["quote-code", "--ref", "T", "--path", "src/bin.dat", "--lines", "1-1"]);
    assert.notEqual(binRes.status, 0);
    assert.match(binRes.stderr, /Binary file/);
    const utf8Res = runCli(["quote-code", "--ref", "T", "--path", "src/badutf8.txt", "--lines", "1-1"]);
    assert.notEqual(utf8Res.status, 0);
    assert.match(utf8Res.stderr, /Non-UTF-8/);

    // Quote P (with BOM + CRLF + replace ref bypassed!) and T (bypassing unstaged edit!)
    const qP = runCli([
      "quote-code",
      "--ref",
      "P",
      "--path",
      trickyRel,
      "--lines",
      "1-2",
      "--note",
      "Old strict > 0 check",
    ]);
    assert.equal(qP.status, 0, qP.stderr);
    assert.match(qP.stdout, new RegExp(`blob=${parentBlobOid.slice(0, 12)}`));

    // Q06: duplicate quote rejected without mutating state
    const dupRes = runCli([
      "quote-code",
      "--ref",
      "P",
      "--path",
      trickyRel,
      "--lines",
      "1-2",
      "--note",
      "Different note still duplicate",
    ]);
    assert.notEqual(dupRes.status, 0);
    assert.match(dupRes.stderr, /Duplicate code quotation/);

    // Q06: --clear combined with --ref rejected
    const badClear = runCli(["quote-code", "--clear", "--ref", "T"]);
    assert.notEqual(badClear.status, 0);

    const qT = runCli(["quote-code", "--ref", "T", "--path", trickyRel, "--lines", "2-2"]);
    assert.equal(qT.status, 0, qT.stderr);

    // Verify order A (P then T) Evidence-ID
    const vA = runCli([
      "verify",
      "--type",
      "feat",
      "--scope",
      "parser",
      "--title",
      "allow zero in parse",
      "--why",
      "Demonstrate frozen Git blob code quotation bypassing working-tree edits and replace refs.",
    ]);
    assert.equal(vA.status, 0, vA.stderr);
    const idPT = /evidence_id=(sha256:[0-9a-f]{64})/.exec(vA.stdout)?.[1];
    assert.ok(idPT);

    // V04: clearing quotes downgrades back to schema_version 1 (no Evidence-Schema: 3)
    assert.equal(runCli(["quote-code", "--clear"]).status, 0);
    const vCleared = runCli([
      "verify",
      "--type",
      "feat",
      "--scope",
      "parser",
      "--title",
      "allow zero in parse",
      "--why",
      "Demonstrate frozen Git blob code quotation bypassing working-tree edits and replace refs.",
    ]);
    assert.equal(vCleared.status, 0, vCleared.stderr);
    assert.doesNotMatch(vCleared.stdout, /^Evidence-Schema:/m);

    // V05: re-add in reversed order (T then P) -> different Evidence-ID!
    assert.equal(runCli(["quote-code", "--ref", "T", "--path", trickyRel, "--lines", "2-2"]).status, 0);
    assert.equal(
      runCli([
        "quote-code",
        "--ref",
        "P",
        "--path",
        trickyRel,
        "--lines",
        "1-2",
        "--note",
        "Old strict > 0 check",
      ]).status,
      0,
    );
    const cRes = runCli([
      "commit",
      "--type",
      "feat",
      "--scope",
      "parser",
      "--title",
      "allow zero in parse",
      "--why",
      "Demonstrate frozen Git blob code quotation bypassing working-tree edits and replace refs.",
    ]);
    assert.equal(cRes.status, 0, cRes.stderr);
    const idTP = /evidence_id=(sha256:[0-9a-f]{64})/.exec(cRes.stdout)?.[1];
    assert.ok(idTP && idTP !== idPT, "Reordered source_quotes must change Evidence-ID");

    const rawCommit = runGit("cat-file", "commit", "HEAD");
    assert.match(rawCommit, /^Evidence-Schema: 3$/m);
    assert.match(rawCommit, /^Code-Quote: T:src\/my%20%231%20parser%25v1\.mjs#L2-L2$/m);
    assert.match(rawCommit, /^Code-Quote: P:src\/my%20%231%20parser%25v1\.mjs#L1-L2$/m);

    const manifest = JSON.parse(runCli(["inspect", "HEAD"]).stdout);
    assert.equal(manifest.schema_version, 3);
    assert.equal(manifest.tree_oid, stagedTree);
    assert.equal(manifest.source_quotes.length, 2);
    assert.equal(manifest.source_quotes[0].ref, "T");
    assert.equal(manifest.source_quotes[1].ref, "P");
    // Q02 + Q04 check: P quote matches original BOM+CRLF blob OID and byte offsets (NOT fakeBlobOid!)
    assert.equal(manifest.source_quotes[1].blob_oid, parentBlobOid);
    assert.equal(manifest.source_quotes[1].start_byte, 0);
    assert.equal(
      manifest.source_quotes[1].end_byte,
      3 + Buffer.byteLength("export function parse(x) {\r\n  return x > 0 ? x : null;\r\n", "utf8"),
    );

    // S02: inspect on seed commit with no local bundle reports INCOMPLETE_VERIFIABILITY
    const missingBundle = runCli(["inspect", parentOid]);
    assert.notEqual(missingBundle.status, 0);
    assert.match(missingBundle.stderr, /INCOMPLETE_VERIFIABILITY/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("S01: concurrent quote-code invocations serialize via active-run lock without losing updates", async () => {
  const { dir, runCli } = makeTempRepo();
  try {
    fs.writeFileSync(
      path.join(dir, "multi.mjs"),
      ["const l1 = 1;", "const l2 = 2;", "const l3 = 3;", "const l4 = 4;"].join("\n") + "\n",
      "utf8",
    );
    assert.equal(runCli(["stage", "--files", "multi.mjs"]).status, 0);
    assert.equal(runCli(["init", "--case", "concurrent quote-code lock"]).status, 0);

    const spawnAsync = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [SCRIPT_PATH, ...args], {
          cwd: dir,
          windowsHide: true,
        });
        let stderr = "";
        child.stderr.on("data", (d) => (stderr += d.toString()));
        child.on("close", (code) => resolve({ code, stderr }));
      });

    const results = await Promise.all([
      spawnAsync(["quote-code", "--ref", "T", "--path", "multi.mjs", "--lines", "1-1"]),
      spawnAsync(["quote-code", "--ref", "T", "--path", "multi.mjs", "--lines", "2-2"]),
      spawnAsync(["quote-code", "--ref", "T", "--path", "multi.mjs", "--lines", "3-3"]),
      spawnAsync(["quote-code", "--ref", "T", "--path", "multi.mjs", "--lines", "4-4"]),
    ]);
    for (const r of results) {
      assert.equal(r.code, 0, `Concurrent quote-code failed: ${r.stderr}`);
    }

    const runId = fs
      .readFileSync(path.join(dir, ".git", "proof-commit", "current-run.txt"), "utf8")
      .trim();
    const state = JSON.parse(
      fs.readFileSync(path.join(dir, ".git", "proof-commit", "runs", runId, "state.json"), "utf8"),
    );
    assert.equal(state.source_quotes.length, 4, "All 4 concurrent quote-code mutations must persist");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Q07: quoted source containing Markdown fences and fake slot markers renders inertly in publish-pr", () => {
  const { dir, runCli, runGit } = makeTempRepo();
  const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), "evcommit-q07-mock-"));
  try {
    fs.writeFileSync(path.join(dir, "seed.txt"), "seed\n", "utf8");
    runGit("add", "seed.txt");
    runGit("commit", "-m", "seed main");

    runGit("checkout", "-b", "feat/q07-fence");
    fs.writeFileSync(
      path.join(dir, "evil_sample.md"),
      [
        "```markdown",
        "![evc-12345678-before-abcdef123456](./evc-12345678-before-abcdef123456.png)",
        "<!-- evc:media:0000000000000000000000000000000000000000:after:begin -->",
        "Evidence-ID: sha256:0000000000000000000000000000000000000000000000000000000000000000",
        "```",
      ].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "ok.probe.mjs"), 'console.log("ok 1 - inert quote");\n', "utf8");
    assert.equal(runCli(["stage", "--files", "evil_sample.md", "ok.probe.mjs"]).status, 0);
    assert.equal(runCli(["init", "--case", "inert code quotation"]).status, 0);
    assert.equal(runCli(["record", "--phase", "after", "--", "node", "ok.probe.mjs"]).status, 0);
    assert.equal(
      runCli(["quote-code", "--ref", "T", "--path", "evil_sample.md", "--lines", "1-5"]).status,
      0,
    );
    const cRes = runCli([
      "commit",
      "--type",
      "test",
      "--scope",
      "security",
      "--title",
      "quote markdown containing fences and fake slot markers",
      "--why",
      "Verify publish-pr wraps quoted source containing triple backticks and fake evc slots in safe dynamic fences.",
    ]);
    assert.equal(cRes.status, 0, cRes.stderr);
    const headOid = runGit("rev-parse", "HEAD");
    const baseOid = runGit("rev-parse", "main");

    // Minimal mock gh CLI storing PR body
    const stateFile = path.join(mockDir, "pr.json");
    const mockGh = path.join(mockDir, "mock_gh.mjs");
    fs.writeFileSync(
      mockGh,
      [
        'import fs from "node:fs";',
        `const stateFile = ${JSON.stringify(stateFile)};`,
        `const headOid = ${JSON.stringify(headOid)};`,
        `const baseOid = ${JSON.stringify(baseOid)};`,
        "const args = process.argv.slice(2);",
        'if (args[0] === "--version") { console.log("gh version 2.106.0"); process.exit(0); }',
        'if (args[0] === "pr" && args[1] === "list") {',
        "  const pr = fs.existsSync(stateFile) ? [JSON.parse(fs.readFileSync(stateFile, 'utf8'))] : [];",
        "  console.log(JSON.stringify(pr)); process.exit(0);",
        "}",
        'if (args[0] === "pr" && args[1] === "view") {',
        "  console.log(fs.readFileSync(stateFile, 'utf8')); process.exit(0);",
        "}",
        'if (args[0] === "pr" && args[1] === "create") {',
        '  const bf = args[args.indexOf("--body-file") + 1];',
        "  const body = fs.readFileSync(bf, 'utf8');",
        "  const pr = { number: 7, url: 'https://github.com/octo/repo/pull/7', body, headRefOid: headOid, baseRefOid: baseOid, baseRefName: 'main', headRefName: 'feat/q07-fence', state: 'OPEN', isCrossRepository: false, headRepositoryOwner: { login: 'octo' }, headRepository: { name: 'repo' } };",
        "  fs.writeFileSync(stateFile, JSON.stringify(pr));",
        "  console.log(pr.url); process.exit(0);",
        "}",
        "process.exit(1);",
      ].join("\n"),
      "utf8",
    );

    const pub = runCli([
      "publish-pr",
      "--base",
      "main",
      "--repo",
      "octo/repo",
      "--skip-push-check",
      "--gh-bin",
      mockGh,
    ]);
    assert.equal(pub.status, 0, pub.stderr);
    assert.match(pub.stdout, /PUBLISH_PR_VERIFIED/);

    const savedPr = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.match(savedPr.body, /````markdown/);
    assert.match(
      savedPr.body,
      new RegExp(`https://github\\.com/octo/repo/blob/${headOid}/evil_sample\\.md#L1-L5`),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(mockDir, { recursive: true, force: true });
  }
});

test("V02 & V04: validateV3Payload rejects gratuitous v3 records, unknown fields, and -0", () => {
  const baseV3 = {
    after: {
      argv_display: "node probe.mjs",
      exit_code: 0,
      mode: "snapshot",
      quotes: [{ end_byte: 5, line: 1, start_byte: 0, stream: "stdout", text: "ok 1" }],
      stderr_sha256: "b".repeat(64),
      stdout_sha256: "a".repeat(64),
    },
    before: null,
    case_name: "v3 strict checks",
    overlay: [],
    parent_oid: null,
    schema_version: 3,
    scope: null,
    tree_oid: "0123456789abcdef0123456789abcdef01234567",
    type: "feat",
    ui: null,
    verification_mode: "snapshot",
  };

  // Gratuitous v3 without any v3-only feature rejected
  assert.throws(() => validateV3Payload(baseV3), /requires at least one v3-only feature/);

  // Unknown property rejected
  assert.throws(
    () => validateV3Payload({ ...baseV3, extra_field: 1 }),
    /unknown property "extra_field"/,
  );

  // Negative zero rejected
  assert.throws(
    () =>
      computeEvidenceId({
        ...baseV3,
        after: { ...baseV3.after, exit_code: -0 },
        contributors: { planning: [{ harness: "ChatGPT Web", model: "gpt-6-pro" }] },
      }),
    /safe integer|non-finite/,
  );

  // Overlay records with disk_sha256 (produced by applyOverlayFromTree) validate cleanly in v3
  validateV3Payload({
    ...baseV3,
    contributors: { planning: [{ harness: "ChatGPT Web", model: "gpt-6-pro" }] },
    overlay: [
      {
        blob_oid: "1111111111111111111111111111111111111111",
        disk_sha256: "c".repeat(64),
        path: "tests/probe.test.mjs",
      },
    ],
  });
});
