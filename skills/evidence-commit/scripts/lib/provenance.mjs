/**
 * provenance.mjs — Scoped multi-role AI attribution (Decision C, R01–R06, V06).
 * Supports AI-Planned-By, AI-Implemented-By, and AI-Reviewed-By with parent/tree
 * review-target binding and base/head-scoped PR branch attribution (storage_version: 2).
 */

import fs from "node:fs";
import path from "node:path";
import {
  assertGitOid,
  compareContributorOrdinal,
  parseJsonRejectDuplicateKeys,
} from "./canonical.mjs";

export const MAX_CONTRIBUTORS_PER_ROLE = 16;
export const ALLOWED_REVIEW_CONTEXTS = new Set(["separate_session"]);

export function contributorIdentityKey(entry) {
  return `${entry.model.toLowerCase()}\0${entry.harness.toLowerCase()}`;
}

export function normalizeV3ContributorsRole(entries = [], roleName, parseSpecFn) {
  if (!Array.isArray(entries)) {
    throw new Error(`Invalid ${roleName} contributor list: expected an array.`);
  }
  const flagHint =
    roleName === "planning"
      ? "--planned-by"
      : roleName === "implementation"
        ? "--implemented-by"
        : "--reviewed-by";

  const parsed = entries.map((item) => {
    if (item === null || item === undefined) {
      throw new Error(`Invalid ${flagHint}: entry cannot be null or empty.`);
    }
    if (typeof item === "string") {
      return parseSpecFn(item, flagHint);
    }
    if (typeof item === "object" && !Array.isArray(item)) {
      const base = parseSpecFn(`${item.model ?? ""} via ${item.harness ?? ""}`, flagHint);
      if (roleName !== "review") {
        return base;
      }
      const out = { ...base };
      if (item.review_context !== undefined) {
        if (!ALLOWED_REVIEW_CONTEXTS.has(item.review_context)) {
          throw new Error(
            `Invalid review_context "${item.review_context}": allowed values are ${[...ALLOWED_REVIEW_CONTEXTS].join(", ")}.`,
          );
        }
        out.review_context = item.review_context;
      }
      const hasTree = item.reviewed_tree_oid !== undefined;
      const hasParent = item.reviewed_parent_oid !== undefined;
      if (hasTree !== hasParent) {
        throw new Error(
          "Invalid review entry: reviewed_tree_oid and reviewed_parent_oid must appear together.",
        );
      }
      if (hasTree) {
        out.reviewed_tree_oid = assertGitOid(item.reviewed_tree_oid, "reviewed_tree_oid");
        out.reviewed_parent_oid = assertGitOid(item.reviewed_parent_oid, "reviewed_parent_oid", {
          allowNull: true,
        });
      }
      return out;
    }
    throw new Error(`Invalid ${flagHint} entry type.`);
  });

  // Sort deterministically by ordinal (model, harness) — never localeCompare
  parsed.sort(compareContributorOrdinal);

  // Reject duplicate (model, harness) identities within the same role (V06 / B5)
  const seen = new Set();
  for (const entry of parsed) {
    const k = contributorIdentityKey(entry);
    if (seen.has(k)) {
      throw new Error(
        `Duplicate contributor "${entry.model} via ${entry.harness}" in role "${roleName}" is rejected.`,
      );
    }
    seen.add(k);
  }
  if (parsed.length > MAX_CONTRIBUTORS_PER_ROLE) {
    throw new Error(
      `Too many ${roleName} entries (${parsed.length}); maximum is ${MAX_CONTRIBUTORS_PER_ROLE}.`,
    );
  }
  return parsed;
}

export function formatContributorTrailer(role, entry) {
  if (role === "planning") return `AI-Planned-By: ${entry.model} via ${entry.harness}`;
  if (role === "implementation") return `AI-Implemented-By: ${entry.model} via ${entry.harness}`;
  if (role === "review") return `AI-Reviewed-By: ${entry.model} via ${entry.harness}`;
  throw new Error(`Unknown contributor role "${role}".`);
}

export function formatContributorMarkdown(entry) {
  return `\`${entry.model}\` via \`${entry.harness}\``;
}

export function formatCommitReviewMarkdown(entry, isV3) {
  const base = formatContributorMarkdown(entry);
  if (!isV3) return base;
  if (entry.reviewed_tree_oid) {
    if (entry.review_context === "separate_session") {
      return `${base} _(self-attested; separate session; target parent/tree recorded)_`;
    }
    return `${base} _(self-attested; target parent/tree recorded)_`;
  }
  return `${base} _(self-attested; reviewed revision not recorded)_`;
}

