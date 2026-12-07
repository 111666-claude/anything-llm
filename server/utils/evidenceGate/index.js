"use strict";

/**
 * Workspace evidence threshold (证据门槛).
 *
 * The gate is a deterministic, dependency-free post-generation verifier for
 * workspace retrieval Q&A. It answers one question:
 *
 *   "Do the key conclusions in the model's answer trace back to the exact
 *    fragments that were sent to the model, and do the citation identities
 *    attached to the turn actually exist in that evidence set?"
 *
 * It deliberately uses only the evidence already assembled for the turn:
 *   - `ledger`    : one entry per fragment actually placed into the prompt
 *                   (pinned docs, parsed files, vector hits and history
 *                   backfill — in the same order as `contextTexts`).
 *   - `citations` : the final citation set attached to the response
 *                   (`sources`), i.e. the identities rendered in the Sources
 *                   panel and persisted on the chat row.
 *
 * A verdict is one of:
 *   - "verified"     : enough key claims are grounded, citations resolve and
 *                      no unresolved evidence conflict blocks the answer.
 *   - "insufficient" : the answer must be replaced by a generated reserved
 *                      ("保留") answer with human-readable reasons. The original
 *                      model text is never shown as the final answer and no
 *                      citation is invented.
 *   - "bypassed"     : the reply contains no verifiable factual claims (e.g.
 *                      greetings / small talk); the original response is kept
 *                      exactly as-is.
 *
 * The module is intentionally pure (no Prisma / LLM / network access) so the
 * policy can be exercised with fixed corpora and recorded model streams.
 */

const DEFAULT_EVIDENCE_GATE_THRESHOLD = 0.75;
const DEFAULT_CLAIM_SUPPORT_MIN_SCORE = 0.42;
const SIGNATURE_GROUND_SCORE = 0.6;
const CONTRADICTION_TOPIC_SHARED_TERMS = 2;
const CONTRADICTION_PAIR_MAX = 12;
const MAX_CONTRADICTIONS_REPORT = 6;
const MAX_BLOCKING_CONTRADICTIONS_IN_TEXT = 3;

// Only quantified MEASURE units can express a genuine substantive conflict.
// Structural ordinals (第X条 / 款 / 项) are document scaffolding and must
// not be treated as contradictory assertions across two documents.
const CONTRADICTION_MEASURE_UNITS = new Set([
  "month",
  "year",
  "day",
  "hour",
  "minute",
  "week",
  "age",
  "percent",
  "currency_cny",
  "wan",
  "multiple",
  "kilometer",
  "kilogram",
  "gram",
  "milligram",
  "milliliter",
  "liter",
]);

// Sentences that summarize the evidence conflict or give procedural advice
// rather than asserting a source-backed factual conclusion. They are reported
// and checked for citations but do not count toward the grounding ratio.
const META_CLAIM_PATTERN =
  /(相互矛盾|互相矛盾|存在矛盾|有矛盾|矛盾之处|存在直接冲突|直接冲突|冲突|不一致|口径不一|存在分歧|说法不一|不能直接给出|无法(直接)?(确定|断定|一概而论|统一)|两份(资料|文件|来源|规定|材料)|两个来源|新指引声称|建议(以|按|咨询|联系|核对|核实|确认|查看)|请(咨询|核对|核实|确认|查看|以)|咨询(劳动法律师|律师|专业人员|相关部门|人社|卫生|监管)|以最新(有效)?(法律|法规|规定|权威)|请以.*为准|综上|总之|换句话说)/;

// Function words / punctuation that carry no topical signal for CJK
// bigram matching. Single Han characters are not used as terms at all;
// this list mainly keeps a few noisy Latin stopwords out.
const LATIN_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "for",
  "with",
  "as",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "by",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "you",
  "your",
  "we",
  "our",
  "they",
  "their",
  "can",
  "could",
  "should",
  "will",
  "would",
  "may",
  "might",
  "about",
  "from",
  "at",
  "by",
  "not",
  "no",
  "yes",
]);

const CHITCHAT_QUERY_PATTERN =
  /^\s*(?:你好|您好|你们好|哈喽|嗨|hi|hello|hey|halo|早上好|上午好|中午好|下午好|晚上好|在吗|在不在|有人吗|谢谢|感谢|多谢|辛苦了|thanks?|thank\s+you|thx|great|good|再见|拜拜|bye|goodbye|你是谁|您是谁|你叫什么名字|你能做什么|你会什么|你有什么功能|介绍一下你自己|how\s+are\s+you|who\s+are\s+you|what\s+can\s+you\s+do)[\s!！。.？?~～呀啊吧呢吗哦哈哇你们的]*$/i;

// Phrases that signal the answer itself acknowledges an evidence conflict.
const CONFLICT_ACK_PATTERN =
  /(相互矛盾|互相矛盾|存在矛盾|有矛盾|矛盾之处|冲突|不一致|口径不一|存在分歧|意见分歧|说法不一|规定不同|结论不同|两份(资料|文件|来源|规定)|两个来源|不同(的)?(规定|说法|结论|来源|版本)|分别(规定|认为|指出|显示)|一边是|另一方|需要(进一步)?(核实|确认|核对|咨询|审查)|建议(咨询|核实|确认|联系)|无法(直接)?(确定|断定|一概而论|统一)|不能(直接)?(断定|确定|一概而论)|请以.*为准|conflict(ing|s)?|contradict(ory|s|ed)?|inconsistent|disagree(s|d|ment)?|differ(ent|s|ed)?)/i;

