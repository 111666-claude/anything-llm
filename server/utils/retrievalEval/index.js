/**
 * Offline workspace retrieval evaluation.
 *
 * Runs a fixed question set (corpus + queries + human-annotated relevant
 * chunk ids) through the existing retrieval/rerank interfaces and reports
 * recall@K, Top-K hit rate, citation coverage, and per-case differences.
 *
 * Properties:
 *  - Fully offline: no LLM answers are generated and no production documents
 *    are read. The default backend is the deterministic LocalVectorStore.
 *  - Backend-agnostic: the runner only relies on the VectorDatabase provider
 *    contract (`performSimilaritySearch`), so a real backend (LanceDb,
 *    Qdrant, ...) can be evaluated against the same dataset unchanged.
 *  - Deterministic: identical inputs produce an identical report, so
 *    threshold failures give a reproducible exit code.
 */

const fs = require("fs");
const path = require("path");
const {
  DeterministicEmbedder,
  LocalVectorStore,
} = require("./localVectorStore");
const { LocalReranker } = require("./localReranker");

const DEFAULT_TOP_N = 4;
const DEFAULT_SIMILARITY_THRESHOLD = 0.25;
const SCORE_PRECISION = 6;

/** Round to a fixed precision so reports are byte-stable across runs. */
function round(value, precision = SCORE_PRECISION) {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

/**
 * Load and validate an evaluation dataset directory.
 *
 * Expected files:
 *  - corpus.json:     { "namespace"?: string, "chunks": [{ "id", "text", "metadata"? }] }
 *  - queries.json:    { "queries": [{ "id", "input", "relevantChunkIds": [] }] }
 *  - thresholds.json: (optional) { "recallAtK"?, "hitRateAtK"?, "citationCoverage"? }
 *
 * @param {string} datasetDir
 * @returns {{name: string, namespace: string, chunks: any[], queries: any[], thresholds: Object}}
 */
function loadDataset(datasetDir) {
  const readJson = (file) => {
    const filePath = path.join(datasetDir, file);
    if (!fs.existsSync(filePath))
      throw new Error(`Dataset ${datasetDir} is missing ${file}`);
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (e) {
      throw new Error(`Dataset ${datasetDir}: invalid JSON in ${file}: ${e.message}`);
    }
  };

  const corpus = readJson("corpus.json");
  const queryFile = readJson("queries.json");
  const thresholds = fs.existsSync(path.join(datasetDir, "thresholds.json"))
    ? readJson("thresholds.json")
    : {};

  const chunks = corpus.chunks;
  if (!Array.isArray(chunks) || chunks.length === 0)
    throw new Error(`Dataset ${datasetDir}: corpus.json has no chunks`);
  const chunkIds = new Set();
  for (const chunk of chunks) {
    if (!chunk.id || typeof chunk.text !== "string")
      throw new Error(
        `Dataset ${datasetDir}: every chunk needs an "id" and a "text"`
      );
    if (chunkIds.has(chunk.id))
      throw new Error(`Dataset ${datasetDir}: duplicate chunk id "${chunk.id}"`);
    chunkIds.add(chunk.id);
  }

  const queries = queryFile.queries;
  if (!Array.isArray(queries) || queries.length === 0)
    throw new Error(`Dataset ${datasetDir}: queries.json has no queries`);
  const queryIds = new Set();
  for (const query of queries) {
    if (!query.id || typeof query.input !== "string")
      throw new Error(
        `Dataset ${datasetDir}: every query needs an "id" and an "input"`
      );
    if (queryIds.has(query.id))
      throw new Error(`Dataset ${datasetDir}: duplicate query id "${query.id}"`);
    queryIds.add(query.id);
    if (
      !Array.isArray(query.relevantChunkIds) ||
      query.relevantChunkIds.length === 0
    )
      throw new Error(
        `Dataset ${datasetDir}: query "${query.id}" has no relevantChunkIds`
      );
    for (const chunkId of query.relevantChunkIds) {
      if (!chunkIds.has(chunkId))
        throw new Error(
          `Dataset ${datasetDir}: query "${query.id}" references unknown chunk "${chunkId}"`
        );
    }
  }

  const name = path.basename(path.resolve(datasetDir));
  return {
    name,
    namespace: corpus.namespace || `eval-${name}`,
    chunks,
    queries,
    thresholds,
  };
}

/**
 * Run one dataset through the retrieval pipeline and compute metrics.
 *
 * @param {Object} config
 * @param {Object} config.dataset - Dataset from loadDataset().
 * @param {Object} [config.vectorStore] - Anything implementing the provider
 *   contract (addDocumentToNamespace, deleteVectorsInNamespace,
 *   performSimilaritySearch). Defaults to an offline LocalVectorStore.
 * @param {Object} [config.embedder] - Query embedder (LLMConnector contract).
 * @param {number} [config.topN] - Final context size (citations kept for the answer).
 * @param {number} [config.evalK] - Rank cutoff for recall@K / hit@K. >= topN.
 * @param {number} [config.similarityThreshold] - Minimum score for a source.
 * @param {boolean} [config.rerank] - Run the reranking stage.
 * @returns {Promise<Object>} Deterministic evaluation report.
 */
async function runRetrievalEvaluation({
  dataset,
  vectorStore = null,
  embedder = null,
  topN = DEFAULT_TOP_N,
  evalK = null,
  similarityThreshold = DEFAULT_SIMILARITY_THRESHOLD,
  rerank = true,
}) {
  const k = evalK || topN;
  if (k < topN)
    throw new Error(`evalK (${k}) must be >= topN (${topN})`);

  const store =
    vectorStore ||
    new LocalVectorStore({
      embedder: embedder || new DeterministicEmbedder(),
      reranker: rerank ? new LocalReranker() : null,
    });
  const queryEmbedder = embedder || store.embedder || new DeterministicEmbedder();

  // Re-ingest from scratch so repeated runs are identical.
  await store.deleteVectorsInNamespace(dataset.namespace);
  await store.addDocumentToNamespace(dataset.namespace, dataset.chunks);

  const queryResults = [];
  for (const query of [...dataset.queries].sort((a, b) =>
    a.id < b.id ? -1 : 1
  )) {
    const { sources } = await store.performSimilaritySearch({
      namespace: dataset.namespace,
      input: query.input,
      LLMConnector: queryEmbedder,
      similarityThreshold,
      topN: k, // fetch down to the evaluation cutoff; citations use the first topN
      filterIdentifiers: [],
      rerank,
    });

    const retrieved = sources.map((source, i) => ({
      id: source.id,
      rank: i + 1,
      score: round(typeof source.score === "number" ? source.score : 0),
    }));
    const expected = [...query.relevantChunkIds].sort();
    const atK = new Set(retrieved.slice(0, k).map((r) => r.id));
    const cited = new Set(retrieved.slice(0, topN).map((r) => r.id));
    const hitsAtK = expected.filter((id) => atK.has(id));
    const citedHits = expected.filter((id) => cited.has(id));
    const firstRelevant = retrieved.find((r) => expected.includes(r.id));

    queryResults.push({
      id: query.id,
      input: query.input,
      expected,
      retrieved,
      missing: expected.filter((id) => !cited.has(id)),
      unexpected: retrieved
        .slice(0, topN)
        .map((r) => r.id)
        .filter((id) => !expected.includes(id)),
      recallAtK: round(hitsAtK.length / expected.length),
      hitAtK: hitsAtK.length > 0 ? 1 : 0,
      citationCoverage: round(citedHits.length / expected.length),
      reciprocalRank: round(firstRelevant ? 1 / firstRelevant.rank : 0),
    });
  }

  const average = (key) =>
    round(
      queryResults.reduce((sum, q) => sum + q[key], 0) / queryResults.length
    );

  return {
    dataset: dataset.name,
    namespace: dataset.namespace,
    config: {
      topN,
      evalK: k,
      similarityThreshold,
      rerank,
      backend: store.name || "unknown",
    },
    summary: {
      queryCount: queryResults.length,
      recallAtK: average("recallAtK"),
      hitRateAtK: average("hitAtK"),
      citationCoverage: average("citationCoverage"),
      mrr: average("reciprocalRank"),
    },
    queries: queryResults,
  };
}

/**
 * Check a report summary against thresholds.
 * @param {Object} summary - Report summary (recallAtK, hitRateAtK, citationCoverage).
 * @param {Object} thresholds - Minimum acceptable values; missing keys are unchecked.
 * @returns {{metric: string, expected: number, actual: number}[]} Failures (empty = pass).
 */
function evaluateThresholds(summary, thresholds = {}) {
  const failures = [];
  for (const metric of [
    "recallAtK",
    "hitRateAtK",
    "citationCoverage",
    "mrr",
  ]) {
    const expected = thresholds[metric];
    if (expected === undefined || expected === null) continue;
    const actual = summary[metric];
    if (actual < expected - 1e-9) failures.push({ metric, expected, actual });
  }
  return failures;
}

/**
 * Per-case diff of two reports for the same dataset: metric deltas and
 * retrieved-id changes per query. A query is a regression when any metric
 * decreased or a previously retrieved expected chunk disappeared.
 *
 * @param {Object} baseline - Earlier report.
 * @param {Object} current - New report.
 * @returns {{regressions: any[], changes: any[]}}
 */
function diffReports(baseline, current) {
  const baselineQueries = new Map(baseline.queries.map((q) => [q.id, q]));
  const regressions = [];
  const changes = [];

  for (const query of current.queries) {
    const before = baselineQueries.get(query.id);
    if (!before) continue;
    const beforeIds = before.retrieved.map((r) => r.id).join(",");
    const afterIds = query.retrieved.map((r) => r.id).join(",");
    const deltas = {
      recallAtK: round(query.recallAtK - before.recallAtK),
      hitAtK: round(query.hitAtK - before.hitAtK),
      citationCoverage: round(
        query.citationCoverage - before.citationCoverage
      ),
      reciprocalRank: round(query.reciprocalRank - before.reciprocalRank),
    };
    const newlyMissing = query.missing.filter(
      (id) => !before.missing.includes(id)
    );
    const regressed =
      deltas.recallAtK < 0 ||
      deltas.hitAtK < 0 ||
      deltas.citationCoverage < 0 ||
      deltas.reciprocalRank < 0 ||
      newlyMissing.length > 0;

    if (beforeIds === afterIds && !regressed) continue;
    const entry = {
      queryId: query.id,
      before: before.retrieved.map((r) => r.id),
      after: query.retrieved.map((r) => r.id),
      deltas,
      newlyMissing,
    };
    changes.push(entry);
    if (regressed) regressions.push(entry);
  }
  return { regressions, changes };
}

module.exports = {
  loadDataset,
  runRetrievalEvaluation,
  evaluateThresholds,
  diffReports,
  round,
  DEFAULT_TOP_N,
  DEFAULT_SIMILARITY_THRESHOLD,
};
