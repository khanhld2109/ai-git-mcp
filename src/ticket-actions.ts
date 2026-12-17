import { z } from "zod";
import { leantimeId, MissingRpcMethod, requireTicket, rpc, scalar, type LeantimeTicket } from "./leantime.js";
import { textToHtml } from "./tickets.js";
import {
  listMembers, listPriorities, listSprints, preview, projectOf, resolveStatus, statusInput, ticketService,
} from "./ticket-queries.js";

const headline = z.string().trim().min(1).regex(/^[^<>\r\n]+$/, "Use a single plain-text headline");
const hours = z.number().finite().nonnegative();
const fields = {
  headline: headline.optional(),
  description: z.string().optional().describe("Replacement plain text, empty string to clear"),
  acceptance_criteria: z.string().optional().describe("Replacement plain text"),
  type: z.enum(["task", "story", "bug"]).optional(),
  status: statusInput.optional(),
  assignee_id: leantimeId.nullable().optional().describe("Project member id or null to unassign"),
  priority: leantimeId.optional().describe("Priority id from leantime_list_priorities"),
  due_date: z.string().date().nullable().optional().describe("YYYY-MM-DD or null to clear"),
  sprint_id: leantimeId.nullable().optional().describe("Project sprint id or null for backlog"),
  milestone_id: leantimeId.nullable().optional().describe("Project milestone id or null to detach"),
  plan_hours: hours.optional(),
  remaining_hours: hours.optional(),
  story_points: z.number().finite().nonnegative().optional(),
  tags: z.array(z.string().trim().min(1).regex(/^[^,<>\r\n]+$/)).optional()
    .describe("Replace all tags. Pass [] to clear."),
};

export const createSchema = z.object({
  ...fields, project_id: leantimeId, headline,
  parent_ticket_id: leantimeId.optional().describe("Create a subtask of this ticket in the same project"),
}).strict();

export const updateSchema = z.object({
  ticket_id: leantimeId,
  ...fields,
}).strict();

type Changes = Omit<z.infer<typeof updateSchema>, "ticket_id">;
type Values = Record<string, string | number>;

async function buildValues(projectId: number, input: Changes, create = false) {
  const values: Values = {};
  if (input.headline !== undefined) values.headline = input.headline;
  if (input.description !== undefined) values.description = textToHtml(input.description);
  if (input.acceptance_criteria !== undefined) values.acceptanceCriteria = textToHtml(input.acceptance_criteria);
  if (input.type !== undefined) values.type = input.type;
  if (input.due_date !== undefined) values.dateToFinish = input.due_date ?? "";
  if (input.plan_hours !== undefined) values.planHours = input.plan_hours;
  if (input.remaining_hours !== undefined) values.hourRemaining = input.remaining_hours;
  if (input.story_points !== undefined) values.storypoints = input.story_points;
  if (input.tags !== undefined) values.tags = [...new Set(input.tags)].join(",");

  if (create || input.status !== undefined) values.status = await resolveStatus(projectId, input.status);
  if (input.priority !== undefined) {
    const { priorities } = await listPriorities();
    if (!priorities.some(p => p.id === input.priority)) throw new Error("Unknown priority id.");
    values.priority = input.priority;
  }
  if (input.assignee_id !== undefined) {
    if (input.assignee_id !== null) {
      const { members } = await listMembers(projectId);
      if (!members.some(m => Number(m.id) === input.assignee_id)) throw new Error("Assignee is not a project member.");
    }
    values.editorId = input.assignee_id ?? "";
  }
  if (input.sprint_id !== undefined) {
    if (input.sprint_id !== null) {
      const { sprints } = await listSprints(projectId);
      if (!sprints.some(s => Number(s.id) === input.sprint_id)) throw new Error("Sprint not found in this project.");
    }
    values.sprint = input.sprint_id ?? 0;
  }
  if (input.milestone_id !== undefined) {
    if (input.milestone_id !== null) {
      const target = await requireTicket(input.milestone_id);
      if (projectOf(target) !== projectId || target.type !== "milestone") {
        throw new Error("Milestone not found in this project.");
      }
    }
    values.milestoneid = input.milestone_id ?? 0;
  }
  return values;
}

