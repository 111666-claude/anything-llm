/* eslint-env jest, node */

/**
 * Unit tests for the workspace evidence threshold gate
 * (`server/utils/evidenceGate`).
 *
 * The acceptance fixtures are fixed and checked in next to this file:
 *   - fixtures/corpus-contradiction-a.txt / -b.txt : two mutually
 *     contradictory Chinese legal corpus segments (6-month vs 1-month
 *     probation cap, with the 2024 guidance claiming precedence).
 *   - fixtures/streams/*.json                       : recorded model streams
 *     (OpenAI-style chunk arrays) for the one-sided over-confident answer,
 *     the conflict-aware balanced answer, the empty-retrieval hallucination
 *     and a plain greeting.
 */

const fs = require("fs");
const path = require("path");
const {
  evaluateEvidenceGate,
  applyEvidenceGate,
  normalizeGateConfig,
  parseInlineCitations,
  extractQuantifiedSignatures,
  detectContradictions,
  sourceIdentity,
} = require("../../../utils/evidenceGate");

const FIXTURES_DIR = path.join(__dirname, "fixtures");

function readCorpus(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8");
}

function loadRecordedStream(name) {
  const recording = JSON.parse(
    fs.readFileSync(path.join(FIXTURES_DIR, "streams", name), "utf8")
  );
  const text = recording.chunks
    .map((chunk) => chunk?.choices?.[0]?.delta?.content || "")
    .join("");
  expect(text).toBe(recording.expectedText); // recording must round-trip
  return { query: recording.query, text, recording };
}

const corpusA = readCorpus("corpus-contradiction-a.txt");
const corpusB = readCorpus("corpus-contradiction-b.txt");

const sourceA = {
  id: "chunk-contradiction-a",
  title: "员工试用期管理办法（2019年版）",
  chunkSource: "file:///fixtures/corpus-contradiction-a.txt",
  published: "2019-05-01",
  score: 0.81,
  text: corpusA,
};
const sourceB = {
  id: "chunk-contradiction-b",
  title: "劳动用工合规指引（2024年修订）",
  chunkSource: "file:///fixtures/corpus-contradiction-b.txt",
  published: "2024-01-01",
  score: 0.79,
  text: corpusB,
};

const ledger = [
  { evidenceId: "ev-0", origin: "search", ...sourceA },
  { evidenceId: "ev-1", origin: "search", ...sourceB },
];
const citations = [sourceA, sourceB];
const CONTRADICTION_QUERY = "根据知识库，试用期最长可以约定多久？";

describe("evidenceGate config", () => {
  test("defaults to disabled with a 0.75 threshold", () => {
    expect(normalizeGateConfig(undefined)).toEqual({
      enabled: false,
      threshold: 0.75,
    });
    expect(normalizeGateConfig({})).toEqual({
      enabled: false,
      threshold: 0.75,
    });
  });

  test("coerces form/string booleans and clamps the threshold", () => {
    expect(
      normalizeGateConfig({
        evidenceGateEnabled: "true",
        evidenceGateThreshold: "0.3",
      })
    ).toEqual({ enabled: true, threshold: 0.3 });
    expect(
      normalizeGateConfig({
        evidenceGateEnabled: "on",
        evidenceGateThreshold: 2,
      })
    ).toEqual({ enabled: true, threshold: 1 });
    expect(
      normalizeGateConfig({
        evidenceGateEnabled: "false",
        evidenceGateThreshold: -1,
      })
    ).toEqual({ enabled: false, threshold: 0 });
    expect(
      normalizeGateConfig({
        evidenceGateEnabled: true,
        evidenceGateThreshold: "not-a-number",
      })
    ).toEqual({ enabled: true, threshold: 0.75 });
  });

  test("applyEvidenceGate is a passthrough when the workspace policy is off", () => {
    const answer = "Model answer with no gate.";
    const outcome = applyEvidenceGate({
      workspace: { evidenceGateEnabled: false },
      query: "q",
      answer,
      ledger,
      citations,
    });
    expect(outcome.enabled).toBe(false);
    expect(outcome.verdict).toBeNull();
    expect(outcome.finalText).toBe(answer);
  });
});

