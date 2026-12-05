# Lean 4 Formal-Proof Trust Contract (`evidence-commit-lean`)

## 1. Three Independent Correctness Questions

Lean 4 kernel checking directly answers **only the first question**:
1. **Is the formal proof valid under the configured axiom allowlist?** → Verified by Lean's kernel and optional `--paranoid` independent checkers (`leanchecker-paranoid`, `lean4lean`, `nanoda`, `con-leche`, `con-ron` in Lean 4.36.0+).
2. **Does the proved proposition match the intended specification?** → Requires comparing the untrusted candidate against an **independently approved challenge closure** (`lake comparator --challenge-from-export`).
3. **Does the deployed runtime program satisfy that formal specification?** → Even pure Lean code has an implementation gap (`@[implemented_by]`, FFI, runtime numeric representations, different entry points). Non-Lean code (Python/Rust/JS/C++) additionally requires separate empirical differential or property tests recorded as execution evidence.

---

## 2. Honest `proof_scope` Taxonomy

`verify_lean.mjs` accepts **only** three explicit scopes (unrestricted `"implementation"` is intentionally rejected):

| `proof_scope` | Meaning | Additional Evidence Expected |
| :--- | :--- | :--- |
| `mathematical_model` | Proves a property of an abstract mathematical model or algorithm | For non-Lean production code, pair with empirical differential/property tests via `proof_commit.mjs commit` |
| `lean_definition` | Proves a property of a specified Lean definition | Audit runtime entry points, FFI, and `@[implemented_by]` overrides separately |
| `implementation_refinement` | Establishes a formal refinement relation between an implementation representation and its specification | Document the extraction/compilation trust boundary |

---

## 3. Trusted Challenge Closure (Stopping Specification Substitution)

An immutable Git parent commit `P` is **not** automatically trustworthy—if an agent authored both a weakened `Spec.lean` in Commit A (`def Correct := True`) and a trivial proof in Commit B, comparing Commit B against Commit A succeeds vacuously.

The trusted challenge must originate from an **independently approved revision** `S` (e.g., a Specification PR merged to a protected branch) and cover its complete trust closure:
- `Spec.lean` and **all transitive specification imports**
- `comparator.json` (`challenge_module`, `solution_module`, non-empty unique `theorem_names`, minimal explicit `definition_names` holes, default-deny `permitted_axioms` subset of `["propext", "Quot.sound", "Classical.choice"]`)
- `lean-toolchain` (pinned exact tested version, e.g., `leanprover/lean4:v4.36.0`)
- `lakefile.toml` / `lakefile.lean`, `lake-manifest.json`, and resolved dependencies
- Trusted verifier binaries and workflow outside candidate control

Keep `sorry`-backed challenge declarations isolated so candidate proofs cannot import placeholder lemmas. Never accept candidate-supplied `--solution-from-export` files as proof that candidate source code matches the export.

---

## 4. Platform & Sandbox Policy

| Environment | Permitted Mode | Receipt `result` Values |
| :--- | :--- | :--- |
| Protected Linux CI with verified working `bwrap` | `--mode authoritative` | `accepted`, `rejected`, `unavailable` |
| WSL2 with verified working `bwrap` | `--mode diagnostic` (or local `authoritative` with caveats on host mounts) | `diagnostic_pass`, `diagnostic_fail`, `unavailable` |
| Native Windows / macOS (no `bwrap`) | `--mode diagnostic --allow-inadvisable-no-sandbox` only | `diagnostic_pass`, `diagnostic_fail`, `unavailable` |

- `verify_lean.mjs` **never** silently falls back to `--inadvisably-no-sandbox`.
- In `--mode authoritative`, `--challenge-export`, `--challenge-commit`, `--trusted-toolchain`, `--trusted-manifest`, and `--trusted-lakefile` are mandatory, pre-existing `.lake/` build caches and dual `lakefile.toml`/`lakefile.lean` files are rejected, binary overrides (`--lake-bin`, `--bwrap-bin`, `COMPARATOR_BWRAP`) are rejected, `ELAN_TOOLCHAIN` is pinned explicitly, and missing/non-functional Bubblewrap exits `2` (`result: "unavailable"`).
- On native Windows where upstream Lean 4.36.0's `lake comparator` cannot resolve POSIX `git` on `PATH`, explicit `--mode diagnostic --allow-inadvisable-no-sandbox` runs a non-authoritative local Lean kernel environment audit (`checker_policy: "windows-diagnostic-lean-env"`, checking `ConstantInfo.type`, transitive specification definition closure, and `Lean.collectAxioms`) and **never** emits `result: "accepted"`.
- Protected CI must use a pinned Ubuntu runner (`ubuntu-24.04`), `permissions: { contents: read }`, `persist-credentials: false`, clean `.lake`, functional `bwrap` preflight, and never run untrusted PR code inside `pull_request_target`. Because GitHub executes `pull_request` workflows from the PR merge ref, protect `.github/workflows/**` with **GitHub Rulesets (Required Workflows from a protected ref)** or **CODEOWNERS + Require review from Code Owners** so a candidate PR cannot weaken `lean-verify.yml`. See [lean-verify.yml](../templates/lean-verify.yml).
