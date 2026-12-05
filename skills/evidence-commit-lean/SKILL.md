---
name: evidence-commit-lean
description: >-
  Run pinned Lean 4 lake comparator verification against a trusted formal challenge
  and produce structured formal-proof receipts for evidence-commit runs. Use when
  certifying mathematical lemmas, Lean definitions, or formal invariants.
---

# Evidence Commit — Lean 4 Companion (`lake comparator`)

Formal verification establishes that named Lean 4 theorems match an **independently approved challenge specification**, depend only on standard axioms (`propext`, `Quot.sound`, `Classical.choice`), and pass Lean's kernel (plus `--paranoid` multi-kernel checkers when enabled).

Never treat plain `lake build` or `lake check` exit code `0` as proof that the intended specification was established—an unverified proof can use `sorry`, custom axioms, or rewrite a weakened specification (`def Correct := True`).

## Two-Tier Cross-Platform Verification Model
1. **Tier 1 — Local Dev Diagnostics (`--mode diagnostic`, Windows/macOS/WSL2):**
   Runs `lake comparator` locally (via WSL2 Bubblewrap when available, or explicit `--allow-inadvisable-no-sandbox` on native Windows/macOS). Emits `result=diagnostic_pass` / `diagnostic_fail`—never claims authoritative sandboxed acceptance.
2. **Tier 2 — Authoritative Merge Gate (`--mode authoritative`, Protected Linux CI):**
   Runs on a pinned Ubuntu workflow (`templates/lean-verify.yml`) with preflighted Bubblewrap (`bwrap`), clean `.lake`, pinned `lean-toolchain` (`>= v4.35.0`), and a trusted challenge exported from an independently approved commit. Fails closed (`result=unavailable`, exit `2`) if Bubblewrap is missing.

## Usage With `evidence-commit`
```bash
# Authoritative Linux / protected-CI run (trusted closure must live outside candidate control)
node <core-skill-dir>/scripts/proof_commit.mjs commit \
  -m "feat(proof): prove add_zero_demo under trusted challenge" \
  -- node <lean-skill-dir>/scripts/verify_lean.mjs check \
    --config /trusted/comparator.json \
    --challenge-export /trusted/challenge.ndjson \
    --challenge-commit <approved-base-commit-oid> \
    --trusted-toolchain /trusted/lean-toolchain \
    --trusted-manifest /trusted/lake-manifest.json \
    --trusted-lakefile /trusted/lakefile.toml \
    --proof-scope mathematical_model \
    --paranoid \
    --mode authoritative

# Local Windows / macOS diagnostic run (explicitly non-authoritative)
node <lean-skill-dir>/scripts/verify_lean.mjs check \
  --config ./comparator.json \
  --proof-scope mathematical_model \
  --mode diagnostic \
  --allow-inadvisable-no-sandbox
```

> **Trust boundary note:** Running `--mode authoritative` locally only carries merge-gate authority when the `/trusted/*` files and workflow are isolated from the candidate agent. For real merge gating, use [templates/lean-verify.yml](./templates/lean-verify.yml) protected by GitHub Rulesets (Required Workflows) or `CODEOWNERS` review on `.github/workflows/**`.

For full trust-closure rules, specification-substitution defenses, `proof_scope` semantics (`mathematical_model` | `lean_definition` | `implementation_refinement`), and protected CI hardening, read [formal-proof-contract.md](./references/formal-proof-contract.md).