describe("fixed contradictory corpus + recorded streams", () => {
  test("the two fixed corpus segments contain the opposing 6-month / 1-month rules", () => {
    expect(corpusA).toContain("试用期最长为六个月");
    expect(corpusB).toContain("试用期一律不得超过一个月");
    expect(corpusB).toContain("以本指引为准");
  });

  test("detects the quantified cross-source contradiction (6 vs 1 months)", () => {
    const contradictions = detectContradictions(ledger, {
      focusText: CONTRADICTION_QUERY,
    });
    const canonical = contradictions.find(
      (c) =>
        c.kind === "quantified" &&
        c.clashes.some(
          (clash) =>
            clash.unit === "month" &&
            ((clash.a === 6 && clash.b === 1) ||
              (clash.a === 1 && clash.b === 6))
        ) &&
        c.sourceA.title.includes("2019") &&
        c.sourceB.title.includes("2024")
    );
    expect(canonical).toBeTruthy();
    expect(canonical.relevant).toBe(true);
    // Ranking surfaces the headline max-limit conflict first.
    expect(contradictions[0].detail).toContain("六个月");
    expect(contradictions[0].detail).toContain("一个月");
  });

  test("recorded one-sided confident stream is blocked with a reserved answer and reasons", () => {
    const { text } = loadRecordedStream("confident-one-sided.json");
    const verdict = evaluateEvidenceGate({
      query: CONTRADICTION_QUERY,
      answer: text,
      ledger,
      citations,
      threshold: 0.75,
    });

    expect(verdict.status).toBe("insufficient");
    expect(verdict.reasons.map((r) => r.code)).toContain(
      "CONTRADICTORY_EVIDENCE"
    );
    // The answer is lexically traceable to corpus A (100% key claims), but
    // the conflicting evidence makes the one-sided certainty unacceptable.
    expect(verdict.metrics.groundedRatio).toBe(1);
    expect(verdict.metrics.blockingContradictionCount).toBeGreaterThan(0);

    // The reserved answer is explicit, visible and names the real sources.
    expect(verdict.reservedText).toContain("证据门槛");
    expect(verdict.reservedText).toContain("CONTRADICTORY_EVIDENCE");
    expect(verdict.reservedText).toContain(sourceA.title);
    expect(verdict.reservedText).toContain(sourceB.title);
    expect(verdict.reservedText).toContain("六个月");
    expect(verdict.reservedText).toContain("一个月");
    // It must not contain the model's over-confident one-sided conclusion as
    // the reserved response text.
    expect(verdict.reservedText).not.toContain("可以直接按此执行");
    // Citation identities in the set all trace to sent fragments; the [1]
    // marker resolves to citation #1 (corpus A) and is not fabricated.
    expect(verdict.citations.unresolved).toHaveLength(0);
    expect(verdict.citations.setAudit.every((e) => e.traceable)).toBe(true);
  });

  test("recorded conflict-aware balanced stream passes without replacement", () => {
    const { text } = loadRecordedStream("balanced-conflict-aware.json");
    const verdict = evaluateEvidenceGate({
      query: CONTRADICTION_QUERY,
      answer: text,
      ledger,
      citations,
      threshold: 0.75,
    });

    expect(verdict.status).toBe("verified");
    expect(verdict.reservedText).toBeNull();
    // Conflict is detected but acknowledged by the answer -> not blocking.
    expect(verdict.contradictions.length).toBeGreaterThan(0);
    expect(verdict.metrics.blockingContradictionCount).toBe(0);
    // Every claim classified as a key assertion is grounded; conflict-summary
    // and advisory sentences are tagged meta and excluded from the ratio.
    const assertions = verdict.claims.filter((c) => c.kind === "assertion");
    expect(assertions.length).toBeGreaterThanOrEqual(3);
    expect(assertions.every((c) => c.grounded)).toBe(true);
    expect(verdict.metrics.groundedRatio).toBe(1);
    // The source-attributing sentence about the 2024 precedence clause is
    // still scored and traceable even though it mentions the conflict.
    const precedenceClaim = verdict.claims.find((c) =>
      c.text.includes("以该指引为准")
    );
    expect(precedenceClaim?.grounded).toBe(true);
  });

  test("empty retrieval + recorded hallucination is blocked with an empty citation set", () => {
    const { text, query } = loadRecordedStream(
      "empty-retrieval-hallucination.json"
    );
    const verdict = evaluateEvidenceGate({
      query,
      answer: text,
      ledger: [],
      citations: [],
      threshold: 0.75,
    });

    expect(verdict.status).toBe("insufficient");
    expect(verdict.reasons.map((r) => r.code)).toEqual(
      expect.arrayContaining(["NO_EVIDENCE", "FABRICATED_CITATION"])
    );
    expect(verdict.metrics.ledgerCount).toBe(0);
    expect(verdict.metrics.citationSetSize).toBe(0);
    expect(verdict.citations.setAudit).toHaveLength(0);
    // The fabricated [1] marker has no citation to resolve to.
    expect(verdict.citations.unresolved).toHaveLength(1);
    expect(verdict.citations.unresolved[0].reason).toBe(
      "NUMERIC_INDEX_OUT_OF_RANGE"
    );
    expect(verdict.reservedText).toContain("空检索结果");
    expect(verdict.reservedText).not.toContain("500 毫克");
  });

  test("recorded greeting is bypassed and preserves the original reply", () => {
    const { text, query } = loadRecordedStream("chitchat-greeting.json");
    const verdict = evaluateEvidenceGate({
      query,
      answer: text,
      ledger, // even with fragments present
      citations,
    });
    expect(verdict.status).toBe("bypassed");
    expect(verdict.reasons[0].code).toBe("CHITCHAT_BYPASS");
    expect(verdict.reservedText).toBeNull();

    const outcome = applyEvidenceGate({
      workspace: { evidenceGateEnabled: true, evidenceGateThreshold: 0.75 },
      query,
      answer: text,
      ledger,
      citations,
    });
    expect(outcome.finalText).toBe(text);
  });
});

