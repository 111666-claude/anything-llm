/* eslint-env jest, node */

const path = require("path");
const {
  parseStructuredOutputRequest,
  validateValue,
  extractJson,
  validateStructuredResponse,
  structuredOutputInstruction,
  retryFeedback,
  MAX_RETRIES,
  MAX_OUTPUT_BYTES,
} = require("../../../../utils/helpers/structuredOutput");

const fixture = require(path.join(
  __dirname,
  "fixtures",
  "recorded-responses.json"
));
const schema = fixture.schema;

describe("parseStructuredOutputRequest", () => {
  test("returns null contract when no structuredOutput is supplied", () => {
    expect(parseStructuredOutputRequest(undefined)).toEqual({
      contract: null,
      error: null,
    });
    expect(parseStructuredOutputRequest(null)).toEqual({
      contract: null,
      error: null,
    });
  });

  test("accepts a valid limited schema with bounded options", () => {
    const { contract, error } = parseStructuredOutputRequest({
      schema,
      maxRetries: 2,
      maxOutputBytes: 4096,
    });
    expect(error).toBeNull();
    expect(contract.schema).toEqual(schema);
    expect(contract.maxRetries).toBe(2);
    expect(contract.maxOutputBytes).toBe(4096);
  });

  test("defaults maxRetries and clamps out-of-range values", () => {
    const { contract } = parseStructuredOutputRequest({ schema });
    expect(contract.maxRetries).toBe(1);
    expect(contract.maxOutputBytes).toBe(MAX_OUTPUT_BYTES);

    const clamped = parseStructuredOutputRequest({
      schema,
      maxRetries: 999,
      maxOutputBytes: 10,
    });
    expect(clamped.contract.maxRetries).toBe(MAX_RETRIES);
    expect(clamped.contract.maxOutputBytes).toBeGreaterThanOrEqual(1000);

    const negative = parseStructuredOutputRequest({
      schema,
      maxRetries: -5,
    });
    expect(negative.contract.maxRetries).toBe(0);
  });

  test("rejects a non-object body", () => {
    const { contract, error } = parseStructuredOutputRequest("not-an-object");
    expect(contract).toBeNull();
    expect(error).toMatch(/structuredOutput must be an object/);
  });

  test("rejects a missing or non-object schema", () => {
    expect(parseStructuredOutputRequest({}).error).toMatch(/schema/);
    expect(
      parseStructuredOutputRequest({ schema: "nope" }).error
    ).toMatch(/JSON Schema object/);
  });

  test("rejects unknown top-level options", () => {
    const { error } = parseStructuredOutputRequest({
      schema,
      unknownOption: 1,
    });
    expect(error).toMatch(/unsupported option/);
  });

  test("rejects unsupported JSON Schema keywords", () => {
    const { error } = parseStructuredOutputRequest({
      schema: {
        type: "object",
        properties: { a: { type: "string", pattern: "^x" } },
        required: ["a"],
      },
    });
    expect(error).toMatch(/unsupported JSON Schema keyword "pattern"/);
  });

  test("rejects unsupported types", () => {
    const { error } = parseStructuredOutputRequest({
      schema: {
        type: "object",
        properties: { a: { type: "any" } },
        required: ["a"],
      },
    });
    expect(error).toMatch(/unsupported schema type/);
  });

  test("requires the root schema to be an object with a required property", () => {
    expect(
      parseStructuredOutputRequest({ schema: { type: "array" } }).error
    ).toMatch(/root schema type must be/);
    expect(
      parseStructuredOutputRequest({
        schema: { type: "object", properties: {} },
      }).error
    ).toMatch(/at least one required property/);
  });

  test("rejects inverted numeric bounds", () => {
    const { error } = parseStructuredOutputRequest({
      schema: {
        type: "object",
        properties: {
          a: { type: "string", minLength: 10, maxLength: 2 },
        },
        required: ["a"],
      },
    });
    expect(error).toMatch(/minLength.*cannot exceed.*maxLength/);
  });

  test("rejects schema nesting that is too deep", () => {
    const deep = (depth) => {
      let node = { type: "string" };
      for (let i = 0; i < depth; i++)
        node = { type: "object", properties: { child: node }, required: ["child"] };
      return node;
    };
    const { error } = parseStructuredOutputRequest({ schema: deep(10) });
    expect(error).toMatch(/maximum depth/);
  });
});

