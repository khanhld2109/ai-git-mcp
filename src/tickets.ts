/**
 * Ticket formatting + list/get logic.
 *
 * HTML stripping, entity decoding, status labels and the PR-ready markdown block
 * are ported from ai-git-fish (leantime/src/pick-ticket.ts) to preserve behaviour.
 */
import { configuredPickLimit, leantimeConfig } from "./constants.js";
import {
  fetchAllTickets,
  fetchStatusLabels,
  fetchTicket,
  fetchUsers,
  type LeantimeTicket,
} from "./leantime.js";

/**
 * Fallback status map = Leantime's built-in defaults, used only when the dynamic
 * fetch fails. The authoritative labels come from fetchStatusLabels() at runtime.
 */
const STATUS_LABEL_FALLBACK: Record<string, string> = {
  "0": "Done",
  "1": "Blocked",
  "2": "Waiting for Approval",
  "3": "New",
  "4": "In Progress",
  "-1": "Archived",
};

/** Process-lifetime cache of the instance's status labels (only cached on success). */
let statusLabelCache: Record<string, string> | null = null;

async function loadStatusLabels(projectId?: number): Promise<Record<string, string>> {
  if (!projectId && statusLabelCache) return statusLabelCache;
  try {
    const raw = await fetchStatusLabels(projectId);
    const map: Record<string, string> = {};
    for (const [id, def] of Object.entries(raw)) {
      if (def?.name) map[id] = def.name;
    }
    if (Object.keys(map).length) {
      if (!projectId) statusLabelCache = map;
      return map;
    }
  } catch {
    // fall through to the static defaults
  }
  return STATUS_LABEL_FALLBACK;
}

export function statusLabel(t: Pick<LeantimeTicket, "status" | "statusLabel">, labels?: Record<string, string>): string {
  // getAll decorates each row with its own project's labels.
  if (t.statusLabel) return t.statusLabel;
  const raw = String(t.status ?? "");
  const map = labels ?? STATUS_LABEL_FALLBACK;
  return map[raw] ?? STATUS_LABEL_FALLBACK[raw] ?? (raw ? `status ${raw}` : "unknown");
}

// Common named HTML entities seen in Leantime descriptions (incl. Vietnamese).
// &amp; is decoded last so "&amp;lt;" stays literal.
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ", mdash: "—", ndash: "–", hellip: "…",
  lt: "<", gt: ">", quot: '"', apos: "'",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
  agrave: "à", aacute: "á", egrave: "è", eacute: "é",
  igrave: "ì", iacute: "í", ograve: "ò", oacute: "ó",
  ocirc: "ô", ugrave: "ù", uacute: "ú",
};

export function decodeEntities(s: string): string {
  return s
    .replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (entity, hex, decimal) => {
      const point = hex ? parseInt(hex, 16) : Number(decimal);
      return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
    })
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m)
    .replace(/&amp;/gi, "&");
}

export function stripHtml(s: string): string {
  return decodeEntities(s.replace(/<br\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, ""))
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/** Escape plain text before sending it to Leantime's HTML fields. */
export function textToHtml(body: string): string {
  if (!body) return "";
  return "<p>" + body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\r\n?|\n/g, "<br>") + "</p>";
}

function isZeroDate(s?: string | null): boolean {
  return !s || s.startsWith("0000-00-00");
}

function fmtDate(s?: string | null): string {
  return isZeroDate(s) ? "—" : String(s).split(" ")[0];
}

export function ticketUrl(id: string | number): string {
  const { baseUrl } = leantimeConfig();
  return `${baseUrl.replace(/\/$/, "")}/#/tickets/showTicket/${id}`;
}

function headlineOf(t: LeantimeTicket): string {
  return String(t.headline ?? "").replace(/\s+/g, " ").trim();
}

/** Max length of the description snippet shown in list results (preview-like). */
const SNIPPET_MAX = 200;

export function ticketFields(t: LeantimeTicket) {
  return {
    projectId: t.projectId ?? null,
    type: t.type ?? null,
    statusId: t.status ?? null,
    assigneeId: t.editorId ?? null,
    priority: t.priority ?? null,
    sprintId: t.sprint ?? null,
    milestoneId: t.milestoneid ?? null,
    parentTicketId: t.dependingTicketId ?? null,
    planHours: t.planHours ?? null,
    remainingHours: t.hourRemaining ?? null,
    storyPoints: t.storypoints ?? null,
    tags: String(t.tags ?? "").split(",").map(s => s.trim()).filter(Boolean),
  };
}

