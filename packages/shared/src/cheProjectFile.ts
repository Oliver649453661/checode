import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { CheProjectFile, Che_PROJECT_FILE_SCHEMA_URL } from "@cheche/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const CheProjectFileFromJson = fromLenientJson(CheProjectFile);

const decodeCheProjectFile = Schema.decodeExit(CheProjectFileFromJson);

export function parseCheProjectFile(contents: string): CheProjectFile | null {
  const decoded = decodeCheProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildCheProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(CheProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: Che_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
