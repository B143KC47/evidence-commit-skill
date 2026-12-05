<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/hero-light.svg">
  <img alt="Evidence Commit — Stateless, single-shot tree-bound commit verification for coding agents" src="./assets/hero-light.svg" width="100%">
</picture>

<p>
  <a href="https://github.com/B143KC47/evidence-commit-skill/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/B143KC47/evidence-commit-skill/actions/workflows/ci.yml/badge.svg"></a>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-C96442.svg"></a>
  <a href="#3-single-shot-quick-start"><img alt="Node.js >= 20.15" src="https://img.shields.io/badge/Node.js-%3E%3D20.15-157347.svg"></a>
  <a href="./skills/evidence-commit/scripts/proof_commit.mjs"><img alt="Dependencies: 0" src="https://img.shields.io/badge/Dependencies-0-1D4ED8.svg"></a>
  <a href="#2-install-75-idle-tokens"><img alt="Idle Metadata: ~75 Tokens" src="https://img.shields.io/badge/Idle_Metadata-~75_Tokens-57534E.svg"></a>
</p>

<p>
  <strong>English</strong> · <a href="./docs/README.zh-CN.md">简体中文</a>
</p>

</div>

---

**Evidence Commit** is a **stateless, single-shot commit verifier & PR publisher** ([`proof_commit.mjs`](./skills/evidence-commit/scripts/proof_commit.mjs) + ~38-line [`SKILL.md`](./skills/evidence-commit/SKILL.md), zero npm dependencies) built around **The Bitter Lesson in Agent Harnesses**:

- **Thin on orchestration & prose:** Use native `git add` / `git add -p`. Make intent obvious in code and test names instead of dumping AI-generated `--why` essays into `git log`.
- **Thick on physical verification:** Freeze `P = HEAD` and `T = git write-tree`, run probes inside isolated `os.tmpdir()` checkouts so unstaged workspace edits cannot fake a pass, prove `Red -> Green` on bugfixes, and replay any commit stack on a fresh clone with zero `.git/` sidecar state.

---

## Launch Film — Why Commits Need Executable Proof

https://github.com/user-attachments/assets/eace25a5-b892-4e14-9f8f-736ac110578a

*1080p · BT.709 · Sound on (VSCO 2 CE CC0, Freesound CC0, coastal surf by Luftrum CC BY 3.0).*

---

## 1. Design Philosophy: Meter, Not Cage

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/granularity-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/granularity-light.svg">
  <img alt="Atomic granularity and single-shot verification" src="./assets/granularity-light.svg" width="100%">
</picture>

| Failure Mode | Raw `git commit` | `evidence-commit` (Code-Obvious v4) |
| :--- | :--- | :--- |
| **Unstaged Fix Drift** | Tests pass in dirty `cwd`; `git commit` records broken index `T`. | Checks out frozen `T = git write-tree` into `os.tmpdir()` before running `<cmd>`. |
| **Tautological Regression Test** | New test passes `exit 0` even without the fix. | `--overlay <test>` mounts the test onto `HEAD` (`P`) and requires `Before` to fail first. |
| **Unstructured Prose Liability** | Multi-paragraph AI rationalizations rot and pollute `git log`. | Zero mandatory prose; concise `-m "<subject>"` + 6-line replayable `Verified` receipt. |
| **Local State Lock-In** | Sidecar `.git/` bundles vanish on `git push` / `git clone`. | 100% stateless `reverify` and `publish-pr` directly from Git commit objects. |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/pipeline-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/pipeline-light.svg">
  <img alt="Stateless commit, CI replay, and GitHub PR pipeline" src="./assets/pipeline-light.svg" width="100%">
</picture>

```text
fix(validator): reject negative order quantity

Verified (snapshot, linux):
  overlay: tests/validator.test.mjs
  before (exit 1): 'node' '--test' 'tests/validator.test.mjs'
    | ✖ rejects negative order quantity (1.8ms)
  after (exit 0): 'node' '--test' 'tests/validator.test.mjs'
    | ✔ rejects negative order quantity (1.1ms)
    | ℹ pass 4
```

---

## 2. Install (~75 Idle Tokens)

```bash
npx skills add B143KC47/evidence-commit-skill
```

Or copy `skills/evidence-commit` into `.agents/skills/`, `~/.codex/skills/`, or `~/.claude/skills/` and add one routing line to `AGENTS.md` / `CLAUDE.md`:

```markdown
- Before any `git commit`, load and follow the `evidence-commit` skill.
```

---

## 3. Single-Shot Quick Start

```bash
# 1. Stage atomic changes with native git (supports git add -p hunk staging)
git add src/validator.mjs tests/validator.test.mjs

# 2. Prove Red -> Green on frozen P -> T and commit in a single call
node .agents/skills/evidence-commit/scripts/proof_commit.mjs commit \
  -m "fix(validator): reject negative order quantity" \
  --overlay tests/validator.test.mjs \
  -- node --test tests/validator.test.mjs

# 3. Replay every commit in clean snapshots from Git objects alone (CI / fresh clone)
node .agents/skills/evidence-commit/scripts/proof_commit.mjs reverify --base main --head HEAD

# 4. Publish PR Review Map (#diff anchors + adaptive PNG/MP4 media + <details> receipts)
git push -u origin fix/negative-quantity
node .agents/skills/evidence-commit/scripts/proof_commit.mjs publish-pr --base main
```

Optional inline flags on `commit`: `--red-green`, `--diff-output`, `--quote T:src/validator.mjs@rejectNegative`, `--ui-before b.mp4 --ui-after a.mp4` (H.264 `avc1` `<= 10 MB` or PNG/JPEG/WebP, viewport auto-detected from binary headers). For Lean 4 `lake comparator` formal proofs, see [`skills/evidence-commit-lean`](./skills/evidence-commit-lean/SKILL.md).

---

## 4. Tests & Agent Evals

```bash
node --test tests/*.test.mjs
node evals/run_ab_eval.mjs --help
```

---

## License

Released under the [MIT License](./LICENSE).
