/**
 * Minimal Leantime JSON-RPC client. Ported from ai-git-fish (leantime/src/leantime.ts).
 *
 * One endpoint: POST {BASE}/api/jsonrpc, authenticated via the `x-api-key` header.
 */
import { z } from "zod";
import { leantimeConfig } from "./constants.js";

// PHP may serialize database ids as decimal strings.
const positiveId = z.number().int().safe().min(1);
export const leantimeId = z.union([
  positiveId,
  z.string().trim().regex(/^[1-9]\d*$/).transform(Number).pipe(positiveId),
]);

export interface LeantimeTicket {
  id: number | string;
  headline: string;
  description?: string;
  projectId?: string | number;
  statusLabel?: string;
  status?: string | number;
  editorId?: string | number;
  editorFirstname?: string;
  projectName?: string;
  dateToFinish?: string | null;
  date?: string | null;
  [k: string]: unknown;
}

export interface LeantimeUser {
  id: number | string;
  firstname?: string;
  lastname?: string;
  username?: string;
  [k: string]: unknown;
}

/** The 3.8 dispatcher explicitly reports an absent method before invoking any service. */
export class MissingRpcMethod extends Error {}

/** One JSON-RPC call to Leantime. Throws on transport/HTTP/RPC error. */
export async function rpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const { baseUrl, apiKey } = leantimeConfig();

  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/jsonrpc`, {
    method: "POST",
    redirect: "error",
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }).catch(() => {
    throw new Error("Leantime request failed. Check the server URL and connection.");
  });

  // The error is shown to the MCP caller. Never echo the response body or RPC data.
  if (!res.ok) {
    throw new Error(`Leantime HTTP ${res.status}`);
  }
  const json = (await res.json().catch(() => null)) as {
    jsonrpc?: string;
    id?: number | string;
    result?: T;
    error?: { code?: number; data?: unknown };
  } | null;
  if (!json || typeof json !== "object") throw new Error("Invalid Leantime response.");
  if (json.error) {
    const code = json.error.code;
    if (code === -32601 && json.jsonrpc === "2.0" && json.id === 1 &&
        json.error.data === "Method doesn't exist: " + method.split(".").at(-1)) {
      throw new MissingRpcMethod("Leantime RPC method unavailable.");
    }
    const hints: Record<number, string> = {
      [-32001]: "Access denied.",
      [-32601]: "Method unavailable.",
      [-32602]: "Invalid parameters. Check the Leantime version.",
    };
    const hint = typeof code === "number" ? hints[code] ?? "Request failed." : "Request failed.";
    throw new Error(`Leantime RPC error${Number.isInteger(code) ? ` (${code})` : ""}: ${hint}`);
  }
  if (json.jsonrpc !== "2.0" || (json.id !== 1 && json.id !== "1") || !("result" in json)) {
    throw new Error("Unexpected Leantime RPC response.");
  }
  return json.result as T;
}

/** Check visibility and identity even on older services that don't check the parent ticket. */
export async function requireTicket(id: number): Promise<LeantimeTicket> {
  const ticket = await fetchTicket(id);
  if (!ticket) throw new Error("Ticket " + id + " not found or inaccessible.");
  return ticket;
}

/** Older JSON-RPC controllers wrap scalar results in a single-element array. */
export function scalar(result: unknown): unknown {
  return Array.isArray(result) && result.length === 1 ? result[0] : result;
}

/** Fetch every ticket visible to the API key. */
export async function fetchAllTickets(): Promise<LeantimeTicket[]> {
  return (await rpc<LeantimeTicket[]>("leantime.rpc.tickets.tickets.getAll")) ?? [];
}

export interface LeantimeStatusLabel {
  name: string;
  [k: string]: unknown;
}

/**
 * Fetch the instance's status-id → label map (e.g. { "3": { name: "New" } }).
 * Status ids are configurable per Leantime instance, so this is the only reliable
 * source of labels — never hardcode them.
 */
export async function fetchStatusLabels(projectId?: number): Promise<Record<string, LeantimeStatusLabel>> {
  return (await rpc<Record<string, LeantimeStatusLabel>>(
    "leantime.rpc.tickets.tickets.getStatusLabels", { projectId }
  )) ?? {};
}

/** Direct lookup includes archived tickets, which getAll omits by default. */
export async function fetchTicket(id: string | number): Promise<LeantimeTicket | null> {
  const parsed = leantimeId.safeParse(id);
  if (!parsed.success) return null;
  const ticket = await rpc<LeantimeTicket | false>("leantime.rpc.tickets.tickets.getTicket", { id: parsed.data });
  if (!ticket || scalar(ticket) === false) return null;
  if (String(ticket.id) !== String(parsed.data)) throw new Error("Unexpected Leantime ticket id.");
  return ticket;
}

/**
 * Fetch users. Tries a few known method names so it survives minor Leantime
 * version differences. (Kept for parity with ai-git-fish's installer.)
 */
export async function fetchUsers(): Promise<LeantimeUser[]> {
  const methods = [
    "leantime.rpc.users.users.getAll",
    "leantime.rpc.users.getAll",
    "leantime.rpc.users.users.getAllUsers",
  ];
  let lastErr: unknown;
  for (const m of methods) {
    try {
      const out = await rpc<LeantimeUser[]>(m);
      if (Array.isArray(out)) return out;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("no users method succeeded");
}
