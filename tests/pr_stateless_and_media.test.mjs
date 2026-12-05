import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildPrReport,
  GITHUB_MAX_PR_BODY_CHARS,
  isPortraitViewport,
  makeSolidPng,
  parseUiMediaTrailer,
  parseVerifiedCommitBody,
  renderSafePrText,
  sha256Hex,
  validateMp4Structure,
  verifyHostedAssetBytes,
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

function makeBox(type, payload) {
  const buf = Buffer.alloc(8 + payload.length);
  buf.writeUInt32BE(8 + payload.length, 0);
  buf.write(type, 4, 4, "ascii");
  payload.copy(buf, 8);
  return buf;
}

function makeTestMp4(width, height, tag) {
  const ftyp = makeBox(
    "ftyp",
    Buffer.concat([Buffer.from("isom", "ascii"), Buffer.alloc(4), Buffer.from("isomavc1", "ascii")]),
  );
  const hdlr = Buffer.alloc(25);
  hdlr.write("vide", 8, 4, "ascii");
  const vse = Buffer.alloc(78);
  vse.writeUInt16BE(1, 6);
  vse.writeUInt16BE(width, 24);
  vse.writeUInt16BE(height, 26);
  const avcC = makeBox("avcC", Buffer.from([1, 0x42, 0x00, 0x1e, 0xff, 0xe1, 0x00, 0x00]));
  const stsdHdr = Buffer.alloc(8);
  stsdHdr.writeUInt32BE(1, 4);
  const stsd = makeBox("stsd", Buffer.concat([stsdHdr, makeBox("avc1", Buffer.concat([vse, avcC]))]));
  const moov = makeBox(
    "moov",
    makeBox("trak", makeBox("mdia", Buffer.concat([makeBox("hdlr", hdlr), makeBox("minf", makeBox("stbl", stsd))]))),
  );
  return Buffer.concat([ftyp, moov, makeBox("mdat", Buffer.from(tag, "utf8"))]);
}

