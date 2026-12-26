import { readFileSync } from "node:fs";
import path from "node:path";

export type ParsedPrismaField = {
  name: string;
  type: string;
  baseType: string;
  isList: boolean;
  isOptional: boolean;
  attributes: string;
  isId: boolean;
  isUnique: boolean;
  isRelation: boolean;
  rawLine: string;
};

export type ParsedPrismaModel = {
  name: string;
  body: string;
  fields: ParsedPrismaField[];
  primaryKeyFields: string[];
  indexes: string[][];
  uniques: string[][];
  startLine: number;
};

export type ParsedPrismaEnum = {
  name: string;
  values: string[];
  body: string;
  startLine: number;
};

export type ParsedPrismaSchema = {
  models: ParsedPrismaModel[];
  enums: ParsedPrismaEnum[];
  modelByName: Map<string, ParsedPrismaModel>;
  enumByName: Map<string, ParsedPrismaEnum>;
};

const DEFAULT_SCHEMA_PATH = path.resolve(process.cwd(), "prisma/schema.prisma");

/** Read `prisma/schema.prisma` with normalized LF newlines. */
export function readPrismaSchema(schemaPath = DEFAULT_SCHEMA_PATH): string {
  return readFileSync(schemaPath, "utf8").replaceAll("\r\n", "\n");
}

function stripLineComment(line: string): string {
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && line[i - 1] !== "\\") {
      inString = !inString;
    } else if (!inString && ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i);
    }
  }
  return line;
}

function lineNumberAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function parseFieldList(rawList: string): string[] {
  return rawList
    .split(",")
    .map((entry) => entry.trim().replace(/\([^)]*\)$/, "").trim())
    .filter(Boolean);
}

/** Parse scalar and relation fields declared inside a Prisma `model { ... }` body. */
export function parseModelFields(body: string): ParsedPrismaField[] {
  const fields: ParsedPrismaField[] = [];
  for (const rawLine of body.split("\n")) {
    const code = stripLineComment(rawLine).trim();
    if (!code || code.startsWith("@@")) continue;
    const match = /^([A-Za-z_]\w*)\s+([A-Za-z_]\w*(?:\[\]|\?)?)(?:\s+(.*))?$/.exec(
      code,
    );
    if (!match) continue;
    const name = match[1]!;
    const type = match[2]!;
    const attributes = (match[3] ?? "").trim();
    const isList = type.endsWith("[]");
    const isOptional = type.endsWith("?");
    const baseType = type.replace(/(?:\[\]|\?)$/, "");
    fields.push({
      name,
      type,
      baseType,
      isList,
      isOptional,
      attributes,
      isId: /(?:^|\s)@id\b/.test(attributes),
      isUnique: /(?:^|\s)@unique\b/.test(attributes),
      isRelation: /(?:^|\s)@relation\b/.test(attributes),
      rawLine,
    });
  }
  return fields;
}

function extractBlockAttributes(body: string, attrName: "index" | "unique"): string[][] {
  const results: string[][] = [];
  const pattern = new RegExp(`@@${attrName}\\s*\\(\\s*\\[([^\\]]+)\\]`, "gs");
  for (const match of body.matchAll(pattern)) {
    const cols = parseFieldList(match[1]!);
    if (cols.length > 0) results.push(cols);
  }
  return results;
}

function extractPrimaryKeyFields(
  body: string,
  fields: readonly ParsedPrismaField[],
): string[] {
  const compound = /@@id\s*\(\s*\[([^\]]+)\]/s.exec(body);
  if (compound) return parseFieldList(compound[1]!);
  return fields.filter((field) => field.isId).map((field) => field.name);
}

/** Parse all `model` blocks from Prisma schema source text. */
export function parsePrismaModels(source: string): ParsedPrismaModel[] {
  const normalized = source.replaceAll("\r\n", "\n");
  const models: ParsedPrismaModel[] = [];
  for (const match of normalized.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const name = match[1]!;
    const body = match[2]!;
    const fields = parseModelFields(body);
    models.push({
      name,
      body,
      fields,
      primaryKeyFields: extractPrimaryKeyFields(body, fields),
      indexes: extractBlockAttributes(body, "index"),
      uniques: extractBlockAttributes(body, "unique"),
      startLine: lineNumberAt(normalized, match.index ?? 0),
    });
  }
  return models;
}

/** Parse all `enum` blocks from Prisma schema source text, preserving declaration order. */
export function parsePrismaEnums(source: string): ParsedPrismaEnum[] {
  const normalized = source.replaceAll("\r\n", "\n");
  const enums: ParsedPrismaEnum[] = [];
  for (const match of normalized.matchAll(/^enum\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const name = match[1]!;
    const body = match[2]!;
    const values = body
      .split("\n")
      .map((line) => stripLineComment(line).trim())
      .filter((line) => Boolean(line) && !line.startsWith("@@"))
      .map((line) => /^([A-Za-z_]\w*)\b/.exec(line)?.[1])
      .filter((value): value is string => Boolean(value));
    enums.push({
      name,
      values,
      body,
      startLine: lineNumberAt(normalized, match.index ?? 0),
    });
  }
  return enums;
}

/** Parse models and enums into an indexed structure for schema contract tests. */
export function parsePrismaSchema(source: string): ParsedPrismaSchema {
  const models = parsePrismaModels(source);
  const enums = parsePrismaEnums(source);
  return {
    models,
    enums,
    modelByName: new Map(models.map((model) => [model.name, model])),
    enumByName: new Map(enums.map((entry) => [entry.name, entry])),
  };
}

/** Read and parse `prisma/schema.prisma` from disk. */
export function loadParsedPrismaSchema(
  schemaPath = DEFAULT_SCHEMA_PATH,
): ParsedPrismaSchema {
  return parsePrismaSchema(readPrismaSchema(schemaPath));
}

/** Return a map of `modelName -> primaryKeyFieldNames` for every model in `source`. */
export function parseModelPrimaryKeys(
  source: string,
): Record<string, string[]> {
  return Object.fromEntries(
    parsePrismaModels(source).map((model) => [
      model.name,
      model.primaryKeyFields,
    ]),
  );
}

/** Look up a single parsed model by name from Prisma schema source text. */
export function getModelBlock(
  source: string,
  modelName: string,
): ParsedPrismaModel | undefined {
  return parsePrismaModels(source).find((model) => model.name === modelName);
}
