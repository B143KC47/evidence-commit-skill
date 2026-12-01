/**
 * canonical.mjs — Versioned immutable canonicalization & strict validation (v1 / v2 / v3).
 * Zero external dependencies. Freezes v1/v2 behavior byte-for-byte while enforcing
 * strict typing, duplicate-key rejection, and explicit absence policies for v3.
 */

import crypto from "node:crypto";

export const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const EVIDENCE_ID_RE = /^sha256:[0-9a-f]{64}$/;

const ALLOWED_TYPES = new Set([
  "feat",
  "fix",
  "refactor",
  "perf",
  "ui",
  "docs",
  "test",
  "chore",
]);
const ALLOWED_MODES = new Set(["snapshot", "workspace"]);
const ALLOWED_IMAGE_FORMATS = new Set(["png", "jpeg", "webp"]);
const ALLOWED_VIDEO_FORMATS = new Set(["mp4"]);
const ALLOWED_CONTRIBUTOR_ROLES = new Set(["planning", "implementation", "review"]);
const ALLOWED_REVIEW_CONTEXTS = new Set(["separate_session"]);

const V3_ALLOWED_TOP_KEYS = new Set([
  "after",
  "before",
  "case_name",
  "contributors",
  "no_ui_impact_reason",
  "overlay",
  "parent_oid",
  "schema_version",
  "scope",
  "source_quotes",
  "tree_oid",
  "type",
  "ui",
  "verification_mode",
]);

