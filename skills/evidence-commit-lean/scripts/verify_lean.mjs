#!/usr/bin/env node
/**
 * verify_lean.mjs — Zero-dependency standalone companion adapter for Lean 4 (>= v4.35.0)
 * `lake comparator` verification (Decision E, L01–L07).
 *
 * Guarantees:
 * - Enforces 3-state proof_scope (mathematical_model | lean_definition | implementation_refinement)
 * - Validates comparator.json strictly (rejects duplicate keys, empty theorems, non-standard axioms)
 * - Preflights real Bubblewrap (`bwrap`) execution; NEVER silently falls back to --inadvisably-no-sandbox
 * - Never accepts candidate-supplied --solution-from-export
 * - Preserves upstream Comparator exit codes: 0 (accepted/diagnostic_pass), 1 (rejected/diagnostic_fail), 2 (unavailable)
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ALLOWED_PROOF_SCOPES = new Set([
  "mathematical_model",
  "lean_definition",
  "implementation_refinement",
]);
export const STANDARD_PERMITTED_AXIOMS = new Set([
  "propext",
  "Quot.sound",
  "Classical.choice",
]);
const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function sha256Hex(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

export function parseStrictJson(rawText, label = "JSON") {
  let idx = 0;
  const len = rawText.length;
  const skipWs = () => {
    while (idx < len && /\s/.test(rawText[idx])) idx += 1;
  };
  const parseStr = () => {
    if (rawText[idx] !== '"') throw new Error(`Invalid ${label}: expected '"' at ${idx}.`);
    const start = idx++;
    while (idx < len) {
      const c = rawText.charCodeAt(idx);
      if (c === 0x22) {
        idx += 1;
        return JSON.parse(rawText.slice(start, idx));
      }
      if (c === 0x5c) {
        idx += 2;
        continue;
      }
      if (c < 0x20) throw new Error(`Invalid ${label}: control char in string at ${idx}.`);
      idx += 1;
    }
    throw new Error(`Invalid ${label}: unterminated string.`);
  };
  const parseVal = (depth) => {
    if (depth > 32) throw new Error(`Invalid ${label}: excessive nesting.`);
    skipWs();
    if (idx >= len) throw new Error(`Invalid ${label}: unexpected EOF.`);
    const ch = rawText[idx];
    if (ch === "{") {
      idx += 1;
      skipWs();
      const obj = {};
      const seen = new Set();
      if (rawText[idx] === "}") {
        idx += 1;
        return obj;
      }
      while (true) {
        skipWs();
        const k = parseStr();
        if (seen.has(k)) throw new Error(`Invalid ${label}: duplicate key "${k}".`);
        seen.add(k);
        skipWs();
        if (rawText[idx] !== ":") throw new Error(`Invalid ${label}: expected ':' after "${k}".`);
        idx += 1;
        Object.defineProperty(obj, k, {
          configurable: true,
          enumerable: true,
          value: parseVal(depth + 1),
          writable: true,
        });
        skipWs();
        if (rawText[idx] === "}") {
          idx += 1;
          return obj;
        }
        if (rawText[idx] !== ",") throw new Error(`Invalid ${label}: expected ',' or '}'.`);
        idx += 1;
      }
    }
    if (ch === "[") {
      idx += 1;
      skipWs();
      const arr = [];
      if (rawText[idx] === "]") {
        idx += 1;
        return arr;
      }
      while (true) {
        arr.push(parseVal(depth + 1));
        skipWs();
        if (rawText[idx] === "]") {
          idx += 1;
          return arr;
        }
        if (rawText[idx] !== ",") throw new Error(`Invalid ${label}: expected ',' or ']'.`);
        idx += 1;
      }
    }
    if (ch === '"') return parseStr();
    if (rawText.startsWith("true", idx)) {
      idx += 4;
      return true;
    }
    if (rawText.startsWith("false", idx)) {
      idx += 5;
      return false;
    }
    if (rawText.startsWith("null", idx)) {
      idx += 4;
      return null;
    }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rawText.slice(idx));
    if (numMatch) {
      idx += numMatch[0].length;
      return JSON.parse(numMatch[0]);
    }
    throw new Error(`Invalid ${label}: unexpected token at ${idx}.`);
  };
  const out = parseVal(0);
  skipWs();
  if (idx !== len) throw new Error(`Invalid ${label}: trailing characters at ${idx}.`);
  return out;
}

export function validateComparatorConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("comparator.json must be a JSON object.");
  }
  const allowedKeys = new Set([
    "challenge_module",
    "solution_module",
    "theorem_names",
    "definition_names",
    "permitted_axioms",
    "external_kernels",
    "enable_nanoda",
  ]);
  for (const k of Object.keys(config)) {
    if (!allowedKeys.has(k)) {
      throw new Error(`comparator.json contains unknown property "${k}".`);
    }
  }
  if (typeof config.challenge_module !== "string" || !config.challenge_module.trim()) {
    throw new Error("comparator.json requires non-empty `challenge_module`.");
  }
  if (typeof config.solution_module !== "string" || !config.solution_module.trim()) {
    throw new Error("comparator.json requires non-empty `solution_module`.");
  }
  if (!Array.isArray(config.theorem_names) || config.theorem_names.length === 0) {
    throw new Error("comparator.json requires a non-empty `theorem_names` array.");
  }
  const seenTheorems = new Set();
  for (const t of config.theorem_names) {
    if (typeof t !== "string" || !t.trim()) {
      throw new Error("comparator.json `theorem_names` entries must be non-empty strings.");
    }
    if (seenTheorems.has(t)) {
      throw new Error(`comparator.json contains duplicate theorem name "${t}".`);
    }
    seenTheorems.add(t);
  }
  if (config.definition_names !== undefined) {
    if (!Array.isArray(config.definition_names)) {
      throw new Error("comparator.json `definition_names` must be an array when present.");
    }
    const seenDefs = new Set();
    for (const d of config.definition_names) {
      if (typeof d !== "string" || !d.trim() || seenDefs.has(d)) {
        throw new Error(`comparator.json contains invalid or duplicate definition hole "${d}".`);
      }
      seenDefs.add(d);
    }
  }
  if (!Array.isArray(config.permitted_axioms)) {
    throw new Error("comparator.json requires explicit `permitted_axioms` array.");
  }
  const seenAxioms = new Set();
  for (const ax of config.permitted_axioms) {
    if (typeof ax !== "string" || !STANDARD_PERMITTED_AXIOMS.has(ax)) {
      throw new Error(
        `Unauthorized axiom "${ax}" in comparator.json: default-deny policy permits only [${[...STANDARD_PERMITTED_AXIOMS].join(", ")}].`,
      );
    }
    if (seenAxioms.has(ax)) {
      throw new Error(`comparator.json contains duplicate permitted_axioms entry "${ax}".`);
    }
    seenAxioms.add(ax);
  }
  return {
    challenge_module: config.challenge_module,
    definition_names: config.definition_names || [],
    permitted_axioms: [...config.permitted_axioms].sort(),
    solution_module: config.solution_module,
    theorem_names: [...config.theorem_names],
  };
}

export function preflightBubblewrap(bwrapBin = process.env.COMPARATOR_BWRAP || "bwrap") {
  if (process.platform !== "linux") {
    return {
      available: false,
      reason: `Bubblewrap sandboxing requires Linux namespaces (current platform: ${process.platform}).`,
    };
  }
  const res = spawnSync(
    bwrapBin,
    ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "true"],
    { encoding: "utf8", timeout: 10000, windowsHide: true },
  );
  if (res.error || res.status !== 0) {
    const detail = res.error ? res.error.message : (res.stderr || `exit ${res.status}`).trim();
    return { available: false, reason: `Bubblewrap preflight failed: ${detail}` };
  }
  return { available: true, reason: null };
}

function parseCliArgs(argv) {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help") {
    return { help: true };
  }
  if (sub !== "check") {
    throw new Error(`Unknown subcommand "${sub}". Usage: node verify_lean.mjs check [options]`);
  }
  const flags = {};
  const boolFlags = new Set(["paranoid", "allow-inadvisable-no-sandbox", "help", "h"]);
  const allowed = new Set([
    "allow-inadvisable-no-sandbox",
    "bwrap-bin",
    "challenge-commit",
    "challenge-export",
    "config",
    "lake-bin",
    "mode",
    "output-receipt",
    "paranoid",
    "project-dir",
    "proof-scope",
    "timeout-ms",
  ]);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--solution-from-export" || arg.startsWith("--solution-from-export=")) {
      throw new Error(
        "`--solution-from-export` is intentionally disallowed; candidate solutions must be built and exported from actual candidate source files.",
      );
    }
    if (arg === "-h" || arg === "--help") return { help: true };
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected positional argument "${arg}".`);
    }
    let key;
    let val;
    if (arg.includes("=")) {
      const eq = arg.indexOf("=");
      key = arg.slice(2, eq);
      val = arg.slice(eq + 1);
      if (!allowed.has(key)) throw new Error(`Unknown option "--${key}".`);
      if (boolFlags.has(key)) {
        if (val !== "true" && val !== "false") throw new Error(`Boolean flag --${key} expects true|false.`);
        flags[key] = val === "true";
      } else {
        flags[key] = val;
      }
    } else {
      key = arg.slice(2);
      if (!allowed.has(key)) throw new Error(`Unknown option "--${key}".`);
      if (boolFlags.has(key)) {
        flags[key] = true;
      } else {
        if (i + 1 >= rest.length || rest[i + 1].startsWith("--")) {
          throw new Error(`Missing value for --${key}.`);
        }
        flags[key] = rest[++i];
      }
    }
  }
  return { flags, help: false };
}

function printHelp() {
  process.stdout.write(`Usage: node verify_lean.mjs check [options]

Options:
  --config <path>                  Trusted comparator.json path (required)
  --proof-scope <scope>            mathematical_model | lean_definition | implementation_refinement (required)
  --project-dir <dir>              Candidate Lean project directory (default: cwd)
  --challenge-export <path>        Trusted challenge NDJSON export (--challenge-from-export)
  --challenge-commit <oid>         Approved challenge Git commit OID for receipt metadata
  --mode <authoritative|diagnostic> Verification tier (default: authoritative)
  --paranoid                       Enable bundled multi-kernel checkers (--paranoid)
  --allow-inadvisable-no-sandbox   Diagnostic-only explicit opt-in when Bubblewrap is unavailable
  --output-receipt <path>          Optional path to write JSON verification receipt
  --lake-bin <path>                Override lake executable (testing)
  --bwrap-bin <path>               Override bwrap executable (testing)
  --timeout-ms <n>                 Subprocess timeout in ms (default: 600000)
`);
}

function tryReadGitTreeOid(projectDir) {
  const res = spawnSync("git", ["write-tree"], {
    cwd: projectDir,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status === 0 && GIT_OID_RE.test(res.stdout.trim())) {
    return res.stdout.trim();
  }
  return null;
}

export function runLeanCheck(flags, { preflightFn = preflightBubblewrap } = {}) {
  const mode = flags.mode || "authoritative";
  if (mode !== "authoritative" && mode !== "diagnostic") {
    throw new Error(`Invalid --mode "${mode}": expected "authoritative" or "diagnostic".`);
  }
  const proofScope = flags["proof-scope"];
  if (!ALLOWED_PROOF_SCOPES.has(proofScope)) {
    throw new Error(
      `Invalid --proof-scope "${proofScope}": must be one of [${[...ALLOWED_PROOF_SCOPES].join(", ")}] (unrestricted "implementation" is disallowed).`,
    );
  }
  if (mode === "authoritative" && flags["allow-inadvisable-no-sandbox"]) {
    throw new Error(
      "`--allow-inadvisable-no-sandbox` is forbidden in `--mode authoritative`; use `--mode diagnostic` for local non-authoritative feedback.",
    );
  }
  if (!flags.config) {
    throw new Error("`--config <trusted-comparator.json>` is required.");
  }

  const projectDir = path.resolve(flags["project-dir"] || process.cwd());
  const configPath = path.resolve(flags.config);
  if (!fs.existsSync(configPath)) {
    throw new Error(`Trusted comparator config not found: ${configPath}`);
  }
  const configBytes = fs.readFileSync(configPath);
  const parsedConfig = validateComparatorConfig(
    parseStrictJson(configBytes.toString("utf8"), "comparator.json"),
  );

  const toolchainPath = path.join(projectDir, "lean-toolchain");
  const manifestPath = path.join(projectDir, "lake-manifest.json");
  if (!fs.existsSync(toolchainPath)) {
    throw new Error(`Pinned lean-toolchain file missing in ${projectDir}.`);
  }
  if (!fs.existsSync(manifestPath)) {
    throw new Error(
      `Pinned lake-manifest.json missing in ${projectDir}; lake comparator requires an existing manifest.`,
    );
  }
  const toolchain = fs.readFileSync(toolchainPath, "utf8").trim();
  if (!toolchain) {
    throw new Error("lean-toolchain file is empty.");
  }
  const manifestBytes = fs.readFileSync(manifestPath);

  let challengeExportPath = null;
  let challengeExportSha = null;
  if (flags["challenge-export"]) {
    challengeExportPath = path.resolve(flags["challenge-export"]);
    if (!fs.existsSync(challengeExportPath)) {
      throw new Error(`Trusted challenge export not found: ${challengeExportPath}`);
    }
    challengeExportSha = sha256Hex(fs.readFileSync(challengeExportPath));
  }

  let challengeCommitOid = null;
  if (flags["challenge-commit"]) {
    if (!GIT_OID_RE.test(flags["challenge-commit"])) {
      throw new Error(`Invalid --challenge-commit "${flags["challenge-commit"]}": expected full lowercase Git OID.`);
    }
    challengeCommitOid = flags["challenge-commit"];
  }

  const bwrapCheck = preflightFn(flags["bwrap-bin"] || process.env.COMPARATOR_BWRAP || "bwrap");
  const checkerPolicy = flags.paranoid ? "comparator-paranoid" : "comparator-kernel";

  const baseReceipt = {
    candidate_tree_oid: tryReadGitTreeOid(projectDir),
    challenge_commit_oid: challengeCommitOid,
    challenge_config_sha256: sha256Hex(configBytes),
    challenge_export_sha256: challengeExportSha,
    checker_policy: checkerPolicy,
    dependency_manifest_sha256: sha256Hex(manifestBytes),
    mode,
    permitted_axioms: parsedConfig.permitted_axioms,
    proof_scope: proofScope,
    receipt_version: 1,
    theorem_names: parsedConfig.theorem_names,
    toolchain,
  };

  if (!bwrapCheck.available) {
    if (mode === "authoritative" || !flags["allow-inadvisable-no-sandbox"]) {
      const receipt = {
        ...baseReceipt,
        diagnostic_note: bwrapCheck.reason,
        result: "unavailable",
        sandbox: "none",
      };
      return { exitCode: 2, receipt, stderr: bwrapCheck.reason, stdout: "" };
    }
  }

  const useSandbox = bwrapCheck.available;
  const lakeBin = flags["lake-bin"] || "lake";
  const lakeArgs = ["comparator", `--config=${configPath}`];
  if (challengeExportPath) {
    lakeArgs.push(`--challenge-from-export=${challengeExportPath}`);
  }
  if (flags.paranoid) {
    lakeArgs.push("--paranoid");
  }
  if (!useSandbox) {
    lakeArgs.push("--inadvisably-no-sandbox");
  }

  const timeoutMs = flags["timeout-ms"] ? Number(flags["timeout-ms"]) : 600_000;
  let exe = lakeBin;
  let fullArgs = lakeArgs;
  if (lakeBin.endsWith(".mjs") || lakeBin.endsWith(".js")) {
    exe = process.execPath;
    fullArgs = [lakeBin, ...lakeArgs];
  }

  const env = { ...process.env };
  if (flags["bwrap-bin"]) env.COMPARATOR_BWRAP = flags["bwrap-bin"];
  const res = spawnSync(exe, fullArgs, {
    cwd: projectDir,
    encoding: "utf8",
    env,
    maxBuffer: 16 * 1024 * 1024,
    timeout: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 600_000,
    windowsHide: true,
  });

  if (res.error) {
    const receipt = {
      ...baseReceipt,
      diagnostic_note: res.error.message,
      result: "unavailable",
      sandbox: useSandbox ? "bubblewrap" : "none",
    };
    return { exitCode: 2, receipt, stderr: res.error.message, stdout: "" };
  }

function runWindowsDiagnosticLeanEnv({
  baseReceipt,
  lakeBin,
  parsedConfig,
  projectDir,
  timeoutMs,
}) {
  // Tier-1 ONLY diagnostic fallback on native Windows where upstream Lean 4.36 `lake comparator`
  // fails to resolve POSIX `git` even with --inadvisably-no-sandbox.
  // Never invoked in --mode authoritative; never emits result="accepted".
  const buildRes = spawnSync(
    lakeBin,
    ["build", parsedConfig.challenge_module, parsedConfig.solution_module],
    {
      cwd: projectDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: timeoutMs,
      windowsHide: true,
    },
  );
  if (buildRes.error || buildRes.status !== 0) {
    const errMsg = buildRes.error
      ? buildRes.error.message
      : `${buildRes.stdout || ""}\n${buildRes.stderr || ""}`.trim();
    return {
      exitCode: 1,
      receipt: {
        ...baseReceipt,
        checker_policy: "windows-diagnostic-lean-env",
        diagnostic_note: "Non-authoritative Windows diagnostic build failed.",
        result: "diagnostic_fail",
        sandbox: "none",
      },
      stderr: errMsg,
      stdout: "",
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-lean-diag-"));
  const auditFile = path.join(tmpDir, "DiagnosticAudit.lean");
  const leanNameExpr = (dotted) =>
    dotted
      .split(".")
      .map((p) => JSON.stringify(p))
      .reduce(
        (acc, seg) => (acc ? `(Lean.Name.str ${acc} ${seg})` : `(Lean.Name.mkSimple ${seg})`),
        "",
      );

  const theoremsLean = `[${parsedConfig.theorem_names.map(leanNameExpr).join(", ")}]`;
  const axiomsLean = `[${parsedConfig.permitted_axioms.map(leanNameExpr).join(", ")}]`;
  const leanSrc = [
    "import Lean",
    "import Lean.Util.CollectAxioms",
    "open Lean",
    "",
    "def main : IO UInt32 := do",
    "  initSearchPath (← findSysroot)",
    `  let chalEnv ← importModules #[{ module := ${leanNameExpr(parsedConfig.challenge_module)} }] {}`,
    `  let solEnv ← importModules #[{ module := ${leanNameExpr(parsedConfig.solution_module)} }] {}`,
    `  let targets : List Name := ${theoremsLean}`,
    `  let permitted : List Name := ${axiomsLean}`,
    "  let mut failed := false",
    "  for thm in targets do",
    "    match chalEnv.find? thm, solEnv.find? thm with",
    "    | some cInfo, some sInfo =>",
    "      if cInfo.levelParams != sInfo.levelParams || cInfo.type != sInfo.type then",
    '        IO.eprintln s!"STATEMENT_MISMATCH: {thm} type in solution does not match challenge"',
    "        failed := true",
    "      else",
    '        let (axs, _) ← Core.CoreM.toIO (Lean.collectAxioms thm) { fileName := "<audit>", fileMap := default } { env := solEnv }',
    "        let bad := axs.toList.filter (fun ax => !permitted.contains ax)",
    "        if !bad.isEmpty then",
    '          IO.eprintln s!"FORBIDDEN_AXIOMS: {thm} depends on {bad}"',
    "          failed := true",
    "        else",
    '          IO.println s!"DIAGNOSTIC_THEOREM_OK: {thm} axioms={axs.toList}"',
    "    | none, _ =>",
    '      IO.eprintln s!"MISSING_CHALLENGE_THEOREM: {thm}"',
    "      failed := true",
    "    | _, none =>",
    '      IO.eprintln s!"MISSING_SOLUTION_THEOREM: {thm}"',
    "      failed := true",
    "  return if failed then 1 else 0",
    "",
    "#eval do",
    "  let code ← main",
    "  if code != 0 then throw (IO.userError s!\"Diagnostic check failed (exit {code})\")",
  ].join("\n");

  try {
    fs.writeFileSync(auditFile, `${leanSrc}\n`, "utf8");
    const envRes = spawnSync(lakeBin, ["env", "lean", auditFile], {
      cwd: projectDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: timeoutMs,
      windowsHide: true,
    });
    if (envRes.error) {
      return {
        exitCode: 2,
        receipt: {
          ...baseReceipt,
          checker_policy: "windows-diagnostic-lean-env",
          diagnostic_note: envRes.error.message,
          result: "unavailable",
          sandbox: "none",
        },
        stderr: envRes.error.message,
        stdout: "",
      };
    }
    const ok = envRes.status === 0;
    return {
      exitCode: ok ? 0 : 1,
      receipt: {
        ...baseReceipt,
        checker_policy: "windows-diagnostic-lean-env",
        diagnostic_note:
          "Non-authoritative Windows local kernel environment check (use Linux Bubblewrap CI for authoritative acceptance).",
        result: ok ? "diagnostic_pass" : "diagnostic_fail",
        sandbox: "none",
      },
      stderr: envRes.stderr || "",
      stdout: envRes.stdout || "",
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

  const code = res.status ?? 2;
  if (
    code === 2 &&
    process.platform === "win32" &&
    mode === "diagnostic" &&
    !useSandbox &&
    flags["allow-inadvisable-no-sandbox"] &&
    !challengeExportPath &&
    !flags["lake-bin"] &&
    /needs `git` on PATH/i.test(`${res.stdout || ""}\n${res.stderr || ""}`)
  ) {
    return runWindowsDiagnosticLeanEnv({
      baseReceipt,
      lakeBin,
      parsedConfig,
      projectDir,
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 600_000,
    });
  }
  let result;
  let exitCode;
  if (code === 0) {
    result = mode === "authoritative" && useSandbox ? "accepted" : "diagnostic_pass";
    exitCode = 0;
  } else if (code === 1) {
    result = mode === "authoritative" && useSandbox ? "rejected" : "diagnostic_fail";
    exitCode = 1;
  } else {
    result = "unavailable";
    exitCode = 2;
  }

  const receipt = {
    ...baseReceipt,
    result,
    sandbox: useSandbox ? "bubblewrap" : "none",
  };
  return { exitCode, receipt, stderr: res.stderr || "", stdout: res.stdout || "" };
}

function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    printHelp();
    return;
  }
  const { flags } = parsed;
  const { exitCode, receipt, stderr, stdout } = runLeanCheck(flags);

  if (flags["output-receipt"]) {
    const outPath = path.resolve(flags["output-receipt"]);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  }

  if (stdout.trim()) process.stdout.write(`${stdout.trim()}\n`);
  if (stderr.trim()) process.stderr.write(`${stderr.trim()}\n`);
  process.stdout.write(
    `LEAN_VERIFY_RESULT result=${receipt.result} scope=${receipt.proof_scope} sandbox=${receipt.sandbox} policy=${receipt.checker_policy} theorems=${receipt.theorem_names.join(",")}\n`,
  );
  process.exit(exitCode);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`ERROR: ${err?.message || String(err)}\n`);
    process.exit(2);
  }
}
