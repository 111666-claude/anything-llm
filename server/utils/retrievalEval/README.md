# Workspace retrieval evaluation (offline)

Regression harness for workspace retrieval quality. It runs a **fixed
question set** — corpus chunks, queries, and human-annotated relevant chunk
ids — through the existing retrieval/rerank interfaces and reports whether
citation quality moved after a retrieval-parameter or backend change.

- **Fully offline**: no LLM answers are generated, no model is downloaded,
  no production documents are read. The default backend is a deterministic
  in-memory store (`LocalVectorStore`) with a lexical hashing embedder, so a
  fixed dataset produces a bit-identical report on every run.
- **Same interfaces as production**: the runner drives
  `performSimilaritySearch` → `similarityResponse` /
  `rerankedSimilarityResponse` → `curateSources`, the exact contract the chat
  pipeline uses (`utils/vectorDbProviders/base.js`), and the rerank stage
  follows the `NativeEmbeddingReranker.rerank(query, documents, { topK })`
  contract.
- **Backend-agnostic datasets**: a dataset is plain JSON. To evaluate a real
  vector backend, pass any provider implementing the same
  `performSimilaritySearch` contract (eg. from `getVectorDbClass()`) as
  `vectorStore` to `runRetrievalEvaluation` — the question set and metrics
  are unchanged, so backend swaps are comparable.

## Quick start

```bash
cd server
yarn eval:retrieval                 # runs the two bundled datasets
node utils/retrievalEval/cli.js --dataset path/to/my-dataset
```

## What it reports

Per query: expected vs retrieved chunk ids (with rank and score), missing
chunks, unannotated chunks in the final context, and:

| Metric | Meaning |
| --- | --- |
| `recallAtK` | fraction of annotated chunks found in the top `evalK` |
| `hitRateAtK` | 1 when at least one annotated chunk is in the top `evalK` |
| `citationCoverage` | fraction of annotated chunks in the final `topN` sources (what the answer would cite) |
| `mrr` | mean reciprocal rank of the first annotated chunk — catches mis-ordering that set-based metrics miss |

Summaries are macro-averages over the dataset's queries. With
`--baseline <report>` the CLI also prints a per-query diff (rank changes and
metric deltas, regressions flagged) against a previous run.

## Exit codes (reproducible)

| Code | Meaning |
| --- | --- |
| 0 | all datasets passed their thresholds |
| 1 | at least one threshold failed |
| 2 | usage or dataset error |

Same inputs always produce the same exit code: reports contain no timestamps
or randomness, and scores are rounded to fixed precision.

## Dataset format

A dataset is a directory with three files:

```
my-dataset/
  corpus.json      { "namespace"?: string, "chunks": [{ "id", "text", "metadata"? }] }
  queries.json     { "queries": [{ "id", "input", "relevantChunkIds": [...] }] }
  thresholds.json  (optional) { "recallAtK"?, "hitRateAtK"?, "citationCoverage"?, "mrr"? }
```

`relevantChunkIds` are the human-annotated chunks a correct answer must cite.
Loading validates referential integrity (unknown or duplicate ids are
rejected). Two bundled datasets live in `datasets/` (`workspace-handbook`,
`release-notes`) and run by default.

## CLI options

```
--dataset <dir>       Dataset directory (repeatable; defaults to the two bundled datasets)
--topN <n>            Final context size used for citations (default 4)
--evalK <n>           Rank cutoff for recall@K / hit@K (default = topN)
--threshold <f>       Similarity threshold for sources (default 0.25)
--reranker <mode>     local | none | reverse (default local)
--min-recall <f>      Override the dataset recall@K threshold
--min-hit-rate <f>    Override the dataset hit-rate@K threshold
--min-coverage <f>    Override the dataset citation coverage threshold
--min-mrr <f>         Override the dataset MRR threshold
--report <path>       Write the JSON report (file for one dataset, directory for several)
--baseline <path>     Previous report to diff against (file or directory)
```

## Self-check: proving the harness catches regressions

`--reranker reverse` swaps in a fault-injection reranker that returns the
worst candidates first. On the bundled datasets this drops MRR below the
dataset threshold and the CLI exits 1:

```bash
node utils/retrievalEval/cli.js --reranker reverse   # exits 1, THRESHOLD FAIL mrr
```

The jest suite (`server/__tests__/utils/retrievalEval/`) runs both bundled
datasets, asserts perfect scores on the healthy path, and asserts the
mis-ordered run fails with exit code 1.

## Evaluating a real vector backend

```js
const { getVectorDbClass } = require("../helpers"); // server/utils/helpers
const { loadDataset, runRetrievalEvaluation } = require("./index");

const dataset = loadDataset("datasets/workspace-handbook");
const report = await runRetrievalEvaluation({
  dataset,
  vectorStore: getVectorDbClass(), // LanceDb, Qdrant, ...
  embedder: myEmbedder,            // anything with embedTextInput()
});
```

The dataset, metrics, and thresholds are identical across backends, so a
backend swap keeps the same question-set semantics.