const NEGATION_PATTERN =
  /(不得|不准|不应|不能|不可|不可以|禁止|严禁|无权|没有|并无|不予|不支持|不允许|doesn'?t|don'?t|must\s+not|should\s+not|cannot|can'?t|prohibited|forbidden)/i;

const REASON_CODES = {
  NO_EVIDENCE: "NO_EVIDENCE",
  LOW_GROUNDING: "LOW_GROUNDING",
  FABRICATED_CITATION: "FABRICATED_CITATION",
  UNTRACEABLE_CITATION_SET: "UNTRACEABLE_CITATION_SET",
  CONTRADICTORY_EVIDENCE: "CONTRADICTORY_EVIDENCE",
  NO_SUBSTANTIVE_CLAIMS: "NO_SUBSTANTIVE_CLAIMS",
  CHITCHAT_BYPASS: "CHITCHAT_BYPASS",
};

/**
 * Coerce a workspace config value into a boolean. Accepts real booleans and
 * the string/number forms produced by form posts and Prisma rows.
 * @param {*} value
 * @param {boolean} [fallback=false]
 * @returns {boolean}
 */
function coerceBoolean(value, fallback = false) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "") return fallback;
  return [
    "true",
    "1",
    "yes",
    "y",
    "on",
    "enabled",
    "enable",
    "是",
    "开启",
    "启用",
  ].includes(normalized);
}

/**
 * Normalize the per-workspace gate configuration. The threshold is the
 * minimum fraction of key claims that must be lexically traceable to a sent
 * fragment; it is clamped to [0, 1] and defaults to 0.75.
 * @param {Object|null|undefined} workspace
 * @returns {{enabled: boolean, threshold: number}}
 */
function normalizeGateConfig(workspace = {}) {
  const enabled = coerceBoolean(workspace?.evidenceGateEnabled, false);
  let threshold = Number.parseFloat(workspace?.evidenceGateThreshold);
  if (!Number.isFinite(threshold)) threshold = DEFAULT_EVIDENCE_GATE_THRESHOLD;
  if (threshold < 0) threshold = 0;
  if (threshold > 1) threshold = 1;
  return { enabled, threshold };
}

/**
 * Remove reasoning-model thinking blocks from text that is about to be
 * checked as the visible answer. Handles both closed `<think>...</think>`
 * blocks (which the stream handler may fold into `completeText`) and an
 * unclosed trailing block from an aborted stream.
 * @param {string} text
 * @returns {string}
 */
function stripThinkBlocks(text = "") {
  return String(text || "")
    .replace(/<think\b[\s\S]*?<\/think\s*>/gi, "")
    .replace(/<think\b[\s\S]*$/gi, "");
}

/**
 * Normalize text for verbatim comparisons: strip every Unicode punctuation
 * and symbol (ASCII + CJK punctuation, brackets, quotes, dashes, etc.) and
 * whitespace so paraphrase-adjacent quotes align. Letters and digits (incl.
 * CJK ideographs and numerals) are preserved.
 * @param {string} text
 * @returns {string}
 */
function normalizeForMatch(text = "") {
  return String(text || "")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, "")
    .replace(/\s+/g, "")
    .trim();
}

/**
 * CJK-aware term set. Chinese text is matched on character bigrams (which
 * approximate words without a segmenter); Latin text on lower-cased words.
 * Digits are kept so quantified claims can align with quantified evidence.
 * @param {string} text
 * @returns {Set<string>}
 */
function termSet(text = "") {
  const terms = new Set();
  const lower = String(text || "").toLowerCase();

  const latinTokens = lower.match(/[a-z0-9]+(?:\.[0-9]+)?/g) || [];
  for (const token of latinTokens) {
    if (token.length < 2 && !/^\d+$/.test(token)) continue;
    if (LATIN_STOPWORDS.has(token)) continue;
    terms.add(token);
  }

  const hanRuns = lower.match(/[一-鿿]+/g) || [];
  for (const run of hanRuns) {
    for (let i = 0; i < run.length - 1; i += 1) {
      terms.add(run.slice(i, i + 2));
    }
    // Single-character runs (e.g. a lone 月 in odd formatting) still help.
    if (run.length === 1) terms.add(run);
  }
  return terms;
}

/**
 * Split prose into assertion-sized sentences. Supports CJK/Latin terminal
 * punctuation, semicolons, newlines and markdown list items.
 * @param {string} text
 * @param {{minLength?: number}} [opts]
 * @returns {string[]}
 */
function splitSentences(text = "", { minLength = 4 } = {}) {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/```[\s\S]*?```/g, " ")
    .split(/(?<=[。！？!?；;])|\n+/)
    .map((segment) =>
      segment
        .replace(/^\s*(?:#{1,6}\s*)?/, "")
        .replace(/^\s*(?:[-*•]|\d+[.)、]|[a-z][.)])\s+/i, "")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter((segment) => segment.length >= minLength);
}

