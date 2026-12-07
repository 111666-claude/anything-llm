#!/usr/bin/env node
/**
 * Offline workspace retrieval evaluation CLI.
 *
 * Runs fixed retrieval evaluation datasets through the existing
 * retrieval/rerank interfaces and fails (exit code 1) when quality metrics
 * drop below the dataset's thresholds. Never calls an LLM for answers and
 * never reads production documents.
 *
 * Usage:
 *   node utils/retrievalEval/cli.js [options]
 *
 * Options:
 *   --dataset <dir>       Dataset directory. Repeatable. Defaults to the two
 *                         bundled datasets in utils/retrievalEval/datasets/.
 *   --topN <n>            Final context size used for citations (default 4).
 *   --evalK <n>           Rank cutoff for recall@K / hit@K (default = topN).
 *   --threshold <f>       Similarity threshold for sources (default 0.25).
 *   --reranker <mode>     local | none | reverse (default local).
 *                         "reverse" is deliberate fault injection to prove the
 *                         report catches mis-ordered results.
 *   --min-recall <f>      Override the dataset recall@K threshold.
 *   --min-hit-rate <f>    Override the dataset hit-rate@K threshold.
 *   --min-coverage <f>    Override the dataset citation coverage threshold.
 *   --min-mrr <f>         Override the dataset MRR threshold.
 *   --report <path>       Write the JSON report. File for a single dataset,
 *                         directory for multiple.
 *   --baseline <path>     Previous report to diff against (file or directory,
 *                         mirrors --report). Diffs are printed per query.
 *   --help                Show this help.
 *
 * Exit codes (reproducible - same inputs always give the same code):
 *   0  all datasets passed their thresholds
 *   1  at least one dataset failed its thresholds
 *   2  usage or dataset error
 */

const fs = require("fs");
const path = require("path");
const {
  loadDataset,
  runRetrievalEvaluation,
  evaluateThresholds,
  diffReports,
} = require("./index");
const { LocalVectorStore, DeterministicEmbedder } = require("./localVectorStore");
const { LocalReranker, ReverseReranker } = require("./localReranker");

const EXIT_PASS = 0;
const EXIT_THRESHOLD_FAILURE = 1;
const EXIT_ERROR = 2;

const DEFAULT_DATASETS = [
  path.join(__dirname, "datasets", "workspace-handbook"),
  path.join(__dirname, "datasets", "release-notes"),
];

function parseArgs(argv) {
  const args = {
    datasets: [],
    topN: 4,
    evalK: null,
    threshold: 0.25,
    reranker: "local",
    minRecall: null,
    minHitRate: null,
    minCoverage: null,
    minMrr: null,
    report: null,
    baseline: null,
  };
  const takeValue = (flag, i) => {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`Missing value for ${flag}`);
    return value;
  };
  const takeNumber = (flag, i) => {
    const value = Number(takeValue(flag, i));
    if (Number.isNaN(value)) throw new Error(`Invalid number for ${flag}`);
    return value;
  };

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--dataset":
        args.datasets.push(takeValue("--dataset", i));
        i++;
        break;
      case "--topN":
        args.topN = takeNumber("--topN", i);
        i++;
        break;
      case "--evalK":
        args.evalK = takeNumber("--evalK", i);
        i++;
        break;
      case "--threshold":
        args.threshold = takeNumber("--threshold", i);
        i++;
        break;
      case "--reranker": {
        const mode = takeValue("--reranker", i);
        if (!["local", "none", "reverse"].includes(mode))
          throw new Error(`Unknown reranker mode "${mode}"`);
        args.reranker = mode;
        i++;
        break;
      }
      case "--min-recall":
        args.minRecall = takeNumber("--min-recall", i);
        i++;
        break;
      case "--min-hit-rate":
        args.minHitRate = takeNumber("--min-hit-rate", i);
        i++;
        break;
      case "--min-coverage":
        args.minCoverage = takeNumber("--min-coverage", i);
        i++;
        break;
      case "--min-mrr":
        args.minMrr = takeNumber("--min-mrr", i);
        i++;
        break;
      case "--report":
        args.report = takeValue("--report", i);
        i++;
        break;
      case "--baseline":
        args.baseline = takeValue("--baseline", i);
        i++;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  if (args.datasets.length === 0) args.datasets = DEFAULT_DATASETS;
  return args;
}

function resolveThresholds(datasetThresholds, args) {
  return {
    ...(datasetThresholds.recallAtK !== undefined
      ? { recallAtK: datasetThresholds.recallAtK }
      : {}),
    ...(datasetThresholds.hitRateAtK !== undefined
      ? { hitRateAtK: datasetThresholds.hitRateAtK }
      : {}),
    ...(datasetThresholds.citationCoverage !== undefined
      ? { citationCoverage: datasetThresholds.citationCoverage }
      : {}),
    ...(datasetThresholds.mrr !== undefined
      ? { mrr: datasetThresholds.mrr }
      : {}),
    ...(args.minRecall !== null ? { recallAtK: args.minRecall } : {}),
    ...(args.minHitRate !== null ? { hitRateAtK: args.minHitRate } : {}),
    ...(args.minCoverage !== null
      ? { citationCoverage: args.minCoverage }
      : {}),
    ...(args.minMrr !== null ? { mrr: args.minMrr } : {}),
  };
}

