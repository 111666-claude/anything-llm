const path = require("path");
const fs = require("fs");
const os = require("os");
const { execFileSync, spawnSync } = require("child_process");
const {
  loadDataset,
  runRetrievalEvaluation,
  evaluateThresholds,
  diffReports,
} = require("../../../utils/retrievalEval");
const {
  LocalVectorStore,
  DeterministicEmbedder,
} = require("../../../utils/retrievalEval/localVectorStore");
const {
  LocalReranker,
  ReverseReranker,
} = require("../../../utils/retrievalEval/localReranker");

const DATASETS_DIR = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "utils",
  "retrievalEval",
  "datasets"
);
const CLI_PATH = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "utils",
  "retrievalEval",
  "cli.js"
);
const HANDBOOK_DIR = path.join(DATASETS_DIR, "workspace-handbook");
const RELEASES_DIR = path.join(DATASETS_DIR, "release-notes");

function runCli(args = []) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
  });
}

describe("retrievalEval datasets", () => {
  test("both bundled datasets load and validate", () => {
    for (const dir of [HANDBOOK_DIR, RELEASES_DIR]) {
      const dataset = loadDataset(dir);
      expect(dataset.chunks.length).toBeGreaterThan(0);
      expect(dataset.queries.length).toBeGreaterThan(0);
      const chunkIds = new Set(dataset.chunks.map((c) => c.id));
      for (const query of dataset.queries) {
        for (const id of query.relevantChunkIds) {
          expect(chunkIds.has(id)).toBe(true);
        }
      }
    }
  });

  test("rejects a query that references an unknown chunk", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reteval-"));
    try {
      fs.writeFileSync(
        path.join(tmp, "corpus.json"),
        JSON.stringify({ chunks: [{ id: "c1", text: "hello world" }] })
      );
      fs.writeFileSync(
        path.join(tmp, "queries.json"),
        JSON.stringify({
          queries: [{ id: "q1", input: "hello", relevantChunkIds: ["nope"] }],
        })
      );
      expect(() => loadDataset(tmp)).toThrow(/unknown chunk/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("runRetrievalEvaluation", () => {
  test("bundled datasets score perfectly through the offline pipeline", async () => {
    for (const dir of [HANDBOOK_DIR, RELEASES_DIR]) {
      const dataset = loadDataset(dir);
      const report = await runRetrievalEvaluation({ dataset });
      expect(report.summary).toEqual({
        queryCount: dataset.queries.length,
        recallAtK: 1,
        hitRateAtK: 1,
        citationCoverage: 1,
        mrr: 1,
      });
      expect(evaluateThresholds(report.summary, dataset.thresholds)).toEqual(
        []
      );
      for (const query of report.queries) {
        expect(query.missing).toEqual([]);
      }
    }
  });

  test("is deterministic across runs", async () => {
    const dataset = loadDataset(HANDBOOK_DIR);
    const first = await runRetrievalEvaluation({ dataset });
    const second = await runRetrievalEvaluation({ dataset });
    expect(JSON.stringify(first)).toEqual(JSON.stringify(second));
  });

  test("catches deliberately mis-ordered reranker output", async () => {
    const dataset = loadDataset(HANDBOOK_DIR);
    const report = await runRetrievalEvaluation({
      dataset,
      vectorStore: new LocalVectorStore({
        embedder: new DeterministicEmbedder(),
        reranker: new ReverseReranker(),
      }),
    });
    // The reversed ranking pushes relevant chunks down, so MRR must drop.
    expect(report.summary.mrr).toBeLessThan(1);
    const failures = evaluateThresholds(report.summary, dataset.thresholds);
    expect(failures.some((f) => f.metric === "mrr")).toBe(true);
  });

  test("catches relevant chunks dropped from an enlarged candidate set", async () => {
    const dataset = loadDataset(HANDBOOK_DIR);
    // With a zero threshold every chunk is a rerank candidate, so the
    // reversed reranker fills topN with the worst chunks and recall falls.
    const report = await runRetrievalEvaluation({
      dataset,
      vectorStore: new LocalVectorStore({
        embedder: new DeterministicEmbedder(),
        reranker: new ReverseReranker(),
      }),
      similarityThreshold: 0,
    });
    expect(report.summary.recallAtK).toBeLessThan(1);
    const failures = evaluateThresholds(report.summary, dataset.thresholds);
    expect(failures.some((f) => f.metric === "recallAtK")).toBe(true);
  });

  test("diffReports flags per-query regressions against a baseline", async () => {
    const dataset = loadDataset(HANDBOOK_DIR);
    const baseline = await runRetrievalEvaluation({ dataset });
    const degraded = await runRetrievalEvaluation({
      dataset,
      vectorStore: new LocalVectorStore({
        embedder: new DeterministicEmbedder(),
        reranker: new ReverseReranker(),
      }),
    });
    const diff = diffReports(baseline, degraded);
    expect(diff.regressions.length).toBeGreaterThan(0);
    for (const regression of diff.regressions) {
      expect(regression.deltas.reciprocalRank).toBeLessThan(0);
    }
  });

  test("diffReports is empty for identical runs", async () => {
    const dataset = loadDataset(HANDBOOK_DIR);
    const baseline = await runRetrievalEvaluation({ dataset });
    const current = await runRetrievalEvaluation({ dataset });
    const diff = diffReports(baseline, current);
    expect(diff.regressions).toEqual([]);
    expect(diff.changes).toEqual([]);
  });
});

describe("retrievalEval CLI", () => {
  test("exits 0 when all datasets pass their thresholds", () => {
    const result = runCli([]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("RESULT: PASS");
  });

  test("exits 1 with a reproducible failure when results are mis-ordered", () => {
    const first = runCli(["--reranker", "reverse"]);
    const second = runCli(["--reranker", "reverse"]);
    expect(first.status).toBe(1);
    expect(second.status).toBe(1);
    expect(first.stdout).toContain("THRESHOLD FAIL");
    expect(first.stdout).toContain("RESULT: FAIL");
    // Reproducible: identical stdout on repeated runs.
    expect(second.stdout).toEqual(first.stdout);
  });

  test("exits 2 on a missing dataset", () => {
    const result = runCli(["--dataset", path.join(DATASETS_DIR, "nope")]);
    expect(result.status).toBe(2);
  });

  test("writes byte-identical JSON reports on repeated runs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reteval-"));
    try {
      const run1 = path.join(tmp, "run1");
      const run2 = path.join(tmp, "run2");
      expect(runCli(["--report", run1]).status).toBe(0);
      expect(runCli(["--report", run2]).status).toBe(0);
      for (const name of ["workspace-handbook", "release-notes"]) {
        const a = fs.readFileSync(path.join(run1, `${name}.json`), "utf8");
        const b = fs.readFileSync(path.join(run2, `${name}.json`), "utf8");
        expect(a).toEqual(b);
        const report = JSON.parse(a);
        expect(report.summary.recallAtK).toBe(1);
        expect(report.failures).toEqual([]);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("CLI threshold overrides can fail an otherwise passing run", () => {
    // Impossible threshold forces a threshold failure without touching data.
    const result = runCli(["--min-recall", "1.5"]);
    expect(result.status).toBe(1);
  });
});
