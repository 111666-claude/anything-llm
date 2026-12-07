/**
 * Offline rerankers for retrieval evaluation.
 *
 * `LocalReranker` implements the same `rerank(query, documents, { topK })`
 * contract as the production NativeEmbeddingReranker
 * (utils/EmbeddingRerankers/native) but scores deterministically from token
 * overlap - no model download, no network, no randomness.
 *
 * `ReverseReranker` is a deliberate fault-injection reranker: it returns the
 * same candidates in the worst possible order. It exists to prove the
 * evaluation harness actually catches ranking regressions (metrics must drop
 * and thresholds must fail when results are mis-ordered).
 */

const { tokenize } = require("./localVectorStore");

/**
 * Deterministic lexical reranker. Scores each document by the fraction of
 * distinct query terms it contains, with a stable index tiebreak.
 */
class LocalReranker {
  /**
   * Reranks a list of documents based on the query.
   * @param {string} query - The query to rerank the documents against.
   * @param {{text: string}[]} documents - Documents from a vector search.
   * @param {Object} options
   * @param {number} options.topK - The number of top documents to return.
   * @returns {Promise<any[]>} The reranked list of documents.
   */
  async rerank(query, documents, options = { topK: 4 }) {
    const queryTerms = new Set(tokenize(query));
    const scored = documents.map((doc, i) => {
      const docTerms = new Set(tokenize(doc.text));
      let overlap = 0;
      for (const term of queryTerms) if (docTerms.has(term)) overlap += 1;
      return {
        rerank_corpus_id: i,
        rerank_score: queryTerms.size === 0 ? 0 : overlap / queryTerms.size,
        ...doc,
      };
    });

    return this.order(scored).slice(0, options.topK);
  }

  /**
   * Ordering applied to scored documents. Stable: ties break on the original
   * corpus position so output is deterministic.
   * @param {{rerank_score: number, rerank_corpus_id: number}[]} scored
   * @returns {any[]}
   */
  order(scored) {
    return scored.sort(
      (a, b) =>
        b.rerank_score - a.rerank_score ||
        a.rerank_corpus_id - b.rerank_corpus_id
    );
  }
}

/**
 * Fault-injection reranker: deliberately returns the worst-scoring documents
 * first. Used only to validate that the evaluation report catches mis-ordered
 * retrieval results.
 */
class ReverseReranker extends LocalReranker {
  order(scored) {
    return scored.sort(
      (a, b) =>
        a.rerank_score - b.rerank_score ||
        a.rerank_corpus_id - b.rerank_corpus_id
    );
  }
}

module.exports = {
  LocalReranker,
  ReverseReranker,
};