export function assertSameModelReviewSeparation(recordedReviews, implementedList) {
  if (!recordedReviews?.length || !implementedList?.length) return;
  const implKeys = new Set(implementedList.map(contributorIdentityKey));
  for (const rev of recordedReviews) {
    if (implKeys.has(contributorIdentityKey(rev)) && rev.review_context !== "separate_session") {
      throw new Error(
        `Reviewer "${rev.model} via ${rev.harness}" matches an implementation contributor; pass \`--context separate_session\` to \`record-review\` if an isolated review session actually audited this change.`,
      );
    }
  }
}

export function loadLocalPrContributors(
  commonDir,
  qualifiedRepoKey,
  baseBranch,
  headOid,
  currentBaseOid,
  parseSpecFn,
) {
  const empty = {
    contributors: { implementation: [], planning: [], review: [] },
    reviewTargetRecorded: false,
  };
  if (!/^[0-9a-f]{40,64}$/.test(headOid)) return empty;
  const prStateFile = path.join(commonDir, "proof-commit", "pr", `${headOid}.json`);
  if (!fs.existsSync(prStateFile)) return empty;

  let data;
  try {
    data = parseJsonRejectDuplicateKeys(
      fs.readFileSync(prStateFile, "utf8"),
      `pr_state:${headOid.slice(0, 12)}`,
    );
  } catch {
    throw new Error(
      `Corrupted local PR contributor state at ${prStateFile}; pass --clear-contributors or --clear-reviewers to reset.`,
    );
  }
  if (data.head_oid !== headOid || !data.entries || typeof data.entries !== "object") {
    throw new Error(`Corrupted local PR contributor state at ${prStateFile}.`);
  }
  const slotKey = `${qualifiedRepoKey.toLowerCase()}#${baseBranch}`;
  const rawEntry = data.entries[slotKey];
  if (!rawEntry) return empty;

  // Backwards-compatible read of v1 storage format (plain array of reviewers)
  if (Array.isArray(rawEntry)) {
    return {
      contributors: {
        implementation: [],
        planning: [],
        review: normalizeV3ContributorsRole(rawEntry, "review", parseSpecFn),
      },
      reviewTargetRecorded: false,
    };
  }

  if (data.storage_version !== 2 || typeof rawEntry !== "object") {
    throw new Error(`Unsupported local PR contributor state format at ${prStateFile}.`);
  }

  // R06: If PR base branch advanced since local branch attribution was saved, invalidate stale comparison entries
  if (rawEntry.base_oid && currentBaseOid && rawEntry.base_oid !== currentBaseOid) {
    return empty;
  }

  const c = rawEntry.contributors || {};
  return {
    contributors: {
      implementation: normalizeV3ContributorsRole(c.implementation || [], "implementation", parseSpecFn),
      planning: normalizeV3ContributorsRole(c.planning || [], "planning", parseSpecFn),
      review: normalizeV3ContributorsRole(c.review || [], "review", parseSpecFn),
    },
    reviewTargetRecorded: Boolean(rawEntry.review_target_recorded),
  };
}

export function saveLocalPrContributors(
  commonDir,
  qualifiedRepoKey,
  baseBranch,
  headOid,
  baseOid,
  { contributors, reviewTargetRecorded },
  writeFileAtomicFn,
) {
  if (!/^[0-9a-f]{40,64}$/.test(headOid)) return;
  const prDir = path.join(commonDir, "proof-commit", "pr");
  const prStateFile = path.join(prDir, `${headOid}.json`);
  const hasAny =
    contributors.planning.length > 0 ||
    contributors.implementation.length > 0 ||
    contributors.review.length > 0;

  let entries = {};
  if (fs.existsSync(prStateFile)) {
    try {
      const existing = parseJsonRejectDuplicateKeys(
        fs.readFileSync(prStateFile, "utf8"),
        `pr_state:${headOid.slice(0, 12)}`,
      );
      if (existing && existing.head_oid === headOid && existing.entries && typeof existing.entries === "object") {
        entries = { ...existing.entries };
      }
    } catch {
      if (hasAny) {
        throw new Error(
          `Corrupted local PR contributor state at ${prStateFile}; pass --clear-contributors to reset.`,
        );
      }
    }
  }

  const slotKey = `${qualifiedRepoKey.toLowerCase()}#${baseBranch}`;
  if (!hasAny) {
    delete entries[slotKey];
  } else {
    entries[slotKey] = {
      base_oid: baseOid || null,
      contributors: {
        implementation: contributors.implementation,
        planning: contributors.planning,
        review: contributors.review,
      },
      head_oid: headOid,
      review_target_recorded: Boolean(reviewTargetRecorded && contributors.review.length > 0),
    };
  }

  if (Object.keys(entries).length === 0) {
    fs.rmSync(prStateFile, { force: true });
    return;
  }
  fs.mkdirSync(prDir, { recursive: true });
  writeFileAtomicFn(
    prStateFile,
    Buffer.from(
      `${JSON.stringify({ entries, head_oid: headOid, storage_version: 2 }, null, 2)}\n`,
      "utf8",
    ),
  );
}
