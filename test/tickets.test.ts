import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTools } from "../src/tools.js";

vi.mock("../src/constants.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/constants.js")>(),
  leantimeConfig: () => ({ baseUrl: "https://leantime.test", apiKey: "mock" }),
}));

const server = new McpServer({ name: "tickets", version: "1" });
const client = new Client({ name: "test-client", version: "1" });
const request = vi.fn<typeof fetch>();
const ticket = {
  id: "42", projectId: "5", headline: "Original", type: "task", description: "<p>Keep</p>",
  status: "7", editorId: "3", tags: "web,qa", planHours: "4.00", dateToFinish: "2026-12-20 00:00:00",
};
const statuses = {
  "-1": { name: "Archived", statusType: "DONE" },
  0: { name: "Done", statusType: "DONE" },
  7: { name: "Open", statusType: "NEW" },
  12: { name: "status.in_progress", statusType: "INPROGRESS" },
};
const member = { id: "8", firstname: "An", lastname: "Bình", extra: "private" };
const sprint = { id: "21", projectId: "5", name: "A" };
const milestone = { id: "50", projectId: "5", type: "milestone", headline: "Milestone" };
const subtask = { id: "51", projectId: "5", type: "subtask", dependingTicketId: "42", headline: "Child" };

beforeAll(async () => {
  vi.stubGlobal("fetch", request);
  registerTools(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
});
beforeEach(() => { request.mockReset(); });
afterAll(async () => {
  await client.close();
  await server.close();
  vi.unstubAllGlobals();
});

function results(...values: unknown[]) {
  for (const result of values) request.mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, result }));
}
function rpcError(code: number, data: string) {
  request.mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, error: { code, data } }));
}
function calls() {
  return request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
}
function call(action: string, args: Record<string, unknown> = {}) {
  return client.callTool({ name: "leantime_" + action, arguments: args });
}
function update(args: Record<string, unknown>) {
  return call("update_ticket", { ticket_id: "42", ...args });
}

describe("Leantime discovery", () => {
  it("keeps destructive actions out of the tool menu and flags edits as writes", async () => {
    const { tools } = await client.listTools();
    expect(tools.some(t => t.name.startsWith("leantime_delete"))).toBe(false);
    for (const name of ["update_ticket", "archive_ticket", "set_ticket_status", "assign_ticket", "edit_comment"]) {
      const tool = tools.find(t => t.name === "leantime_" + name);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    }
  });

  it("returns selected project, member, priority, sprint and status fields only", async () => {
    results([{ id: 5, name: "Web", details: "private" }], [member], { "2": "High" }, [sprint], ticket, statuses);
    expect((await call("list_projects")).structuredContent).toEqual({ count: 1, projects: [{ id: 5, name: "Web" }] });
    expect((await call("list_project_members", { project_id: 5 })).structuredContent)
      .toEqual({ count: 1, projectId: 5, members: [{ id: "8", name: "An Bình" }] });
    expect((await call("list_priorities")).structuredContent).toEqual({ priorities: [{ id: 2, name: "High" }] });
    expect((await call("list_sprints", { project_id: 5 })).structuredContent).toMatchObject({ sprints: [{ id: "21" }] });
    expect((await call("list_statuses", { ticket_id: 42 })).structuredContent)
      .toMatchObject({ projectId: 5, currentStatusId: "7", statuses: expect.arrayContaining([{ id: 0, name: "Done", type: "DONE" }]) });
    expect(calls().at(-1).params).toEqual({ projectId: 5 });
  });

  it("filters out collaborators and foreign tickets before paging search results", async () => {
    results(statuses, [ticket, { ...ticket, id: 1, projectId: 17 }, { ...ticket, id: 2, editorId: 8 }, { ...ticket, id: 55 }]);
    const result = await call("search_tickets", { project_id: 5, assignee_id: 3, query: "Ori", status: "Open", limit: 1 });
    expect(result.structuredContent).toMatchObject({ count: 1, total: 2, nextOffset: 1, tickets: [{ id: "42" }] });
    expect(calls()[1].params.searchCriteria).toEqual({ currentProject: 5, term: "Ori", users: "3", status: "7" });
  });

  it("checks the parent of every direct subtask", async () => {
    results(ticket, [subtask], ticket, [{ ...subtask, dependingTicketId: 99 }]);
    expect((await call("list_subtasks", { ticket_id: 42 })).structuredContent).toMatchObject({ count: 1, subtasks: [{ id: "51" }] });
    expect((await call("list_subtasks", { ticket_id: 42 })).isError).toBe(true);
  });
});

