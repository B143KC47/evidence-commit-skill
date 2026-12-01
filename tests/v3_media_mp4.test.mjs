import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  makeSolidPng,
  MAX_MP4_BYTES,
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
  const size = 8 + payload.length;
  const header = Buffer.alloc(8);
  header.writeUInt32BE(size, 0);
  header.write(type, 4, 4, "ascii");
  return Buffer.concat([header, payload]);
}

function makeSyntheticMp4({
  codec = "avc1",
  includeAvcC = true,
  includeMoof = false,
  includeMvex = false,
  width = 320,
  height = 240,
  mdatBytes = Buffer.from([0x00, 0x00, 0x00, 0x02, 0x65, 0x88]),
} = {}) {
  const ftyp = makeBox(
    "ftyp",
    Buffer.concat([
      Buffer.from("isom", "ascii"),
      Buffer.alloc(4),
      Buffer.from("isomavc1mp41", "ascii"),
    ]),
  );

  // hdlr FullBox: version(1)+flags(3)+pre_defined(4)+handler_type(4)+reserved(12)+name(1)
  const hdlrBody = Buffer.alloc(25);
  hdlrBody.write("vide", 8, 4, "ascii");
  const hdlr = makeBox("hdlr", hdlrBody);

  // VisualSampleEntry fixed 78 bytes + optional avcC child box
  const vseFixed = Buffer.alloc(78);
  vseFixed.writeUInt16BE(1, 6); // data_reference_index
  vseFixed.writeUInt16BE(width, 24);
  vseFixed.writeUInt16BE(height, 26);
  const avcC = makeBox("avcC", Buffer.from([1, 0x42, 0x00, 0x1e, 0xff, 0xe1, 0x00, 0x00]));
  const sampleEntry = makeBox(codec, includeAvcC ? Buffer.concat([vseFixed, avcC]) : vseFixed);

  const stsdHeader = Buffer.alloc(8);
  stsdHeader.writeUInt32BE(1, 4); // entry_count = 1
  const stsd = makeBox("stsd", Buffer.concat([stsdHeader, sampleEntry]));
  const stbl = makeBox("stbl", stsd);
  const minf = makeBox("minf", stbl);
  const mdia = makeBox("mdia", Buffer.concat([hdlr, minf]));
  const trak = makeBox("trak", mdia);
  const moovChildren = includeMvex ? [trak, makeBox("mvex", Buffer.alloc(8))] : [trak];
  const moov = makeBox("moov", Buffer.concat(moovChildren));
  const mdat = makeBox("mdat", mdatBytes);
  const parts = [ftyp, moov, mdat];
  if (includeMoof) parts.push(makeBox("moof", Buffer.alloc(8)));
  return Buffer.concat(parts);
}

