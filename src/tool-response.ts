import { CHARACTER_LIMIT } from "./constants.js";

type ToolResponse = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** Wrap structured data as a JSON tool response, truncating oversized text. */
export function ok(data: Record<string, unknown>): ToolResponse {
  let text = JSON.stringify(data, null, 2);
  if (text.length > CHARACTER_LIMIT) {
    text = `${text.slice(0, CHARACTER_LIMIT)}\n…[response truncated at ${CHARACTER_LIMIT} chars]`;
  }
  return { content: [{ type: "text", text }], structuredContent: data };
}

/** Turn any thrown error into an actionable, non-throwing tool error. */
export function fail(error: unknown): ToolResponse {
  const msg = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
}
