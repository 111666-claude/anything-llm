const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");

/**
 * Document version identity
 * --------------------------
 * Every embedding of a workspace document (first embed, re-upload embed, or a
 * watched-sync replacement) is stamped with an immutable version triple:
 *
 *   docId            - stable identity of the workspace document row. Survives
 *                      watched syncs (which replace vectors in place), changes
 *                      when a file is re-uploaded as a new document row.
 *   versionId        - random UUID minted once per embedding. Two embeds can
 *                      never share a versionId, so a citation can never be
 *                      mistaken for content from another version - even when
 *                      the filename, title and docpath are identical.
 *   versionCreatedAt - ISO timestamp the version was embedded.
 *
 * The triple is written into:
 *   1. every vector chunk's metadata (flows through every vector DB provider
 *      into RAG citation source objects automatically),
 *   2. the workspace_documents row (the authoritative current-version record),
 *   3. every chat citation snapshot in workspace_chats.response (immutable).
 *
 * Citations created before this upgrade have none of these fields and are
 * treated as "legacy" citations.
 */

const VERSION_FIELDS = ["docId", "versionId", "versionCreatedAt"];

/**
 * Deterministic content fingerprint. Used to detect no-op re-embeds and to
 * prove two workspace copies hold the same content even though their
 * versionIds (minted per workspace embed) differ.
 * @param {string} pageContent
 * @returns {string} sha256 hex digest
 */
function hashContent(pageContent = "") {
  return crypto
    .createHash("sha256")
    .update(String(pageContent ?? ""))
    .digest("hex");
}

/**
 * Mint the immutable identity for a freshly embedded document version.
 * @param {string} docId - workspace_documents.docId the vectors belong to
 * @param {string} pageContent - exact content being embedded
 * @returns {{docId: string, versionId: string, versionCreatedAt: string, contentHash: string}}
 */
function mintVersionIdentity(docId, pageContent) {
  if (!docId) throw new Error("docId is required to mint a version identity");
  return {
    docId: String(docId),
    versionId: uuidv4(),
    versionCreatedAt: new Date().toISOString(),
    contentHash: hashContent(pageContent),
  };
}

/**
 * Identity fields that must travel into vector chunk metadata and citation
 * source objects. Never includes contentHash (that is DB-only, since
 * namespaces are shared by nothing but it is not part of a citation's
 * externally visible identity).
 * @param {{docId?: string, versionId?: string, versionCreatedAt?: string}|null|undefined} identity
 * @returns {object} a new object containing only the present version fields
 */
function versionMetadata(identity = {}) {
  const out = {};
  if (!identity || typeof identity !== "object") return out;
  for (const field of VERSION_FIELDS) {
    if (typeof identity[field] === "string" && identity[field].length > 0)
      out[field] = identity[field];
  }
  return out;
}

/**
 * Identity values that override whatever a vector-cache file stored.
 *
 * Vector-cache files are keyed by docpath and can be replayed into a
 * different workspace (the watched-sync bloom path) or after a re-embed
 * minted a new version. Their cached metadata may therefore carry another
 * document's docId/versionId. Stripping identity out of the cached metadata
 * and applying the current call's identity on every replay keeps a chunk's
 * citation pointing at the document/version it was actually embedded for.
 * @param {object} documentData - full document data handed to the provider
 * @returns {object} identity fields present on the current call (may be {})
 */
function identityOverrides(documentData = {}) {
  return versionMetadata(documentData);
}

/**
 * True when a source/citation carries a full version triple.
 * @param {object|null|undefined} source
 * @returns {boolean}
 */
function hasVersionIdentity(source = null) {
  if (!source || typeof source !== "object") return false;
  return VERSION_FIELDS.every(
    (field) => typeof source[field] === "string" && source[field].length > 0
  );
}

/**
 * Resolve the status of one citation against the documents currently embedded
 * in the workspace. The lookup map is built per history response from
 * workspace_documents rows only, so a citation from another workspace can
 * never resolve as "current" here - its docId simply won't be in the map.
 *
 * Statuses:
 *   - "current": citation's versionId is the version currently embedded.
 *   - "superseded": document still exists in the workspace, but a newer
 *     version replaced the one the citation came from. Its snapshotted text
 *     remains viewable; it must never be presented as current evidence.
 *   - "deleted": the document no longer exists in the workspace (removed,
 *     purged, or from another workspace the viewer cannot access).
 *   - "legacy": citation predates version identity - no claim can be made
 *     about whether its content is still current.
 *
 * @param {object} source - citation source object stored in a chat response
 * @param {Map<string, {versionId: string}>} currentByDocId - map of
 *  docId -> current version info for the workspace the chat belongs to
 * @returns {"current"|"superseded"|"deleted"|"legacy"}
 */
function citationVersionStatus(source, currentByDocId) {
  if (!hasVersionIdentity(source)) return "legacy";
  const current = currentByDocId?.get(source.docId);
  if (!current) return "deleted";
  return current.versionId === source.versionId ? "current" : "superseded";
}

/**
 * Annotate every citation in a chat response's sources with its version
 * status in place-safe fashion. Pinned/parsed-file sources without a chunk
 * identity are reported as "legacy" and rendered without a version claim.
 * @param {object[]} sources
 * @param {Map<string, {versionId: string}>} currentByDocId
 * @returns {object[]} the same array, each source gaining versionStatus
 */
function annotateSources(sources = [], currentByDocId) {
  if (!Array.isArray(sources)) return sources;
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    source.versionStatus = citationVersionStatus(source, currentByDocId);
  }
  return sources;
}

module.exports = {
  VERSION_FIELDS,
  hashContent,
  mintVersionIdentity,
  versionMetadata,
  identityOverrides,
  hasVersionIdentity,
  citationVersionStatus,
  annotateSources,
};