test("M01 & M02: bounded ISO-BMFF parser accepts valid avc1+avcC MP4 and rejects malformed, fragmented, non-H.264, and oversized inputs", () => {
  const validMp4 = makeSyntheticMp4({ width: 1280, height: 720 });
  const parsed = validateMp4Structure(validMp4);
  assert.equal(parsed.kind, "video");
  assert.equal(parsed.format, "mp4");
  assert.equal(parsed.codec, "avc1");
  assert.equal(parsed.width, 1280);
  assert.equal(parsed.height, 720);

  // M01: missing avcC inside avc1
  assert.throws(
    () => validateMp4Structure(makeSyntheticMp4({ includeAvcC: false })),
    /avcC/,
  );

  // M01: malformed box length (< 8)
  const badSize = Buffer.from(validMp4);
  badSize.writeUInt32BE(4, 0);
  assert.throws(() => validateMp4Structure(badSize), /Invalid MP4 box size/);

  // M01: 64-bit extended size exceeding buffer bounds
  const badExt = Buffer.alloc(24);
  badExt.writeUInt32BE(1, 0);
  badExt.write("ftyp", 4, 4, "ascii");
  badExt.writeBigUInt64BE(999999n, 8);
  assert.throws(() => validateMp4Structure(badExt), /64-bit size .* exceeds container bounds/);

  // M01: raw bytes containing "avc1" text inside non-MP4 cannot pass
  assert.throws(
    () => validateMp4Structure(Buffer.from("not an mp4 but has avc1 avcC moov mdat", "utf8")),
    /Invalid MP4 signature/,
  );

  // M02: HEVC (hvc1), AV1 (av01), fragmented MP4 (moof / mvex), and > 10,000,000 decimal bytes rejected
  assert.throws(
    () => validateMp4Structure(makeSyntheticMp4({ codec: "hvc1" })),
    /Unsupported MP4 video codec "hvc1"/,
  );
  assert.throws(
    () => validateMp4Structure(makeSyntheticMp4({ codec: "av01" })),
    /Unsupported MP4 video codec "av01"/,
  );
  assert.throws(
    () => validateMp4Structure(makeSyntheticMp4({ includeMoof: true })),
    /Fragmented MP4/,
  );
  assert.throws(
    () => validateMp4Structure(makeSyntheticMp4({ includeMvex: true })),
    /Fragmented MP4/,
  );
  assert.throws(
    () => validateMp4Structure(Buffer.alloc(MAX_MP4_BYTES + 1)),
    /exceeds maximum size limit/,
  );

  // Low #1: duplicate singleton box (e.g. two hdlr boxes inside mdia) rejected
  const ftyp = makeBox(
    "ftyp",
    Buffer.concat([Buffer.from("isom", "ascii"), Buffer.alloc(4), Buffer.from("isomavc1", "ascii")]),
  );
  const hdlrBody = Buffer.alloc(25);
  hdlrBody.write("vide", 8, 4, "ascii");
  const hdlr = makeBox("hdlr", hdlrBody);
  const vseFixed = Buffer.alloc(78);
  vseFixed.writeUInt16BE(1, 6);
  vseFixed.writeUInt16BE(320, 24);
  vseFixed.writeUInt16BE(240, 26);
  const avcC = makeBox("avcC", Buffer.from([1, 0x42, 0x00, 0x1e, 0xff, 0xe1, 0x00, 0x00]));
  const sampleEntry = makeBox("avc1", Buffer.concat([vseFixed, avcC]));
  const stsdHeader = Buffer.alloc(8);
  stsdHeader.writeUInt32BE(1, 4);
  const stsd = makeBox("stsd", Buffer.concat([stsdHeader, sampleEntry]));
  const dupHdlrMp4 = Buffer.concat([
    ftyp,
    makeBox("moov", makeBox("trak", makeBox("mdia", Buffer.concat([hdlr, hdlr, makeBox("minf", makeBox("stbl", stsd))])))),
    makeBox("mdat", Buffer.from([0, 0, 0, 2, 0x65, 0x88])),
  ]);
  assert.throws(() => validateMp4Structure(dupHdlrMp4), /Duplicate `hdlr` box/);
});