/**
 * Extract the key factual claims from a model answer. Questions, pure
 * greetings and empty/non-assertive fragments are dropped. Conflict
 * summaries and advisory sentences are tagged `meta` so they are visible in
 * the report but do not dilute the grounding ratio.
 * @param {string} visibleAnswer - think-block-stripped answer text
 * @returns {{id: string, text: string, kind: "assertion"|"meta"}[]}
 */
function extractClaims(visibleAnswer = "") {
  const claims = [];
  for (const sentence of splitSentences(visibleAnswer)) {
    const trimmed = sentence.trim();
    if (/[?？]\s*$/.test(trimmed)) continue;
    if (CHITCHAT_QUERY_PATTERN.test(trimmed)) continue;
    // Drop standalone markdown headers that are just titles (very short).
    if (trimmed.length < 6 && !/\d/.test(trimmed)) continue;
    claims.push({
      id: `claim-${claims.length + 1}`,
      text: trimmed,
      kind: META_CLAIM_PATTERN.test(trimmed) ? "meta" : "assertion",
    });
  }
  return claims;
}

/**
 * Best lexical support score (0..1) for one claim against one fragment.
 * Combines claim-term recall, overlap coefficient and a verbatim-substring
 * bonus for near-quotes.
 * @param {string} claimText
 * @param {string} fragmentText
 * @returns {number}
 */
function lexicalSupport(claimText, fragmentText) {
  const claimTerms = termSet(claimText);
  if (claimTerms.size === 0 || !fragmentText) return 0;

  const claimNorm = normalizeForMatch(claimText);
  let best = 0;
  for (const sentence of splitSentences(fragmentText, { minLength: 2 })) {
    const sentenceTerms = termSet(sentence);
    if (sentenceTerms.size === 0) continue;

    let hits = 0;
    for (const term of claimTerms) if (sentenceTerms.has(term)) hits += 1;
    const coverage = hits / claimTerms.size;
    const overlap = hits / Math.min(claimTerms.size, sentenceTerms.size);
    let score = 0.7 * coverage + 0.3 * overlap;

    const sentenceNorm = normalizeForMatch(sentence);
    if (claimNorm && sentenceNorm) {
      if (sentenceNorm.includes(claimNorm) && claimNorm.length >= 8) {
        score = Math.max(score, 0.95);
      } else if (
        claimNorm.includes(sentenceNorm) &&
        sentenceNorm.length >= 12
      ) {
        score = Math.max(score, 0.9);
      }
    }
    if (score > best) best = score;
  }
  return Math.min(1, Number(best.toFixed(4)));
}

/**
 * Signature-aware grounding boost: a paraphrased claim that asserts the same
 * quantified value+unit as a fragment AND shares the topical bigrams is
 * traceable even when wording differs (e.g. "最长可以约定六个月" vs
 * "试用期最长为六个月").
 * @param {string} claimText
 * @param {Object} fragment
 * @returns {boolean}
 */
function claimMatchesFragmentSignature(claimText, fragment = {}) {
  const claimSignatures = extractQuantifiedSignatures(claimText);
  if (claimSignatures.length === 0 || !fragment?.text) return false;
  const claimTerms = termSet(claimText);
  const fragmentTerms = termSet(fragment.text);
  const topicOverlap = [...claimTerms].filter((term) =>
    fragmentTerms.has(term)
  ).length;
  if (topicOverlap < CONTRADICTION_TOPIC_SHARED_TERMS) return false;
  const fragmentSignatures = extractQuantifiedSignatures(fragment.text);
  return claimSignatures.some((claimSig) =>
    fragmentSignatures.some(
      (fragSig) =>
        claimSig.unit === fragSig.unit && claimSig.value === fragSig.value
    )
  );
}

const CN_NUMERAL_VALUES = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/**
 * Convert a short Chinese numeral expression (≤ 99) to a number.
 * @param {string} expr
 * @returns {number|null}
 */
function chineseNumeralToNumber(expr = "") {
  if (!expr) return null;
  if (/^\d+$/.test(expr)) return Number(expr);
  if (expr === "十") return 10;
  const tenIndex = expr.indexOf("十");
  if (tenIndex !== -1) {
    const tensPart = expr.slice(0, tenIndex);
    const onesPart = expr.slice(tenIndex + 1);
    const tens = tensPart === "" ? 1 : CN_NUMERAL_VALUES[tensPart];
    const ones = onesPart === "" ? 0 : CN_NUMERAL_VALUES[onesPart];
    if (tens === undefined || ones === undefined) return null;
    return tens * 10 + ones;
  }
  if (expr.length === 1 && CN_NUMERAL_VALUES[expr] !== undefined) {
    return CN_NUMERAL_VALUES[expr];
  }
  return null;
}

const UNIT_ALIASES = {
  个月: "month",
  月: "month",
  年: "year",
  天: "day",
  日: "day",
  小时: "hour",
  时: "hour",
  分钟: "minute",
  分: "minute",
  周: "week",
  星期: "week",
  岁: "age",
  "%": "percent",
  "％": "percent",
  条: "article",
  款: "clause",
  项: "item",
  元: "currency_cny",
  块: "currency_cny",
  万: "wan",
  倍: "multiple",
  公里: "kilometer",
  千米: "kilometer",
  千克: "kilogram",
  公斤: "kilogram",
  克: "gram",
  毫克: "milligram",
  毫升: "milliliter",
  升: "liter",
};

