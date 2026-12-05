const fs = require("fs");
const path = require("path");
const { isWithin } = require("../files");

const documentsPath =
  process.env.NODE_ENV === "development"
    ? path.resolve(__dirname, `../../storage/documents`)
    : path.resolve(process.env.STORAGE_DIR, `documents`);

class DocumentManager {
  constructor({ workspace = null, maxTokens = null }) {
    this.workspace = workspace;
    this.maxTokens = maxTokens || Number.POSITIVE_INFINITY;
    this.documentStoragePath = documentsPath;
  }

  log(text, ...args) {
    console.log(`\x1b[36m[DocumentManager]\x1b[0m ${text}`, ...args);
  }

  async pinnedDocuments() {
    if (!this.workspace) return [];
    const { Document } = require("../../models/documents");
    return await Document.where({
      workspaceId: Number(this.workspace.id),
      pinned: true,
    });
  }

  async pinnedDocs() {
    if (!this.workspace) return [];
    const docPaths = (await this.pinnedDocuments()).map((doc) => doc.docpath);
    if (docPaths.length === 0) return [];

    let tokens = 0;
    const pinnedDocs = [];
    for await (const docPath of docPaths) {
      try {
        const filePath = path.resolve(this.documentStoragePath, docPath);
        if (!isWithin(this.documentStoragePath, filePath)) {
          this.log(
            `Skipping document - pinned source path is outside of the documents folder.`
          );
          continue;
        }
        const data = JSON.parse(
          fs.readFileSync(filePath, { encoding: "utf-8" })
        );

        if (
          !data.hasOwnProperty("pageContent") ||
          !data.hasOwnProperty("token_count_estimate")
        ) {
          this.log(
            `Skipping document - Could not find page content or token_count_estimate in pinned source.`
          );
          continue;
        }

        if (tokens >= this.maxTokens) {
          this.log(
            `Skipping document - Token limit of ${this.maxTokens} has already been exceeded by pinned documents.`
          );
          continue;
        }

        pinnedDocs.push(data);
        tokens += data.token_count_estimate || 0;
      } catch {}
    }

    this.log(
      `Found ${pinnedDocs.length} pinned sources - prepending to content with ~${tokens} tokens of content.`
    );
    return pinnedDocs;
  }

  /**
   * Resolve the current document-version identity for pinned documents.
   * Pinned docs bypass the vector DB (their full text is injected directly),
   * so the citation they produce would otherwise carry no version triple.
   * The map is keyed by the on-disk JSON's `location` (its docpath) and
   * scoped to this manager's workspace - the same path in another workspace
   * can never resolve here.
   * @returns {Promise<Map<string, {docId: string, versionId: string, versionCreatedAt: string}>>}
   */
  async pinnedVersionMap() {
    if (!this.workspace) return new Map();
    const { Document } = require("../../models/documents");
    const docs = await Document.where({
      workspaceId: Number(this.workspace.id),
      pinned: true,
    });
    const map = new Map();
    for (const doc of docs) {
      if (!doc.versionId) continue;
      map.set(doc.docpath, {
        docId: doc.docId,
        versionId: doc.versionId,
        versionCreatedAt: new Date(doc.versionCreatedAt).toISOString(),
      });
    }
    return map;
  }
}

module.exports.DocumentManager = DocumentManager;
