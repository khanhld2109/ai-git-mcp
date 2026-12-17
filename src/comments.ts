import { z } from "zod";
import { CHARACTER_LIMIT } from "./constants.js";
import { leantimeId, requireTicket, rpc, scalar } from "./leantime.js";
import { decodeEntities, textToHtml } from "./tickets.js";

const commentRow = z.object({
  id: leantimeId,
  module: z.literal("ticket").optional(),
  moduleId: leantimeId,
  commentParent: z.union([z.literal(0), z.literal("0"), z.null(), leantimeId])
    .transform(id => Number(id) || null),
  userId: z.union([z.string(), z.number()]).nullish(),
  firstname: z.string().nullish(),
  lastname: z.string().nullish(),
  date: z.string().nullish(),
  text: z.string(),
});

async function fetchComments(ticketId: number, parentId?: number) {
  const result = await rpc("leantime.rpc.comments.comments.getComments", {
    module: "ticket",
    entityId: ticketId,
    commentOrder: 1, // oldest first
    parent: parentId ?? -1, // all levels in one request
  });
  const rows = z.array(commentRow).safeParse(result);
  if (!rows.success) {
    // Name the failing field without returning any upstream values or comment text.
    const [index, field] = rows.error.issues[0].path;
    const row = Array.isArray(result) && typeof index === "number" ? result[index] : result;
    const value = typeof field === "string" ? row?.[field] : row;
    const kind = value === null ? "null" : value === "" ? "empty string" : typeof value;
    throw new Error("Invalid Leantime comment response: " + (field ?? "list") + " (" + kind + ").");
  }
  if (rows.data.some(row => row.moduleId !== ticketId)) {
    throw new Error("Leantime returned comments from a different ticket.");
  }
  // Some installations return the ticket's discussion even when a parent is supplied.
  // Scope by parent before counting or paging, after verifying every row's ticket.
  return parentId === undefined ? rows.data : rows.data.filter(row => row.commentParent === parentId);
}

function commentText(html: string) {
  return decodeEntities(html
    .replace(/<br\b[^>]*>|<\/(?:p|div|li|pre|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, ""))
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function listComments(ticketId: number, parentId?: number, offset = 0, limit = 50) {
  await requireTicket(ticketId);
  const rows = await fetchComments(ticketId, parentId);
  const comments = rows.slice(offset, offset + limit).map(row => ({
    id: row.id,
    parentId: row.commentParent,
    userId: row.userId ?? null,
    author: [row.firstname, row.lastname].filter(Boolean).join(" ").trim() || null,
    date: row.date ?? null,
    text: commentText(row.text),
  }));
  function page(items: typeof comments) {
    const next = offset + items.length;
    return {
      ticketId, count: items.length, total: rows.length,
      nextOffset: next < rows.length ? next : null, comments: items,
    };
  }

  // Keep whole comments in the MCP text response so nextOffset never skips a clipped row.
  // A single oversized comment remains available in full via structuredContent.
  let result = page(comments);
  while (result.count > 1 && JSON.stringify(result, null, 2).length > CHARACTER_LIMIT) {
    result = page(result.comments.slice(0, Math.ceil(result.count / 2)));
  }
  return result;
}

export async function addComment(ticketId: number, body: string, parentId?: number) {
  await requireTicket(ticketId);
  if (parentId !== undefined) {
    const rows = await fetchComments(ticketId);
    const target = rows.find(row => row.id === parentId);
    // Leantime threads are one level deep. Answering a reply goes to its root comment.
    const rootId = target?.commentParent ?? parentId;
    if (!target || !rows.some(row => row.id === rootId && row.commentParent === null)) {
      throw new Error("Comment or thread not found on ticket " + ticketId + ".");
    }
    parentId = rootId;
  }

  // A timeout or notification error can happen *after* insertion. Never retry a write.
  const checkFirst = "Check the ticket discussion before retrying.";
  const result = await rpc("leantime.rpc.comments.comments.addComment", {
    values: { text: textToHtml(body), father: parentId ?? 0 },
    module: "ticket",
    entityId: ticketId,
  }).catch((error: Error) => {
    throw new Error(error.message + " " + checkFirst);
  });
  const value = scalar(result);
  const id = leantimeId.safeParse(value);
  if (value !== true && !id.success) {
    throw new Error("Leantime did not confirm the comment. " + checkFirst);
  }
  return { posted: true, ticketId, parentId: parentId ?? null, commentId: id.success ? id.data : null };
}

export async function editComment(ticketId: number, commentId: number, body: string) {
  await requireTicket(ticketId);
  const target = (await fetchComments(ticketId)).find(row => row.id === commentId);
  if (!target) throw new Error("Comment not found on this ticket.");
  const text = textToHtml(body);
  if (target.text === text) return { updated: false, ticketId, commentId };
  const result = await rpc("leantime.rpc.comments.comments.editComment", {
    id: commentId, values: { text },
  });
  if (scalar(result) !== true) throw new Error("Leantime did not confirm the comment edit.");
  return { updated: true, ticketId, commentId };
}
