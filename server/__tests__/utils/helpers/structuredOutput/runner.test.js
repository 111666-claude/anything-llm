/* eslint-env jest, node */

const path = require("path");
const {
  runStructuredCompletion,
  withSystemInstruction,
} = require("../../../../utils/helpers/structuredOutput/runner");
const fixture = require(path.join(
  __dirname,
  "..",
  "structuredOutput",
  "fixtures",
  "recorded-responses.json"
));

const schema = fixture.schema;
const contract = { schema, maxRetries: 2, maxOutputBytes: 100_000 };
const baseMessages = [
  { role: "system", content: "You are helpful." },
  { role: "user", content: "Summarize as JSON." },
];

function makeConnector(responses, { native = false } = {}) {
  const getChatCompletion = jest.fn(async (messages, options = {}) => {
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return {
      textResponse: next,
      metrics: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        duration: 0.5,
        outputTps: 10,
        model: "test-model",
        provider: "test",
        timestamp: new Date(),
      },
      options,
    };
  });
  return {
    getChatCompletion,
    supportsStructuredOutputs: () => native,
  };
}

describe("runStructuredCompletion", () => {
  test("returns the validated document on the first attempt without retries", async () => {
    const connector = makeConnector([fixture.recordings.correct.text]);
    const result = await runStructuredCompletion({
      connector,
      messages: baseMessages,
      contract,
    });

    expect(connector.getChatCompletion).toHaveBeenCalledTimes(1);
    expect(result.attempts).toBe(1);
    expect(result.failures).toEqual([]);
    expect(result.data).toEqual({
      title: "Quarterly review",
      score: 87,
      tags: ["finance", "q3"],
      approved: true,
    });
    expect(result.native).toBe(false);
    // Prompt-mode connectors never receive a native jsonSchema option.
    expect(connector.getChatCompletion.mock.calls[0][1]).not.toHaveProperty(
      "jsonSchema"
    );
  });

  test("retries after a missing-field response and succeeds, recording attempt count", async () => {
    const connector = makeConnector([
      fixture.recordings.missingField.text,
      fixture.recordings.correct.text,
    ]);
    const result = await runStructuredCompletion({
      connector,
      messages: baseMessages,
      contract,
    });

    expect(connector.getChatCompletion).toHaveBeenCalledTimes(2);
    expect(result.attempts).toBe(2);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].attempt).toBe(1);
    expect(result.failures[0].error).toMatch(/missing required property/);
    expect(result.data.approved).toBe(true);

    // The retry request appends corrective feedback as an ephemeral user
    // message and references the failed attempt number.
    const retryMessages = connector.getChatCompletion.mock.calls[1][0];
    const lastMessage = retryMessages[retryMessages.length - 1];
    expect(lastMessage.role).toBe("user");
    expect(lastMessage.content).toContain("attempt 1");
    expect(lastMessage.content).toContain("approved");
  });

  test("retries through a truncated response then a missing-field response before success", async () => {
    const connector = makeConnector([
      fixture.recordings.truncated.text,
      fixture.recordings.missingField.text,
      fixture.recordings.correct.text,
    ]);
    const result = await runStructuredCompletion({
      connector,
      messages: baseMessages,
      contract,
    });

    expect(result.attempts).toBe(3);
    expect(result.failures.map((f) => f.attempt)).toEqual([1, 2]);
    expect(result.failures[0].error).toMatch(/could not be parsed as JSON/);
    expect(result.failures[1].error).toMatch(/missing required property/);
    expect(result.data.title).toBe("Quarterly review");
  });

  test("exhausts bounded retries and throws a 422 without returning partial data", async () => {
    const connector = makeConnector([
      fixture.recordings.missingField.text,
      fixture.recordings.truncated.text,
      fixture.recordings.wrongType.text,
    ]);
    await expect(
      runStructuredCompletion({ connector, messages: baseMessages, contract })
    ).rejects.toMatchObject({
      statusCode: 422,
      attempts: 3,
    });

    // 1 initial + maxRetries (2) = 3 calls, never more.
    expect(connector.getChatCompletion).toHaveBeenCalledTimes(3);
    const failure = await runStructuredCompletion({
      connector: makeConnector([fixture.recordings.missingField.text]),
      messages: baseMessages,
      contract: { ...contract, maxRetries: 0 },
    }).catch((e) => e);
    expect(failure.statusCode).toBe(422);
    expect(failure.failures).toHaveLength(1);
  });

  test("retries an empty completion instead of treating it as success", async () => {
    const connector = makeConnector([
      null,
      fixture.recordings.correct.text,
    ]);
    const result = await runStructuredCompletion({
      connector,
      messages: baseMessages,
      contract,
    });
    expect(result.attempts).toBe(2);
    expect(result.failures[0].error).toMatch(/No text completion/);
    expect(result.data).toBeTruthy();
  });

  test("native connectors receive the schema option and no prompt injection", async () => {
    const connector = makeConnector([fixture.recordings.correct.text], {
      native: true,
    });
    const result = await runStructuredCompletion({
      connector,
      messages: baseMessages,
      contract,
    });

    expect(result.native).toBe(true);
    const [, options] = connector.getChatCompletion.mock.calls[0];
    expect(options.jsonSchema).toEqual(schema);
    const sentMessages = connector.getChatCompletion.mock.calls[0][0];
    // The system prompt is left untouched in native mode.
    expect(sentMessages[0].content).toBe("You are helpful.");
  });

  test("fails fast on a provider transport error instead of retrying", async () => {
    const connector = makeConnector([new Error("upstream 500")]);
    const failure = await runStructuredCompletion({
      connector,
      messages: baseMessages,
      contract,
    }).catch((e) => e);
    expect(connector.getChatCompletion).toHaveBeenCalledTimes(1);
    expect(failure.message).toMatch(/Structured output request failed/);
    expect(failure.message).toMatch(/upstream 500/);
  });

  test("accumulates token metrics across attempts", async () => {
    const connector = makeConnector([
      fixture.recordings.missingField.text,
      fixture.recordings.correct.text,
    ]);
    const result = await runStructuredCompletion({
      connector,
      messages: baseMessages,
      contract,
    });
    expect(result.metrics.prompt_tokens).toBe(20);
    expect(result.metrics.completion_tokens).toBe(10);
    expect(result.metrics.total_tokens).toBe(30);
  });
});

describe("withSystemInstruction", () => {
  test("appends the instruction to an existing system message", () => {
    const messages = withSystemInstruction(baseMessages, schema);
    expect(messages[0].role).toBe("system");
    expect(messages[0].content).toContain("You are helpful.");
    expect(messages[0].content).toContain("JSON Schema");
    expect(messages).toHaveLength(baseMessages.length);
    // Original message objects are not mutated.
    expect(baseMessages[0].content).toBe("You are helpful.");
  });

  test("adds a system message when none exists", () => {
    const messages = withSystemInstruction(
      [{ role: "user", content: "hi" }],
      schema
    );
    expect(messages[0].role).toBe("system");
    expect(messages[0].content).toContain("JSON Schema");
  });

  test("prepends a dedicated system message for a multimodal system message instead of dropping blocks", () => {
    const multimodalSystem = {
      role: "system",
      content: [{ type: "text", text: "base" }],
    };
    const messages = withSystemInstruction([multimodalSystem], schema);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("system");
    expect(messages[0].content).toContain("JSON Schema");
    expect(messages[1]).toEqual(multimodalSystem);
  });
});
