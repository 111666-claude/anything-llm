# Document-version identity acceptance

End-to-end proof that chat citations carry an unforgeable document-version
identity and can never present an old fragment as if it were the new version.

## Why a plain-Node runner (not jest)

The acceptance drives the **real** LanceDB native binding. That binding
validates `Float32Array` against its own realm's constructor and rejects
arrays built inside jest's VM, so the protocol runs under plain Node. The
unit-level behavior of the version helpers is still covered by jest in
`server/__tests__/utils/documentVersions/`.

## Run

From `server/`:

```bash
# An isolated STORAGE_DIR keeps the run fully separate from real data.
STORAGE_DIR=/tmp/anythingllm-acceptance-storage \
  node acceptance/runCitationVersionAcceptance.cli.js
```

The runner uses the native ONNX embedder; on first run the model is
downloaded into `$STORAGE_DIR/models`. Reuse a pre-seeded storage dir to run
offline after the first download.

## What it verifies (fixed two versions × three paragraphs)

1. Embedding version 1 writes an immutable triple
   (`docId`, `versionId`, `versionCreatedAt`) onto **every** vector chunk and
   onto the `workspace_documents` row.
2. Retrieval against version 1 only returns chunks carrying version 1's
   identity and version-1 text; results are recorded to
   `artifacts/version-identity/retrieval-v1.json`.
3. Chat round 1 stores citation snapshots that are marked **current**.
4. An in-place re-embed with version 2 keeps the same `docId` but mints a new
   `versionId`, advances the row, and replaces all chunks.
5. A new retrieval only returns version-2 chunks/identity/text.
6. Chat round 2 is marked **current**; the older chat's citations are now
   marked **superseded** while still showing their original snapshotted text.
7. Deleting the document marks every historical citation **deleted** without
   erasing its viewable evidence.
8. A second workspace embedding the same file gets its own `docId`/`versionId`;
   a foreign-workspace citation can never resolve as current against the first
   workspace's version map (cross-workspace isolation / permissions).

Machine-readable output is written to `artifacts/version-identity/`.