test("P1: Stateless publish-pr works on fresh clone for code commits, auto-detects PNG/MP4 dimensions, renders portrait MP4 <table> vs landscape stack, and verifies hosted SHA-256 bytes", async () => {
  assert.equal(isPortraitViewport("390x844"), true);
  assert.equal(isPortraitViewport("1280x720"), false);

  const mp4PortraitBefore = makeTestMp4(390, 844, "PORTRAIT_B");
  const mp4PortraitAfter = makeTestMp4(390, 844, "PORTRAIT_A");
  const mp4LandAfter = makeTestMp4(1280, 720, "LAND_A");
  assert.equal(validateMp4Structure(mp4PortraitAfter).width, 390);
  assert.equal(validateMp4Structure(mp4PortraitAfter).height, 844);

  // Reject HTTP 206 partial content, untrusted hop-0 URLs, and arbitrary *.amazonaws.com SSRF redirects
  await assert.rejects(
    () =>
      verifyHostedAssetBytes("https://github.com/user-attachments/assets/abc", sha256Hex(mp4PortraitAfter), {
        fetchFn: async () => ({ headers: new Map(), status: 206 }),
        mediaKind: "video",
      }),
    /206 partial content rejected/,
  );
  await assert.rejects(
    () =>
      verifyHostedAssetBytes("https://evil.execute-api.us-east-1.amazonaws.com/prod", sha256Hex(mp4PortraitAfter), {
        fetchFn: async () => ({ headers: new Map(), status: 200 }),
        mediaKind: "video",
      }),
    /Untrusted hosted asset URL/,
  );
  await assert.rejects(
    () =>
      verifyHostedAssetBytes("https://github.com/user-attachments/assets/abc", sha256Hex(mp4PortraitAfter), {
        fetchFn: async () => ({
          headers: new Map([["location", "https://evil.execute-api.us-east-1.amazonaws.com/ssrf"]]),
          status: 302,
        }),
        mediaKind: "video",
      }),
    /Blocked redirect to untrusted host/,
  );

  // Live GitHub us-east-1 S3 redirect host (`github-production-user-asset-6210df.s3.amazonaws.com`) MUST succeed!
  let hop = 0;
  const liveS3Ok = await verifyHostedAssetBytes(
    "https://github.com/user-attachments/assets/abc",
    sha256Hex(mp4PortraitAfter),
    {
      fetchFn: async () => {
        hop += 1;
        if (hop === 1) {
          return {
            headers: new Map([
              ["location", "https://github-production-user-asset-6210df.s3.amazonaws.com/123/asset.mp4"],
            ]),
            status: 302,
          };
        }
        return {
          arrayBuffer: async () => mp4PortraitAfter,
          headers: new Map([["content-type", "video/mp4"]]),
          status: 200,
        };
      },
      mediaKind: "video",
    },
  );
  assert.equal(liveS3Ok.verifiedBytes, true);

  // H1/H2/M4 regressions: URL-encoded newline route injection, multi-line subject, and ![alt] single-backslash escape
  assert.throws(
    () =>
      parseUiMediaTrailer(
        `route=%2F%0A%0A%3Cimg%3E viewport=390x844 before=none after=image/png@sha256:${"a".repeat(64)}`,
      ),
    /Invalid UI route/,
  );
  assert.throws(
    () =>
      parseVerifiedCommitBody(
        "line1\nline2 | table break\n\nVerified (snapshot, linux):\n  after (exit 0): 'node' '-v'\n    | v22",
      ),
    /multi-line commit subject/,
  );
  assert.equal(renderSafePrText("![fake](https://evil.test)"), "!\\[fake\\]\\(https\\://evil.test)");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-prtest-"));
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-prclone-"));
  const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-mockgh-"));
  const cdnDir = path.join(mockDir, "cdn");
  fs.mkdirSync(cdnDir, { recursive: true });

  const gitIn = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const cliIn = (cwd, args, envExtra = {}) =>
    spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...envExtra },
      windowsHide: true,
    });

  try {
    gitIn(dir, "init", "-b", "main");
    gitIn(dir, "config", "core.autocrlf", "false");
    gitIn(dir, "config", "user.name", "PR Tester");
    gitIn(dir, "config", "user.email", "pr@example.com");

    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "drawer.mjs"), "export const open = false;\n", "utf8");
    gitIn(dir, "add", "src/drawer.mjs");
    gitIn(dir, "commit", "-m", "seed");
    const baseOid = gitIn(dir, "rev-parse", "HEAD");
    gitIn(dir, "checkout", "-b", "feat/drawer");

    // Commit 1: Pure code Red -> Green fix (zero prose, zero media)
    fs.writeFileSync(path.join(dir, "src", "drawer.mjs"), "export const open = true;\n", "utf8");
    fs.writeFileSync(
      path.join(dir, "tests", "drawer.test.mjs"),
      'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { open } from "../src/drawer.mjs";\ntest("drawer opens", () => assert.equal(open, true));\n',
      "utf8",
    );
    gitIn(dir, "add", "src/drawer.mjs", "tests/drawer.test.mjs");
    assert.equal(
      cliIn(dir, [
        "commit",
        "-m",
        "fix(drawer): open drawer on trigger",
        "--overlay",
        "tests/drawer.test.mjs",
        "--",
        "node",
        "--test",
        "tests/drawer.test.mjs",
      ]).status,
      0,
    );
    const c1Oid = gitIn(dir, "rev-parse", "HEAD");

    // Prove stateless PR publishing on a fresh clone with ZERO `.git/proof-commit` directory!
    spawnSync("git", ["clone", "-b", "feat/drawer", dir, cloneDir], { encoding: "utf8", windowsHide: true });
    assert.equal(fs.existsSync(path.join(cloneDir, ".git", "proof-commit")), false);

    const stateFile = path.join(mockDir, "state.json");
    const assetMapFile = path.join(mockDir, "assets.json");
    fs.writeFileSync(assetMapFile, "{}", "utf8");
    const mockGh = path.join(mockDir, "mock_gh.mjs");
    fs.writeFileSync(
      mockGh,
      `import fs from "node:fs";
import path from "node:path";
const stateFile = ${JSON.stringify(stateFile)};
const assetMapFile = ${JSON.stringify(assetMapFile)};
const cdnDir = ${JSON.stringify(cdnDir)};
const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "list") {
  console.log(fs.existsSync(stateFile) ? JSON.stringify([JSON.parse(fs.readFileSync(stateFile, "utf8"))]) : "[]");
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "view") {
  console.log(fs.readFileSync(stateFile, "utf8"));
  process.exit(0);
}
const bf = args[args.indexOf("--body-file") + 1];
let body = fs.readFileSync(path.resolve(process.cwd(), bf), "utf8");
const assetMap = JSON.parse(fs.readFileSync(assetMapFile, "utf8"));
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--attach") {
    const rel = args[++i];
    const base = path.basename(rel);
    const hosted = "https://github.com/user-attachments/assets/up-" + base;
    const dest = path.join(cdnDir, base);
    fs.copyFileSync(path.resolve(process.cwd(), rel), dest);
    assetMap[hosted] = dest;
    body = body.replaceAll("![recording](./" + base + ")", hosted).replaceAll("./" + base, hosted);
  }
}
fs.writeFileSync(assetMapFile, JSON.stringify(assetMap));
const pr = {
  number: 5,
  url: "https://github.com/octo/repo/pull/5",
  body,
  headRefOid: process.env.MOCK_HEAD_OID,
  baseRefOid: ${JSON.stringify(baseOid)},
  baseRefName: "main",
  headRefName: "feat/drawer",
  state: "OPEN",
  isCrossRepository: false,
  headRepositoryOwner: { login: "octo" },
  headRepository: { name: "repo" },
};
fs.writeFileSync(stateFile, JSON.stringify(pr));
console.log(pr.url);
`,
      "utf8",
    );

    const statelessPub = cliIn(
      cloneDir,
      ["publish-pr", "--base", "origin/main", "--repo", "octo/repo", "--skip-push-check", "--gh-bin", mockGh],
      { MOCK_HEAD_OID: c1Oid, PROOF_COMMIT_MOCK_ASSET_MAP: assetMapFile },
    );
    assert.equal(statelessPub.status, 0, statelessPub.stderr);
    const clonePrBody = JSON.parse(fs.readFileSync(stateFile, "utf8")).body;
    const diffAnchor = sha256Hex(Buffer.from("src/drawer.mjs", "utf8"));
    assert.match(clonePrBody, new RegExp(`https://github\\.com/octo/repo/commit/${c1Oid}#diff-${diffAnchor}`));
    assert.match(clonePrBody, /`Red→Green`/);

    // Now add portrait MP4 commit (auto-detecting 390x844 viewport!) + landscape MP4 commit (auto-detecting 1280x720!) + PNG commit
    fs.unlinkSync(stateFile);
    const bMp4 = path.join(dir, "b.mp4");
    const aMp4 = path.join(dir, "a.mp4");
    const lMp4 = path.join(dir, "l.mp4");
    const pngImg = path.join(dir, "p.png");
    fs.writeFileSync(bMp4, mp4PortraitBefore);
    fs.writeFileSync(aMp4, mp4PortraitAfter);
    fs.writeFileSync(lMp4, mp4LandAfter);
    fs.writeFileSync(pngImg, makeSolidPng(320, 200));

    fs.writeFileSync(path.join(dir, "src", "drawer.mjs"), "export const open = true;\nexport const mobile = 1;\n", "utf8");
    gitIn(dir, "add", "src/drawer.mjs");
    assert.equal(
      cliIn(dir, [
        "commit",
        "-m",
        "fix(drawer): smooth mobile slide",
        "-m",
        "Fixes #12 for @team without breaking https://github.com/user-attachments/assets/spoof.",
        "--ui-before",
        bMp4,
        "--ui-after",
        aMp4,
        "--route",
        "/mobile",
        "--",
        "node",
        "--test",
        "tests/drawer.test.mjs",
      ]).status,
      0,
    );

    fs.writeFileSync(path.join(dir, "src", "drawer.mjs"), "export const open = true;\nexport const desktop = 1;\n", "utf8");
    gitIn(dir, "add", "src/drawer.mjs");
    assert.equal(
      cliIn(dir, [
        "commit",
        "-m",
        "feat(drawer): add desktop backdrop",
        "--ui-after",
        lMp4,
        "--",
        "node",
        "--test",
        "tests/drawer.test.mjs",
      ]).status,
      0,
    );
    fs.unlinkSync(bMp4);
    fs.unlinkSync(aMp4);
    fs.unlinkSync(lMp4);
    fs.unlinkSync(pngImg);

    const head2 = gitIn(dir, "rev-parse", "HEAD");
    const mediaPub = cliIn(
      dir,
      ["publish-pr", "--base", "main", "--repo", "octo/repo", "--skip-push-check", "--gh-bin", mockGh],
      { MOCK_HEAD_OID: head2, PROOF_COMMIT_MOCK_ASSET_MAP: assetMapFile },
    );
    assert.equal(mediaPub.status, 0, mediaPub.stderr);

    const body2 = JSON.parse(fs.readFileSync(stateFile, "utf8")).body;
    assert.match(body2, /viewport `390x844`/);
    assert.match(body2, /<table>\n<tr><th>Before<\/th><th>After<\/th><\/tr>/);
    assert.match(body2, /viewport `1280x720`/);
    assert.match(body2, /#### After\n\n<!-- evc:media:/);
    assert.match(body2, /Fixes `#12` for `@team`.*https\\:\/\/github\.com/s);

    // Budget guard test: 25 commits degrade cleanly under 65,536 chars
    const stageTmp = fs.mkdtempSync(path.join(os.tmpdir(), "evc-bgt-"));
    try {
      const manyCommits = Array.from({ length: 25 }, (_, i) => ({
        actualParent: "0".repeat(40),
        actualTree: "c".repeat(40),
        oid: String(i + 1).padStart(40, "a"),
        parsed: {
          after: { argv: ["node", "t.mjs"], exit_code: 0, quotes: ["✔ pass " + "x".repeat(500)] },
          authorBody: `Constraint ${i}.\n\n` + "Details ".repeat(120),
          before: { argv: ["node", "t.mjs"], exit_code: 1, quotes: ["✖ fail " + "y".repeat(500)] },
          codeQuotes: [],
          contributors: { implementation: [], planning: [], review: [] },
          mode: "snapshot",
          overlayPaths: [],
          platform: "linux",
          subject: `fix: item ${i}`,
          uiMedia: null,
        },
      }));
      const built = buildPrReport({
        baseBranch: "main",
        commonDir: stageTmp,
        effectiveHost: "github.com",
        headOid: "f".repeat(40),
        outsideCharsCount: 20_000,
        repoRoot: dir,
        repoSlug: "octo/repo",
        stageDir: stageTmp,
        verifiedCommits: manyCommits,
      });
      assert.ok(built.degradeLevel >= 1);
      assert.ok(built.expectedReportInner.length + 20_000 < GITHUB_MAX_PR_BODY_CHARS);
      assert.match(built.expectedReportInner, /\| 25 \|/);
    } finally {
      fs.rmSync(stageTmp, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cloneDir, { recursive: true, force: true });
    fs.rmSync(mockDir, { recursive: true, force: true });
  }
});