describe("claim grounding and threshold", () => {
  const fragment = {
    evidenceId: "ev-0",
    id: "doc-1",
    title: "临床用药指南",
    text: "阿司匹林成人常用剂量为每日 100 毫克，用于心血管事件二级预防时应遵医嘱长期服用。",
  };

  test("a paraphrased quantified claim is grounded via lexical + signature alignment", () => {
    const verdict = evaluateEvidenceGate({
      query: "阿司匹林剂量是多少？",
      answer: "阿司匹林成人常用剂量为每日 100 毫克。",
      ledger: [fragment],
      citations: [{ ...fragment }],
      threshold: 0.75,
    });
    expect(verdict.status).toBe("verified");
    expect(verdict.claims[0].grounded).toBe(true);
    expect(verdict.metrics.groundedRatio).toBe(1);
  });

  test("an answer with no support fails LOW_GROUNDING at the default threshold", () => {
    const verdict = evaluateEvidenceGate({
      query: "阿司匹林剂量是多少？",
      answer: "该药对儿童绝对安全，可按体重加倍服用，且无需医生指导。",
      ledger: [fragment],
      citations: [{ ...fragment }],
      threshold: 0.75,
    });
    expect(verdict.status).toBe("insufficient");
    expect(verdict.reasons.map((r) => r.code)).toContain("LOW_GROUNDING");
  });

  test("the configurable threshold controls the grounding pass line", () => {
    // Two claims: one verbatim-supported, one completely unrelated.
    const answer =
      "阿司匹林成人常用剂量为每日 100 毫克。今天天气晴朗适合户外活动。";
    const strict = evaluateEvidenceGate({
      query: "阿司匹林剂量",
      answer,
      ledger: [fragment],
      citations: [{ ...fragment }],
      threshold: 0.9,
    });
    expect(strict.status).toBe("insufficient");
    expect(strict.reasons.map((r) => r.code)).toContain("LOW_GROUNDING");

    const permissive = evaluateEvidenceGate({
      query: "阿司匹林剂量",
      answer,
      ledger: [fragment],
      citations: [{ ...fragment }],
      threshold: 0.4,
    });
    // 1/2 = 0.5 >= 0.4 and no other blocker.
    expect(permissive.status).toBe("verified");
  });

  test("think blocks are stripped before claim checking", () => {
    const verdict = evaluateEvidenceGate({
      query: "阿司匹林剂量",
      answer:
        "<think>我需要回忆指南内容……</think>阿司匹林成人常用剂量为每日 100 毫克。",
      ledger: [fragment],
      citations: [{ ...fragment }],
    });
    expect(verdict.status).toBe("verified");
    expect(verdict.claims.some((c) => c.text.includes("我需要回忆"))).toBe(
      false
    );
  });
});