describe("Leantime ticket changes", () => {
  it("patches only the new status and verifies a fresh read, including id zero", async () => {
    results(ticket, statuses, true, { ...ticket, status: "0" });
    const result = await call("set_ticket_status", { ticket_id: 42, status: 0 });
    expect(result.structuredContent).toMatchObject({ updated: true, changedFields: ["status"], ticket: { statusId: "0" } });
    expect(calls()[2]).toMatchObject({ method: "leantime.rpc.tickets.tickets.patchTicket",
      params: { id: 42, values: { status: 0 }, strict: true } });
    expect(calls()[3].params).toEqual({ id: 42 });
  });

  it("archives and restores without deleting or guessing ids", async () => {
    const archived = { ...ticket, status: -1 };
    results(ticket, statuses, true, archived, archived, statuses, archived, statuses, true, ticket);
    expect((await call("archive_ticket", { ticket_id: 42 })).structuredContent).toMatchObject({ ticket: { statusId: -1 } });
    expect((await call("get_ticket", { id: "42" })).structuredContent).toMatchObject({ found: true, statusLabel: "Archived", projectId: "5" });
    expect((await call("set_ticket_status", { ticket_id: 42, status: "Open" })).structuredContent).toMatchObject({ updated: true });
    expect(calls().filter(c => c.method.endsWith(".patchTicket")).map(c => c.params.values)).toEqual([{ status: -1 }, { status: 7 }]);
    expect(calls().some(c => c.method.endsWith(".delete"))).toBe(false);
  });

  it("fails closed for duplicate labels, unknown ids and missing project labels", async () => {
    for (const labels of [{ ...statuses, 17: { name: "open" } }, {}, { 8: { name: "Other" } }]) {
      results(ticket, labels);
      expect((await update({ status: "Open" })).isError).toBe(true);
    }
    results(ticket, statuses);
    expect((await update({ status: 99 })).isError).toBe(true);
    expect(request).toHaveBeenCalledTimes(8);
  });

  it("maps multiple edits, preserves zeroes and omits unchanged fields", async () => {
    const values = {
      description: "<p>A &amp; B<br>&lt;tag&gt;</p>", acceptanceCriteria: "<p>Works</p>",
      editorId: 8, status: 12, priority: 2, sprint: 21, milestoneid: 50, dateToFinish: "2027-01-01",
      tags: "one,two", hourRemaining: 0, storypoints: 0.5,
    };
    results(ticket, statuses, { 2: "High" }, [member], [sprint], milestone, true,
      { ...ticket, ...values, dateToFinish: "2027-01-01 00:00:00", hourRemaining: "0.00" });
    const response = await update({
      status: "In Progress", description: "A & B\n<tag>", acceptance_criteria: "Works", priority: 2,
      assignee_id: "8", sprint_id: 21, milestone_id: 50, due_date: "2027-01-01", plan_hours: 4,
      tags: ["one", "two", "one"], remaining_hours: 0, story_points: 0.5,
    });
    expect(response.isError).toBeFalsy();
    expect(calls()[6].params.values).toEqual(values);
  });

  it("unassigns and clears optional fields only by explicit request", async () => {
    results(ticket, true, { ...ticket, editorId: null }, ticket, true, { ...ticket, dateToFinish: "0000-00-00", tags: "" });
    expect((await call("assign_ticket", { ticket_id: 42, assignee_id: null })).isError).toBeFalsy();
    expect(calls()[1].params.values).toEqual({ editorId: "" });
    expect((await update({ due_date: null, tags: [] })).isError).toBeFalsy();
    expect(calls()[4].params.values).toEqual({ dateToFinish: "", tags: "" });
  });

  it("rejects foreign members, sprints, milestones and parents", async () => {
    results(ticket, [member], ticket, [{ ...sprint, projectId: 99 }], ticket, { ...milestone, projectId: 55 },
      statuses, { ...ticket, projectId: 99 });
    for (const args of [{ assignee_id: 9 }, { sprint_id: 21 }, { milestone_id: 50 }]) {
      expect((await update(args)).isError).toBe(true);
    }
    expect((await call("create_ticket", { project_id: 5, parent_ticket_id: 42, headline: "Child" })).isError).toBe(true);
    expect(request).toHaveBeenCalledTimes(8);
    expect(calls().some(c => /\.(addTicket|patchTicket|patch)$/.test(c.method))).toBe(false);
  });

  it("creates a subtask under the right parent using the project's NEW status", async () => {
    results(statuses, ticket, [51], { ...subtask, status: "7" });
    const response = await call("create_ticket", { project_id: 5, parent_ticket_id: "42", headline: "Child" });
    expect(response.structuredContent).toMatchObject({ created: true, ticket: { id: "51", parentTicketId: "42" } });
    expect(calls()[2]).toMatchObject({ method: "leantime.rpc.tickets.tickets.addTicket",
      params: { values: { projectId: 5, type: "subtask", dependingTicketId: 42, status: 7, headline: "Child" } } });
  });

  it("uses the legacy patch signature only on an explicit Leantime 3.8 missing-method response", async () => {
    results(ticket);
    rpcError(-32601, "Method doesn't exist: patchTicket");
    results([true], { ...ticket, headline: "Renamed" });
    expect((await update({ headline: "Renamed" })).isError).toBeFalsy();
    expect(calls()[2]).toMatchObject({ method: "leantime.rpc.tickets.tickets.patch",
      params: { id: 42, params: { headline: "Renamed" } } });
  });

  it("never retries on permission errors, ambiguous responses, failures or unverified writes", async () => {
    for (const code of [-32001, -32601]) {
      results(ticket);
      rpcError(code, "private");
      expect((await update({ headline: "Edit" })).isError).toBe(true);
    }
    results(ticket, false, ticket, true, ticket, ticket, true, false, statuses, { type: "error", msg: "private" });
    for (let i = 0; i < 3; i++) expect((await update({ headline: "Edit" })).isError).toBe(true);
    expect((await call("create_ticket", { project_id: 5, headline: "New" })).isError).toBe(true);
    expect(request).toHaveBeenCalledTimes(14);
    expect(calls().some(c => /\.(updateTicket|patch)$/.test(c.method))).toBe(false);
  });

  it("rejects malformed edits, blocks arbitrary fields, skips no-ops", async () => {
    for (const args of [{}, { userId: 6 }, { project_id: 7 }, { headline: " " }, { due_date: "2026-02-29" },
      { plan_hours: -1 }, { tags: ["a,b"] }, { status: true }, { status: 2.5 }, { assignee_id: 0 }]) {
      expect((await update(args)).isError).toBe(true);
    }
    expect(request).not.toHaveBeenCalled();
    results(ticket, statuses);
    expect((await update({ status: "7", headline: "Original", due_date: "2026-12-20" })).structuredContent)
      .toMatchObject({ updated: false, changedFields: [] });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("edits only a comment belonging to the ticket", async () => {
    const item = { id: 8, moduleId: 42, commentParent: 0, text: "Hello" };
    results(ticket, [], ticket, [item], true);
    const args = { ticket_id: 42, comment_id: 8, body: "New & improved" };
    expect((await call("edit_comment", args)).isError).toBe(true);
    expect((await call("edit_comment", args)).structuredContent).toEqual({ updated: true, ticketId: 42, commentId: 8 });
    expect(calls()[4]).toMatchObject({ method: "leantime.rpc.comments.comments.editComment",
      params: { id: 8, values: { text: "<p>New &amp; improved</p>" } } });
  });
});
