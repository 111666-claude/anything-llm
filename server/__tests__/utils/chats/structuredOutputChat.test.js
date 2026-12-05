/* eslint-env jest, node */

/**
 * Structured-output contract tests for the developer chat API.
 *
 * Covers the full guarantee end to end (with the LLM connector mocked):
 *   - a schema-valid response is returned as `structuredResponse` and persisted
 *     with its validation metadata;
 *   - missing-field and truncated recordings trigger bounded retries, and an
 *     exhausted contract returns 422 WITHOUT writing any chat history row;
 *   - @agent tool flows and the streaming endpoint have explicit refusal paths;
 *   - query-mode refusals never masquerade as successful structured responses.
 */

const path = require("path");

jest.mock("../../../models/workspaceChats", () => ({
  WorkspaceChats: {
    new: jest.fn(),
    markThreadHistoryInvalidV2: jest.fn(),
  },
}));
jest.mock("../../../models/telemetry", () => ({
  Telemetry: { sendTelemetry: jest.fn() },
}));
jest.mock("../../../utils/chats/index", () => ({
  chatPrompt: jest.fn(async () => "system prompt"),
  sourceIdentifier: jest.fn(),
  recentChatHistory: jest.fn(async () => ({ rawHistory: [], chatHistory: [] })),
  grepAllSlashCommands: jest.fn(async (message) => message),
}));
jest.mock("../../../utils/helpers", () => ({
  getVectorDbClass: jest.fn(),
  resolveProviderConnector: jest.fn(),
}));
jest.mock("../../../utils/helpers/chat/responses", () => ({
  writeResponseChunk: jest.fn(),
}));
jest.mock("../../../utils/helpers/abortSignals", () => ({
  abortConnectorOnClientDisconnect: jest.fn(),
}));
jest.mock("../../../utils/DocumentManager", () => ({
  DocumentManager: jest.fn().mockImplementation(() => ({
    pinnedDocs: jest.fn().mockResolvedValue([]),
  })),
}));
jest.mock("../../../utils/collectorApi", () => ({ CollectorApi: jest.fn() }));
jest.mock("../../../utils/files", () => ({
  hotdirPath: "/tmp/anything-llm-test-hotdir",
  normalizePath: jest.fn((p) => p),
  isWithin: jest.fn(() => true),
  sanitizeFileName: jest.fn((n) => n),
}));
jest.mock("../../../utils/agents/ephemeral", () => {
  const EphemeralAgentHandler = jest.fn().mockImplementation(function () {
    this.init = jest.fn().mockResolvedValue();
    this.createAIbitat = jest.fn().mockResolvedValue();
    this.startAgentCluster = jest.fn();
    this.getPendingOutputs = jest.fn().mockReturnValue([]);
  });
  EphemeralAgentHandler.isAgentInvocation = jest.fn();
  const EphemeralEventListener = jest.fn().mockImplementation(function () {
    this.waitForClose = jest.fn();
    this.streamAgentEvents = jest.fn();
  });
  return { EphemeralAgentHandler, EphemeralEventListener };
});

const fixture = require(path.join(
  __dirname,
  "..",
  "helpers",
  "structuredOutput",
  "fixtures",
  "recorded-responses.json"
));
const { parseStructuredOutputRequest } = require("../../../utils/helpers/structuredOutput");
const { ApiChatHandler } = require("../../../utils/chats/apiChatHandler");
const { WorkspaceChats } = require("../../../models/workspaceChats");
const {
  getVectorDbClass,
  resolveProviderConnector,
} = require("../../../utils/helpers");
const { writeResponseChunk } = require("../../../utils/helpers/chat/responses");
const {
  EphemeralAgentHandler,
} = require("../../../utils/agents/ephemeral");

const workspace = { id: 1, slug: "workspace", chatMode: "chat" };
const { contract } = parseStructuredOutputRequest({
  schema: fixture.schema,
  maxRetries: 2,
});

