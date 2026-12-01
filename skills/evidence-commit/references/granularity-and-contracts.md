# Commit Granularity Rubric & Tree-Bound Evidence Specification

## 1. Operational Granularity Matrix

| Scenario | Decision | Operational Test |
| :--- | :--- | :--- |
| **Helper extraction followed by bugfix** | **Split if reusable; merge if throwaway** | If the extraction eliminates duplication, preserves behavior on identical inputs, and would remain valuable even if the bugfix were reverted, commit `refactor` first, then `fix`. If the split invents an artificial intermediate signature immediately replaced in the next commit, keep together. |
| **Function signature change across 6 callers + types + tests** | **Single commit** | Acceptance criterion: the new contract holds everywhere. Omitting any caller breaks build/tests and violates bisectability. |
| **Bugfix + repo-wide auto-formatting** | **Split or drop formatting** | Formatting masks behavioral lines during review and breaks targeted `git revert` / `git blame`. |
| **TDD (write failing test -> write implementation)** | **Capture Red as `Before`, commit Green together** | Use the failing run as `Before` evidence (`--overlay`), then commit implementation + regression test as one complete fix commit. (Standalone characterization tests that already pass on `HEAD` may be committed independently.) |
| **Lockfile, codegen, or schema sync caused by a change** | **Same commit as its cause** | If a clean checkout of `T` would fail install, drift on codegen, or break contract checks without the generated file, include it. Unrelated dependency upgrades belong in their own commit. |
| **Multi-step database / protocol migration** | **Split by deployable compatibility states** | Commit 1: additive schema; Commit 2: dual-read/write migration; Commit 3: drop legacy field—each independently verifiable. |
| **Typo in published docs vs typo in uncommitted feature** | **Context-dependent** | Fixing a broken published install command is a complete user-visible `docs` fix; fixing a typo in code not yet committed folds into that feature commit. |
| **Multi-commit feature stack** | **Ordered atomic prefixes** | Every prefix commit must leave the repo buildable and passing tests (e.g., Commit 1: standalone local CLI + tests; Commit 2: remote GitHub PR publisher + tests). Prefer merge commits or fast-forward merges when landing stacks if you want original `commit_oid`, `parent_oid`, and `Evidence-ID` bindings preserved intact on `main` (rebasing preserves trailer text while rewriting `parent_oid`/`commit_oid`; squash-merging retains the PR report body on GitHub while collapsing individual commit objects). |

---

## 2. Why Tree-Bound Snapshot Verification Matters

Validating the working directory (`cwd`) and then running `git commit` has three classic failure modes:
1. **Unstaged Fix Trap:** A bug is fixed on disk, tests pass in `cwd`, and `git commit` records the broken staged index `T` alongside genuine passing logs.
2. **Hidden Flag Drift:** Files marked `assume-unchanged` (`h`) or `skip-worktree` (`S`) appear clean under `git diff --quiet` while diverging on disk from `T = git write-tree`.
3. **Skipped Test False Positive:** Test runners exit `0` when all selected tests are marked `SKIP` or `TODO` (`# pass 0`).

`proof_commit.mjs` guards against these failure modes:
- Freezes `P = rev-parse HEAD` (`null` on unborn root) and `T = git write-tree`.
- Materializes `T` (and `P` + declared `--overlay` test files for `Before`) using a private `GIT_INDEX_FILE` (`git read-tree` + `git checkout-index --all --prefix=...`) into `os.tmpdir()` **outside** the repository tree so ESM/Python module resolution cannot accidentally climb into parent directories.
- Rejects `After` runs with zero passing assertions or selected `SKIP`/`TODO`-only lines.
- Invokes `git commit --cleanup=verbatim -F <msg>` (with no path arguments) and immediately inspects `git cat-file commit HEAD` to confirm `tree === T`, `parent === P`, and unique `Evidence-ID`.

---

## 3. Canonical `Evidence-ID` Specification (`schema_version: 1` / `2`)

`Evidence-ID` is `sha256:<hex>` of the UTF-8 canonical JSON serialization (keys sorted lexicographically at every object level, `quotes` and `overlay` arrays in recorded order, `reviewers` sorted canonically, no whitespace, `null` for absent root parent, omitting `evidence_id`, `commit_oid`, and post-commit remote URLs). Commits without v2 optional fields (`reviewers`, `no_ui_impact_reason`, `ui.notes`) use `schema_version: 1`; commits recording any of those fields use `schema_version: 2`:

