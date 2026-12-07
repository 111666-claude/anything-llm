/**
 * Offline, deterministic vector store + embedder for retrieval evaluation.
 *
 * This module mirrors the VectorDatabase provider contract
 * (see utils/vectorDbProviders/base.js and utils/vectorDbProviders/lance)
 * so the retrieval evaluation harness drives the exact same call shape as
 * production chat:
 *
 *   performSimilaritySearch
 *     -> embedTextInput (LLMConnector/embedder contract)
 *     -> similarityResponse | rerankedSimilarityResponse
 *     -> curateSources
 *
 * It exists so the evaluation can run fully offline: no model downloads, no
 * network calls, no LLM answers, and no production documents. Embeddings are
 * a deterministic lexical hash, so a fixed corpus + query set produces
 * bit-identical rankings on every run and every machine.
 *
 * To evaluate a real vector backend instead, pass any provider instance that
 * implements the same `performSimilaritySearch` contract (eg. from
 * getVectorDbClass()) to the evaluation runner - the dataset and metrics are
 * unchanged.
 */

/** Default embedding dimensionality for the deterministic embedder. */
const EMBEDDING_DIMS = 256;

/**
 * Minimal English stopword list. Keeps unrelated chunks from colliding on
 * function words so lexical cosine scores stay meaningful on tiny corpora.
 */
const STOPWORDS = new Set(
  (
    "a an and are as at be by for from has have how i in is it of on or " +
    "that the to was what when which who will with does do many much per"
  ).split(" ")
);

/**
 * Tokenize text into lowercase alphanumeric terms, dropping stopwords.
 * @param {string} text
 * @returns {string[]}
 */
function tokenize(text = "") {
  return (String(text).toLowerCase().match(/[a-z0-9]+/g) || []).filter(
    (token) => !STOPWORDS.has(token)
  );
}

/**
 * Deterministic 32-bit FNV-1a hash. Pure integer math - stable across
 * runs, platforms, and Node versions.
 * @param {string} token
 * @returns {number} unsigned 32-bit hash
 */
function fnv1a(token) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Deterministic bag-of-words hashing embedder. Implements the same
 * `embedTextInput` / `embedChunks` surface the retrieval pipeline uses on an
 * LLMConnector, so it can be dropped into `performSimilaritySearch` as the
 * `LLMConnector` argument.
 */
class DeterministicEmbedder {
  constructor(dims = EMBEDDING_DIMS) {
    this.dims = dims;
  }

  /**
   * Embed a single text input.
   * @param {string} text
   * @returns {number[]} L2-normalized vector of length `dims`.
   */
  embedTextInput(text = "") {
    const vector = new Array(this.dims).fill(0);
    for (const token of tokenize(text)) {
      const hash = fnv1a(token);
      vector[hash % this.dims] += 1;
    }
    const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
    return norm === 0 ? vector : vector.map((v) => v / norm);
  }

  /**
   * Embed multiple chunks.
   * @param {string[]} texts
   * @returns {number[][]}
   */
  embedChunks(texts = []) {
    return texts.map((text) => this.embedTextInput(text));
  }
}

/**
 * Cosine similarity of two equal-length vectors.
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number} similarity in [-1, 1]
 */
function cosineSimilarity(a = [], b = []) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * In-memory vector store implementing the same retrieval contract as the
 * production VectorDatabase providers (LanceDb et al.). Only the surface the
 * evaluation harness (and chat pipeline) uses is implemented.
 */
class LocalVectorStore {
  get name() {
    return "local-eval-store";
  }

  /**
   * @param {Object} config
   * @param {DeterministicEmbedder} [config.embedder] - Embedder used to vectorize ingested chunks.
   * @param {{rerank: Function}} [config.reranker] - Reranker used by rerankedSimilarityResponse.
   */
  constructor({ embedder = null, reranker = null } = {}) {
    this.embedder = embedder || new DeterministicEmbedder();
    this.reranker = reranker;
    /** @type {Map<string, {id: string, text: string, metadata: Object, vector: number[]}[]>} */
    this.namespaces = new Map();
  }

  async connect() {
    return { client: this };
  }

  async namespaceCount(namespace = null) {
    return this.namespaces.get(namespace)?.length || 0;
  }

  async deleteVectorsInNamespace(namespace = null) {
    this.namespaces.delete(namespace);
    return true;
  }

  /**
   * Vectorize and store chunks in a namespace. Mirrors the chunk shape the
   * evaluation dataset uses: stable chunk id + text + optional metadata.
   * @param {string} namespace
   * @param {{id: string, text: string, metadata?: Object}[]} chunks
   * @returns {{vectorized: boolean, error: string|null}}
   */
  async addDocumentToNamespace(namespace, chunks = []) {
    if (!namespace) throw new Error("No namespace value provided.");
    const rows = chunks.map((chunk) => ({
      id: chunk.id,
      text: chunk.text,
      metadata: chunk.metadata || {},
      vector: this.embedder.embedTextInput(chunk.text),
    }));
    const existing = this.namespaces.get(namespace) || [];
    this.namespaces.set(namespace, [...existing, ...rows]);
    return { vectorized: true, error: null };
  }