export interface TicketSummary {
  id: string | number;
  headline: string;
  statusLabel: string;
  projectName: string;
  assignee: string;
  dueDate: string;
  url: string;
  description: string;
}

export interface TicketDetail extends TicketSummary, ReturnType<typeof ticketFields> {
  markdown: string;
  acceptanceCriteria: string;
}

function summarize(t: LeantimeTicket, labels?: Record<string, string>): TicketSummary {
  const desc = stripHtml(String(t.description ?? ""));
  return {
    id: t.id,
    headline: headlineOf(t),
    statusLabel: statusLabel(t, labels),
    projectName: String(t.projectName ?? "—"),
    assignee: String(t.editorFirstname ?? "—"),
    dueDate: fmtDate(t.dateToFinish),
    url: ticketUrl(t.id),
    description: desc.length > SNIPPET_MAX ? `${desc.slice(0, SNIPPET_MAX)}…` : desc,
  };
}

/**
 * Build a GitHub-PR-ready markdown block: a linked heading plus the description
 * inside a collapsible <details>, so reviewers see the ticket inline AND get a
 * click-through link to Leantime. Mirrors ai-git-fish's `markdown` output.
 */
export function ticketMarkdown(t: LeantimeTicket, labels?: Record<string, string>): string {
  const head = headlineOf(t);
  const url = ticketUrl(t.id);
  let desc = stripHtml(String(t.description ?? "")) || "_No description._";
  const MAX = 4000;
  if (desc.length > MAX) desc = `${desc.slice(0, MAX)}…`;
  const quoted = desc
    .split("\n")
    .map((l) => (l.trim() ? `> ${l}` : ">"))
    .join("\n");
  const meta = `> **Status:** ${statusLabel(t, labels)}  •  **Assignee:** ${t.editorFirstname ?? "—"}  •  **Due:** ${fmtDate(t.dateToFinish)}`;
  return [
    `### 🎫 Leantime ticket`,
    ``,
    `**[#${t.id} — ${head}](${url})**`,
    ``,
    `<details open>`,
    `<summary>📋 Ticket details</summary>`,
    ``,
    meta,
    `>`,
    quoted,
    ``,
    `</details>`,
    ``,
  ].join("\n");
}

/**
 * Tickets assigned to a user, newest id first, capped at `limit`.
 * Filters by `assigneeId` when given, else by LEANTIME_USER_ID, else not at all.
 */
export async function listMyTickets(
  limit?: number,
  assigneeId?: string | number
): Promise<TicketSummary[]> {
  const cap = limit ?? configuredPickLimit();
  const explicit = assigneeId != null && String(assigneeId).trim() !== "";
  const filterBy = explicit ? String(assigneeId) : process.env.LEANTIME_USER_ID;
  const [labels, all] = await Promise.all([loadStatusLabels(), fetchAllTickets()]);
  let tickets = all;
  if (filterBy) tickets = tickets.filter((t) => String(t.editorId) === String(filterBy));
  tickets.sort((a, b) => Number(b.id) - Number(a.id));
  return tickets.slice(0, cap).map((t) => summarize(t, labels));
}

export interface UserSummary {
  id: string | number;
  name: string;
  username: string;
  isConfigured: boolean;
}

/**
 * List Leantime users so the agent can help pick a LEANTIME_USER_ID — the MCP
 * equivalent of ai-git-fish's installer fzf user-picker. Marks the currently
 * configured user (if LEANTIME_USER_ID is set) with `isConfigured`.
 */
export async function listUsers(): Promise<UserSummary[]> {
  const me = process.env.LEANTIME_USER_ID;
  const users = await fetchUsers();
  return users
    .map((u) => ({
      id: u.id,
      name: [u.firstname, u.lastname].filter(Boolean).join(" ").trim() || `user ${u.id}`,
      username: String(u.username ?? ""),
      isConfigured: me != null && String(u.id) === String(me),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Full detail (description + PR markdown) for one ticket, or null if missing. */
export async function getTicketDetail(id: string | number): Promise<TicketDetail | null> {
  const t = await fetchTicket(id);
  if (!t) return null;
  const labels = await loadStatusLabels(Number(t.projectId) || undefined);
  return {
    ...summarize(t, labels),
    ...ticketFields(t),
    acceptanceCriteria: stripHtml(String(t.acceptanceCriteria ?? "")),
    description: stripHtml(String(t.description ?? "")),
    markdown: ticketMarkdown(t, labels),
  };
}
