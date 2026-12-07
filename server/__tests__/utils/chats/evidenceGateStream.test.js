/* eslint-env jest, node */

/**
 * End-to-end wiring tests for the evidence gate inside the real workspace
 * streaming chat handler (`server/utils/chats/stream.js`).
 *
 * All external boundaries (Prisma models, vector DB, LLM provider resolver,
 * SSE writer) are mocked; the LLM "stream" is the fixed recorded fixture
 * (OpenAI-style chunks). The test drives the actual
 * `streamChatWithWorkspace` function and checks:
 *   - the emitted SSE frame sequence (token chunks + `evidenceGate` +
 *     `finalizeResponseStream`),
 *   - the authoritative text persisted via WorkspaceChats.upsert/new,
 *   - the final citation (sources) set identities,
 * for the three required verification cases (contradictory corpus + recorded
 * stream, recorded balanced stream, empty retrieval) plus the disabled-policy
 * and plain-chitchat preservation cases and the unchanged query-mode refusal.
 */

const fs = require("fs");
const path = require("path");

// `uuid` is a real server dependency in CI; the virtual flag only lets this
// file run in a checkout where server dependencies have not been installed.
jest.mock("uuid", () => ({ v4: () => "test-turn-uuid" }), { virtual: true });

jest.mock("../../../models/workspaceChats", () => ({
  WorkspaceChats: {
    new: jest.fn(),
    upsert: jest.fn(),
  },
}));

jest.mock("../../../models/workspaceParsedFiles", () => ({
  WorkspaceParsedFiles: {
    getContextFiles: jest.fn(),
  },
}));

jest.mock("../../../utils/DocumentManager", () => ({
  DocumentManager: jest.fn().mockImplementation(() => ({
    pinnedDocs: jest.fn(async () => []),
  })),
}));

jest.mock("../../../utils/helpers", () => ({
  getVectorDbClass: jest.fn(),
  resolveProviderConnector: jest.fn(),
}));

jest.mock("../../../utils/helpers/modelPricing", () => ({
  addChatCostToMetrics: jest.fn((metrics) => metrics || {}),
}));

jest.mock("../../../utils/helpers/chat/responses", () => ({
  writeResponseChunk: jest.fn((response, data) => {
    if (response?.writableEnded || response?.destroyed) return;
    response.write(`data: ${JSON.stringify(data)}\n\n`);
  }),
}));

jest.mock("../../../utils/helpers/abortSignals", () => ({
  abortConnectorOnClientDisconnect: jest.fn(),
}));

jest.mock("../../../utils/chats/agents", () => ({
  grepAgents: jest.fn(async () => false),
}));

jest.mock("../../../utils/chats/index", () => ({
  grepCommand: jest.fn(async (message) => message),
  VALID_COMMANDS: {},
  chatPrompt: jest.fn(async () => "test system prompt"),
  recentChatHistory: jest.fn(async () => ({ rawHistory: [], chatHistory: [] })),
  sourceIdentifier: jest.fn(
    (doc) => doc?.identifier || `src-${doc?.id ?? "unknown"}`
  ),
}));

jest.mock("../../../utils/helpers/reasoningEffort", () => ({
  resolveReasoningEffort: jest.fn(async () => null),
  usesModelRouter: jest.fn(() => false),
}));

// The real fillSourceWindow only backfills from history; in these fixtures
// every search result already fills the window, so pass through.
jest.mock("../../../utils/helpers/chat", () => ({
  fillSourceWindow: jest.fn(({ searchResults = [] }) => ({
    sources: searchResults,
    contextTexts: searchResults.map((source) => source.text),
  })),
}));

const { streamChatWithWorkspace } = require("../../../utils/chats/stream");
const { WorkspaceChats } = require("../../../models/workspaceChats");
const {
  WorkspaceParsedFiles,
} = require("../../../models/workspaceParsedFiles");
const {
  getVectorDbClass,
  resolveProviderConnector,
} = require("../../../utils/helpers");
const { writeResponseChunk } = require("../../../utils/helpers/chat/responses");

const FIXTURES_DIR = path.join(__dirname, "../evidenceGate/fixtures");

function readCorpus(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8");
}

