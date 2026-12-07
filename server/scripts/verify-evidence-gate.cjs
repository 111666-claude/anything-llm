#!/usr/bin/env node
/**
 * Dependency-free acceptance verifier for the workspace evidence threshold.
 *
 * Reproduces the task's required cross-checks with the fixed fixtures:
 *   1. Two mutually contradictory corpus segments + a recorded one-sided model
 *      stream  -> the response is replaced by the reserved answer with visible
 *      reasons and the citation set is exactly the two corpus identities.
 *   2. The same corpus + a recorded conflict-aware (balanced) stream -> the
 *      original response and citation set are preserved (gate verified).
 *   3. Empty retrieval + a recorded hallucinated stream -> reserved answer and
 *      an empty citation set.
 *   4. Plain chitchat ("你好") with the gate enabled -> bypassed, original
 *      greeting preserved.
 *   5. Policy disabled -> no gate event, original stream/payload preserved.
 *
 * It drives the REAL `utils/chats/stream.js` handler. Heavy boundary modules
 * (Prisma, vector DB, provider resolver, SSE writer) are stubbed through
 * Module._load; the evidence gate itself loads for real. Run:
 *
 *   node server/scripts/verify-evidence-gate.cjs
 *
 * Exits non-zero if any check fails.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const Module = require("module");

const SERVER_ROOT = path.resolve(__dirname, "..");
const FIXTURES = path.join(
  SERVER_ROOT,
  "__tests__",
  "utils",
  "evidenceGate",
  "fixtures"
);

let passed = 0;
let failed = 0;
function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
  } else {
    failed += 1;
    console.log(
      `  \x1b[31mFAIL\x1b[0m ${name}${detail ? `\n        ${detail}` : ""}`
    );
  }
}

// ---------------------------------------------------------------------------
// Load fixtures
// ---------------------------------------------------------------------------
const corpusA = fs.readFileSync(
  path.join(FIXTURES, "corpus-contradiction-a.txt"),
  "utf8"
);
const corpusB = fs.readFileSync(
  path.join(FIXTURES, "corpus-contradiction-b.txt"),
  "utf8"
);
function loadRecording(name) {
  const recording = JSON.parse(
    fs.readFileSync(path.join(FIXTURES, "streams", name), "utf8")
  );
  recording.text = recording.chunks
    .map((chunk) => chunk?.choices?.[0]?.delta?.content || "")
    .join("");
  return recording;
}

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

// ---------------------------------------------------------------------------
// Minimal harness fakes + Module._load stubbing
// ---------------------------------------------------------------------------
const fakes = {
  vectorDb: null,
  connector: null,
  upsertCalls: [],
  newCalls: [],
};

const stubSuffixes = new Map();
function stub(suffix, exportsObject) {
  stubSuffixes.set(suffix.replace(/\//g, path.sep), exportsObject);
}

stub(path.join("server", "utils", "DocumentManager", "index.js"), {
  DocumentManager: class {
    async pinnedDocs() {
      return [];
    }
  },
});
stub(path.join("server", "models", "workspaceChats.js"), {
  WorkspaceChats: {
    async new(payload) {
      fakes.newCalls.push(payload);
      return { chat: { id: 101 } };
    },
    async upsert(id, payload) {
      fakes.upsertCalls.push({ id, payload });
      return { chat: { id, ...payload } };
    },
  },
});
stub(path.join("server", "models", "workspaceParsedFiles.js"), {
  WorkspaceParsedFiles: { getContextFiles: async () => [] },
});
stub(path.join("server", "utils", "helpers", "index.js"), {
  getVectorDbClass: () => fakes.vectorDb,
  resolveProviderConnector: async () => ({
    connector: fakes.connector,
    routingMetadata: null,
    prefetchedContext: null,
    error: null,
  }),
});
stub(path.join("server", "utils", "helpers", "modelPricing", "index.js"), {
  addChatCostToMetrics: (metrics) => metrics || {},
});
stub(path.join("server", "utils", "helpers", "chat", "responses.js"), {
  writeResponseChunk(response, data) {
    if (response?.writableEnded || response?.destroyed) return;
    response.write(`data: ${JSON.stringify(data)}\n\n`);
  },
});
stub(path.join("server", "utils", "helpers", "abortSignals.js"), {
  abortConnectorOnClientDisconnect: () => {},
});
stub(path.join("server", "utils", "chats", "agents.js"), {
  grepAgents: async () => false,
});
stub(path.join("server", "utils", "chats", "index.js"), {
  grepCommand: async (message) => message,
  VALID_COMMANDS: {},
  chatPrompt: async () => "test system prompt",
  recentChatHistory: async () => ({ rawHistory: [], chatHistory: [] }),
  sourceIdentifier: (doc) => doc?.identifier || `src-${doc?.id ?? "unknown"}`,
});
stub(path.join("server", "utils", "helpers", "reasoningEffort.js"), {
  resolveReasoningEffort: async () => null,
  usesModelRouter: () => false,
});
stub(path.join("server", "utils", "helpers", "chat", "index.js"), {
  fillSourceWindow: ({ searchResults = [] }) => ({
    sources: searchResults,
    contextTexts: searchResults.map((source) => source.text),
  }),
});

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "uuid") return { v4: () => "verify-turn-uuid" };
  let resolved = null;
  try {
    resolved = Module._resolveFilename(request, parent);
  } catch {
    resolved = null;
  }
  if (resolved) {
    for (const [suffix, exportsObject] of stubSuffixes) {
      if (resolved.endsWith(suffix)) return exportsObject;
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { streamChatWithWorkspace } = require(
  path.join(SERVER_ROOT, "utils", "chats", "stream.js")
);

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------
function createResponse() {
  const rawFrames = [];
  return {
    rawFrames,
    writableEnded: false,
    destroyed: false,
    write(chunk) {
      rawFrames.push(chunk);
      return true;
    },
    on() {},
    removeListener() {},
    end() {},
  };
}

function parseFrames(response) {
  const frames = [];
  for (const raw of response.rawFrames) {
    for (const line of String(raw).split("\n")) {
      if (line.startsWith("data: ")) frames.push(JSON.parse(line.slice(6)));
    }
  }
  return frames;
}

function createVectorDb(sources, count) {
  return {
    hasNamespace: async () => true,
    namespaceCount: async () => count ?? sources.length,
    performSimilaritySearch: async () => ({
      contextTexts: sources.map((s) => s.text),
      sources,
      message: null,
    }),
  };
}

function createConnector(recording, captured) {
  return {
    model: recording.model,
    streamingEnabled: () => true,
    promptWindowLimit: () => 8000,
    compressMessages: async (args) => {
      captured.contextTexts = args.contextTexts;
      return [
        { role: "system", content: "sys" },
        { role: "user", content: args.userPrompt },
      ];
    },
    async streamGetChatCompletion() {
      return (async function* () {
        for (const chunk of recording.chunks) yield chunk;
      })();
    },
    async handleStream(response, stream, { uuid, sources }) {
      let full = "";
      for await (const chunk of stream) {
        const message = chunk?.choices?.[0];
        const token = message?.delta?.content;
        if (token) {
          full += token;
          // Use the stubbed writer via the same module the handler uses.
          const { writeResponseChunk } = require_stubbedResponses();
          writeResponseChunk(response, {
            uuid,
            sources: [],
            type: "textResponseChunk",
            textResponse: token,
            close: false,
            error: false,
          });
        }
        if (message?.finish_reason) {
          const { writeResponseChunk } = require_stubbedResponses();
          writeResponseChunk(response, {
            uuid,
            sources,
            type: "textResponseChunk",
            textResponse: "",
            close: true,
            error: false,
          });
          break;
        }
      }
      return full;
    },
  };
}

// The responses module is stubbed in the registry; fetch the stub exports by
// requiring through the patched loader (the override returns our stub).
function require_stubbedResponses() {
  return require(
    path.join(SERVER_ROOT, "utils", "helpers", "chat", "responses.js")
  );
}

function workspace(overrides = {}) {
  return {
    id: 1,
    slug: "evidence-gate-verify",
    name: "Evidence Gate Verify",
    chatMode: "chat",
    openAiHistory: 20,
    topN: 4,
    similarityThreshold: 0.25,
    evidenceGateEnabled: true,
    evidenceGateThreshold: 0.75,
    ...overrides,
  };
}

async function runTurn({ ws, recording, sources, count, message }) {
  fakes.upsertCalls = [];
  fakes.newCalls = [];
  const response = createResponse();
  const captured = {};
  fakes.vectorDb = createVectorDb(sources, count);
  fakes.connector = createConnector(recording, captured);

  await streamChatWithWorkspace(
    response,
    ws,
    message ?? recording.query,
    ws.chatMode,
    null,
    null,
    [],
    null
  );

  return {
    frames: parseFrames(response),
    captured,
    upsert: fakes.upsertCalls.at(-1)?.payload ?? null,
    newCall: fakes.newCalls.at(-1) ?? null,
  };
}

// Mirror of the frontend evidenceGate reduction.
function reduceFinalMessage(frames) {
  let content = "";
  let sources = [];
  let gate = null;
  for (const frame of frames) {
    if (frame.type === "textResponseChunk") {
      content += frame.textResponse || "";
      if (Array.isArray(frame.sources) && frame.sources.length)
        sources = frame.sources;
    } else if (frame.type === "evidenceGate") {
      gate = frame.report;
      if (frame.status === "insufficient") {
        content = frame.textResponse;
        if (Array.isArray(frame.sources) && frame.sources.length)
          sources = frame.sources;
      }
    }
  }
  return { content, sources, gate };
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------
(async function main() {
  console.log("\n=== Evidence gate acceptance verification ===");

  console.log("\n[1] Contradictory corpus + recorded one-sided stream");
  {
    const recording = loadRecording("confident-one-sided.json");
    const result = await runTurn({
      ws: workspace(),
      recording,
      sources: [sourceA, sourceB],
    });
    const gateFrame = result.frames.find((f) => f.type === "evidenceGate");
    check("emits exactly one evidenceGate frame", !!gateFrame);
    check("verdict is insufficient", gateFrame?.status === "insufficient");
    check(
      "reason code CONTRADICTORY_EVIDENCE present",
      gateFrame?.report?.reasons?.some(
        (r) => r.code === "CONTRADICTORY_EVIDENCE"
      )
    );
    check(
      "gate saw both sent fragments",
      result.captured.contextTexts?.length === 2 &&
        result.captured.contextTexts[0] === corpusA &&
        result.captured.contextTexts[1] === corpusB
    );
    const final = reduceFinalMessage(result.frames);
    check(
      "final response is the reserved answer",
      final.content === gateFrame.textResponse &&
        final.content.includes("【证据门槛未通过 · 保留答复】")
    );
    check(
      "reserved answer names both real sources",
      final.content.includes(sourceA.title) &&
        final.content.includes(sourceB.title)
    );
    check(
      "reserved answer carries both conflicting values",
      final.content.includes("六个月") && final.content.includes("一个月")
    );
    check(
      "model's one-sided conclusion is not the final text",
      !final.content.includes("可以直接按此执行")
    );
    check(
      "citation set is exactly the two corpus identities",
      final.sources.length === 2 &&
        final.sources.map((s) => s.id).join("|") ===
          "chunk-contradiction-a|chunk-contradiction-b"
    );
    check(
      "persisted row stores reserved text + gate report",
      result.upsert?.response?.text === gateFrame.textResponse &&
        result.upsert?.response?.evidenceGate?.status === "insufficient" &&
        result.upsert?.response?.sources?.length === 2
    );
  }

  console.log("\n[2] Contradictory corpus + recorded conflict-aware stream");
  {
    const recording = loadRecording("balanced-conflict-aware.json");
    const result = await runTurn({
      ws: workspace(),
      recording,
      sources: [sourceA, sourceB],
    });
    const gateFrame = result.frames.find((f) => f.type === "evidenceGate");
    const final = reduceFinalMessage(result.frames);
    check("verdict is verified", gateFrame?.status === "verified");
    check("no replacement text", gateFrame?.textResponse === null);
    check(
      "original recorded answer preserved as final text",
      final.content === recording.text
    );
    check(
      "contradiction detected but not blocking (acknowledged)",
      gateFrame?.report?.metrics?.blockingContradictionCount === 0 &&
        gateFrame?.report?.contradictions?.length > 0
    );
    check(
      "citation set unchanged (two identities)",
      final.sources.map((s) => s.id).join("|") ===
        "chunk-contradiction-a|chunk-contradiction-b"
    );
    check(
      "persisted text is the recorded answer",
      result.upsert?.response?.text === recording.text &&
        result.upsert?.response?.evidenceGate?.status === "verified"
    );
  }

  console.log("\n[3] Empty retrieval + recorded hallucinated stream");
  {
    const recording = loadRecording("empty-retrieval-hallucination.json");
    const result = await runTurn({
      ws: workspace(),
      recording,
      sources: [],
      count: 0,
    });
    const gateFrame = result.frames.find((f) => f.type === "evidenceGate");
    const final = reduceFinalMessage(result.frames);
    check("verdict is insufficient", gateFrame?.status === "insufficient");
    check(
      "reasons include NO_EVIDENCE and FABRICATED_CITATION",
      ["NO_EVIDENCE", "FABRICATED_CITATION"].every((code) =>
        gateFrame?.report?.reasons?.some((r) => r.code === code)
      )
    );
    check(
      "no context fragments sent",
      Array.isArray(result.captured.contextTexts) &&
        result.captured.contextTexts.length === 0
    );
    check(
      "final response is the reserved answer mentioning empty retrieval",
      final.content.includes("空检索结果") &&
        !final.content.includes("500 毫克")
    );
    check(
      "citation set is empty",
      Array.isArray(final.sources) && final.sources.length === 0
    );
    check(
      "persisted citation set empty and report records zero identities",
      Array.isArray(result.upsert?.response?.sources) &&
        result.upsert.response.sources.length === 0 &&
        result.upsert?.response?.evidenceGate?.metrics?.citationSetSize === 0
    );
  }

  console.log("\n[4] Plain chitchat with gate enabled");
  {
    const recording = loadRecording("chitchat-greeting.json");
    const result = await runTurn({
      ws: workspace(),
      recording,
      sources: [],
      count: 0,
      message: "你好",
    });
    const gateFrame = result.frames.find((f) => f.type === "evidenceGate");
    const final = reduceFinalMessage(result.frames);
    check("verdict is bypassed", gateFrame?.status === "bypassed");
    check("original greeting preserved", final.content === recording.text);
    check(
      "persisted text is the greeting",
      result.upsert?.response?.text === recording.text
    );
  }

  console.log("\n[5] Policy disabled keeps original behavior");
  {
    const recording = loadRecording("confident-one-sided.json");
    const result = await runTurn({
      ws: workspace({ evidenceGateEnabled: false }),
      recording,
      sources: [sourceA, sourceB],
    });
    const hasGate = result.frames.some((f) => f.type === "evidenceGate");
    check("no evidenceGate frame emitted", !hasGate);
    check(
      "recorded answer persisted verbatim",
      result.upsert?.response?.text === recording.text
    );
    check(
      "no gate report stored",
      result.upsert?.response?.evidenceGate === undefined
    );
    check(
      "citation set retained",
      result.upsert?.response?.sources?.map((s) => s.id).join("|") ===
        "chunk-contradiction-a|chunk-contradiction-b"
    );
  }

  console.log(`\n=== Result: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  console.error("Verifier crashed:", error);
  process.exit(2);
});