/**
 * Extract quantified assertions (number + unit) from a sentence. Date
 * patterns are stripped first so calendar dates do not masquerade as policy
 * limits.
 * @param {string} text
 * @returns {{value: number, unit: string, raw: string}[]}
 */
function extractQuantifiedSignatures(text = "") {
  const cleaned = String(text || "")
    .replace(/\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/g, " ")
    .replace(/\d{4}\s*年\s*\d{1,2}\s*月/g, " ")
    .replace(/\d{4}\s*年/g, " ");

  const signatures = [];
  const seen = new Set();
  const push = (value, unitRaw, raw) => {
    const unit = UNIT_ALIASES[unitRaw] || unitRaw;
    if (!Number.isFinite(value) || !unit) return;
    const key = `${value}@${unit}`;
    if (seen.has(key)) return;
    seen.add(key);
    signatures.push({ value, unit, raw: raw.trim() });
  };

  const arabicRe =
    /(\d+(?:\.\d+)?)\s*(个?月|个月|年|天|日|小时|分钟|周|星期|岁|%|％|条|款|项|元|块|万|倍|公里|千米|千克|公斤|毫克|克|毫升|升)/g;
  for (const match of cleaned.matchAll(arabicRe)) {
    push(Number.parseFloat(match[1]), match[2], match[0]);
  }

  const chineseRe =
    /([零一二两三四五六七八九十百千]+)\s*(个?月|个月|年|天|日|小时|分钟|周|星期|岁|条|款|项|元|万|倍|公里|千克|公斤|毫克|毫升|升)/g;
  for (const match of cleaned.matchAll(chineseRe)) {
    const value = chineseNumeralToNumber(match[1]);
    if (value === null) continue;
    push(value, match[2], match[0]);
  }
  return signatures;
}

/**
 * Stable identity for a ledger fragment / citation. Prefers the vector chunk
 * id, then the document identifier used by the chat flow
 * (`title:…-timestamp:…`), then title+published, then chunkSource.
 * @param {Object} item
 * @returns {string}
 */
function sourceIdentity(item = {}) {
  if (item?.sourceId != null && item.sourceId !== "")
    return `id:${item.sourceId}`;
  if (item?.id != null && item.id !== "") return `id:${item.id}`;
  if (item?.identifier) return `identifier:${item.identifier}`;
  if (item?.title) {
    return `title:${item.title}::published:${item.published ?? ""}`;
  }
  if (item?.chunkSource) return `chunk:${item.chunkSource}`;
  if (item?.evidenceId) return `evidence:${item.evidenceId}`;
  return "unknown";
}

/**
 * Audit the final citation set against the ledger of sent fragments. Every
 * citation identity must resolve to a fragment that was actually sent; text
 * containment is used as a fallback for truncated pinned/parsed sources.
 * @param {Object[]} citations
 * @param {Object[]} ledger
 * @returns {Object[]}
 */
function auditCitationSet(citations = [], ledger = []) {
  const ledgerByIdentity = new Map();
  for (const fragment of ledger) {
    const keys = new Set(
      [
        sourceIdentity(fragment),
        fragment.evidenceId ? `evidence:${fragment.evidenceId}` : null,
        fragment.sourceId ? `id:${fragment.sourceId}` : null,
        fragment.id ? `id:${fragment.id}` : null,
        fragment.identifier ? `identifier:${fragment.identifier}` : null,
        fragment.title
          ? `title:${fragment.title}::published:${fragment.published ?? ""}`
          : null,
        fragment.chunkSource ? `chunk:${fragment.chunkSource}` : null,
      ].filter(Boolean)
    );
    for (const key of keys) {
      if (!ledgerByIdentity.has(key)) ledgerByIdentity.set(key, fragment);
    }
  }

  return citations.map((citation, index) => {
    const identity = sourceIdentity(citation);
    let matched = ledgerByIdentity.get(identity) || null;

    if (!matched) {
      const citationNorm = normalizeForMatch(citation.text || "");
      matched =
        ledger.find((fragment) => {
          if (!citationNorm || citationNorm.length < 12) return false;
          const fragmentNorm = normalizeForMatch(fragment.text || "");
          return (
            fragmentNorm.includes(citationNorm.slice(0, 120)) ||
            citationNorm.includes(fragmentNorm.slice(0, 120))
          );
        }) || null;
    }

    return {
      index,
      identity,
      title: citation.title || null,
      chunkSource: citation.chunkSource || null,
      traceable: !!matched,
      matchedEvidenceId: matched?.evidenceId || null,
    };
  });
}

const INLINE_NUMERIC_RE =
  /\[(\d+(?:\s*[,，、\-–~]\s*\d+)*)\]|【(\d+(?:\s*[,，、\-–~]\s*\d+)*)】|\[\^(\d+)\]/g;
const INLINE_NAMED_RE = /\[(?:Cite|引用|来源|Source)\s*[:：]\s*([^\]]+)\]/gi;

/**
 * Parse inline citation markers in the answer. Numeric markers follow the
 * gate's explicit contract: `[n]` / `【n】` / `[^n]` resolve 1-based against
 * the final citation set (`sources`). Named markers
 * (`[Cite: Title]`, `[来源: Title]`) resolve by document title.
 * Markdown links (`[text](url)`) are never treated as citations.
 * @param {string} answer
 * @returns {{raw: string, kind: string, refs: string[], index: number}[]}
 */
