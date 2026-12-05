---
name: evidence-commit
description: >-
  Partition dirty working-tree changes into software-engineering-grade atomic commits
  and create commits backed by tree-bound verbatim Before/After execution logs, causal
  rationale, and UI visual proof. Use whenever deciding whether/how to git commit,
  splitting or coalescing diffs, committing a bugfix or UI change with empirical proof,
  or invoking /evidence-commit.
---

# Evidence Commit

1. **Atomic Git Staging:** Inspect `git status --short` and `git diff --cached`. Stage explicit hunks or files with native `git add` / `git add -p` (never `git add .`). Split behavior-preserving refactors from behavioral fixes; keep callers and tests in the same commit as their change.
2. **Obvious in Code, Zero Slop Prose:** Make intent self-evident in code and test names. Pass a concise single-line `-m "<subject>"` with **no body prose** when the diff and test speak for themselves; add a short second `-m "<note>"` only for external constraints invisible in code.
3. **Single-Shot Tree-Bound Verification:** Commit via [proof_commit.mjs](./scripts/proof_commit.mjs) so checks execute against frozen `T = git write-tree` in a clean temp checkout (never dirty `cwd`; pass `--mode workspace` only when untracked local dependencies require it), bugfixes prove `Red -> Green` against `HEAD`, and visual changes attach `Before | After` PNG/MP4 media.

```bash
# Bugfix: mounts staged test onto parent HEAD (must fail), then verifies staged tree T (must pass)
node <skill-dir>/scripts/proof_commit.mjs commit \
  -m "fix(parser): allow zero quantity" \
  --overlay tests/parser.test.mjs \
  -- node --test tests/parser.test.mjs

# Feature / refactor / chore: verifies frozen staged tree T in isolated snapshot
node <skill-dir>/scripts/proof_commit.mjs commit \
  -m "refactor(parser): extract token cursor" \
  -- node --test tests/parser.test.mjs

# Stateless GitHub PR dashboard & clean-room range replay from Git commit objects
node <skill-dir>/scripts/proof_commit.mjs publish-pr --base main
node <skill-dir>/scripts/proof_commit.mjs reverify --base main --head HEAD
```

Run `node <skill-dir>/scripts/proof_commit.mjs --help` for `--red-green`, `--diff-output`, `--quote`, `--ui-after`, and provenance options (or install companion `skills/evidence-commit-lean` for Lean 4 `lake comparator` proofs).
