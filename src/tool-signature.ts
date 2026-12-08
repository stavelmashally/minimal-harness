const identifierPattern = /^[A-Za-z_$][\w$]*$/;

const isObject = (value: unknown): value is { readonly [key: string]: unknown } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const property = (name: string): string =>
  identifierPattern.test(name) ? name : JSON.stringify(name);

/** A one-line description, safe inside a block comment. */
const commentText = (text: string): string =>
  text.replaceAll("*/", "* /").replace(/\s+/g, " ").trim();

const comment = (text: unknown, indent: string): string =>
  typeof text === "string" && text.trim() !== "" ? `${indent}/** ${commentText(text)} */\n` : "";

const union = (types: readonly string[]): string => {
  const unique = [...new Set(types)];
  return unique.length === 0 ? "never" : unique.length === 1 ? unique[0]! : unique.join(" | ");
};

const wrap = (type: string): string => (/[|&]/.test(type) ? `(${type})` : type);

/**
 * A schema comes from a tool server and is not trusted. A `$ref` expands each time it is used,
 * so 30 definitions that each refer twice to the next one expand 2^30 times. Rendering stops
 * after this many schema nodes, or when one type gets longer than this many characters.
 */
const MAX_NODES = 10_000;
const MAX_TYPE_CHARS = 20_000;

class SchemaTooLarge extends Error {}

/** The `$defs` of the root schema that a `$ref` can reach. Cyclic references end as `unknown`. */
class Renderer {
  private readonly root: { readonly [key: string]: unknown };
  private readonly open = new Set<string>();
  private nodes = 0;

  constructor(root: unknown) {
    this.root = isObject(root) ? root : {};
  }

  type(schema: unknown, indent: string): string {
    if (++this.nodes > MAX_NODES) throw new SchemaTooLarge();
    const type = this.render(schema, indent);
    if (type.length > MAX_TYPE_CHARS) throw new SchemaTooLarge();
    return type;
  }

  private render(schema: unknown, indent: string): string {
    if (schema === true || schema === undefined) return "unknown";
    if (schema === false) return "never";
    if (!isObject(schema)) return "unknown";

    const ref = schema.$ref;
    if (typeof ref === "string") return this.reference(ref, indent);
    if ("const" in schema) return JSON.stringify(schema.const) ?? "unknown";
    if (Array.isArray(schema.enum)) {
      return union(schema.enum.map((value) => JSON.stringify(value) ?? "unknown"));
    }
    if (Array.isArray(schema.anyOf)) return union(schema.anyOf.map((s) => this.type(s, indent)));
    if (Array.isArray(schema.oneOf)) return union(schema.oneOf.map((s) => this.type(s, indent)));
    if (Array.isArray(schema.allOf)) {
      return schema.allOf.map((s) => wrap(this.type(s, indent))).join(" & ") || "unknown";
    }
    if (Array.isArray(schema.type)) {
      return union(schema.type.map((type) => this.type({ ...schema, type }, indent)));
    }
    switch (schema.type) {
      case "string":
        return "string";
      case "number":
      case "integer":
        return "number";
      case "boolean":
        return "boolean";
      case "null":
        return "null";
      case "array":
        return this.array(schema, indent);
      case "object":
        return this.object(schema, indent);
    }
    if (isObject(schema.properties)) return this.object(schema, indent);
    return "unknown";
  }

  private reference(ref: string, indent: string): string {
    const match = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
    const group = match ? this.root[match[1]!] : undefined;
    const name = match?.[2]?.replaceAll("~1", "/").replaceAll("~0", "~");
    const definition = isObject(group) && name !== undefined ? group[name] : undefined;
    if (definition === undefined || this.open.has(ref)) return "unknown";
    this.open.add(ref);
    try {
      return this.type(definition, indent);
    } finally {
      this.open.delete(ref);
    }
  }

  private array(schema: { readonly [key: string]: unknown }, indent: string): string {
    if (Array.isArray(schema.prefixItems)) {
      return `[${schema.prefixItems.map((item) => this.type(item, indent)).join(", ")}]`;
    }
    return `${wrap(this.type(schema.items, indent))}[]`;
  }

  private object(schema: { readonly [key: string]: unknown }, indent: string): string {
    const properties = isObject(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const inner = `${indent}  `;
    const lines = Object.entries(properties).map(
      ([name, child]) =>
        `${comment(isObject(child) ? child.description : undefined, inner)}${inner}${property(name)}${required.has(name) ? "" : "?"}: ${this.type(child, inner)};`,
    );
    const extra = schema.additionalProperties;
    if (extra === true || isObject(extra)) {
      lines.push(`${inner}[key: string]: ${this.type(extra, inner)};`);
    }
    return lines.length === 0 ? "{}" : `{\n${lines.join("\n")}\n${indent}}`;
  }
}

/** The TypeScript type that a JSON Schema describes, or `unknown` for a schema too large to show. */
export function typeOfSchema(schema: unknown): string {
  try {
    return new Renderer(schema).type(schema, "");
  } catch (error) {
    // A schema nested deeper than the stack is too large as well.
    if (error instanceof SchemaTooLarge || error instanceof RangeError) {
      return "unknown /* the schema is too large to show */";
    }
    throw error;
  }
}

export interface SignatureInput {
  readonly server: string;
  readonly tool: string;
  readonly description: string | undefined;
  readonly inputSchema: unknown;
  /** The schema of the structured result. Without it, the call returns the text of the tool. */
  readonly outputSchema: unknown;
}

/** The declaration of one gateway tool, as eval code calls it. */
export function signatureOf(input: SignatureInput): string {
  const path = `tools.${property(input.server)}${identifierPattern.test(input.tool) ? `.${input.tool}` : `[${JSON.stringify(input.tool)}]`}`;
  const params = typeOfSchema(input.inputSchema);
  const required = isObject(input.inputSchema) ? input.inputSchema.required : undefined;
  const optional = Array.isArray(required) && required.length > 0 ? "" : "?";
  const result = input.outputSchema === undefined ? "string" : typeOfSchema(input.outputSchema);
  return `${comment(input.description, "")}${path}(args${optional}: ${params}): Promise<${result}>;`;
}