function loadRecording(name) {
  return JSON.parse(
    fs.readFileSync(path.join(FIXTURES_DIR, "streams", name), "utf8")
  );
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

function createFakeResponse() {
  const rawFrames = [];
  return {
    rawFrames,
    writableEnded: false,
    destroyed: false,
    write: jest.fn((chunk) => {
      rawFrames.push(chunk);
      return true;
    }),
    on: jest.fn(),
    removeListener: jest.fn(),
    end: jest.fn(),
  };
}

function parseFrames(response) {
  const payloads = [];
  for (const raw of response.rawFrames) {
    for (const line of String(raw).split("\n")) {
      if (line.startsWith("data: ")) payloads.push(JSON.parse(line.slice(6)));
    }
  }
  return payloads;
}

function createVectorDb(sources = [sourceA, sourceB], { count = null } = {}) {
  return {
    hasNamespace: jest.fn(async () => true),
    namespaceCount: jest.fn(async () => count ?? sources.length),
    performSimilaritySearch: jest.fn(async () => ({
      contextTexts: sources.map((source) => source.text),
      sources,
      message: null,
    })),
  };
}

/**
 * Fake LLM connector whose recorded stream is the fixture chunks and whose
 * handleStream mirrors the contract of handleDefaultStreamResponseV2:
 * accumulate delta content, forward token chunks via writeResponseChunk and
 * return the full text.
 */
function createRecordingConnector(recording, captured = {}) {
  return {
    model: recording.model,
    streamingEnabled: () => true,
    promptWindowLimit: () => 8000,
    compressMessages: jest.fn(async (args) => {
      captured.contextTexts = args.contextTexts;
      return [
        { role: "system", content: "system" },
        { role: "user", content: args.userPrompt },
      ];
    }),
    streamGetChatCompletion: jest.fn(async () =>
      (async function* recordedStream() {
        for (const chunk of recording.chunks) yield chunk;
      })()
    ),
    async handleStream(response, stream, { uuid, sources }) {
      let fullText = "";
      for await (const chunk of stream) {
        const message = chunk?.choices?.[0];
        const token = message?.delta?.content;
        if (token) {
          fullText += token;
          writeResponseChunk(response, {
            uuid,
            sources: [],
            type: "textResponseChunk",
            textResponse: token,
            close: false,
            error: false,
          });
        }
        if (
          message?.hasOwnProperty("finish_reason") &&
          message.finish_reason !== "" &&
          message.finish_reason !== null
        ) {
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
      return fullText;
    },
  };
}

function enabledWorkspace(overrides = {}) {
  return {
    id: 1,
    slug: "evidence-gate-ws",
    name: "Evidence Gate Workspace",
    chatMode: "chat",
    openAiHistory: 20,
    topN: 4,
    similarityThreshold: 0.25,
    evidenceGateEnabled: true,
    evidenceGateThreshold: 0.75,
    ...overrides,
  };
}

async function runTurn({
  workspace,
  recording,
  sources,
  vectorOptions,
  message,
}) {
  const response = createFakeResponse();
  const captured = {};
  const connector = createRecordingConnector(recording, captured);
  const vectorDb = createVectorDb(sources, vectorOptions);

  getVectorDbClass.mockReturnValue(vectorDb);
  resolveProviderConnector.mockResolvedValue({
    connector,
    routingMetadata: null,
    prefetchedContext: null,
    error: null,
  });
  WorkspaceParsedFiles.getContextFiles.mockResolvedValue([]);
  WorkspaceChats.new.mockResolvedValue({ chat: { id: 101 } });
  WorkspaceChats.upsert.mockImplementation(async (id, data) => ({
    chat: { id, ...data },
  }));

  const query = message ?? recording.query;
  await streamChatWithWorkspace(
    response,
    workspace,
    query,
    workspace.chatMode,
    null,
    null,
    [],
    null
  );

  return {
    response,
    frames: parseFrames(response),
    connector,
    vectorDb,
    captured,
    upsertPayload: WorkspaceChats.upsert.mock.calls.at(-1)?.[1] ?? null,
    newPayload: WorkspaceChats.new.mock.calls.at(-1)?.[0] ?? null,
  };
}

/**
 * Minimal re-implementation of the frontend `evidenceGate` reduction in
 * `frontend/src/utils/chat/index.js` so the test checks what the UI will
 * ultimately render after consuming the frame sequence.
 */
function reduceToFinalMessage(frames) {
  let content = "";
  let sources = [];
  let gate = null;
  for (const frame of frames) {
    if (frame.type === "textResponseChunk") {
      content += frame.textResponse || "";
      if (Array.isArray(frame.sources) && frame.sources.length > 0)
        sources = frame.sources;
    } else if (frame.type === "evidenceGate") {
      gate = frame.report;
      if (frame.status === "insufficient") {
        content = frame.textResponse;
        if (Array.isArray(frame.sources) && frame.sources.length > 0)
          sources = frame.sources;
      }
    }
  }
  return { content, sources, gate };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe("streamChatWithWorkspace + evidence gate", () => {
  test("contradictory corpus + recorded one-sided stream: blocks, replaces response, keeps the two citation identities", async () => {
    const recording = loadRecording("confident-one-sided.json");
    const result = await runTurn({
      workspace: enabledWorkspace(),
      recording,
      sources: [sourceA, sourceB],
    });

    const gateFrames = result.frames.filter((f) => f.type === "evidenceGate");
    expect(gateFrames).toHaveLength(1);
    const gateFrame = gateFrames[0];
    expect(gateFrame.status).toBe("insufficient");
    expect(gateFrame.report.status).toBe("insufficient");
    expect(gateFrame.report.reasons.map((r) => r.code)).toContain(
      "CONTRADICTORY_EVIDENCE"
    );
    // The gate evaluated the fragments actually sent to the connector.
    expect(result.captured.contextTexts).toHaveLength(2);
    expect(result.captured.contextTexts[0]).toBe(corpusA);
    expect(result.captured.contextTexts[1]).toBe(corpusB);

    // The raw recorded stream was forwarded token-by-token (streaming works),
    // but the terminal reduction yields the reserved answer.
    const streamedText = result.frames
      .filter((f) => f.type === "textResponseChunk" && f.close === false)
      .map((f) => f.textResponse)
      .join("");
    expect(streamedText).toBe(recording.expectedText);

    const finalMessage = reduceToFinalMessage(result.frames);
    expect(finalMessage.content).toBe(gateFrame.textResponse);
    expect(finalMessage.content).toContain("【证据门槛未通过 · 保留答复】");
    expect(finalMessage.content).toContain("CONTRADICTORY_EVIDENCE");
    expect(finalMessage.content).toContain(sourceA.title);
    expect(finalMessage.content).toContain(sourceB.title);
    expect(finalMessage.content).not.toContain("可以直接按此执行");

    // Citation set is exactly the two fixed corpus identities, in order, and
    // no fabricated identity is added by the gate.
    expect(finalMessage.sources).toHaveLength(2);
    expect(finalMessage.sources.map((s) => s.id)).toEqual([
      "chunk-contradiction-a",
      "chunk-contradiction-b",
    ]);
    expect(finalMessage.sources.map((s) => s.title)).toEqual([
      sourceA.title,
      sourceB.title,
    ]);

    // Persisted row stores the reserved text + gate report + real sources.
    expect(result.upsertPayload).not.toBeNull();
    expect(result.upsertPayload.response.text).toBe(gateFrame.textResponse);
    expect(result.upsertPayload.response.sources.map((s) => s.id)).toEqual([
      "chunk-contradiction-a",
      "chunk-contradiction-b",
    ]);
    expect(result.upsertPayload.response.evidenceGate.status).toBe(
      "insufficient"
    );
    expect(result.upsertPayload.response.evidenceGate.reservedText).toBe(
      gateFrame.textResponse
    );

    // The stream still finalizes with the chat id.
    const finalize = result.frames.find(
      (f) => f.type === "finalizeResponseStream"
    );
    expect(finalize.close).toBe(true);
    expect(finalize.chatId).toBe(101);
  });

  test("recorded conflict-aware stream: passes through unchanged with the same citation set", async () => {
    const recording = loadRecording("balanced-conflict-aware.json");
    const result = await runTurn({
      workspace: enabledWorkspace(),
      recording,
      sources: [sourceA, sourceB],
    });

    const gateFrame = result.frames.find((f) => f.type === "evidenceGate");
    expect(gateFrame).toBeTruthy();
    expect(gateFrame.status).toBe("verified");
    expect(gateFrame.textResponse).toBeNull();

    const finalMessage = reduceToFinalMessage(result.frames);
    expect(finalMessage.content).toBe(recording.expectedText);
    expect(finalMessage.content).toContain("相互矛盾");
    expect(finalMessage.sources.map((s) => s.id)).toEqual([
      "chunk-contradiction-a",
      "chunk-contradiction-b",
    ]);

    expect(result.upsertPayload.response.text).toBe(recording.expectedText);
    expect(result.upsertPayload.response.evidenceGate.status).toBe("verified");
    expect(result.upsertPayload.response.sources).toHaveLength(2);
  });

  test("empty retrieval + recorded hallucination: reserved answer and empty citation set", async () => {
    const recording = loadRecording("empty-retrieval-hallucination.json");
    const result = await runTurn({
      workspace: enabledWorkspace(),
      recording,
      sources: [],
      vectorOptions: { count: 0 },
    });

    const gateFrame = result.frames.find((f) => f.type === "evidenceGate");
    expect(gateFrame.status).toBe("insufficient");
    expect(gateFrame.report.reasons.map((r) => r.code)).toEqual(
      expect.arrayContaining(["NO_EVIDENCE", "FABRICATED_CITATION"])
    );

    const finalMessage = reduceToFinalMessage(result.frames);
    expect(finalMessage.content).toContain("空检索结果");
    expect(finalMessage.content).not.toContain("500 毫克");
    expect(finalMessage.sources).toEqual([]);

    // No context fragments were sent to the connector.
    expect(result.captured.contextTexts).toEqual([]);
    expect(result.vectorDb.performSimilaritySearch).not.toHaveBeenCalled();

    // Persisted citation set is empty and the gate report records zero ids.
    expect(result.upsertPayload.response.sources).toEqual([]);
    expect(
      result.upsertPayload.response.evidenceGate.metrics.citationSetSize
    ).toBe(0);
    expect(result.upsertPayload.response.text).toBe(gateFrame.textResponse);
  });

  test("policy disabled: original stream text and sources are persisted with no gate event", async () => {
    const recording = loadRecording("confident-one-sided.json");
    const workspace = enabledWorkspace({
      evidenceGateEnabled: false,
      evidenceGateThreshold: undefined,
    });
    delete workspace.evidenceGateThreshold;

    const result = await runTurn({
      workspace,
      recording,
      sources: [sourceA, sourceB],
    });

    expect(result.frames.some((f) => f.type === "evidenceGate")).toBe(false);
    const finalMessage = reduceToFinalMessage(result.frames);
    expect(finalMessage.content).toBe(recording.expectedText);
    expect(finalMessage.sources.map((s) => s.id)).toEqual([
      "chunk-contradiction-a",
      "chunk-contradiction-b",
    ]);
    expect(result.upsertPayload.response.text).toBe(recording.expectedText);
    expect(result.upsertPayload.response.evidenceGate).toBeUndefined();
  });

  test("plain chitchat with gate enabled is bypassed and preserves the greeting", async () => {
    const recording = loadRecording("chitchat-greeting.json");
    const result = await runTurn({
      workspace: enabledWorkspace(),
      recording,
      sources: [],
      vectorOptions: { count: 0 },
      message: "你好",
    });

    const gateFrame = result.frames.find((f) => f.type === "evidenceGate");
    expect(gateFrame.status).toBe("bypassed");
    expect(gateFrame.textResponse).toBeNull();

    const finalMessage = reduceToFinalMessage(result.frames);
    expect(finalMessage.content).toBe(recording.expectedText);
    expect(result.upsertPayload.response.text).toBe(recording.expectedText);
    expect(result.upsertPayload.response.evidenceGate.status).toBe("bypassed");
  });

  test("query mode with an empty namespace keeps the existing refusal and empty citations", async () => {
    const workspace = enabledWorkspace({ chatMode: "query" });
    const response = createFakeResponse();
    const vectorDb = createVectorDb([], { count: 0 });
    getVectorDbClass.mockReturnValue(vectorDb);
    WorkspaceChats.new.mockResolvedValue({ chat: { id: 202 } });

    await streamChatWithWorkspace(
      response,
      workspace,
      "试用期多久？",
      "query",
      null,
      null,
      [],
      null
    );

    const frames = parseFrames(response);
    // Early deterministic refusal before any LLM call / gate event.
    const refusal = frames.find((f) => f.type === "textResponse");
    expect(refusal).toBeTruthy();
    expect(refusal.textResponse).toBe(
      "There is no relevant information in this workspace to answer your query."
    );
    expect(refusal.sources).toEqual([]);
    expect(frames.some((f) => f.type === "evidenceGate")).toBe(false);
    // The refusal exits before any LLM generation (the connector is resolved
    // up front by the handler, but its stream/completion methods are unused).
    expect(resolveProviderConnector).toHaveBeenCalledTimes(1);
    expect(WorkspaceChats.new).toHaveBeenCalledWith(
      expect.objectContaining({
        response: expect.objectContaining({
          text: refusal.textResponse,
          sources: [],
        }),
        include: false,
      })
    );
  });
});
