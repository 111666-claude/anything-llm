/**
 * Structured (JSON-Schema-bound) output contracts for the developer chat API.
 *
 * Business systems cannot rely on a prompt that merely says "return JSON":
 * models still return prose, truncate the document, or omit fields. This module
 * lets an API request declare a *limited* JSON Schema contract. The contract is
 * validated here, the full model output is validated again after the stream
 * completes, and invalid results can be retried a bounded number of times.
 *
 * The supported schema vocabulary is intentionally small and is enforced
 * (unknown keywords are rejected rather than ignored) so a contract cannot
 * silently mean less than its author thinks it does:
 *
 *   type: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null"
 *         (an array of any of those, except at the root which must be "object")
 *   properties, required, additionalProperties, items, enum, const,
 *   minProperties, maxProperties, minItems, maxItems,
 *   minLength, maxLength, minimum, maximum, description, title
 *
 * Everything is dependency-free so the validator runs identically in tests and
 * in production without pulling in a full JSON-Schema implementation.
 */

const MAX_SCHEMA_DEPTH = 8;
const MAX_SCHEMA_NODES = 150;
const MAX_OBJECT_PROPERTIES = 50;
const MAX_ARRAY_ITEMS = 100;
const MAX_STRING_LENGTH = 20_000;
const MAX_NUMBER_ABS = 1e15;
const MAX_OUTPUT_BYTES = 100_000;
const MAX_RETRIES = 3;
const DEFAULT_MAX_RETRIES = 1;

const SUPPORTED_TYPES = [
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
];
const SUPPORTED_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "minProperties",
  "maxProperties",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "description",
  "title",
  // $schema is harmless metadata and always present when authored in tooling.
  "$schema",
]);