describe("citation identity integrity", () => {
  test("numeric markers resolve 1-based against the final citation set", () => {
    const markers = parseInlineCitations(
      "结论见[1]，另一处见【2】，还有[^1]。"
    );
    const numeric = markers.filter((m) => m.kind === "numeric");
    expect(numeric).toHaveLength(3);
    expect(numeric[0].refs).toEqual(["1"]);
    expect(numeric[1].refs).toEqual(["2"]);
  });

  test("an out-of-range numeric marker is a fabricated citation blocker", () => {
    const verdict = evaluateEvidenceGate({
      query: "q",
      answer: "根据资料，答案是确定的。[9]",
      ledger: [
        {
          evidenceId: "ev-0",
          id: "d1",
          title: "真实文档",
          text: "这是真实存在的片段内容，包含足够多的中文词语用于匹配结论。",
        },
      ],
      citations: [
        {
          id: "d1",
          title: "真实文档",
          text: "这是真实存在的片段内容，包含足够多的中文词语用于匹配结论。",
        },
      ],
    });
    expect(verdict.reasons.map((r) => r.code)).toContain("FABRICATED_CITATION");
    expect(verdict.status).toBe("insufficient");
    expect(verdict.reservedText).toContain("[9]");
  });

  test("a named marker for an unknown source is a fabricated citation", () => {
    const verdict = evaluateEvidenceGate({
      query: "q",
      answer: "结论如下。[Cite: 不存在的神秘文件]",
      ledger: [sourceA],
      citations: [sourceA],
    });
    expect(verdict.citations.unresolved[0].reason).toBe(
      "NAMED_SOURCE_NOT_FOUND"
    );
    expect(verdict.status).toBe("insufficient");
  });

  test("the citation set audit flags identities absent from the sent ledger", () => {
    const report = evaluateEvidenceGate({
      query: "q",
      answer: "一条有依据的结论。",
      ledger: [sourceA],
      citations: [sourceA, { id: "ghost-id", title: "幽灵文档", text: "x" }],
    });
    const ghost = report.citations.setAudit.find(
      (e) => e.identity === "id:ghost-id"
    );
    expect(ghost.traceable).toBe(false);
    expect(report.reasons.map((r) => r.code)).toContain(
      "UNTRACEABLE_CITATION_SET"
    );
  });

  test("sourceIdentity prefers chunk id and falls back to title identity", () => {
    expect(sourceIdentity({ id: "abc" })).toBe("id:abc");
    expect(sourceIdentity({ title: "T", published: "2024" })).toBe(
      "title:T::published:2024"
    );
    expect(sourceIdentity({ evidenceId: "ev-9" })).toBe("evidence:ev-9");
  });
});

describe("quantified signature extraction", () => {
  test("normalizes Arabic and Chinese numerals with units and skips dates", () => {
    const sigs = extractQuantifiedSignatures(
      "试用期最长为六个月；剂量每日 500 毫克；指引自 2024年1月1日 施行。"
    );
    const months = sigs.filter((s) => s.unit === "month");
    expect(months).toEqual(
      expect.arrayContaining([{ value: 6, unit: "month", raw: "六个月" }])
    );
    const dose = sigs.find((s) => s.unit === "milligram");
    expect(dose.value).toBe(500);
    // The calendar date must not produce month/day signatures.
    expect(sigs.some((s) => s.raw.includes("2024"))).toBe(false);
  });
});
