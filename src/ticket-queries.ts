import { z } from "zod";
import { fetchStatusLabels, leantimeId, requireTicket, rpc, type LeantimeTicket } from "./leantime.js";
import { stripHtml, ticketFields, ticketUrl } from "./tickets.js";

export const ticketService = "leantime.rpc.tickets.tickets.";
export const statusInput = z.union([z.number().int().safe(), z.string().trim().min(1)])
  .describe("Project status id (including 0 or -1) or exact label from leantime_list_statuses");

export function projectOf(ticket: LeantimeTicket): number {
  const project = leantimeId.safeParse(ticket.projectId);
  if (!project.success) throw new Error("Cannot determine the ticket's project.");
  return project.data;
}

function rows<T>(result: T[] | false): T[] {
  if (!Array.isArray(result)) throw new Error("Expected a Leantime list response.");
  return result;
}

type ProjectRow = { id: string | number; name: string; projectId?: string | number };

export async function listProjects() {
  const projects = rows(await rpc<ProjectRow[]>("leantime.rpc.projects.projects.getAll"))
    .map(p => ({ id: p.id, name: p.name }));
  return { count: projects.length, projects };
}

export async function listMembers(projectId: number) {
  type Member = { id?: string | number; userId?: string | number; firstname?: string; lastname?: string };
  const users = rows(await rpc<Member[]>("leantime.rpc.projects.projects.getUsersAssignedToProject", { projectId }));
  const members = users.map(u => ({
    id: u.userId ?? u.id,
    name: [u.firstname, u.lastname].filter(Boolean).join(" "),
  }));
  return { projectId, count: members.length, members };
}

export async function listSprints(projectId: number) {
  type Sprint = ProjectRow & { startDate?: string; endDate?: string };
  const data = rows(await rpc<Sprint[]>("leantime.rpc.sprints.sprints.getAllSprints", { projectId }));
  const sprints = data.filter(s => s.projectId == null || Number(s.projectId) === projectId)
    .map(s => ({ id: s.id, name: s.name, startDate: s.startDate, endDate: s.endDate }));
  return { projectId, count: sprints.length, sprints };
}

export async function listStatuses(projectId?: number, ticketId?: number) {
  if ((projectId === undefined) === (ticketId === undefined)) {
    throw new Error("Supply exactly one of project_id or ticket_id.");
  }
  const ticket = ticketId === undefined ? undefined : await requireTicket(ticketId);
  const project = ticket ? projectOf(ticket) : projectId!;
  const labels = await fetchStatusLabels(project);
  const statuses = Object.entries(labels).map(([id, def]) => {
    if (!/^-?\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || typeof def?.name !== "string") {
      throw new Error("Invalid project status labels.");
    }
    return { id: Number(id), name: def.name, type: def.statusType ?? null };
  });
  if (!statuses.length) throw new Error("Project has no readable status labels.");
  return { projectId: project, currentStatusId: ticket?.status, statuses };
}

export async function listPriorities() {
  const labels = await rpc<Record<string, string>>(ticketService + "getPriorityLabels");
  const priorities = Object.entries(labels).map(([id, name]) => ({ id: Number(id), name }));
  return { priorities };
}

function normalized(label: string) {
  return label.toLowerCase().replace(/^status\./, "").replace(/[\s_-]+/g, "");
}

export async function resolveStatus(projectId: number, input?: string | number) {
  const { statuses } = await listStatuses(projectId);
  const matches = statuses.filter(s => {
    if (input === undefined) return s.type === "NEW";
    if (/^-?\d+$/.test(String(input))) return String(s.id) === String(input);
    return normalized(s.name) === normalized(String(input));
  });
  if (matches.length !== 1) {
    throw new Error("No unique matching status for this project. Choose an id from leantime_list_statuses.");
  }
  return matches[0].id;
}

export function preview(ticket: LeantimeTicket) {
  return {
    id: ticket.id, headline: stripHtml(ticket.headline), url: ticketUrl(ticket.id),
    ...ticketFields(ticket), statusLabel: ticket.statusLabel, dueDate: ticket.dateToFinish ?? null,
  };
}

export async function listSubtasks(ticketId: number) {
  const project = projectOf(await requireTicket(ticketId));
  const data = rows(await rpc<LeantimeTicket[]>(ticketService + "getAllSubtasks", { ticketId }));
  if (data.some(t => projectOf(t) !== project || Number(t.dependingTicketId) !== ticketId)) {
    throw new Error("Unexpected subtask project or parent.");
  }
  return { ticketId, count: data.length, subtasks: data.map(preview) };
}

export const searchSchema = z.object({
  project_id: leantimeId,
  query: z.string().trim().min(1).optional(),
  status: statusInput.optional(),
  type: z.enum(["task", "story", "bug", "subtask", "milestone"]).optional(),
  assignee_id: leantimeId.optional(),
  sprint_id: leantimeId.optional(),
  milestone_id: leantimeId.optional(),
  priority: leantimeId.optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().safe().nonnegative().optional(),
}).strict();

export async function searchTickets(input: z.infer<typeof searchSchema>) {
  const { project_id: project, limit = 25, offset = 0 } = input;
  const status = input.status === undefined ? "all" : String(await resolveStatus(project, input.status));
  const searchCriteria = {
    currentProject: project, term: input.query, status, type: input.type,
    users: input.assignee_id?.toString(), sprint: input.sprint_id?.toString(),
    milestone: input.milestone_id?.toString(), priority: input.priority?.toString(),
  };
  const data = rows(await rpc<LeantimeTicket[]>(ticketService + "getAll", { searchCriteria }));
  // Leantime's users filter includes collaborators. Keep only direct assignees here.
  const matches = data.filter(t => projectOf(t) === project &&
    (input.assignee_id === undefined || Number(t.editorId) === input.assignee_id) &&
    (status === "all" || String(t.status) === status));
  const tickets = matches.slice(offset, offset + limit).map(preview);
  const next = offset + tickets.length;
  return { count: tickets.length, total: matches.length, nextOffset: next < matches.length ? next : null, tickets };
}