class SchemaValidationError extends Error {
  constructor(message, path = null) {
    super(path ? `${message} (at ${path})` : message);
    this.name = "SchemaValidationError";
    this.path = path;
  }
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/**
 * Parse and bound-check a structured-output contract from a request body.
 * @param {any} raw - the `structuredOutput` field of the request body
 * @returns {{contract: null} | {contract: {schema: object, maxRetries: number, maxOutputBytes: number}, error: null} | {contract: null, error: string}}
 */
function parseStructuredOutputRequest(raw) {
  if (raw === undefined || raw === null) return { contract: null, error: null };
  if (!isPlainObject(raw))
    return {
      contract: null,
      error:
        "structuredOutput must be an object containing `schema` and optional `maxRetries`.",
    };

  const { schema, maxRetries, maxOutputBytes, ...rest } = raw;
  const unknownKeys = Object.keys(rest);
  if (unknownKeys.length > 0)
    return {
      contract: null,
      error: `structuredOutput contains unsupported option(s): ${unknownKeys.join(
        ", "
      )}. Supported options are: schema, maxRetries, maxOutputBytes.`,
    };

  if (!isPlainObject(schema))
    return {
      contract: null,
      error: "structuredOutput.schema must be a JSON Schema object.",
    };

  try {
    assertValidSchema(schema, { isRoot: true });
  } catch (e) {
    return { contract: null, error: e.message };
  }

  const boundedRetries = toBoundedInt(
    maxRetries,
    DEFAULT_MAX_RETRIES,
    0,
    MAX_RETRIES
  );
  const boundedBytes = toBoundedInt(
    maxOutputBytes,
    MAX_OUTPUT_BYTES,
    1_000,
    MAX_OUTPUT_BYTES
  );

  return {
    contract: {
      schema,
      maxRetries: boundedRetries,
      maxOutputBytes: boundedBytes,
    },
    error: null,
  };
}

function toBoundedInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * Structural validation of the schema itself - a malformed or out-of-bounds
 * contract is rejected up front (HTTP 400), not at model-response time.
 * @param {object} schema
 * @param {{isRoot?: boolean, depth?: number, nodes?: {count: number}}} ctx
 */
function assertValidSchema(
  schema,
  { isRoot = false, depth = 0, nodes = { count: 0 } } = {}
) {
  if (!isPlainObject(schema))
    throw new SchemaValidationError("schema node must be an object");
  if (depth > MAX_SCHEMA_DEPTH)
    throw new SchemaValidationError(
      `schema nesting exceeds maximum depth of ${MAX_SCHEMA_DEPTH}`
    );

  nodes.count += 1;
  if (nodes.count > MAX_SCHEMA_NODES)
    throw new SchemaValidationError(
      `schema contains more than ${MAX_SCHEMA_NODES} nodes`
    );

  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(keyword))
      throw new SchemaValidationError(
        `unsupported JSON Schema keyword "${keyword}" - supported keywords are: ${[
          ...SUPPORTED_KEYWORDS,
        ]
          .filter((k) => !k.startsWith("$"))
          .join(", ")}`
      );
  }

  if (
    schema.type === undefined &&
    schema.const === undefined &&
    schema.enum === undefined
  )
    throw new SchemaValidationError("each schema node must declare a `type`");

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    for (const type of types) {
      if (!SUPPORTED_TYPES.includes(type))
        throw new SchemaValidationError(`unsupported schema type "${type}"`);
    }
    if (isRoot && (types.length !== 1 || types[0] !== "object"))
      throw new SchemaValidationError('the root schema type must be "object"');
  }

  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0)
      throw new SchemaValidationError("`enum` must be a non-empty array");
    if (schema.enum.length > 100)
      throw new SchemaValidationError("`enum` may contain at most 100 values");
  }
  if (schema.const !== undefined && schema.enum !== undefined)
    throw new SchemaValidationError("`const` and `enum` cannot be combined");

  assertNumericBound(schema, "minProperties");
  assertNumericBound(schema, "maxProperties");
  assertNumericBound(schema, "minItems");
  assertNumericBound(schema, "maxItems");
  assertNumericBound(schema, "minLength");
  assertNumericBound(schema, "maxLength");
  assertNumericBound(schema, "minimum", true);
  assertNumericBound(schema, "maximum", true);
  if (
    schema.minProperties !== undefined &&
    schema.maxProperties !== undefined &&
    schema.minProperties > schema.maxProperties
  )
    throw new SchemaValidationError(
      "`minProperties` cannot exceed `maxProperties`"
    );
  if (
    schema.minItems !== undefined &&
    schema.maxItems !== undefined &&
    schema.minItems > schema.maxItems
  )
    throw new SchemaValidationError("`minItems` cannot exceed `maxItems`");
  if (
    schema.minLength !== undefined &&
    schema.maxLength !== undefined &&
    schema.minLength > schema.maxLength
  )
    throw new SchemaValidationError("`minLength` cannot exceed `maxLength`");
  if (
    schema.minimum !== undefined &&
    schema.maximum !== undefined &&
    schema.minimum > schema.maximum
  )
    throw new SchemaValidationError("`minimum` cannot exceed `maximum`");
  if (
    schema.maxProperties !== undefined &&
    schema.maxProperties > MAX_OBJECT_PROPERTIES
  )
    throw new SchemaValidationError(
      `\`maxProperties\` cannot exceed ${MAX_OBJECT_PROPERTIES}`
    );
  if (schema.maxItems !== undefined && schema.maxItems > MAX_ARRAY_ITEMS)
    throw new SchemaValidationError(
      `\`maxItems\` cannot exceed ${MAX_ARRAY_ITEMS}`
    );
  if (schema.maxLength !== undefined && schema.maxLength > MAX_STRING_LENGTH)
    throw new SchemaValidationError(
      `\`maxLength\` cannot exceed ${MAX_STRING_LENGTH}`
    );

  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some((key) => typeof key !== "string")
    )
      throw new SchemaValidationError("`required` must be an array of strings");
    if (schema.required.length > MAX_OBJECT_PROPERTIES)
      throw new SchemaValidationError(
        `\`required\` cannot list more than ${MAX_OBJECT_PROPERTIES} keys`
      );
  }

  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties))
      throw new SchemaValidationError("`properties` must be an object");
    const propertyNames = Object.keys(schema.properties);
    if (propertyNames.length > MAX_OBJECT_PROPERTIES)
      throw new SchemaValidationError(
        `schemas may define at most ${MAX_OBJECT_PROPERTIES} properties`
      );
    for (const name of propertyNames)
      assertValidSchema(schema.properties[name], {
        depth: depth + 1,
        nodes,
      });
  }

  if (schema.items !== undefined)
    assertValidSchema(schema.items, { depth: depth + 1, nodes });

  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== "boolean"
  )
    throw new SchemaValidationError(
      "`additionalProperties` must be a boolean (schema-form additional properties are not supported)"
    );

  if (isRoot && schema.type === "object") {
    if (schema.required !== undefined && schema.required.length === 0)
      throw new SchemaValidationError(
        "a root object schema must require at least one property"
      );
    if (!schema.required || schema.required.length === 0) {
      // An object with no required fields can never fail on missing data - it
      // would make the contract meaningless for machine consumers.
      if (!schema.properties || Object.keys(schema.properties).length === 0)
        throw new SchemaValidationError(
          "the root object schema must define at least one required property"
        );
    }
  }
}

