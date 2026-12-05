/* eslint-env jest, node */

/**
 * HTTP-level guarantees for the structured output contract on
 * POST /v1/workspace/:slug/chat and /stream-chat:
 *   - malformed contracts are rejected with 400 before any model call;
 *   - exhausted validation retries surface as 422, not 200;
 *   - a validated response is 200 with the parsed document;
 *   - structured requests on the streaming endpoint are refused with 400
 *     before SSE headers are sent.
 */

const express = require("express");
const bodyParser = require("body-parser");

// Storage paths resolve from STORAGE_DIR at module load.
process.env.STORAGE_DIR =
  process.env.STORAGE_DIR || require("os").tmpdir();

jest.mock("../../../models/apiKeys", () => ({
  ApiKey: {
    get: jest.fn(async ({ secret }) =>
      secret === "valid-key" ? { id: 1, secret } : null
    ),
  },
}));
jest.mock("../../../models/systemSettings", () => ({
  SystemSettings: { isMultiUserMode: jest.fn(async () => false) },
}));
jest.mock("../../../models/workspace", () => ({
  Workspace: { get: jest.fn(async () => ({ id: 7, slug: "acme", chatMode: "chat" })) },
}));
jest.mock("../../../models/workspaceChats", () => ({
  WorkspaceChats: { new: jest.fn(async () => ({ chat: { id: 1 } })) },
}));
jest.mock("../../../models/telemetry", () => ({
  Telemetry: { sendTelemetry: jest.fn() },
}));
jest.mock("../../../models/eventLogs", () => ({
  EventLogs: { logEvent: jest.fn(async () => {}) },
}));
jest.mock("../../../models/documents", () => ({ Document: {} }));
jest.mock("../../../models/vectors", () => ({ DocumentVectors: {} }));
jest.mock("../../../utils/helpers", () => ({
  getVectorDbClass: jest.fn(() => ({
    hasNamespace: jest.fn(async () => true),
    namespaceCount: jest.fn(async () => 3),
    performSimilaritySearch: jest
      .fn(async () => ({ contextTexts: [], sources: [], message: null })),
  })),
  resolveProviderConnector: jest.fn(),
}));
jest.mock("../../../utils/chats/stream", () => ({
  VALID_CHAT_MODE: ["automatic", "chat", "query"],
}));
jest.mock("../../../utils/chats/index", () => ({
  chatPrompt: jest.fn(async () => "system prompt"),
  sourceIdentifier: jest.fn(),
  recentChatHistory: jest.fn(async () => ({ rawHistory: [], chatHistory: [] })),
  grepAllSlashCommands: jest.fn(async (message) => message),
}));
// The ephemeral agent stack pulls in langchain; structured output refuses agent
// flows, so the real implementation is irrelevant to these endpoint tests.
jest.mock("../../../utils/agents/ephemeral", () => {
  const EphemeralAgentHandler = jest.fn();
  EphemeralAgentHandler.isAgentInvocation = jest.fn(async () => false);
  return {
    EphemeralAgentHandler,
    EphemeralEventListener: jest.fn(),
  };
});
jest.mock("../../../utils/DocumentManager", () => ({
  DocumentManager: jest.fn().mockImplementation(() => ({
    pinnedDocs: jest.fn().mockResolvedValue([]),
  })),
}));
jest.mock("../../../utils/collectorApi", () => ({ CollectorApi: jest.fn() }));

const path = require("path");
const fixture = require(path.join(
  __dirname,
  "..",
  "..",
  "utils",
  "helpers",
  "structuredOutput",
  "fixtures",
  "recorded-responses.json"
));
const { apiWorkspaceEndpoints } = require("../../../endpoints/api/workspace");
const { resolveProviderConnector } = require("../../../utils/helpers");

let server;
let baseUrl;

function mockConnector(responses, native = false) {
  return {
    model: "test-model",
    promptWindowLimit: () => 8000,
    streamingEnabled: () => true,
    supportsStructuredOutputs: () => native,
    compressMessages: jest.fn(async ({ systemPrompt, userPrompt }) => [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ]),
    getChatCompletion: jest.fn(async () => ({
      textResponse: responses.shift(),
      metrics: {
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2,
        duration: 0.1,
      },
    })),
  };
}

beforeAll(async () => {
  const app = express();
  app.use(bodyParser.json());
  apiWorkspaceEndpoints(app);
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

afterAll(() => server?.close());

beforeEach(() => jest.clearAllMocks());

async function post(route, body) {
  return fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer valid-key",
    },
    body: JSON.stringify(body),
  });
}

describe("POST /v1/workspace/:slug/chat structured output", () => {
  test("rejects a malformed schema contract with 400 and no model call", async () => {
    const res = await post("/v1/workspace/acme/chat", {
      message: "hi",
      structuredOutput: {
        schema: {
          type: "object",
          properties: { a: { type: "string", pattern: "^x" } },
          required: ["a"],
        },
      },
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.type).toBe("abort");
    expect(body.error).toMatch(/unsupported JSON Schema keyword/);
    expect(resolveProviderConnector).not.toHaveBeenCalled();
  });

  test("returns 422 when every bounded retry fails validation, without success fields", async () => {
    resolveProviderConnector.mockResolvedValue({
      connector: mockConnector([
        fixture.recordings.missingField.text,
        fixture.recordings.truncated.text,
      ]),
      routingMetadata: null,
    });

    const res = await post("/v1/workspace/acme/chat", {
      message: "summarize",
      structuredOutput: { schema: fixture.schema, maxRetries: 1 },
    });

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.type).toBe("abort");
    expect(body.textResponse).toBeNull();
    expect(body.structuredResponse).toBeNull();
    expect(body.structuredOutput.validated).toBe(false);
    expect(body.structuredOutput.attempts).toBe(2);
    expect(body.structuredOutput.failures).toHaveLength(2);
  });

  test("returns 200 with the validated document on a correct response", async () => {
    resolveProviderConnector.mockResolvedValue({
      connector: mockConnector([fixture.recordings.correct.text]),
      routingMetadata: null,
    });

    const res = await post("/v1/workspace/acme/chat", {
      message: "summarize",
      structuredOutput: { schema: fixture.schema },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.error).toBeNull();
    expect(body.structuredResponse).toEqual({
      title: "Quarterly review",
      score: 87,
      tags: ["finance", "q3"],
      approved: true,
    });
    expect(body.structuredOutput.validated).toBe(true);
    expect(body.textResponse).toBe(fixture.recordings.correct.text);
  });
});

describe("POST /v1/workspace/:slug/stream-chat structured output", () => {
  test("refuses structured requests with a JSON 400 before SSE headers", async () => {
    const res = await post("/v1/workspace/acme/stream-chat", {
      message: "summarize",
      structuredOutput: { schema: fixture.schema },
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await res.json();
    expect(body.type).toBe("abort");
    expect(resolveProviderConnector).not.toHaveBeenCalled();
  });
});