/** Build a connector whose getChatCompletion drains the supplied responses. */
function mockConnector(responses, { native = false } = {}) {
  const getChatCompletion = jest.fn(async () => {
    const textResponse = responses.shift();
    return {
      textResponse,
      metrics: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        duration: 0.5,
      },
    };
  });
  return {
    model: "test-model",
    promptWindowLimit: () => 8000,
    streamingEnabled: () => true,
    supportsStructuredOutputs: () => native,
    compressMessages: jest.fn(async ({ systemPrompt, userPrompt }) => [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ]),
    getChatCompletion,
  };
}

function mockVectorDb() {
  getVectorDbClass.mockReturnValue({
    hasNamespace: jest.fn().mockResolvedValue(true),
    namespaceCount: jest.fn().mockResolvedValue(3),
    performSimilaritySearch: jest
      .fn()
      .mockResolvedValue({ contextTexts: [], sources: [], message: null }),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  EphemeralAgentHandler.isAgentInvocation.mockResolvedValue(false);
  mockVectorDb();
  WorkspaceChats.new.mockResolvedValue({ chat: { id: 999 } });
});

describe("chatSync structured output success path", () => {
  test("returns the parsed document and persists exactly one validated row", async () => {
    const connector = mockConnector([fixture.recordings.correct.text]);
    resolveProviderConnector.mockResolvedValue({
      connector,
      routingMetadata: null,
    });

    const result = await ApiChatHandler.chatSync({
      workspace,
      message: "summarize",
      mode: "chat",
      structuredOutput: contract,
    });

    expect(result.error).toBeNull();
    expect(result.statusCode).toBeUndefined();
    expect(result.structuredResponse).toEqual({
      title: "Quarterly review",
      score: 87,
      tags: ["finance", "q3"],
      approved: true,
    });
    expect(result.structuredOutput).toMatchObject({
      validated: true,
      attempts: 1,
      native: false,
    });

    expect(connector.getChatCompletion).toHaveBeenCalledTimes(1);
    expect(WorkspaceChats.new).toHaveBeenCalledTimes(1);
    const saved = WorkspaceChats.new.mock.calls[0][0];
    expect(saved.response.structuredOutput).toMatchObject({
      validated: true,
      attempts: 1,
    });
    expect(saved.response.text).toBe(fixture.recordings.correct.text);
  });

  test("uses the native schema option when the connector supports structured outputs", async () => {
    const connector = mockConnector([fixture.recordings.correct.text], {
      native: true,
    });
    resolveProviderConnector.mockResolvedValue({ connector, routingMetadata: null });

    await ApiChatHandler.chatSync({
      workspace,
      message: "summarize",
      mode: "chat",
      structuredOutput: contract,
    });

    const options = connector.getChatCompletion.mock.calls[0][1];
    expect(options.jsonSchema).toEqual(fixture.schema);
  });
});

describe("chatSync bounded retries on invalid output", () => {
  test("retries a missing-field response then succeeds and records attempt count", async () => {
    const connector = mockConnector([
      fixture.recordings.missingField.text,
      fixture.recordings.correct.text,
    ]);
    resolveProviderConnector.mockResolvedValue({ connector, routingMetadata: null });

    const result = await ApiChatHandler.chatSync({
      workspace,
      message: "summarize",
      mode: "chat",
      structuredOutput: contract,
    });

    expect(connector.getChatCompletion).toHaveBeenCalledTimes(2);
    expect(result.structuredOutput.attempts).toBe(2);
    expect(WorkspaceChats.new).toHaveBeenCalledTimes(1);
    expect(WorkspaceChats.new.mock.calls[0][0].response.structuredOutput.attempts).toBe(2);
  });

  test("retries a truncated response before succeeding", async () => {
    const connector = mockConnector([
      fixture.recordings.truncated.text,
      fixture.recordings.missingField.text,
      fixture.recordings.correct.text,
    ]);
    resolveProviderConnector.mockResolvedValue({ connector, routingMetadata: null });

    const result = await ApiChatHandler.chatSync({
      workspace,
      message: "summarize",
      mode: "chat",
      structuredOutput: contract,
    });

    expect(connector.getChatCompletion).toHaveBeenCalledTimes(3);
    expect(result.structuredResponse.approved).toBe(true);
    expect(result.structuredOutput.attempts).toBe(3);
  });

  test("returns 422 and persists NOTHING when every attempt is invalid", async () => {
    const connector = mockConnector([
      fixture.recordings.missingField.text,
      fixture.recordings.truncated.text,
      fixture.recordings.wrongType.text,
    ]);
    resolveProviderConnector.mockResolvedValue({ connector, routingMetadata: null });

    const result = await ApiChatHandler.chatSync({
      workspace,
      message: "summarize",
      mode: "chat",
      structuredOutput: contract,
    });

    expect(result.statusCode).toBe(422);
    expect(result.type).toBe("abort");
    expect(result.textResponse).toBeNull();
    expect(result.structuredResponse).toBeNull();
    expect(result.structuredOutput.validated).toBe(false);
    expect(result.structuredOutput.attempts).toBe(3);
    expect(result.structuredOutput.failures).toHaveLength(3);
    // The failed attempts must never reach chat history.
    expect(WorkspaceChats.new).not.toHaveBeenCalled();
  });
});

describe("chatSync structured output compatibility refusals", () => {
  test("refuses an @agent tool flow with a 400 and does not start the cluster", async () => {
    EphemeralAgentHandler.isAgentInvocation.mockResolvedValue(true);

    const result = await ApiChatHandler.chatSync({
      workspace,
      message: "@agent do the thing",
      mode: "chat",
      structuredOutput: contract,
    });

    expect(result.statusCode).toBe(400);
    expect(result.type).toBe("abort");
    expect(result.error).toMatch(/not supported for @agent/);
    expect(EphemeralAgentHandler).not.toHaveBeenCalled();
    expect(WorkspaceChats.new).not.toHaveBeenCalled();
  });

  test("query mode with no embeddings returns 422 instead of a persisted refusal", async () => {
    getVectorDbClass.mockReturnValue({
      hasNamespace: jest.fn().mockResolvedValue(false),
      namespaceCount: jest.fn().mockResolvedValue(0),
    });

    const result = await ApiChatHandler.chatSync({
      workspace,
      message: "anything",
      mode: "query",
      structuredOutput: contract,
    });

    expect(result.statusCode).toBe(422);
    expect(result.error).toMatch(/no relevant information/);
    expect(WorkspaceChats.new).not.toHaveBeenCalled();
  });

  test("a connector without structured-output support still validates server-side", async () => {
    // Ollama/local-style connector: no supportsStructuredOutputs method at all.
    const connector = mockConnector([fixture.recordings.correct.text]);
    delete connector.supportsStructuredOutputs;
    resolveProviderConnector.mockResolvedValue({ connector, routingMetadata: null });

    const result = await ApiChatHandler.chatSync({
      workspace,
      message: "summarize",
      mode: "chat",
      structuredOutput: contract,
    });

    expect(result.structuredOutput.native).toBe(false);
    expect(result.structuredOutput.validated).toBe(true);
    const options = connector.getChatCompletion.mock.calls[0][1];
    expect(options).not.toHaveProperty("jsonSchema");
    // The contract reached the model via a system-prompt instruction instead.
    const systemMessage = connector.getChatCompletion.mock.calls[0][0][0];
    expect(systemMessage.role).toBe("system");
    expect(systemMessage.content).toContain("JSON Schema");
  });
});

describe("streamChat structured output refusal", () => {
  test("emits a single abort chunk with a 400 status and no persistence", async () => {
    const response = {};
    await ApiChatHandler.streamChat({
      response,
      workspace,
      message: "summarize",
      mode: "chat",
      structuredOutput: contract,
    });

    expect(writeResponseChunk).toHaveBeenCalledTimes(1);
    const chunk = writeResponseChunk.mock.calls[0][1];
    expect(chunk.type).toBe("abort");
    expect(chunk.statusCode).toBe(400);
    expect(chunk.close).toBe(true);
    expect(WorkspaceChats.new).not.toHaveBeenCalled();
    expect(resolveProviderConnector).not.toHaveBeenCalled();
  });
});