// Compare DB strings and calendar dates without conflating missing values with status 0.
function matches(ticket: LeantimeTicket, key: string, expected: string | number) {
  const actual = ticket[key];
  if (actual === undefined) return false;
  if (key === "dateToFinish") {
    const date = String(actual ?? "").slice(0, 10);
    return (date === "0000-00-00" ? "" : date) === expected;
  }
  if (["editorId", "sprint", "milestoneid"].includes(key) && !expected) {
    return actual == null || actual === "" || Number(actual) === 0 || (key === "sprint" && Number(actual) === -1);
  }
  if (typeof expected === "number") {
    return actual != null && actual !== "" && typeof actual !== "boolean" && Number(actual) === expected;
  }
  return (actual ?? "") === expected;
}

async function verify(id: number, projectId: number, values: Values) {
  const ticket = await requireTicket(id).catch(() => {
    throw new Error("Write acknowledged but ticket " + id + " could not be reloaded. Check before retrying.");
  });
  const mismatch = Object.keys(values).filter(k => !matches(ticket, k, values[k]));
  if (Number(ticket.projectId) !== projectId || mismatch.length) {
    throw new Error("Write acknowledged but could not verify ticket " + id + " (" +
      (mismatch.join(", ") || "projectId") + "). Check before retrying.");
  }
  return preview(ticket);
}

export async function createTicket(input: z.infer<typeof createSchema>) {
  const { project_id: projectId, parent_ticket_id: parent } = input;
  if (parent !== undefined && input.type !== undefined) throw new Error("Omit type when creating a subtask.");
  const values = await buildValues(projectId, input, true);
  values.projectId = projectId;
  if (parent !== undefined) {
    const ticket = await requireTicket(parent);
    if (projectOf(ticket) !== projectId || ticket.type === "milestone") {
      throw new Error("Invalid parent ticket for this project.");
    }
    values.type = "subtask";
    values.dependingTicketId = parent;
  }
  const result = await rpc(ticketService + "addTicket", { values });
  const id = leantimeId.safeParse(scalar(result));
  if (!id.success) throw new Error("No valid ticket id returned. Check the project before retrying.");
  return { created: true, ticket: await verify(id.data, projectId, values) };
}

async function patch(id: number, values: Values) {
  try {
    return await rpc(ticketService + "patchTicket", { id, values, strict: true });
  } catch (error) {
    // 3.8 exposes patch(id, params). Only switch on an explicit pre-dispatch method miss.
    // Never use updateTicket: omitted fields there may be reset to empty strings.
    if (!(error instanceof MissingRpcMethod)) throw error;
    return rpc(ticketService + "patch", { id, params: values });
  }
}

export async function updateTicket(input: z.infer<typeof updateSchema>) {
  const { ticket_id: id, ...changes } = input;
  if (!Object.keys(changes).length) throw new Error("Provide at least one ticket field to update.");
  const current = await requireTicket(id);
  const projectId = projectOf(current);
  if (current.type === "milestone") throw new Error("This tool edits tickets, not milestones.");
  if (current.type === "subtask" && changes.type) throw new Error("Cannot change subtask type while linked.");
  const values = await buildValues(projectId, changes);
  for (const key of Object.keys(values)) {
    if (matches(current, key, values[key])) delete values[key];
  }
  const changedFields = Object.keys(values);
  if (!changedFields.length) return { updated: false, changedFields, ticket: preview(current) };
  if (scalar(await patch(id, values)) !== true) {
    throw new Error("Leantime did not confirm the update. Check the ticket before retrying.");
  }
  return { updated: true, changedFields, ticket: await verify(id, projectId, values) };
}