function parseInlineCitations(answer = "") {
  const markers = [];
  const text = String(answer || "");

  for (const match of text.matchAll(INLINE_NUMERIC_RE)) {
    const rawNumberGroup = match[1] || match[2] || match[3] || "";
    const refs = rawNumberGroup
      .split(/\s*[,，、\-–~]\s*/)
      .map((part) => part.trim())
      .filter(Boolean);
    markers.push({ raw: match[0], kind: "numeric", refs, index: match.index });
  }

  for (const match of text.matchAll(INLINE_NAMED_RE)) {
    markers.push({
      raw: match[0],
      kind: "named",
      refs: [match[1].trim()],
      index: match.index,
    });
  }

  markers.sort((a, b) => a.index - b.index);
  return markers;
}

function titleMatches(ref, citation) {
  const refNorm = normalizeForMatch(ref);
  const titleNorm = normalizeForMatch(citation?.title || "");
  if (!refNorm || !titleNorm) return false;
  return titleNorm.includes(refNorm) || refNorm.includes(titleNorm);
}

/**
 * Resolve parsed markers to real citation identities and collect the ones
 * that cannot be traced (the "fabricated citation" signal).
 * @param {Object[]} markers
 * @param {Object[]} citations
 * @param {Object[]} ledger
 * @returns {Object[]}
 */
function resolveInlineCitations(markers = [], citations = [], ledger = []) {
  const unresolved = [];
  for (const marker of markers) {
    for (const ref of marker.refs) {
      if (marker.kind === "numeric") {
        // Ranges/lists are expanded by the parser into individual refs; a
        // bare number is a 1-based position in the final citation set.
        const position = Number.parseInt(ref, 10);
        const target = Number.isFinite(position)
          ? citations[position - 1]
          : null;
        if (!target) {
          unresolved.push({
            raw: marker.raw,
            ref,
            reason: "NUMERIC_INDEX_OUT_OF_RANGE",
            detail: `marker [${ref}] has no matching citation in the final citation set of ${citations.length}`,
          });
        }
      } else {
        const target =
          citations.find((citation) => titleMatches(ref, citation)) ||
          ledger.find((fragment) => titleMatches(ref, fragment));
        if (!target) {
          unresolved.push({
            raw: marker.raw,
            ref,
            reason: "NAMED_SOURCE_NOT_FOUND",
            detail: `named citation "${ref}" matches neither the final citation set nor a sent fragment`,
          });
        }
      }
    }
  }
  return unresolved;
}

/**
 * Detect mutually contradictory assertions across DISTINCT source
 * identities in the sent ledger. The deterministic signal is a shared
 * topical anchor (>= 2 CJK/Latin terms) plus conflicting quantified
 * signatures on the same unit (e.g. 六个月 vs 一个月), or opposing negation
 * polarity on otherwise near-identical statements.
 * @param {Object[]} ledger
 * @param {{focusText?: string}} [opts]
 * @returns {Object[]}
 */