test("M03: verifyHostedAssetBytes enforces mediaKind video, rejects HTTP 206 Partial Content, byte-length drift, and SHA-256 mismatch", async () => {
  const mp4Before = makeSyntheticMp4({ mdatBytes: Buffer.from([1, 2, 3, 4, 5, 6]) });
  const mp4After = makeSyntheticMp4({ mdatBytes: Buffer.from([9, 8, 7, 6, 5, 4]) });
  const expectedSha = sha256Hex(mp4Before);
  const url = "https://github.com/user-attachments/assets/22222222-2222-2222-2222-222222222222";

  // Valid complete 200 response passes with Accept video/mp4
  let seenAccept = "";
  const res = await verifyHostedAssetBytes(url, expectedSha, {
    expectedByteLength: mp4Before.length,
    fetchFn: async (_u, opts) => {
      seenAccept = opts.headers.Accept;
      return {
        arrayBuffer: async () => mp4Before,
        headers: new Map([
          ["content-length", String(mp4Before.length)],
          ["content-type", "video/mp4"],
        ]),
        status: 200,
      };
    },
    mediaKind: "video",
  });
  assert.equal(res.verifiedBytes, true);
  assert.match(seenAccept, /video\/mp4/);

  // HTTP 206 Partial Content MUST fail closed!
  await assert.rejects(
    () =>
      verifyHostedAssetBytes(url, expectedSha, {
        expectedByteLength: mp4Before.length,
        fetchFn: async () => ({
          arrayBuffer: async () => mp4Before.subarray(0, 32),
          headers: new Map([["content-type", "video/mp4"]]),
          status: 206,
        }),
        mediaKind: "video",
      }),
    /HTTP 206 Partial Content/,
  );

  // Swapped / transcoded video bytes MUST fail!
  await assert.rejects(
    () =>
      verifyHostedAssetBytes(url, expectedSha, {
        expectedByteLength: mp4Before.length,
        fetchFn: async () => ({
          arrayBuffer: async () => mp4After,
          headers: new Map([["content-type", "video/mp4"]]),
          status: 200,
        }),
        mediaKind: "video",
      }),
    /Hosted video SHA-256 mismatch/,
  );
});

