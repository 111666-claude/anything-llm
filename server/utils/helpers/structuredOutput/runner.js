/**
 * Runs a chat completion against an LLM connector and guarantees the resolved
 * output matches a declared JSON-Schema contract, retrying a bounded number of
 * times when it does not.
 *
 * Two connector paths are supported explicitly:
 *   - connectors implementing `supportsStructuredOutputs()` === true receive
 *     the schema natively (e.g. OpenAI `text.format: json_schema`);
 *   - every other connector gets a strict JSON instruction appended to the
 *     system prompt and the response is fully validated server-side.
 *
 * Nothing returned from here is ever partially valid: either `data` satisfies
 * the contract or the caller receives a terminal error. Callers must not
 * persist failed attempts to chat history.
 */

const {
  structuredOutputInstruction,
  validateStructuredResponse,
  retryFeedback,
} = require("./index");

/**
 * @typedef {Object} StructuredContract
 * @property {object} schema - validated limited JSON Schema
 * @property {number} maxRetries - additional attempts after the first
 * @property {number} maxOutputBytes
 */

/**
 * @param {object} args
 * @param {import("../../AiProviders/openAi").OpenAiLLM} args.connector
 * @param {Array<{role: string, content: any}>} args.messages
 * @param {StructuredContract} args.contract
 * @param {object|null} args.completionOptions - extra options for getChatCompletion (e.g. user)
 * @returns {Promise<{data: object, textResponse: string, metrics: object, attempts: number, native: boolean, failures: Array<{attempt: number, error: string, path: string|null}>}>}
 * @throws {{statusCode?: number, message: string, failures?: Array, attempts?: number}}
 */
async function runStructuredCompletion({
  connector,
  messages,
  contract,
  completionOptions = {},
}) {
  const native = connector.supportsStructuredOutputs?.() === true;
  const failures = [];
  const metricsAccumulator = {};
  let lastMetrics = {};

  const baseMessages = native
    ? cloneMessages(messages)
    : withSystemInstruction(messages, contract.schema);

  let attemptMessages = baseMessages;

  // Attempts = 1 initial call + maxRetries bounded retries.
  for (let attempt = 1; attempt <= contract.maxRetries + 1; attempt++) {
    let textResponse;
    try {
      const completion = await connector.getChatCompletion(
        attemptMessages,
        native
          ? { ...completionOptions, jsonSchema: contract.schema }
          : completionOptions
      );
      textResponse = completion?.textResponse;
      lastMetrics = completion?.metrics || {};
    } catch (error) {
      // Provider/transport errors are not a schema problem and retrying the
      // same request is unlikely to help - fail fast with the upstream cause.
      throw {
        message: `Structured output request failed: ${error.message}`,
        statusCode: error.statusCode,
        failures,
        attempts: attempt - 1,
      };
    }

    accumulateMetrics(metricsAccumulator, lastMetrics);

    if (!textResponse) {
      failures.push({
        attempt,
        error: "No text completion could be completed with this input.",
        path: null,
      });
    } else {
      const result = validateStructuredResponse(textResponse, contract);
      if (result.valid) {
        return {
          data: result.data,
          textResponse,
          metrics: finalizeMetrics(metricsAccumulator),
          attempts: attempt,
          native,
          failures,
        };
      }
      failures.push({
        attempt,
        error: result.error,
        path: result.path,
      });
    }

    // Another bounded attempt: tell the model exactly what was wrong without
    // ever placing the invalid output in chat history. These messages live only
    // for the duration of this request.
    if (attempt <= contract.maxRetries) {
      const reason = failures[failures.length - 1];
      attemptMessages = [
        ...baseMessages,
        {
          role: "user",
          content: retryFeedback(
            reason.path ? `${reason.error} (at ${reason.path})` : reason.error,
            attempt
          ),
        },
      ];
    }
  }

  // Exhausted every bounded attempt without a valid document.
  const last = failures[failures.length - 1];
  throw {
    message: `Structured output validation failed after ${failures.length} attempt(s): ${last?.error || "unknown error"}`,
    statusCode: 422,
    failures,
    attempts: failures.length,
  };
}

function cloneMessages(messages) {
  return messages.map((message) => ({ ...message }));
}

/**
 * Append the JSON instruction to the existing system message, or add one. The
 * instruction is inserted before compression happens, so every provider - even
 * ones without native structured outputs - receives the contract.
 */
function withSystemInstruction(messages, schema) {
  const cloned = cloneMessages(messages);
  const instruction = structuredOutputInstruction(schema);
  if (cloned.length > 0 && cloned[0]?.role === "system") {
    const systemMessage = cloned[0];
    if (typeof systemMessage.content === "string") {
      cloned[0] = {
        ...systemMessage,
        content: `${systemMessage.content}\n\n${instruction}`,
      };
      return cloned;
    }
    // A multimodal (array) system message cannot be string-concatenated
    // without dropping its content blocks - prepend a dedicated system
    // message carrying the contract instead.
    return [{ role: "system", content: instruction }, ...cloned];
  }
  return [{ role: "system", content: instruction }, ...cloned];
}

function accumulateMetrics(acc, metrics) {
  for (const [key, value] of Object.entries(metrics || {})) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (key === "duration" || key === "outputTps") continue;
    acc[key] = (acc[key] || 0) + value;
  }
  if (typeof metrics?.duration === "number")
    acc.duration = (acc.duration || 0) + metrics.duration;
  if (typeof metrics?.outputTps === "number" && acc.completion_tokens > 0)
    acc.outputTps = acc.completion_tokens / (acc.duration || 1);
  if (metrics?.model) acc.model = metrics.model;
  if (metrics?.provider) acc.provider = metrics.provider;
  acc.timestamp = new Date();
}

function finalizeMetrics(acc) {
  return { ...acc };
}

module.exports = {
  runStructuredCompletion,
  withSystemInstruction,
};