function detectContradictions(ledger = [], { focusText = "" } = {}) {
  const units = [];
  for (const fragment of ledger) {
    const group = sourceIdentity(fragment);
    const title =
      fragment.title || fragment.identifier || fragment.evidenceId || group;
    for (const sentence of splitSentences(fragment.text || "", {
      minLength: 6,
    })) {
      units.push({
        group,
        title,
        evidenceId: fragment.evidenceId,
        text: sentence,
        terms: termSet(sentence),
        signatures: extractQuantifiedSignatures(sentence),
        negated: NEGATION_PATTERN.test(sentence),
      });
    }
  }

  const focusTerms = termSet(focusText);
  // The query alone drives headline relevance so the featured conflict is the
  // one that answers what the user actually asked (e.g. the *maximum* limit).
  const queryTerms = termSet(String(focusText || "").split(/\n/)[0] || "");
  const candidates = [];
  const pairKeys = new Set();
  const LIMIT_CUE_PATTERN =
    /(最长|上限|最大|最多|最低|下限|不得超过|不超过|不能超过|一律|均无效|为准|推荐剂量|剂量)/;

  for (let i = 0; i < units.length; i += 1) {
    for (
      let j = i + 1;
      j < units.length && j < i + CONTRADICTION_PAIR_MAX;
      j += 1
    ) {
      const a = units[i];
      const b = units[j];
      if (a.group === b.group) continue;

      const sharedTerms = [...a.terms].filter((term) => b.terms.has(term));
      if (sharedTerms.length < CONTRADICTION_TOPIC_SHARED_TERMS) continue;

      const sentencePairKey = `${a.text}||${b.text}`;
      if (pairKeys.has(sentencePairKey)) continue;
      pairKeys.add(sentencePairKey);

      const valueClashes = [];
      for (const sigA of a.signatures) {
        if (!CONTRADICTION_MEASURE_UNITS.has(sigA.unit)) continue;
        for (const sigB of b.signatures) {
          if (sigA.unit !== sigB.unit || sigA.value === sigB.value) continue;
          valueClashes.push({
            unit: sigA.unit,
            a: sigA.value,
            b: sigB.value,
            rawA: sigA.raw,
            rawB: sigB.raw,
          });
        }
      }

      let kind = null;
      let detail = "";
      let maxGap = 0;
      if (valueClashes.length > 0) {
        // Prefer the clash with the largest numeric gap as the headline one.
        valueClashes.sort((x, y) => Math.abs(y.b - y.a) - Math.abs(x.b - x.a));
        const clash = valueClashes[0];
        maxGap = Math.abs(clash.b - clash.a);
        kind = "quantified";
        detail = `同一量纲（${clash.unit}）出现冲突数值：${clash.rawA}（${a.title}） vs ${clash.rawB}（${b.title}）`;
      } else if (a.negated !== b.negated && sharedTerms.length >= 8) {
        kind = "negation";
        detail = `两份来源对同一表述的肯定/否定极性相反（${a.title} vs ${b.title}）`;
      }
      if (!kind) continue;

      const relevant =
        focusTerms.size === 0 ||
        sharedTerms.some((term) => focusTerms.has(term));
      const queryOverlap = sharedTerms.filter((term) =>
        queryTerms.has(term)
      ).length;
      const limitCueCount =
        (LIMIT_CUE_PATTERN.test(a.text) ? 1 : 0) +
        (LIMIT_CUE_PATTERN.test(b.text) ? 1 : 0);
      // Rank the conflict that is most on-topic for the question, uses limit
      // language and has the largest quantitative disagreement first.
      const rankScore =
        queryOverlap * 5 +
        sharedTerms.length +
        (kind === "quantified" ? 10 + maxGap * 3 + limitCueCount * 4 : 0);

      candidates.push({
        kind,
        relevant,
        detail,
        rankScore,
        sharedTerms: sharedTerms.slice(0, 12),
        clashes: valueClashes.slice(0, 4),
        sourceA: {
          identity: a.group,
          title: a.title,
          evidenceId: a.evidenceId,
          excerpt: a.text.slice(0, 240),
        },
        sourceB: {
          identity: b.group,
          title: b.title,
          evidenceId: b.evidenceId,
          excerpt: b.text.slice(0, 240),
        },
      });
    }
  }

  // Most salient first, then cap so the report and the reserved answer stay
  // readable and deterministic.
  candidates.sort((x, y) => y.rankScore - x.rankScore);
  return candidates
    .slice(0, MAX_CONTRADICTIONS_REPORT)
    .map((contradiction, index) => ({
      id: `contradiction-${index + 1}`,
      blocking: false, // finalized after the answer-acknowledgment check
      ...contradiction,
    }));
}

/**
 * Whether the answer transparently acknowledges an evidence conflict rather
 * than presenting one side as the certain answer.
 * @param {string} visibleAnswer
 * @returns {boolean}
 */
function answerAcknowledgesConflict(visibleAnswer = "") {
  return CONFLICT_ACK_PATTERN.test(String(visibleAnswer || ""));
}

function percent(value) {
  return `${Math.round(Number(value || 0) * 100)}%`;
}