function formatQueryLine(query) {
  const ok = query.missing.length === 0;
  const retrieved = query.retrieved
    .map((r) => `${r.id}#${r.rank}@${r.score}`)
    .join(", ");
  let line = `  ${ok ? "PASS" : "FAIL"} ${query.id}  recall@K=${query.recallAtK} hit@K=${query.hitAtK} coverage=${query.citationCoverage} rr=${query.reciprocalRank}`;
  line += `\n       expected: ${query.expected.join(", ")}`;
  line += `\n       retrieved: ${retrieved || "(none)"}`;
  if (query.missing.length > 0)
    line += `\n       missing: ${query.missing.join(", ")}`;
  if (query.unexpected.length > 0)
    line += `\n       unannotated in topN: ${query.unexpected.join(", ")}`;
  return line;
}

function reportPathFor(reportArg, datasetName, datasetCount) {
  if (datasetCount === 1 && reportArg.endsWith(".json")) return reportArg;
  return path.join(reportArg, `${datasetName}.json`);
}

function loadBaseline(baselineArg, datasetName, datasetCount) {
  if (!baselineArg) return null;
  const baselinePath = reportPathFor(baselineArg, datasetName, datasetCount);
  if (!fs.existsSync(baselinePath)) return null;
  return JSON.parse(fs.readFileSync(baselinePath, "utf8"));
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[retrieval-eval] ${e.message}`);
    process.exit(EXIT_ERROR);
  }
  if (args.help) {
    console.log(
      fs
        .readFileSync(__filename, "utf8")
        .split("\n")
        .filter((line) => line.startsWith(" *") || line.startsWith("/*"))
        .join("\n")
    );
    process.exit(EXIT_PASS);
  }

  const reports = [];
  let anyFailure = false;

  for (const datasetDir of args.datasets) {
    let dataset;
    try {
      dataset = loadDataset(datasetDir);
    } catch (e) {
      console.error(`[retrieval-eval] ${e.message}`);
      process.exit(EXIT_ERROR);
    }

    const reranker =
      args.reranker === "reverse"
        ? new ReverseReranker()
        : new LocalReranker();
    const vectorStore = new LocalVectorStore({
      embedder: new DeterministicEmbedder(),
      reranker,
    });

    const report = await runRetrievalEvaluation({
      dataset,
      vectorStore,
      topN: args.topN,
      evalK: args.evalK,
      similarityThreshold: args.threshold,
      rerank: args.reranker !== "none",
    });

    const thresholds = resolveThresholds(dataset.thresholds, args);
    const failures = evaluateThresholds(report.summary, thresholds);
    report.thresholds = thresholds;
    report.failures = failures;
    reports.push(report);

    console.log(
      `\n[retrieval-eval] dataset=${report.dataset} backend=${report.config.backend} rerank=${report.config.rerank} topN=${report.config.topN} evalK=${report.config.evalK} threshold=${report.config.similarityThreshold}`
    );
    for (const query of report.queries) console.log(formatQueryLine(query));
    console.log(
      `  SUMMARY queries=${report.summary.queryCount} recall@K=${report.summary.recallAtK} hitRate@K=${report.summary.hitRateAtK} citationCoverage=${report.summary.citationCoverage} mrr=${report.summary.mrr}`
    );

    const baseline = loadBaseline(
      args.baseline,
      report.dataset,
      args.datasets.length
    );
    if (baseline) {
      const diff = diffReports(baseline, report);
      report.baselineDiff = diff;
      for (const change of diff.changes) {
        const tag = diff.regressions.includes(change) ? "REGRESSION" : "changed";
        console.log(
          `  DIFF ${tag} ${change.queryId}: [${change.before.join(", ")}] -> [${change.after.join(", ")}] deltas=${JSON.stringify(change.deltas)}`
        );
      }
      if (diff.changes.length === 0)
        console.log("  DIFF no per-query changes vs baseline");
    }

    if (failures.length > 0) {
      anyFailure = true;
      for (const failure of failures) {
        console.log(
          `  THRESHOLD FAIL ${failure.metric}: expected >= ${failure.expected}, got ${failure.actual}`
        );
      }
    } else {
      console.log("  THRESHOLDS OK");
    }
  }

  if (args.report) {
    for (const report of reports) {
      const outPath = reportPathFor(
        args.report,
        report.dataset,
        reports.length
      );
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
      console.log(`[retrieval-eval] wrote report ${outPath}`);
    }
  }

  if (anyFailure) {
    console.log("\n[retrieval-eval] RESULT: FAIL");
    process.exit(EXIT_THRESHOLD_FAILURE);
  }
  console.log("\n[retrieval-eval] RESULT: PASS");
  process.exit(EXIT_PASS);
}

main().catch((e) => {
  console.error(`[retrieval-eval] ${e.stack || e.message}`);
  process.exit(EXIT_ERROR);
});