test("M04 & M05: end-to-end MP4 attach-ui, v3 commit trailer, mixed image+video PR, partial-upload recovery, and duplicate/swapped video slot guards", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evcommit-mp4-e2e-"));
  const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), "evcommit-mp4-mock-"));
  const mockCdnDir = path.join(mockDir, "cdn");
  fs.mkdirSync(mockCdnDir, { recursive: true });

  const runGit = (...args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  const runCli = (args, envExtra = {}) =>
    spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd: dir,
      env: { ...process.env, ...envExtra },
      encoding: "utf8",
      windowsHide: true,
    });

  try {
    runGit("init", "-b", "main");
    runGit("config", "user.name", "Video Author");
    runGit("config", "user.email", "video@example.com");

    fs.writeFileSync(path.join(dir, "board.html"), "<div>v0</div>\n", "utf8");
    fs.writeFileSync(path.join(dir, "ok.probe.mjs"), 'console.log("ok 1 - ui check");\n', "utf8");
    runGit("add", "board.html", "ok.probe.mjs");
    runGit("commit", "-m", "seed main");
    const baseOid = runGit("rev-parse", "HEAD");

    runGit("checkout", "-b", "feat/drag-video");

    // Commit 1: PNG image UI commit (proves images + videos coexist in same PR!)
    fs.writeFileSync(path.join(dir, "board.html"), "<div>v1-static</div>\n", "utf8");
    const pngBefore = path.join(dir, "b.png");
    const pngAfter = path.join(dir, "a.png");
    fs.writeFileSync(pngBefore, makeSolidPng(2, 2, [220, 50, 47, 255]));
    fs.writeFileSync(pngAfter, makeSolidPng(2, 2, [46, 160, 67, 255]));
    assert.equal(runCli(["stage", "--files", "board.html"]).status, 0);
    assert.equal(runCli(["init", "--case", "static layout"]).status, 0);
    assert.equal(runCli(["record", "--phase", "after", "--", "node", "ok.probe.mjs"]).status, 0);
    assert.equal(
      runCli([
        "attach-ui",
        "--before",
        pngBefore,
        "--after",
        pngAfter,
        "--route",
        "/board",
        "--viewport",
        "1280x720",
      ]).status,
      0,
    );
    assert.equal(
      runCli([
        "commit",
        "--type",
        "ui",
        "--title",
        "update static board layout",
        "--why",
        "Establish a static PNG commit in the same PR alongside an MP4 video commit.",
      ]).status,
      0,
    );

    // Commit 2: MP4 video UI commit (first verify mixed PNG + MP4 is rejected!)
    fs.writeFileSync(path.join(dir, "board.html"), "<div>v2-drag-anim</div>\n", "utf8");
    const mp4BeforePath = path.join(dir, "before-drag.mp4");
    const mp4AfterPath = path.join(dir, "after-drag.mp4");
    const mp4BeforeBytes = makeSyntheticMp4({ mdatBytes: Buffer.from("BEFORE_FRAMES_01") });
    const mp4AfterBytes = makeSyntheticMp4({ mdatBytes: Buffer.from("AFTER_FRAMES_02") });
    fs.writeFileSync(mp4BeforePath, mp4BeforeBytes);
    fs.writeFileSync(mp4AfterPath, mp4AfterBytes);

    assert.equal(runCli(["stage", "--files", "board.html"]).status, 0);
    assert.equal(runCli(["init", "--case", "smooth drag animation"]).status, 0);
    assert.equal(runCli(["record", "--phase", "after", "--", "node", "ok.probe.mjs"]).status, 0);

    const mixedReject = runCli([
      "attach-ui",
      "--before",
      pngBefore,
      "--after",
      mp4AfterPath,
      "--route",
      "/board",
      "--viewport",
      "1280x720",
    ]);
    assert.notEqual(mixedReject.status, 0);
    assert.match(mixedReject.stderr, /Mixed image\/video/);

    const attachVid = runCli([
      "attach-ui",
      "--before",
      mp4BeforePath,
      "--after",
      mp4AfterPath,
      "--route",
      "/board",
      "--viewport",
      "1280x720",
      "--notes",
      "Drag transition drops smoothly with zero layout flicker",
    ]);
    assert.equal(attachVid.status, 0, attachVid.stderr);
    assert.match(attachVid.stdout, /ATTACH_UI_OK kind=video format=mp4/);

    fs.unlinkSync(pngBefore);
    fs.unlinkSync(pngAfter);
    fs.unlinkSync(mp4BeforePath);
    fs.unlinkSync(mp4AfterPath);

    const commitVid = runCli([
      "commit",
      "--type",
      "ui",
      "--scope",
      "board",
      "--title",
      "smooth drag transition animation",
      "--why",
      "Prove motion continuity across drag-and-drop transitions using Before/After H.264 MP4 recordings.",
    ]);
    assert.equal(commitVid.status, 0, commitVid.stderr);
    const headOid = runGit("rev-parse", "HEAD");
    const rawVidCommit = runGit("cat-file", "commit", "HEAD");
    assert.match(rawVidCommit, /^Evidence-Schema: 3$/m);
    assert.match(
      rawVidCommit,
      /^UI-Evidence: route=%2Fboard viewport=1280x720 before=video\/mp4@sha256:[0-9a-f]{16} after=video\/mp4@sha256:[0-9a-f]{16}$/m,
    );

    // Mock gh replicating REAL gh 2.106.0 video rewrite (![recording](./file.mp4) -> bare URL)
    // Attempt 1 simulates partial upload (drops last MP4 attachment); Attempt 2 recovers cleanly!
    const stateFile = path.join(mockDir, "pr.json");
    const assetMapFile = path.join(mockDir, "assets.json");
    const callCountFile = path.join(mockDir, "calls.txt");
    fs.writeFileSync(assetMapFile, "{}", "utf8");
    fs.writeFileSync(callCountFile, "0", "utf8");

    const mockGh = path.join(mockDir, "mock_gh.mjs");
    fs.writeFileSync(
      mockGh,
      `
import fs from "node:fs";
import path from "node:path";
const stateFile = ${JSON.stringify(stateFile)};
const assetMapFile = ${JSON.stringify(assetMapFile)};
const mockCdnDir = ${JSON.stringify(mockCdnDir)};
const callCountFile = ${JSON.stringify(callCountFile)};
const headOid = ${JSON.stringify(headOid)};
const baseOid = ${JSON.stringify(baseOid)};
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("gh version 2.106.0"); process.exit(0); }
if (args[0] === "pr" && args[1] === "list") {
  const arr = fs.existsSync(stateFile) ? [JSON.parse(fs.readFileSync(stateFile, "utf8"))] : [];
  console.log(JSON.stringify(arr)); process.exit(0);
}
if (args[0] === "pr" && args[1] === "view") {
  console.log(fs.readFileSync(stateFile, "utf8")); process.exit(0);
}
const attempt = Number(fs.readFileSync(callCountFile, "utf8")) + 1;
fs.writeFileSync(callCountFile, String(attempt));
const bf = args[args.indexOf("--body-file") + 1];
let body = fs.readFileSync(path.resolve(process.cwd(), bf), "utf8");
const assetMap = JSON.parse(fs.readFileSync(assetMapFile, "utf8"));
const attaches = [];
for (let i = 0; i < args.length; i++) if (args[i] === "--attach") attaches.push(args[++i]);
const toProcess = attempt === 1 ? attaches.slice(0, -1) : attaches;
for (const rel of toProcess) {
  const base = path.basename(rel);
  const hosted = "https://github.com/user-attachments/assets/vid-" + base;
  const dest = path.join(mockCdnDir, "vid-" + base);
  fs.copyFileSync(path.resolve(process.cwd(), rel), dest);
  assetMap[hosted] = dest;
  if (base.endsWith(".mp4")) {
    body = body.replaceAll("![recording](./" + base + ")", hosted);
  } else {
    body = body.replaceAll("./" + base, hosted);
  }
}
fs.writeFileSync(assetMapFile, JSON.stringify(assetMap));
const pr = { number: 21, url: "https://github.com/octo/repo/pull/21", body, headRefOid: headOid, baseRefOid: baseOid, baseRefName: "main", headRefName: "feat/drag-video", state: "OPEN", isCrossRepository: false, headRepositoryOwner: { login: "octo" }, headRepository: { name: "repo" } };
fs.writeFileSync(stateFile, JSON.stringify(pr));
console.log(pr.url);
process.exit(attempt === 1 ? 1 : 0);
`,
      "utf8",
    );

    const envExtra = { PROOF_COMMIT_MOCK_ASSET_MAP: assetMapFile };
    // Attempt 1: partial upload detected cleanly
    const pub1 = runCli(
      ["publish-pr", "--base", "main", "--repo", "octo/repo", "--skip-push-check", "--gh-bin", mockGh],
      envExtra,
    );
    assert.notEqual(pub1.status, 0);
    assert.match(pub1.stderr, /PARTIAL_PUBLISH_INCOMPLETE/);

    // Attempt 2: recovers cleanly and verifies both PNG + MP4 slots!
    const pub2 = runCli(
      ["publish-pr", "--base", "main", "--repo", "octo/repo", "--skip-push-check", "--gh-bin", mockGh],
      envExtra,
    );
    assert.equal(pub2.status, 0, pub2.stderr);
    assert.match(pub2.stdout, /PUBLISH_PR_VERIFIED number=21 .* ui_attachments=4/);

    const finalPr = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.match(finalPr.body, new RegExp(`<!-- evc:media:${headOid}:before:begin -->`));
    assert.match(finalPr.body, new RegExp(`<!-- evc:media:${headOid}:after:begin -->`));
    assert.doesNotMatch(finalPr.body, /!\[recording\]\(\.\/evc-/);

    // M04 security check: duplicate video slot marker in PR body MUST fail closed!
    const dupBodyPr = {
      ...finalPr,
      body: finalPr.body.replace(
        `<!-- evc:media:${headOid}:after:end -->`,
        `<!-- evc:media:${headOid}:after:end -->\n<!-- evc:media:${headOid}:after:begin -->\nhttps://github.com/user-attachments/assets/dup.mp4\n<!-- evc:media:${headOid}:after:end -->`,
      ),
    };
    fs.writeFileSync(stateFile, JSON.stringify(dupBodyPr));
    const dupRes = runCli(
      ["publish-pr", "--base", "main", "--repo", "octo/repo", "--skip-push-check", "--gh-bin", mockGh],
      envExtra,
    );
    assert.notEqual(dupRes.status, 0);
    assert.match(dupRes.stderr, /duplicate video media slot/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(mockDir, { recursive: true, force: true });
  }
});