```json
{
  "after": {
    "argv_display": "node --test tests/example.test.mjs",
    "exit_code": 0,
    "mode": "snapshot",
    "quotes": [
      { "end_byte": 42, "line": 3, "start_byte": 12, "stream": "stdout", "text": "ok 1 - accepts zero" }
    ],
    "stderr_sha256": "...",
    "stdout_sha256": "..."
  },
  "before": null,
  "case_name": "Zero quantity accepted",
  "overlay": [],
  "parent_oid": null,
  "reviewers": [
    { "harness": "Antigravity CLI", "model": "claude-opus-5-5-high" }
  ],
  "schema_version": 2,
  "scope": "parser",
  "tree_oid": "...",
  "type": "feat",
  "ui": null,
  "verification_mode": "snapshot"
}
```
*(When no `--reviewed-by`, `--no-ui-impact`, or `ui.notes` values are recorded on a commit, those keys are omitted and `schema_version: 1` is emitted so v1 canonical digests remain 100% backwards-compatible. When `--reviewed-by` is provided, printable-ASCII entries (up to 16) are sorted deterministically on `(model.toLowerCase(), harness.toLowerCase())` (preferring lowercase model identifiers on case-only ties) and deduplicated case-insensitively on `(model, harness)` independent of argument order, rendered as `AI-Reviewed-By: <model> via <harness>` in the Git commit trailer, and rendered as ``- **AI-Reviewed-By:** `<model>` via `<harness>` `` in the commit section of the GitHub PR verification report. Branch-level reviews passed to `publish-pr --reviewed-by` are stored locally under `<git-common-dir>/proof-commit/pr/<headOid>.json` keyed by `host/owner/repo#baseBranch` and rendered as ``- **Branch AI-Reviewed-By:** `<model>` via `<harness>` _(self-attested)_``.)*

### Verbatim Quote Integrity & Privacy Rules
- Every `  | <line>` in the commit message corresponds to exact bytes `[start_byte, end_byte)` in the captured stream (excluding `\r\n` or `\n`), with **no** `.trim()`, tab substitution, or silent `[REDACTED]` mutation.
- Lines containing ANSI escape codes (`\x1b`), bare `\r` carriage-return overwrites, invalid UTF-8, normalized local home-directory paths (`os.homedir()`), or high-confidence credential tokens (`ghp_...`, `gho_...`, `github_pat_...`, `sk-...` >= 20 chars, `AKIA...`, private key headers) cause commit assembly to **hard-fail** without printing the sensitive value to logs.

---

## 4. Typed Evidence Guarantees & Trust Boundaries

**Content binding (`Evidence-ID`) and claim verification are orthogonal.** Including a hash in `Evidence-ID` proves byte integrity relative to the stored canonical payload; it does not automatically establish semantic adequacy or general correctness.

| Evidence Type | Mechanically Established | Not Established |
| :--- | :--- | :--- |
| **Execution log** | Exact captured `stdout`/`stderr` bytes and exit code from frozen snapshot | Test adequacy or absence of trivial/mocked assertions |
| **Tree-bound source quote** | Exact raw Git blob bytes and line coordinates at frozen `P` or `T` | Semantic accuracy of the author's prose explanation |
| **Screenshot / MP4 video** | Attachment SHA-256 digest and bounded container-profile validity | That the recording was genuinely captured from revision `T` |
| **AI provenance trailers** | Integrity of recorded attribution and declared review target `(P, T)` | Model identity or session independence (always `self-attested`) |
| **Mermaid PR diagram** | Nothing semantic (illustrative PR documentation only) | Correspondence with real control or data flow |
| **Lean 4 formal proof** | Required theorems pass pinned kernel + axiom policy against a trusted challenge | Informal requirement fidelity or non-Lean runtime equivalence |

### Isolation, Atomicity & Portability Boundaries
- **Snapshot isolation vs. hermetic sandboxing:** `--mode snapshot` isolates the filesystem tree from unstaged working-tree edits, but is **not** an OS/network security sandbox against hostile code. Reserve stronger claims (`hermetic`, `sandboxed`) for modes that enforce OS/network isolation.
- **Post-commit drift detection:** `proof_commit.mjs commit` verifies `git cat-file commit HEAD` immediately after committing (`tree === T`, `parent === P`, exact message bytes). If a hook mutates the commit, `proof_commit.mjs` fails closed and refuses to certify it as a valid evidence commit.
- **Portability contract:** A fresh clone months later retains **Git-native permanent verifiability** for commit trailers (`Evidence-Schema`, `Evidence-ID`, `Code-Quote`, `AI-*`, `UI-Evidence`) and exact source blobs in Git history. Full **bundle verifiability** (raw `stdout`/`stderr` logs, local `manifest.json`, optional bound notes, hosted media bytes) relies on locally retained bundles under `<git-common-dir>/proof-commit/` or the published revision-bound GitHub PR report.

---

## 5. Mermaid Diagrams in Pull Requests (Illustrative Only)

Use Mermaid fenced blocks (` ```mermaid `) **only in GitHub PR descriptions** when explaining non-trivial architecture, state transitions, or control/data flow:

- **Never emit Mermaid into Git commit messages or `Evidence-ID`.** Plain `git log` does not render Mermaid, and diagrams may legitimately be refined during PR discussion without amending commit history.
- **Always separate illustration from verified evidence:** Place diagrams under an explicit PR heading such as `## Explanation (illustrative; not machine-verified)` outside the managed `<!-- evidence-commit-report:start -->` block.
- **Ground diagrams with tree-bound code citations:** Pair non-trivial diagrams with exact `quote-code` references pointing to the committed implementation rather than relying on fragile symbol-existence checks (which pass even when edges invert real execution order).
