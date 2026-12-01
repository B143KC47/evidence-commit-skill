# Tree-Bound Code Quotations & MP4 Video Evidence (`schema_version: 3`)

## 1. Tree-Bound Code Quotations (`quote-code`)

Use `quote-code` when explaining **why** a change works—especially for citing unchanged callers, security invariants, or root-cause lines inside large PRs. Never paraphrase or hand-type source code into evidence sections.

```bash
# Quote frozen parent P (bypassing working-tree edits and git replace refs)
node <skill-dir>/scripts/proof_commit.mjs quote-code \
  --ref P \
  --path src/parser.mjs \
  --lines 31-36 \
  --note "Caller assumes parse() cannot return null"

# Quote frozen staged tree T
node <skill-dir>/scripts/proof_commit.mjs quote-code \
  --ref T \
  --path src/parser.mjs \
  --lines 42-48

# Reset all code quotations on the active run
node <skill-dir>/scripts/proof_commit.mjs quote-code --clear
```

### Contract & Limits
- Extracts raw bytes directly from frozen Git blobs (`git --no-replace-objects --literal-pathspecs ls-tree -z` + `cat-file blob`)—never from the materialized working tree (prevents `.gitattributes`/`autocrlf` drift).
- Regular files only (`100644` / `100755`); rejects directories, symlinks, submodules, binary/NUL files, invalid UTF-8, and blobs `> 8 MiB`.
- Budgets: max **4** quotations/commit, **12** lines/quotation, **40** total lines/commit, **2 KiB**/quotation, **8 KiB** total/commit; optional `--note` `<= 160` Unicode code points with no leading/trailing whitespace.
- Preserves insertion (narrative) order; rejects duplicate `(ref, path, start_line, end_line)` tuples.
- Emits compact percent-encoded `Code-Quote: <P|T>:<encoded-path>#L<start>-L<end>` trailers in the commit object and renders syntax-highlighted fenced blocks with permanent GitHub blob links in the PR report.

---

## 2. Before / After MP4 Video Evidence (`attach-ui`)

Use MP4 video recordings only when static screenshots cannot capture motion (animations, transitions, drag/drop, scroll jank, playback, or multi-step interactions).

```bash
node <skill-dir>/scripts/proof_commit.mjs attach-ui \
  --before ./artifacts/before-drag.mp4 \
  --after ./artifacts/after-drag.mp4 \
  --route "/board" \
  --viewport "1280x720" \
  --notes "Card drops smoothly into Column B without layout flicker"
```

### Accepted MP4 Profile & Limits
- **Container & size:** Non-fragmented MP4 (`ftyp` + `moov` + non-empty `mdat`, rejecting `moof`/`mvex`), **`<= 10,000,000` decimal bytes** (safely within GitHub's documented 10 MB free-plan limit).
- **Video codec:** Exactly **one** declared video track using **H.264 (`avc1`)** with a valid `avcC` configuration box (`-c:v libx264 -pix_fmt yuv420p -movflags +faststart`). HEVC (`hvc1`/`hev1`), AV1, VP9, and mixed image+video pairs are rejected.
- **Audio:** Optional (AAC recommended for browser playback).
- **Guarantee boundary:** Container-profile validation + SHA-256 byte verification establish attachment integrity and basic structure, **not** decoded frame playback or proof that the recording came from revision `T`.

### Audiovisual Privacy Warning (Mandatory Hygiene)
> The public text credential scanner **cannot** inspect video frames, desktop notifications, browser bookmarks, or spoken audio, and GitHub `gh --attach` uploads are non-reversible once uploaded. Always record in a clean window/environment and preview the clip before publishing to a public repository.