function assertNumericBound(schema, keyword, allowNegative = false) {
  if (schema[keyword] === undefined) return;
  const value = schema[keyword];
  if (typeof value !== "number" || Number.isNaN(value))
    throw new SchemaValidationError(`\`${keyword}\` must be a number`);
  if (!Number.isFinite(value))
    throw new SchemaValidationError(`\`${keyword}\` must be finite`);
  if (!allowNegative && value < 0)
    throw new SchemaValidationError(`\`${keyword}\` cannot be negative`);
}

function typeMatches(type, value) {
  switch (type) {
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

/**
 * Validate a parsed JSON value against a contract schema.
 * @returns {{valid: true} | {valid: false, error: string, path: string}}
 */
function validateValue(schema, value, path = "$") {
  const fail = (message, at = path) => ({
    valid: false,
    error: message,
    path: at,
  });

  if (schema.const !== undefined) {
    if (JSON.stringify(value) !== JSON.stringify(schema.const))
      return fail(`expected const value ${JSON.stringify(schema.const)}`);
    return { valid: true };
  }

  if (schema.enum !== undefined) {
    const allowed = schema.enum.some(
      (option) => JSON.stringify(option) === JSON.stringify(value)
    );
    if (!allowed) return fail("value is not one of the allowed enum values");
    return { valid: true };
  }

  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (!types.some((type) => typeMatches(type, value)))
    return fail(
      `expected type ${types.join(" | ")}, received ${describeType(value)}`
    );

  if (typeof value === "number") {
    if (Math.abs(value) > MAX_NUMBER_ABS)
      return fail(`number ${value} exceeds allowed magnitude`);
    if (schema.minimum !== undefined && value < schema.minimum)
      return fail(`value ${value} is below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum)
      return fail(`value ${value} is above maximum ${schema.maximum}`);
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength)
      return fail(
        `string length ${value.length} is below minLength ${schema.minLength}`
      );
    if (schema.maxLength !== undefined && value.length > schema.maxLength)
      return fail(
        `string length ${value.length} exceeds maxLength ${schema.maxLength}`
      );
  }

  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ITEMS)
      return fail(`array contains more than ${MAX_ARRAY_ITEMS} items`);
    if (schema.minItems !== undefined && value.length < schema.minItems)
      return fail(
        `array length ${value.length} is below minItems ${schema.minItems}`
      );
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      return fail(
        `array length ${value.length} exceeds maxItems ${schema.maxItems}`
      );
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const result = validateValue(schema.items, value[i], `${path}[${i}]`);
        if (!result.valid) return result;
      }
    }
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > MAX_OBJECT_PROPERTIES)
      return fail(
        `object contains more than ${MAX_OBJECT_PROPERTIES} properties`
      );
    if (
      schema.minProperties !== undefined &&
      keys.length < schema.minProperties
    )
      return fail(
        `object has ${keys.length} properties, minProperties is ${schema.minProperties}`
      );
    if (
      schema.maxProperties !== undefined &&
      keys.length > schema.maxProperties
    )
      return fail(
        `object has ${keys.length} properties, maxProperties is ${schema.maxProperties}`
      );

    for (const requiredKey of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, requiredKey))
        return fail(
          `missing required property "${requiredKey}"`,
          `${path}.${requiredKey}`
        );
    }

    for (const key of keys) {
      const childPath = `${path}.${key}`;
      if (
        schema.properties &&
        Object.prototype.hasOwnProperty.call(schema.properties, key)
      ) {
        const result = validateValue(
          schema.properties[key],
          value[key],
          childPath
        );
        if (!result.valid) return result;
      } else if (schema.additionalProperties === false) {
        return fail(`additional property "${key}" is not allowed`, childPath);
      }
    }
  }

  return { valid: true };
}

function describeType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Extract the first complete JSON object/array from a model response. Models
 * frequently wrap JSON in prose or ```json fences even when instructed not to,
 * so stripping the wrapper is preferable to failing the first attempt.
 * Truncated/invalid JSON still fails validation and triggers a retry.
 * @param {string} rawText
 * @param {number} maxBytes
 * @returns {{data: any} | {data: null, error: string}}
 */
function extractJson(rawText, maxBytes = MAX_OUTPUT_BYTES) {
  if (typeof rawText !== "string" || rawText.trim().length === 0)
    return { data: null, error: "empty model response" };

  const byteLength = Buffer.byteLength(rawText, "utf8");
  if (byteLength > maxBytes)
    return {
      data: null,
      error: `response is ${byteLength} bytes, exceeding the structured output limit of ${maxBytes} bytes`,
    };

  const fenceMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : rawText.trim();

  try {
    return { data: JSON.parse(candidate), error: null };
  } catch {
    // Fall back to slicing the first balanced JSON document out of prose.
    const sliced = sliceFirstJsonDocument(candidate);
    if (!sliced)
      return {
        data: null,
        error:
          "response could not be parsed as JSON (truncated or invalid JSON)",
      };
    try {
      return { data: JSON.parse(sliced), error: null };
    } catch {
      return {
        data: null,
        error:
          "response could not be parsed as JSON (truncated or invalid JSON)",
      };
    }
  }
}

function sliceFirstJsonDocument(text) {
  const start = text.search(/[[{]/);
  if (start === -1) return null;
  const open = text[start];
  const close = open === "[" ? "]" : "}";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Validate the complete model output against the contract.
 * @param {string} rawText
 * @param {{schema: object, maxOutputBytes: number}} contract
 * @returns {{valid: true, data: object, raw: string} | {valid: false, error: string, path: string|null, data: null}}
 */
function validateStructuredResponse(rawText, contract) {
  const { data, error: parseError } = extractJson(
    rawText,
    contract.maxOutputBytes
  );
  if (parseError)
    return { valid: false, error: parseError, path: null, data: null };

  const result = validateValue(contract.schema, data);
  if (!result.valid)
    return { valid: false, error: result.error, path: result.path, data: null };
  return { valid: true, data, raw: rawText };
}

/**
 * System-prompt instruction appended when the connector cannot enforce the
 * schema natively. Providers without native structured outputs are still
 * usable: the model is instructed to emit bare JSON, and every response is
 * fully validated (and bounded-retried) server-side before it can succeed.
 * @param {object} schema
 * @returns {string}
 */
function structuredOutputInstruction(schema) {
  return [
    "You MUST respond with a single JSON object that conforms to the following JSON Schema.",
    "Output only the JSON object. Do not wrap it in markdown code fences and do not include any prose, comments, or text before or after it.",
    "Every required property must be present with the declared type. Do not truncate the JSON.",
    `JSON Schema: ${JSON.stringify(schema)}`,
  ].join("\n");
}

/**
 * Feedback appended to the user prompt on a retry so the model can correct the
 * exact failure instead of repeating it.
 * @param {string} failureReason
 * @param {number} attempt
 * @returns {string}
 */
function retryFeedback(failureReason, attempt) {
  return [
    "",
    "---",
    `Your previous response (attempt ${attempt}) did not satisfy the required JSON Schema:`,
    failureReason,
    "Respond again with a single, complete JSON object that satisfies the schema. Output only JSON.",
  ].join("\n");
}

module.exports = {
  MAX_RETRIES,
  MAX_OUTPUT_BYTES,
  SchemaValidationError,
  parseStructuredOutputRequest,
  assertValidSchema,
  validateValue,
  extractJson,
  validateStructuredResponse,
  structuredOutputInstruction,
  retryFeedback,
};