describe("validateValue", () => {
  test("accepts a complete correct document", () => {
    const result = validateValue(schema, {
      title: "Quarterly review",
      score: 87,
      tags: ["finance", "q3"],
      approved: true,
    });
    expect(result.valid).toBe(true);
  });

  test("flags a missing required property with its path", () => {
    const result = validateValue(schema, {
      title: "Quarterly review",
      score: 87,
      tags: [],
    });
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/missing required property "approved"/);
    expect(result.path).toBe("$.approved");
  });

  test("flags a wrong scalar type", () => {
    const result = validateValue(schema, {
      title: "Quarterly review",
      score: "high",
      tags: [],
      approved: true,
    });
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/expected type number/);
    expect(result.path).toBe("$.score");
  });

  test("enforces minimum/maximum numbers", () => {
    const over = validateValue(schema, {
      title: "x",
      score: 150,
      tags: [],
      approved: true,
    });
    expect(over.valid).toBe(false);
    expect(over.error).toMatch(/above maximum/);
  });

  test("enforces maxLength on strings and maxItems on arrays", () => {
    const longString = validateValue(schema, {
      title: "x".repeat(121),
      score: 1,
      tags: [],
      approved: true,
    });
    expect(longString.valid).toBe(false);
    expect(longString.error).toMatch(/maxLength/);

    const tooMany = validateValue(schema, {
      title: "x",
      score: 1,
      tags: Array.from({ length: 11 }, (_, i) => `t${i}`),
      approved: true,
    });
    expect(tooMany.valid).toBe(false);
    expect(tooMany.error).toMatch(/maxItems/);
  });

  test("rejects additional properties when additionalProperties is false", () => {
    const result = validateValue(schema, {
      title: "x",
      score: 1,
      tags: [],
      approved: true,
      extra: "nope",
    });
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/additional property "extra"/);
  });

  test("validates nested array items individually", () => {
    const result = validateValue(schema, {
      title: "x",
      score: 1,
      tags: ["ok", 42],
      approved: true,
    });
    expect(result.valid).toBe(false);
    expect(result.path).toBe("$.tags[1]");
  });

  test("supports enum and const", () => {
    const enumSchema = {
      type: "object",
      properties: { color: { type: "string", enum: ["red", "green"] } },
      required: ["color"],
    };
    expect(validateValue(enumSchema, { color: "red" }).valid).toBe(true);
    const bad = validateValue(enumSchema, { color: "blue" });
    expect(bad.valid).toBe(false);
    expect(bad.error).toMatch(/enum/);
  });
});

describe("extractJson", () => {
  test("parses bare JSON", () => {
    const { data, error } = extractJson('{"a":1}');
    expect(error).toBeNull();
    expect(data).toEqual({ a: 1 });
  });

  test("unwraps a markdown json fence and surrounding prose", () => {
    const { data } = extractJson(fixture.recordings.wrappedInFence.text);
    expect(data.title).toBe("Quarterly review");
    expect(data.approved).toBe(true);
  });

  test("rejects truncated JSON", () => {
    const { data, error } = extractJson(fixture.recordings.truncated.text);
    expect(data).toBeNull();
    expect(error).toMatch(/could not be parsed as JSON/);
  });

  test("rejects an empty response", () => {
    expect(extractJson("").error).toMatch(/empty model response/);
    expect(extractJson("   ").error).toMatch(/empty model response/);
  });

  test("rejects output beyond the byte limit", () => {
    const { error } = extractJson('{"a":1}', 3);
    expect(error).toMatch(/exceeding the structured output limit/);
  });
});

describe("validateStructuredResponse with recorded responses", () => {
  const contract = { schema, maxOutputBytes: MAX_OUTPUT_BYTES };

  test("missing-field recording fails and names the missing path", () => {
    const result = validateStructuredResponse(
      fixture.recordings.missingField.text,
      contract
    );
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/missing required property "approved"/);
    expect(result.path).toBe("$.approved");
    expect(result.data).toBeNull();
  });

  test("truncated recording fails as unparseable JSON", () => {
    const result = validateStructuredResponse(
      fixture.recordings.truncated.text,
      contract
    );
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/could not be parsed as JSON/);
  });

  test("wrong-type recording fails type validation", () => {
    const result = validateStructuredResponse(
      fixture.recordings.wrongType.text,
      contract
    );
    expect(result.valid).toBe(false);
    expect(result.path).toBe("$.score");
  });

  test("fenced recording is accepted after unwrapping", () => {
    const result = validateStructuredResponse(
      fixture.recordings.wrappedInFence.text,
      contract
    );
    expect(result.valid).toBe(true);
    expect(result.data.approved).toBe(true);
  });

  test("correct recording validates", () => {
    const result = validateStructuredResponse(
      fixture.recordings.correct.text,
      contract
    );
    expect(result.valid).toBe(true);
    expect(result.data).toEqual({
      title: "Quarterly review",
      score: 87,
      tags: ["finance", "q3"],
      approved: true,
    });
  });
});

describe("prompt guidance helpers", () => {
  test("instruction embeds the schema and demands a single JSON object", () => {
    const instruction = structuredOutputInstruction(schema);
    expect(instruction).toContain("JSON Schema");
    expect(instruction).toContain(JSON.stringify(schema));
    expect(instruction).toMatch(/only the JSON object/i);
  });

  test("retry feedback includes the attempt number and failure reason", () => {
    const feedback = retryFeedback('missing required property "approved"', 1);
    expect(feedback).toContain("attempt 1");
    expect(feedback).toContain("approved");
  });
});
