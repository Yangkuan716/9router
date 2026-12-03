/**
 * Regression test for #4283
 *
 * Gemini Antigravity rejects tool schemas that contain unknown JSON Schema
 * keywords with: "Unknown name X: Cannot find field."
 *
 * The UNSUPPORTED_SCHEMA_CONSTRAINTS list in gemini.js did not include
 * "errorMessage" (and similar non-standard annotation keywords used by some
 * MCP tool schemas), causing 400 INVALID_ARGUMENT errors on tools with error
 * documentation fields.
 *
 * Fix: add errorMessage, errorMessages, markdownDescription, and other
 * non-standard annotation keywords to the strip list.
 */

import { describe, it, expect } from "vitest";
import { cleanJSONSchemaForAntigravity, UNSUPPORTED_SCHEMA_CONSTRAINTS } from "../../open-sse/translator/formats/gemini.js";

describe("UNSUPPORTED_SCHEMA_CONSTRAINTS includes non-standard annotation keywords (#4283)", () => {
  it("includes optional", () => {
    expect(UNSUPPORTED_SCHEMA_CONSTRAINTS).toContain("optional");
  });
  it("includes ~optional", () => {
    expect(UNSUPPORTED_SCHEMA_CONSTRAINTS).toContain("~optional");
  });
  it("includes errorMessage", () => {
    expect(UNSUPPORTED_SCHEMA_CONSTRAINTS).toContain("errorMessage");
  });
  it("includes errorMessages", () => {
    expect(UNSUPPORTED_SCHEMA_CONSTRAINTS).toContain("errorMessages");
  });
  it("includes markdownDescription", () => {
    expect(UNSUPPORTED_SCHEMA_CONSTRAINTS).toContain("markdownDescription");
  });
  it("includes minProperties", () => {
    expect(UNSUPPORTED_SCHEMA_CONSTRAINTS).toContain("minProperties");
  });
  it("includes maxProperties", () => {
    expect(UNSUPPORTED_SCHEMA_CONSTRAINTS).toContain("maxProperties");
  });
});

describe("cleanJSONSchemaForAntigravity strips errorMessage recursively (#4283)", () => {
  it("strips top-level errorMessage", () => {
    const schema = {
      type: "object",
      properties: {
        code: { type: "integer" }
      },
      errorMessage: "Invalid input"
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    expect(result).not.toHaveProperty("errorMessage");
  });

  it("strips errorMessage nested inside array items", () => {
    const schema = {
      type: "object",
      properties: {
        tags: {
          type: "array",
          items: {
            type: "string",
            errorMessage: "Must be a non-empty string"
          }
        }
      }
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    expect(result.properties.tags.items).not.toHaveProperty("errorMessage");
  });

  it("strips markdownDescription from nested property", () => {
    const schema = {
      type: "object",
      properties: {
        name: {
          type: "string",
          markdownDescription: "The **name** of the resource"
        }
      }
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    expect(result.properties.name).not.toHaveProperty("markdownDescription");
  });

  it("strips minProperties / maxProperties", () => {
    const schema = {
      type: "object",
      minProperties: 1,
      maxProperties: 10,
      properties: { x: { type: "string" } }
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    expect(result).not.toHaveProperty("minProperties");
    expect(result).not.toHaveProperty("maxProperties");
  });

  it("strips ~optional from root, nested properties, and nested array items", () => {
    const schema = {
      type: "object",
      "~optional": true,
      required: ["name"],
      properties: {
        name: {
          type: "string",
          description: "Entity name"
        },
        metadata: {
          type: "object",
          "~optional": true,
          properties: {
            tags: {
              type: "array",
              "~optional": true,
              items: {
                type: "object",
                "~optional": true,
                properties: {
                  key: { type: "string", "~optional": false },
                  value: { type: "string", "~optional": true }
                }
              }
            }
          }
        }
      }
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    expect(result).not.toHaveProperty("~optional");
    expect(result.required).toEqual(["name"]);
    expect(result.properties.name.type).toBe("string");
    expect(result.properties.name.description).toBe("Entity name");
    expect(result.properties.metadata).not.toHaveProperty("~optional");
    expect(result.properties.metadata.properties.tags).not.toHaveProperty("~optional");
    expect(result.properties.metadata.properties.tags.items).not.toHaveProperty("~optional");
    expect(result.properties.metadata.properties.tags.items.properties.key).not.toHaveProperty("~optional");
    expect(result.properties.metadata.properties.tags.items.properties.key.type).toBe("string");
    expect(result.properties.metadata.properties.tags.items.properties.value).not.toHaveProperty("~optional");
    expect(result.properties.metadata.properties.tags.items.properties.value.type).toBe("string");
  });

  it("leaves other valid fields intact", () => {
    const schema = {
      type: "object",
      description: "A valid tool",
      properties: {
        n: { type: "number", description: "A number" }
      }
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    expect(result.description).toBe("A valid tool");
    expect(result.properties.n.description).toBe("A number");
  });
});

describe("Codex/MCP tool schema annotations (#4169, #5378)", () => {
  it("removes incompatible annotations at nested schema nodes without deleting actual argument names", () => {
    const schema = {
      type: "object", strict: true, $id: "fixture",
      properties: {
        message: { type: "string", description: "message", encrypted: true, cache_control: { type: "ephemeral" } },
        encrypted: { type: "boolean", encrypted: false, example: false },
        cache_control: { type: "string" }, strict: { type: "boolean" },
        default: { type: "string" }, "x-option": { type: "string" },
        properties: { type: "string" }, items: { type: "string" }, required: { type: "string" },
        const: { type: "string" }, type: { type: "string" },
        nested: { type: "array", items: { type: "object", properties: {
          value: { type: "string", encrypted: true, strict: false, $id: "nested", example: "x" },
        }, required: ["value"] } },
      },
      required: ["message", "encrypted", "cache_control", "strict", "default", "x-option", "properties", "items", "required", "const", "type"],
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    expect(result).not.toHaveProperty("strict");
    expect(result).not.toHaveProperty("$id");
    expect(Object.keys(result.properties).sort()).toEqual(Object.keys(schema.properties).sort());
    expect(result.required).toEqual(schema.required);
    expect(result.properties.message).toEqual({ type: "string", description: "message" });
    expect(result.properties.encrypted).toEqual({ type: "boolean" });
    expect(result.properties.nested.items.properties.value).toEqual({ type: "string" });
    expect(result.properties.nested.items.required).toEqual(["value"]);
    expect(cleanJSONSchemaForAntigravity(structuredClone(result))).toEqual(result);
  });
});