export function sha256Hex(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

export function hasUnpairedSurrogate(str) {
  if (typeof str !== "string") return false;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return true;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function assertValidUnicodeString(val, label) {
  if (typeof val !== "string") {
    throw new Error(`Invalid ${label}: expected string.`);
  }
  if (hasUnpairedSurrogate(val)) {
    throw new Error(`Invalid ${label}: contains unpaired UTF-16 surrogate code units.`);
  }
  return val;
}

export function assertSafeNonNegativeInt(val, label) {
  if (
    typeof val !== "number" ||
    !Number.isSafeInteger(val) ||
    Object.is(val, -0) ||
    val < 0
  ) {
    throw new Error(`Invalid ${label}: expected safe non-negative integer.`);
  }
  return val;
}

export function assertSafePositiveInt(val, label) {
  assertSafeNonNegativeInt(val, label);
  if (val <= 0) {
    throw new Error(`Invalid ${label}: expected safe positive integer.`);
  }
  return val;
}

export function assertGitOid(val, label, { allowNull = false } = {}) {
  if (val === null && allowNull) return null;
  if (typeof val !== "string" || !GIT_OID_RE.test(val)) {
    throw new Error(`Invalid ${label}: expected full lowercase Git OID (40 or 64 hex chars).`);
  }
  return val;
}

export function assertSha256Hex(val, label) {
  if (typeof val !== "string" || !SHA256_HEX_RE.test(val)) {
    throw new Error(`Invalid ${label}: expected 64 lowercase hex chars.`);
  }
  return val;
}

/**
 * Strict RFC 8259 JSON parser that rejects duplicate object keys at every nesting depth.
 * Prevents last-value-wins manifest spoofing (V03).
 */
export function parseJsonRejectDuplicateKeys(rawText, label = "JSON") {
  if (typeof rawText !== "string") {
    throw new Error(`Invalid ${label}: expected string input.`);
  }
  let idx = 0;
  const len = rawText.length;

  function skipWs() {
    while (idx < len) {
      const c = rawText.charCodeAt(idx);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) idx += 1;
      else break;
    }
  }

  function parseString() {
    if (rawText.charCodeAt(idx) !== 0x22) {
      throw new Error(`Invalid ${label}: expected '"' at offset ${idx}.`);
    }
    const start = idx;
    idx += 1;
    while (idx < len) {
      const c = rawText.charCodeAt(idx);
      if (c === 0x22) {
        idx += 1;
        return JSON.parse(rawText.slice(start, idx));
      }
      if (c === 0x5c) {
        idx += 2;
        if (idx > len) throw new Error(`Invalid ${label}: truncated escape sequence.`);
        continue;
      }
      if (c < 0x20) {
        throw new Error(`Invalid ${label}: unescaped control character in string at offset ${idx}.`);
      }
      idx += 1;
    }
    throw new Error(`Invalid ${label}: unterminated string.`);
  }

  function parseNumber() {
    const start = idx;
    if (rawText[idx] === "-") idx += 1;
    if (rawText[idx] === "0") {
      idx += 1;
    } else if (rawText[idx] >= "1" && rawText[idx] <= "9") {
      while (idx < len && rawText[idx] >= "0" && rawText[idx] <= "9") idx += 1;
    } else {
      throw new Error(`Invalid ${label}: malformed number at offset ${idx}.`);
    }
    if (rawText[idx] === ".") {
      idx += 1;
      const fracStart = idx;
      while (idx < len && rawText[idx] >= "0" && rawText[idx] <= "9") idx += 1;
      if (idx === fracStart) throw new Error(`Invalid ${label}: malformed fraction at offset ${idx}.`);
    }
    if (rawText[idx] === "e" || rawText[idx] === "E") {
      idx += 1;
      if (rawText[idx] === "+" || rawText[idx] === "-") idx += 1;
      const expStart = idx;
      while (idx < len && rawText[idx] >= "0" && rawText[idx] <= "9") idx += 1;
      if (idx === expStart) throw new Error(`Invalid ${label}: malformed exponent at offset ${idx}.`);
    }
    return JSON.parse(rawText.slice(start, idx));
  }

  function parseValue(depth) {
    if (depth > 64) throw new Error(`Invalid ${label}: exceeds maximum JSON nesting depth.`);
    skipWs();
    if (idx >= len) throw new Error(`Invalid ${label}: unexpected end of input.`);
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
        const key = parseString();
        if (seen.has(key)) {
          throw new Error(`Invalid ${label}: duplicate JSON object key "${key}".`);
        }
        seen.add(key);
        skipWs();
        if (rawText[idx] !== ":") {
          throw new Error(`Invalid ${label}: expected ':' after key "${key}" at offset ${idx}.`);
        }
        idx += 1;
        const val = parseValue(depth + 1);
        Object.defineProperty(obj, key, {
          configurable: true,
          enumerable: true,
          value: val,
          writable: true,
        });
        skipWs();
        if (rawText[idx] === "}") {
          idx += 1;
          return obj;
        }
        if (rawText[idx] !== ",") {
          throw new Error(`Invalid ${label}: expected ',' or '}' at offset ${idx}.`);
        }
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
        arr.push(parseValue(depth + 1));
        skipWs();
        if (rawText[idx] === "]") {
          idx += 1;
          return arr;
        }
        if (rawText[idx] !== ",") {
          throw new Error(`Invalid ${label}: expected ',' or ']' at offset ${idx}.`);
        }
        idx += 1;
      }
    }
    if (ch === '"') return parseString();
    if (ch === "t" && rawText.startsWith("true", idx)) {
      idx += 4;
      return true;
    }
    if (ch === "f" && rawText.startsWith("false", idx)) {
      idx += 5;
      return false;
    }
    if (ch === "n" && rawText.startsWith("null", idx)) {
      idx += 4;
      return null;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    throw new Error(`Invalid ${label}: unexpected token "${ch}" at offset ${idx}.`);
  }

  const parsed = parseValue(0);
  skipWs();
  if (idx !== len) {
    throw new Error(`Invalid ${label}: trailing non-whitespace characters at offset ${idx}.`);
  }
  return parsed;
}

/**
 * Frozen v1/v2 canonical JSON serializer (NEVER change behavior for historical digests).
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

/**
 * Strict v3 canonical JSON serializer: rejects non-finite numbers, -0, unpaired surrogates,
 * undefined array entries, and non-plain values.
 */
