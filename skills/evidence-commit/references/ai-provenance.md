# Multi-Role AI Provenance & Review-Target Binding (`schema_version: 3`)

All AI provenance records are **self-attested attribution metadata**—they document who planned, implemented, and independently reviewed a change without pretending that model names alone prove correctness.

## 1. Three Explicit Git Trailers

| Role | Commit Trailer | Recommended Default Scope |
| :--- | :--- | :--- |
| **Planning** | `AI-Planned-By: <model> via <harness>` | **PR / branch level** (or commit level when a single commit owns a standalone architecture decision) |
| **Implementation** | `AI-Implemented-By: <model> via <harness>` | **Commit level** |
| **Independent Review** | `AI-Reviewed-By: <model> via <harness>` | **Commit level** (via `record-review`) for atomic changes; **PR level** (via `publish-pr --reviewed-base --reviewed-head`) for the integrated branch |

Never use Git's `Co-authored-by:` trailer for AI role attribution.

---

## 2. Preventing Accidental Stale Reviews (`record-review`)

Passing `--reviewed-by` directly at commit time cannot detect if the staged tree mutated after the reviewer finished. For v3 commits, bind every independent commit review to the exact `(parent_oid, tree_oid)` pair the reviewer actually examined:

```bash
# 1. Expose the active run's frozen parent & tree OIDs for the reviewer to inspect and return
node <skill-dir>/scripts/proof_commit.mjs inspect --run

# 2. Record the review using the explicit (parent, tree) OIDs returned by the reviewer
node <skill-dir>/scripts/proof_commit.mjs record-review \
  --by "claude-opus-5-5-high via Antigravity CLI" \
  --tree <reviewed-tree-oid> \
  --parent <reviewed-parent-oid|none> \
  --context separate_session
```

- `--tree` and `--parent` are **mandatory** (`--parent none` is valid only on an unborn root commit); `record-review` never defaults silently to the live staged tree.
- Both `record-review` and `commit` enforce `(P_r, T_r) === (P_frozen, T_frozen) === (P_live, T_live)`. Editing the staged tree or rebasing onto a different parent after review hard-fails commit assembly until a fresh review is recorded.
- If a recorded reviewer matches an `--implemented-by` `(model, harness)` identity, `--context separate_session` is required to declare that an isolated session conducted the review.
- Legacy `commit --reviewed-by` remains supported for v2 compatibility and never fabricates `reviewed_tree_oid`; inside a v3 commit it is rendered transparently as `self-attested; reviewed revision not recorded`.
- Clear recorded reviews on the active run via `proof_commit.mjs record-review --clear`.

---

## 3. Recording Multi-Role Attribution on Commits & PRs

### Commit Level
```bash
node <skill-dir>/scripts/proof_commit.mjs commit \
  --type feat \
  --scope parser \
  --title "extract exact blob code quotes" \
  --why "..." \
  --planned-by "gpt-6-pro via ChatGPT Web" \
  --implemented-by "gemini-4-neon-xhigh via Antigravity"
```

### Pull Request / Branch Level (`publish-pr`)
```bash
node <skill-dir>/scripts/proof_commit.mjs publish-pr \
  --base main \
  --planned-by "gpt-6-pro via ChatGPT Web" \
  --planned-by "gemini-4-neon-xhigh via Antigravity" \
  --reviewed-by "claude-opus-5-5-high via Antigravity CLI" \
  --reviewed-base <verified-base-oid> \
  --reviewed-head <verified-head-oid>
```

- `--reviewed-base` and `--reviewed-head` must appear together with `--reviewed-by` and must match the verified PR comparison pair (`effectiveBaseOid`, `headOid`).
- Local PR contributor records (`storage_version: 2`) automatically invalidate when either `headOid` **or** the verified comparison `baseOid` advances.
- Reset local branch provenance with `--clear-reviewers` (reviews only) or `--clear-contributors` (all roles); clear flags cannot be combined with add flags in the same invocation.
- Commit-level reviewers are never collapsed into a heading claiming integrated PR review.