function excerpt(text = "", max = 160) {
  const compact = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

/**
 * Render the deterministic reserved ("保留") answer shown when the gate
 * fails. It only quotes real ledger identities and stable reason codes —
 * it never emits a citation that was not in the evidence set.
 * @param {Object} report
 * @returns {string}
 */
function buildReservedText(report) {
  const lines = [];
  lines.push("【证据门槛未通过 · 保留答复】");
  lines.push(
    "本次回答的关键结论未能全部追溯到实际送入模型的检索片段与最终引用身份，为避免在法律、医疗等场景中给出无据可依或相互冲突的确定性结论，系统暂不采信模型生成的答案。"
  );
  lines.push("");
  lines.push("未通过原因：");
  for (const reason of report.reasons || []) {
    lines.push(`- [${reason.code}] ${reason.message}`);
  }

  const blockingContradictions = (report.contradictions || []).filter(
    (c) => c.blocking
  );
  if (blockingContradictions.length > 0) {
    lines.push("");
    lines.push("相互矛盾的检索来源：");
    const shown = blockingContradictions.slice(
      0,
      MAX_BLOCKING_CONTRADICTIONS_IN_TEXT
    );
    for (const contradiction of shown) {
      lines.push(
        `  · 来源A《${
          contradiction.sourceA.title || contradiction.sourceA.identity
        }》：“${excerpt(contradiction.sourceA.excerpt)}”`
      );
      lines.push(
        `  · 来源B《${
          contradiction.sourceB.title || contradiction.sourceB.identity
        }》：“${excerpt(contradiction.sourceB.excerpt)}”`
      );
    }
    if (blockingContradictions.length > shown.length) {
      lines.push(
        `  · （另有 ${
          blockingContradictions.length - shown.length
        } 组冲突证据，详见核验报告。）`
      );
    }
  }

  const metrics = report.metrics || {};
  lines.push("");
  lines.push(
    `核验数据：关键结论可追溯率 ${percent(
      metrics.groundedRatio
    )}（门槛 ${percent(report.threshold)}，${metrics.groundedCount || 0}/${
      metrics.claimCount || 0
    } 条通过）；实际送入模型的证据片段 ${
      metrics.ledgerCount || 0
    } 段；最终引用身份 ${metrics.citationSetSize || 0} 个（可追溯 ${
      metrics.traceableCitationCount || 0
    } 个）。`
  );
  lines.push("");
  lines.push(
    "建议：请查看下方来源面板中的原始片段，核对来源版本与时效，补充更权威的资料，或咨询具备相应资质的专业人员后再作判断。"
  );
  return lines.join("\n");
}

/**
 * Evaluate one completed workspace answer against its evidence.
 * @param {Object} params
 * @param {string} [params.query] - the user message that produced the turn
 * @param {string} params.answer - the full model text (may include think blocks)
 * @param {Object[]} [params.ledger] - fragments actually sent to the model
 * @param {Object[]} [params.citations] - final citation set (`sources`)
 * @param {number} [params.threshold] - min grounded-claim ratio (0..1)
 * @param {number} [params.claimSupportMinScore] - per-claim grounding floor
 * @returns {Object} verdict report (JSON-safe)
 */
function evaluateEvidenceGate({
  query = "",
  answer = "",
  ledger = [],
  citations = [],
  threshold = DEFAULT_EVIDENCE_GATE_THRESHOLD,
  claimSupportMinScore = DEFAULT_CLAIM_SUPPORT_MIN_SCORE,
} = {}) {
  const safeThreshold = Number.isFinite(Number(threshold))
    ? Math.min(1, Math.max(0, Number(threshold)))
    : DEFAULT_EVIDENCE_GATE_THRESHOLD;

  const report = {
    status: "verified",
    threshold: safeThreshold,
    claimSupportMinScore,
    metrics: {
      claimCount: 0,
      groundedCount: 0,
      groundedRatio: 0,
      ledgerCount: Array.isArray(ledger) ? ledger.length : 0,
      citationSetSize: Array.isArray(citations) ? citations.length : 0,
      traceableCitationCount: 0,
      contradictionCount: 0,
      blockingContradictionCount: 0,
      unresolvedCitationCount: 0,
    },
    claims: [],
    contradictions: [],
    citations: { inline: [], unresolved: [], setAudit: [] },
    reasons: [],
    reservedText: null,
  };

  // Ordinary small talk (greetings, thanks, identity/capability questions)
  // keeps the original behavior even in a workspace with the gate enabled:
  // there are no domain conclusions to trace and replacing the reply would
  // break the conversational experience.
  if (CHITCHAT_QUERY_PATTERN.test(String(query || "").trim())) {
    report.status = "bypassed";
    report.reasons.push({
      code: REASON_CODES.CHITCHAT_BYPASS,
      message:
        "该消息属于普通闲聊/问候，不涉及需要证据核验的关键结论，保持模型原回答。",
    });
    return report;
  }

  const visibleAnswer = stripThinkBlocks(answer);
  const claims = extractClaims(visibleAnswer);
  report.metrics.claimCount = claims.length;

  // No assertive content at all -> conversational/small-talk turn. The
  // original behavior must be preserved for these turns even when the
  // workspace policy is enabled.
  if (claims.length === 0) {
    report.status = "bypassed";
    report.reasons.push({
      code: REASON_CODES.NO_SUBSTANTIVE_CLAIMS,
      message:
        "回答中没有可核验的事实性关键结论，按普通闲聊处理，保留模型原回答。",
    });
    return report;
  }

  // 1) Citation identity audit: final sources must trace to sent fragments.
  report.citations.setAudit = auditCitationSet(citations, ledger);
  report.metrics.traceableCitationCount = report.citations.setAudit.filter(
    (entry) => entry.traceable
  ).length;
  const untraceableSet = report.citations.setAudit.filter(
    (entry) => !entry.traceable
  );

  // 2) Inline citation markers must resolve to real identities.
  const markers = parseInlineCitations(visibleAnswer);
  report.citations.inline = markers.map((marker) => ({
    raw: marker.raw,
    kind: marker.kind,
    refs: marker.refs,
  }));
  report.citations.unresolved = resolveInlineCitations(
    markers,
    citations,
    ledger
  );
  report.metrics.unresolvedCitationCount = report.citations.unresolved.length;

  // 3) Claim grounding against the actual sent fragments. Meta/synthesis
  // sentences are scored for visibility but do not set the threshold ratio.
  for (const claim of claims) {
    let bestScore = 0;
    let matchedEvidenceId = null;
    for (const fragment of ledger) {
      let score = lexicalSupport(claim.text, fragment.text);
      if (
        score < claimSupportMinScore &&
        claimMatchesFragmentSignature(claim.text, fragment)
      ) {
        score = Math.max(score, SIGNATURE_GROUND_SCORE);
      }
      if (score > bestScore) {
        bestScore = score;
        matchedEvidenceId = fragment.evidenceId || null;
      }
    }
    const grounded = bestScore >= claimSupportMinScore;
    report.claims.push({
      id: claim.id,
      text: claim.text,
      kind: claim.kind,
      score: Number(bestScore.toFixed(3)),
      grounded,
      matchedEvidenceId,
    });
  }

  const keyClaims = report.claims.filter((claim) => claim.kind !== "meta");
  const ratioClaims = keyClaims.length > 0 ? keyClaims : report.claims;
  const groundedCount = ratioClaims.filter((claim) => claim.grounded).length;
  const groundedRatio =
    ratioClaims.length > 0 ? groundedCount / ratioClaims.length : 0;
  report.metrics.claimCount = ratioClaims.length;
  report.metrics.groundedCount = groundedCount;
  report.metrics.groundedRatio = Number(groundedRatio.toFixed(3));

  // 4) Contradictory evidence across distinct sources on the answer's topic.
  const focusText = `${query}\n${claims.map((claim) => claim.text).join("\n")}`;
  report.contradictions = detectContradictions(ledger, { focusText });
  const acknowledgesConflict = answerAcknowledgesConflict(visibleAnswer);
  for (const contradiction of report.contradictions) {
    contradiction.blocking = !!contradiction.relevant && !acknowledgesConflict;
  }
  report.metrics.contradictionCount = report.contradictions.length;
  report.metrics.blockingContradictionCount = report.contradictions.filter(
    (c) => c.blocking
  ).length;

  // 5) Assemble stable, human-readable reasons.
  if (report.metrics.ledgerCount === 0) {
    report.reasons.push({
      code: REASON_CODES.NO_EVIDENCE,
      message:
        "本次检索没有向模型提供任何可用片段（空检索结果），回答中的关键结论没有任何实际送入模型的证据可追溯。",
    });
  } else if (groundedRatio < safeThreshold) {
    const ungrounded = ratioClaims
      .filter((claim) => !claim.grounded)
      .map((c) => c.text);
    report.reasons.push({
      code: REASON_CODES.LOW_GROUNDING,
      message: `回答中 ${groundedCount}/${
        ratioClaims.length
      } 条关键结论能在实际送入模型的片段中找到支撑，可追溯率 ${percent(
        groundedRatio
      )} 低于配置的证据门槛 ${percent(safeThreshold)}。`,
      details: { ungroundedClaims: ungrounded.slice(0, 5) },
    });
  }

  if (report.metrics.unresolvedCitationCount > 0) {
    const raws = [
      ...new Set(report.citations.unresolved.map((entry) => entry.raw)),
    ];
    report.reasons.push({
      code: REASON_CODES.FABRICATED_CITATION,
      message: `回答中有 ${
        report.metrics.unresolvedCitationCount
      } 处引用标识无法对应到最终引用集合或实际送入模型的片段（疑似伪造引用）：${raws.join(
        "、"
      )}。`,
      details: { unresolved: report.citations.unresolved },
    });
  }

  if (untraceableSet.length > 0) {
    report.reasons.push({
      code: REASON_CODES.UNTRACEABLE_CITATION_SET,
      message: `最终引用集合中有 ${
        untraceableSet.length
      } 个来源身份无法追溯到实际送入模型的片段：${untraceableSet
        .map((entry) => entry.identity)
        .join("、")}。`,
    });
  }

  const blocking = report.contradictions.filter((c) => c.blocking);
  if (blocking.length > 0) {
    const first = blocking[0];
    report.reasons.push({
      code: REASON_CODES.CONTRADICTORY_EVIDENCE,
      message: `检索到的证据对同一关键问题存在相互矛盾的结论（${first.detail}），而回答未说明冲突、直接给出了单方面的确定性结论；冲突解决前该结论不具备可追溯性。`,
      details: {
        contradictions: blocking.map((c) => ({
          id: c.id,
          kind: c.kind,
          detail: c.detail,
          sourceA: c.sourceA,
          sourceB: c.sourceB,
        })),
      },
    });
  }

  if (report.reasons.length > 0) {
    report.status = "insufficient";
    report.reservedText = buildReservedText(report);
  } else {
    report.status = "verified";
  }
  return report;
}

/**
 * Convenience wrapper used by chat handlers. Returns the text that should be
 * persisted and shown as the authoritative answer: the generated reserved
 * response when the gate blocks, otherwise the model text unchanged.
 * @param {Object} params
 * @param {Object} params.workspace - workspace row/settings object
 * @param {string} params.query
 * @param {string} params.answer
 * @param {Object[]} params.ledger
 * @param {Object[]} params.citations
 * @returns {{enabled: boolean, config: {enabled:boolean, threshold:number}, verdict: Object|null, finalText: string}}
 */
function applyEvidenceGate({
  workspace,
  query,
  answer,
  ledger,
  citations,
} = {}) {
  const config = normalizeGateConfig(workspace);
  if (!config.enabled) {
    return { enabled: false, config, verdict: null, finalText: answer };
  }
  const verdict = evaluateEvidenceGate({
    query,
    answer,
    ledger,
    citations,
    threshold: config.threshold,
  });
  return {
    enabled: true,
    config,
    verdict,
    finalText:
      verdict.status === "insufficient" ? verdict.reservedText : answer,
  };
}

module.exports = {
  DEFAULT_EVIDENCE_GATE_THRESHOLD,
  DEFAULT_CLAIM_SUPPORT_MIN_SCORE,
  REASON_CODES,
  normalizeGateConfig,
  coerceBoolean,
  stripThinkBlocks,
  tokenize: termSet,
  termSet,
  splitSentences,
  extractClaims,
  lexicalSupport,
  extractQuantifiedSignatures,
  chineseNumeralToNumber,
  sourceIdentity,
  auditCitationSet,
  parseInlineCitations,
  resolveInlineCitations,
  detectContradictions,
  answerAcknowledgesConflict,
  buildReservedText,
  evaluateEvidenceGate,
  applyEvidenceGate,
};