export function canonicalJsonStrictV3(value, label = "v3") {
  if (value === null || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new Error(`Invalid ${label}: non-finite number or -0 cannot be canonicalized.`);
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    assertValidUnicodeString(value, label);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item, i) => {
        if (item === undefined) {
          throw new Error(`Invalid ${label}[${i}]: undefined array element.`);
        }
        return canonicalJsonStrictV3(item, `${label}[${i}]`);
      })
      .join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys
      .map((k) => {
        assertValidUnicodeString(k, `${label}.key`);
        return `${JSON.stringify(k)}:${canonicalJsonStrictV3(value[k], `${label}.${k}`)}`;
      })
      .join(",")}}`;
  }
  throw new Error(`Invalid ${label}: unsupported value type "${typeof value}".`);
}

function assertOnlyKnownKeys(obj, allowedSet, label) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error(`Invalid ${label}: expected plain object.`);
  }
  for (const k of Object.keys(obj)) {
    if (obj[k] === undefined) continue;
    if (!allowedSet.has(k)) {
      throw new Error(`Invalid ${label}: unknown property "${k}".`);
    }
  }
}

function validatePhaseRecord(phase, label) {
  const allowed = new Set(["argv_display", "exit_code", "mode", "quotes", "stderr_sha256", "stdout_sha256"]);
  assertOnlyKnownKeys(phase, allowed, label);
  assertValidUnicodeString(phase.argv_display, `${label}.argv_display`);
  if (typeof phase.exit_code !== "number" || !Number.isSafeInteger(phase.exit_code) || Object.is(phase.exit_code, -0)) {
    throw new Error(`Invalid ${label}.exit_code: expected safe integer.`);
  }
  if (!ALLOWED_MODES.has(phase.mode)) {
    throw new Error(`Invalid ${label}.mode: "${phase.mode}".`);
  }
  assertSha256Hex(phase.stdout_sha256, `${label}.stdout_sha256`);
  assertSha256Hex(phase.stderr_sha256, `${label}.stderr_sha256`);
  if (!Array.isArray(phase.quotes) || phase.quotes.length === 0) {
    throw new Error(`Invalid ${label}.quotes: expected non-empty array.`);
  }
  const qAllowed = new Set(["end_byte", "line", "start_byte", "stream", "text"]);
  for (let i = 0; i < phase.quotes.length; i++) {
    const q = phase.quotes[i];
    assertOnlyKnownKeys(q, qAllowed, `${label}.quotes[${i}]`);
    assertSafePositiveInt(q.line, `${label}.quotes[${i}].line`);
    assertSafeNonNegativeInt(q.start_byte, `${label}.quotes[${i}].start_byte`);
    assertSafeNonNegativeInt(q.end_byte, `${label}.quotes[${i}].end_byte`);
    if (q.end_byte < q.start_byte) {
      throw new Error(`Invalid ${label}.quotes[${i}]: end_byte < start_byte.`);
    }
    if (q.stream !== "stdout" && q.stream !== "stderr") {
      throw new Error(`Invalid ${label}.quotes[${i}].stream: "${q.stream}".`);
    }
    assertValidUnicodeString(q.text, `${label}.quotes[${i}].text`);
  }
}

function validateV3MediaSlot(slot, label) {
  const allowed = new Set(["format", "kind", "sha256", "size_bytes"]);
  assertOnlyKnownKeys(slot, allowed, label);
  if (slot.kind === "image") {
    if (!ALLOWED_IMAGE_FORMATS.has(slot.format)) {
      throw new Error(`Invalid ${label}.format for image: "${slot.format}".`);
    }
  } else if (slot.kind === "video") {
    if (!ALLOWED_VIDEO_FORMATS.has(slot.format)) {
      throw new Error(`Invalid ${label}.format for video: "${slot.format}".`);
    }
  } else {
    throw new Error(`Invalid ${label}.kind: "${slot.kind}".`);
  }
  assertSha256Hex(slot.sha256, `${label}.sha256`);
  assertSafePositiveInt(slot.size_bytes, `${label}.size_bytes`);
}

function compareOrdinal(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareContributorOrdinal(a, b) {
  const m = compareOrdinal(a.model, b.model);
  if (m !== 0) return m;
  return compareOrdinal(a.harness, b.harness);
}

/**
 * Validates a v3 canonical payload against every frozen Decision B rule.
 */
export function validateV3Payload(payload) {
  assertOnlyKnownKeys(payload, V3_ALLOWED_TOP_KEYS, "v3 payload");
  if (payload.schema_version !== 3) {
    throw new Error(`Invalid v3 payload: schema_version must be 3 (got ${payload.schema_version}).`);
  }
  if (!ALLOWED_TYPES.has(payload.type)) {
    throw new Error(`Invalid v3 payload.type: "${payload.type}".`);
  }
  if (!ALLOWED_MODES.has(payload.verification_mode)) {
    throw new Error(`Invalid v3 payload.verification_mode: "${payload.verification_mode}".`);
  }
  assertGitOid(payload.parent_oid, "v3.parent_oid", { allowNull: true });
  assertGitOid(payload.tree_oid, "v3.tree_oid", { allowNull: false });
  assertValidUnicodeString(payload.case_name, "v3.case_name");
  if (payload.scope !== null) {
    assertValidUnicodeString(payload.scope, "v3.scope");
  }
  if (!Array.isArray(payload.overlay)) {
    throw new Error("Invalid v3.overlay: expected array.");
  }
  for (let i = 0; i < payload.overlay.length; i++) {
    const o = payload.overlay[i];
    assertOnlyKnownKeys(o, new Set(["blob_oid", "disk_sha256", "path"]), `v3.overlay[${i}]`);
    assertGitOid(o.blob_oid, `v3.overlay[${i}].blob_oid`);
    if (o.disk_sha256 !== undefined) {
      assertSha256Hex(o.disk_sha256, `v3.overlay[${i}].disk_sha256`);
    }
    assertValidUnicodeString(o.path, `v3.overlay[${i}].path`);
  }

  validatePhaseRecord(payload.after, "v3.after");
  if (payload.before !== null) {
    validatePhaseRecord(payload.before, "v3.before");
  }

  let hasV3Feature = false;

  if (payload.no_ui_impact_reason !== undefined) {
    assertValidUnicodeString(payload.no_ui_impact_reason, "v3.no_ui_impact_reason");
    if (!payload.no_ui_impact_reason) {
      throw new Error("Invalid v3.no_ui_impact_reason: omit when empty.");
    }
    if (payload.ui !== null) {
      throw new Error("Invalid v3 payload: no_ui_impact_reason and ui are mutually exclusive.");
    }
  }

  if (payload.source_quotes !== undefined) {
    if (!Array.isArray(payload.source_quotes) || payload.source_quotes.length === 0) {
      throw new Error("Invalid v3.source_quotes: must be a non-empty array when present.");
    }
    if (payload.source_quotes.length > 4) {
      throw new Error(`Invalid v3.source_quotes: exceeds maximum 4 quotes (${payload.source_quotes.length}).`);
    }
    const qAllowed = new Set([
      "blob_oid",
      "end_byte",
      "end_line",
      "note",
      "path",
      "ref",
      "sha256",
      "start_byte",
      "start_line",
    ]);
    const seenTuple = new Set();
    let totalLines = 0;
    let totalBytes = 0;
    for (let i = 0; i < payload.source_quotes.length; i++) {
      const q = payload.source_quotes[i];
      assertOnlyKnownKeys(q, qAllowed, `v3.source_quotes[${i}]`);
      if (q.ref !== "P" && q.ref !== "T") {
        throw new Error(`Invalid v3.source_quotes[${i}].ref: "${q.ref}".`);
      }
      if (q.ref === "P" && payload.parent_oid === null) {
        throw new Error(`Invalid v3.source_quotes[${i}]: ref "P" disallowed on root commit.`);
      }
      assertValidUnicodeString(q.path, `v3.source_quotes[${i}].path`);
      assertGitOid(q.blob_oid, `v3.source_quotes[${i}].blob_oid`);
      assertSha256Hex(q.sha256, `v3.source_quotes[${i}].sha256`);
      assertSafePositiveInt(q.start_line, `v3.source_quotes[${i}].start_line`);
      assertSafePositiveInt(q.end_line, `v3.source_quotes[${i}].end_line`);
      if (q.end_line < q.start_line) {
        throw new Error(`Invalid v3.source_quotes[${i}]: end_line < start_line.`);
      }
      assertSafeNonNegativeInt(q.start_byte, `v3.source_quotes[${i}].start_byte`);
      assertSafePositiveInt(q.end_byte, `v3.source_quotes[${i}].end_byte`);
      if (q.end_byte <= q.start_byte) {
        throw new Error(`Invalid v3.source_quotes[${i}]: end_byte must be > start_byte.`);
      }
      const lineSpan = q.end_line - q.start_line + 1;
      const byteSpan = q.end_byte - q.start_byte;
      if (lineSpan > 12) {
        throw new Error(`Invalid v3.source_quotes[${i}]: exceeds 12 lines (${lineSpan}).`);
      }
      if (byteSpan > 2048) {
        throw new Error(`Invalid v3.source_quotes[${i}]: exceeds 2048 bytes (${byteSpan}).`);
      }
      totalLines += lineSpan;
      totalBytes += byteSpan;
      if (q.note !== undefined) {
        assertValidUnicodeString(q.note, `v3.source_quotes[${i}].note`);
        if (q.note.length === 0 || [...q.note].length > 160) {
          throw new Error(`Invalid v3.source_quotes[${i}].note: must be 1..160 code points when present.`);
        }
      }
      const tupleKey = `${q.ref}\0${q.path}\0${q.start_line}\0${q.end_line}`;
      if (seenTuple.has(tupleKey)) {
        throw new Error(`Invalid v3.source_quotes[${i}]: duplicate quotation tuple.`);
      }
      seenTuple.add(tupleKey);
    }
    if (totalLines > 40) {
      throw new Error(`Invalid v3.source_quotes: total lines (${totalLines}) exceeds 40.`);
    }
    if (totalBytes > 8192) {
      throw new Error(`Invalid v3.source_quotes: total bytes (${totalBytes}) exceeds 8192.`);
    }
    hasV3Feature = true;
  }

  if (payload.contributors !== undefined) {
    assertOnlyKnownKeys(payload.contributors, ALLOWED_CONTRIBUTOR_ROLES, "v3.contributors");
    const roleKeys = Object.keys(payload.contributors).filter((k) => payload.contributors[k] !== undefined);
    if (roleKeys.length === 0) {
      throw new Error("Invalid v3.contributors: omit when all roles are empty.");
    }
    for (const role of roleKeys) {
      const list = payload.contributors[role];
      if (!Array.isArray(list) || list.length === 0) {
        throw new Error(`Invalid v3.contributors.${role}: must be non-empty array when present.`);
      }
      if (list.length > 16) {
        throw new Error(`Invalid v3.contributors.${role}: exceeds maximum 16 entries.`);
      }
      if (role === "planning" || role === "implementation") {
        hasV3Feature = true;
      }
      const allowedEntryKeys =
        role === "review"
          ? new Set(["harness", "model", "review_context", "reviewed_parent_oid", "reviewed_tree_oid"])
          : new Set(["harness", "model"]);
      const seenCaseInsensitive = new Set();
      for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        assertOnlyKnownKeys(entry, allowedEntryKeys, `v3.contributors.${role}[${i}]`);
        assertValidUnicodeString(entry.model, `v3.contributors.${role}[${i}].model`);
        assertValidUnicodeString(entry.harness, `v3.contributors.${role}[${i}].harness`);
        if (!entry.model || !entry.harness) {
          throw new Error(`Invalid v3.contributors.${role}[${i}]: model and harness must be non-empty.`);
        }
        const ciKey = `${entry.model.toLowerCase()}\0${entry.harness.toLowerCase()}`;
        if (seenCaseInsensitive.has(ciKey)) {
          throw new Error(`Invalid v3.contributors.${role}: duplicate (model, harness) entry.`);
        }
        seenCaseInsensitive.add(ciKey);
        if (role === "review") {
          if (entry.review_context !== undefined) {
            if (!ALLOWED_REVIEW_CONTEXTS.has(entry.review_context)) {
              throw new Error(`Invalid v3.contributors.review[${i}].review_context: "${entry.review_context}".`);
            }
            hasV3Feature = true;
          }
          const hasTree = entry.reviewed_tree_oid !== undefined;
          const hasParent = entry.reviewed_parent_oid !== undefined;
          if (hasTree !== hasParent) {
            throw new Error(
              `Invalid v3.contributors.review[${i}]: reviewed_tree_oid and reviewed_parent_oid must appear together.`,
            );
          }
          if (hasTree) {
            assertGitOid(entry.reviewed_tree_oid, `v3.contributors.review[${i}].reviewed_tree_oid`);
            assertGitOid(entry.reviewed_parent_oid, `v3.contributors.review[${i}].reviewed_parent_oid`, {
              allowNull: payload.parent_oid === null,
            });
            if (
              entry.reviewed_tree_oid !== payload.tree_oid ||
              entry.reviewed_parent_oid !== payload.parent_oid
            ) {
              throw new Error(
                `Invalid v3.contributors.review[${i}]: reviewed target (parent=${entry.reviewed_parent_oid}, tree=${entry.reviewed_tree_oid}) does not match commit (parent=${payload.parent_oid}, tree=${payload.tree_oid}).`,
              );
            }
            hasV3Feature = true;
          }
        }
        if (i > 0) {
          const cmp = compareContributorOrdinal(list[i - 1], entry);
          if (cmp > 0) {
            throw new Error(`Invalid v3.contributors.${role}: entries must be sorted in ordinal (model, harness) order.`);
          }
          if (cmp === 0) {
            throw new Error(`Invalid v3.contributors.${role}: duplicate (model, harness) entry.`);
          }
        }
      }
    }
  }

  if (payload.ui !== null) {
    const uiAllowed = new Set([
      "after",
      "before",
      "new_surface_reason",
      "notes",
      "route",
      "theme",
      "viewport",
    ]);
    assertOnlyKnownKeys(payload.ui, uiAllowed, "v3.ui");
    assertValidUnicodeString(payload.ui.route, "v3.ui.route");
    assertValidUnicodeString(payload.ui.theme, "v3.ui.theme");
    assertValidUnicodeString(payload.ui.viewport, "v3.ui.viewport");
    if (payload.ui.new_surface_reason !== null) {
      assertValidUnicodeString(payload.ui.new_surface_reason, "v3.ui.new_surface_reason");
    }
    if (payload.ui.notes !== undefined) {
      assertValidUnicodeString(payload.ui.notes, "v3.ui.notes");
      if (!payload.ui.notes) throw new Error("Invalid v3.ui.notes: omit when empty.");
    }
    validateV3MediaSlot(payload.ui.after, "v3.ui.after");
    if (payload.ui.before !== null) {
      validateV3MediaSlot(payload.ui.before, "v3.ui.before");
      if (payload.ui.before.kind !== payload.ui.after.kind) {
        throw new Error("Invalid v3.ui: mixed image/video pairs are disallowed.");
      }
    }
    if (payload.ui.after.kind === "video") {
      hasV3Feature = true;
    }
  }

  if (!hasV3Feature) {
    throw new Error(
      "Invalid v3 payload: schema_version 3 requires at least one v3-only feature (source_quotes, planning/implementation contributors, target/context-bound review, or video media).",
    );
  }
}

export function canonicalizeV1(payload) {
  if (payload?.schema_version !== 1) {
    throw new Error(`canonicalizeV1 expected schema_version 1, got ${payload?.schema_version}.`);
  }
  return canonicalJson(payload);
}

export function canonicalizeV2(payload) {
  if (payload?.schema_version !== 2) {
    throw new Error(`canonicalizeV2 expected schema_version 2, got ${payload?.schema_version}.`);
  }
  return canonicalJson(payload);
}

export function canonicalizeV3(payload) {
  validateV3Payload(payload);
  return canonicalJsonStrictV3(payload, "v3");
}

export function computeEvidenceId(canonicalPayload) {
  const version = canonicalPayload?.schema_version;
  let serialized;
  if (version === 1) serialized = canonicalizeV1(canonicalPayload);
  else if (version === 2) serialized = canonicalizeV2(canonicalPayload);
  else if (version === 3) serialized = canonicalizeV3(canonicalPayload);
  else {
    throw new Error(`Unsupported canonical schema_version "${version}".`);
  }
  return `sha256:${sha256Hex(Buffer.from(serialized, "utf8"))}`;
}