  /**
   * Rank all rows in a namespace against a query vector, descending.
   * @param {string} namespace
   * @param {number[]} queryVector
   * @returns {{row: Object, score: number}[]}
   */
  #rank(namespace, queryVector) {
    const rows = this.namespaces.get(namespace) || [];
    return rows
      .map((row) => ({ row, score: cosineSimilarity(queryVector, row.vector) }))
      .sort((a, b) => b.score - a.score || (a.row.id < b.row.id ? -1 : 1));
  }

  #isFiltered(row, filterIdentifiers = []) {
    return filterIdentifiers.includes(row.id);
  }

  /**
   * Similarity search over a namespace - same return contract as the
   * production providers.
   * @returns {Promise<{contextTexts: string[], sourceDocuments: any[], scores: number[]}>}
   */
  async similarityResponse({
    namespace,
    queryVector,
    similarityThreshold = 0.25,
    topN = 4,
    filterIdentifiers = [],
  }) {
    const result = { contextTexts: [], sourceDocuments: [], scores: [] };
    for (const { row, score } of this.#rank(namespace, queryVector)) {
      if (result.scores.length >= topN) break;
      if (score < similarityThreshold) continue;
      if (this.#isFiltered(row, filterIdentifiers)) continue;
      result.contextTexts.push(row.text);
      result.sourceDocuments.push({
        id: row.id,
        text: row.text,
        ...row.metadata,
        score,
      });
      result.scores.push(score);
    }
    return result;
  }

  /**
   * Similarity search + rerank over a namespace. Mirrors the LanceDb
   * provider: over-fetch a bounded candidate set, drop below-threshold and
   * filtered rows, then rerank down to topN.
   * @returns {Promise<{contextTexts: string[], sourceDocuments: any[], scores: number[]}>}
   */
  async rerankedSimilarityResponse({
    namespace,
    query,
    queryVector,
    topN = 4,
    similarityThreshold = 0.25,
    filterIdentifiers = [],
  }) {
    const result = { contextTexts: [], sourceDocuments: [], scores: [] };
    const totalEmbeddings = await this.namespaceCount(namespace);
    // Same candidate bound as the LanceDb provider.
    const searchLimit = Math.max(
      10,
      Math.min(50, Math.ceil(totalEmbeddings * 0.1))
    );

    const eligible = this.#rank(namespace, queryVector)
      .slice(0, searchLimit)
      .filter(
        ({ row, score }) =>
          score >= similarityThreshold && !this.#isFiltered(row, filterIdentifiers)
      )
      .map(({ row }) => ({ id: row.id, text: row.text, ...row.metadata }));
    if (eligible.length === 0) return result;

    const { LocalReranker } = require("./localReranker");
    const reranker = this.reranker || new LocalReranker();
    const rerankResults = await reranker.rerank(query, eligible, {
      topK: topN,
    });
    for (const item of rerankResults) {
      result.contextTexts.push(item.text);
      result.sourceDocuments.push({ ...item, score: item.rerank_score });
      result.scores.push(item.rerank_score);
    }
    return result;
  }

  /**
   * Full retrieval entrypoint - identical signature and return shape to the
   * production providers' performSimilaritySearch.
   * @returns {Promise<{contextTexts: string[], sources: any[], message: string|boolean}>}
   */
  async performSimilaritySearch({
    namespace = null,
    input = "",
    LLMConnector = null,
    similarityThreshold = 0.25,
    topN = 4,
    filterIdentifiers = [],
    rerank = false,
  }) {
    if (!namespace || !input || !LLMConnector)
      throw new Error("Invalid request to performSimilaritySearch.");
    if (!this.namespaces.has(namespace)) {
      return {
        contextTexts: [],
        sources: [],
        message: "Invalid query - no documents found for workspace!",
      };
    }

    const queryVector = await LLMConnector.embedTextInput(input);
    const result = rerank
      ? await this.rerankedSimilarityResponse({
          namespace,
          query: input,
          queryVector,
          similarityThreshold,
          topN,
          filterIdentifiers,
        })
      : await this.similarityResponse({
          namespace,
          queryVector,
          similarityThreshold,
          topN,
          filterIdentifiers,
        });

    const { contextTexts, sourceDocuments } = result;
    const sources = sourceDocuments.map((metadata, i) => ({
      metadata: { ...metadata, text: contextTexts[i] },
    }));
    return {
      contextTexts,
      sources: this.curateSources(sources),
      message: false,
    };
  }

  /**
   * Flatten sources the same way the LanceDb provider does.
   * @param {any[]} sources
   * @returns {any[]}
   */
  curateSources(sources = []) {
    const documents = [];
    for (const source of sources) {
      const { text, vector: _v, _distance: _d, ...rest } = source;
      const metadata = rest.hasOwnProperty("metadata") ? rest.metadata : rest;
      if (Object.keys(metadata).length > 0) {
        documents.push({
          ...metadata,
          ...(text ? { text } : {}),
        });
      }
    }
    return documents;
  }
}

module.exports = {
  DeterministicEmbedder,
  LocalVectorStore,
  cosineSimilarity,
  tokenize,
};
