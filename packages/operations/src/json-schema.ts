/**
 * The one JSON Schema generator for operation schemas. Doors advertise what it returns, so its
 * output is wire: changing an option here changes every advertised input and answer.
 */
import { z } from "zod";

// Custom validators and transforms advertised through `advertisedAs`. The registration affects
// discovery only, never accepted execution values.
const opaqueInputs = new WeakSet<object>();

/** Preserve the existing integer contract, including finite integers outside the safe range. */
export function integer(): z.ZodNumber {
  return z.number().refine(Number.isInteger).meta({ type: "integer" });
}
const utcSeconds = z.string().datetime();
const utcMinutes = z.string().datetime({ precision: -1 });

/** zod's seconds pattern with the seconds (and their fraction) made optional: the union of the two
 * checks above, as one pattern. `format: "date-time"` would advertise RFC 3339, which needs the
 * seconds the code does not. */
function utcTimestampPattern(): string {
  const seconds = (utcSeconds.def.checks ?? [])
    .map((check) => (check._zod.def as { pattern?: RegExp }).pattern?.source)
    .find((source) => source !== undefined)!;
  const secondsPart = ":[0-5]\\d(?:\\.\\d+)?";
  if (!seconds.includes(secondsPart)) throw new Error("zod's datetime pattern changed shape");
  return seconds.replace(secondsPart, `(?:${secondsPart})?`);
}

/** Existing UTC timestamps admit minute precision too; validation never rewrites the value. The
 * advertised pattern admits exactly what the check does. */
export function utcTimestamp(): z.ZodString {
  return z
    .string()
    .refine((value) => utcSeconds.safeParse(value).success || utcMinutes.safeParse(value).success)
    .meta({ pattern: utcTimestampPattern() });
}

/** A check JSON Schema cannot carry (a custom validator, a transform) advertised as `json`: what
 * JSON Schema can say of it, admitting everything the check admits. Validation stays the check's
 * own. */
export function advertisedAs<T extends z.ZodType>(schema: T, json: Readonly<Record<string, unknown>>): T {
  opaqueInputs.add(schema);
  const advertised = schema.meta(json) as T;
  opaqueInputs.add(advertised);
  return advertised;
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** An operation schema (input or answer) as inline draft-07 JSON Schema: no `$ref`, `$id` or
 * `$schema` to resolve, only the keywords below, frozen. */
export function jsonSchema(schema: z.ZodType): Readonly<Record<string, unknown>> {
  const { $schema: _, ...result } = z.toJSONSchema(schema, {
    target: "draft-07",
    io: "input",
    reused: "inline",
    cycles: "throw",
    override: ({ zodSchema, jsonSchema }) => {
      if (zodSchema instanceof z.ZodString && ["guid", "datetime"].includes(zodSchema.format ?? "")) {
        for (const check of zodSchema.def.checks ?? []) {
          const definition = check._zod.def as { format?: string; pattern?: RegExp };
          if (
            ["guid", "datetime"].includes(definition.format ?? "") &&
            jsonSchema.pattern === definition.pattern?.source
          )
            delete jsonSchema.pattern;
        }
      }
      if (zodSchema instanceof z.ZodDiscriminatedUnion && jsonSchema.oneOf) {
        jsonSchema.anyOf = jsonSchema.oneOf;
        delete jsonSchema.oneOf;
      }
      if (JSON.stringify(jsonSchema.propertyNames) === '{"type":"string"}') delete jsonSchema.propertyNames;
      if (
        zodSchema instanceof z.ZodObject &&
        jsonSchema.additionalProperties &&
        typeof jsonSchema.additionalProperties === "object" &&
        Object.keys(jsonSchema.additionalProperties).length === 0
      )
        jsonSchema.additionalProperties = true;
      if (Array.isArray(jsonSchema.items) && jsonSchema.maxItems === jsonSchema.items.length)
        delete jsonSchema.additionalItems;
    },
    unrepresentable: ({ zodSchema }) => (opaqueInputs.has(zodSchema) ? {} : "throw"),
  });
  const keywords = new Set([
    "type",
    "enum",
    "const",
    "format",
    "pattern",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "minLength",
    "maxLength",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "minItems",
    "maxItems",
    "uniqueItems",
    "anyOf",
    "$comment",
    "title",
    "description",
    "default",
    "examples",
    "deprecated",
    "readOnly",
    "writeOnly",
  ]);
  function check(value: unknown): void {
    if (typeof value === "boolean") return;
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new TypeError("Invalid input discovery schema.");
    const node = value as Record<string, unknown>;
    for (const key of Object.keys(node))
      if (!keywords.has(key)) throw new TypeError(`Unsupported input discovery keyword: ${key}.`);
    for (const key of ["properties", "patternProperties"])
      if (node[key] && typeof node[key] === "object") for (const child of Object.values(node[key])) check(child);
    for (const key of ["items", "additionalItems", "additionalProperties", "propertyNames", "not", "contains"])
      if (Object.hasOwn(node, key)) {
        const child = node[key];
        if (Array.isArray(child)) child.forEach(check);
        else check(child);
      }
    for (const key of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(node[key])) node[key].forEach(check);
  }
  check(result);
  return freeze(result);
}
