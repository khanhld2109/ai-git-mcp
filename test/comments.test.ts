import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTools } from "../src/tools.js";

vi.mock("../src/constants.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/constants.js")>(),
  leantimeConfig: () => ({ baseUrl: "https://leantime.test/", apiKey: "mock" }),
}));

const server = new McpServer({ name: "test", version: "1" });
const client = new Client({ name: "test-client", version: "1" });
const request = vi.fn<typeof fetch>();
const list = "leantime_list_comments";
const add = "leantime_add_comment";
const reply = "leantime_reply_comment";
const getTicket = "leantime.rpc.tickets.tickets.getTicket";
const getComments = "leantime.rpc.comments.comments.getComments";
const addComment = "leantime.rpc.comments.comments.addComment";
const ticket = { id: "42" };
const root = {
  id: "8", moduleId: "42", commentParent: "0", userId: "4", firstname: "Bình", lastname: "An",
  date: "2026-01-01 10:00:00", text: "<p>Xin chào<br />A &amp; B</p><p>&lt;div&gt;</p>",
};
const child = { id: 9, module: "ticket", moduleId: 42, commentParent: "8", text: "Đã xem" };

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
  for (const result of values) {
    request.mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, result }));
  }
}

function calls() {
  return request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
}

function call(name: string, args: Record<string, unknown> = {}) {
  return client.callTool({ name, arguments: { ticket_id: "42", ...args } });
}

describe("Leantime ticket discussion via MCP", () => {
  it("advertises reads and non-idempotent writes separately", async () => {
    const { tools } = await client.listTools();
    for (const name of [list, add, reply]) {
      const tool = tools.find(t => t.name === name);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: name === list, idempotentHint: name === list });
      expect(tool?.inputSchema.required).toEqual(
        name === list ? ["ticket_id"] : name === add ? ["ticket_id", "body"] : ["ticket_id", "parent_id", "body"]
      );
    }
  });

  it("keeps the original ticket lookup independent of discussion permissions", async () => {
    results({ ...ticket, projectId: "6", headline: "Example", status: 3, description: "<p>Test</p>" }, { "3": { name: "New" } });
    const response = await client.callTool({ name: "leantime_get_ticket", arguments: { id: 42 } });
    expect(response.structuredContent).toMatchObject({ found: true, headline: "Example", description: "Test" });
    expect(calls().map(c => c.method)).toEqual([
      "leantime.rpc.tickets.tickets.getTicket", "leantime.rpc.tickets.tickets.getStatusLabels",
    ]);
    expect(calls()[1].params).toEqual({ projectId: 6 });
  });

  it("reads the full discussion in one comment query with normalized ids and readable text", async () => {
    results(ticket, [root, child]);
    const response = await call(list);
    expect(response.structuredContent).toMatchObject({
      ticketId: 42, count: 2, total: 2, nextOffset: null,
      comments: [
        { id: 8, parentId: null, author: "Bình An", date: root.date, text: "Xin chào\nA & B\n<div>" },
        { id: 9, parentId: 8, text: "Đã xem" },
      ],
    });
    expect(request).toHaveBeenCalledWith("https://leantime.test/api/jsonrpc", expect.objectContaining({
      method: "POST", headers: expect.objectContaining({ "x-api-key": "mock" }),
    }));
    expect(calls()).toEqual([
      { jsonrpc: "2.0", id: 1, method: getTicket, params: { id: 42 } },
      { jsonrpc: "2.0", id: 1, method: getComments, params: { module: "ticket", entityId: 42, commentOrder: 1, parent: -1 } },
    ]);
  });

  it("paginates, filters direct replies and handles a valid empty discussion", async () => {
    results(ticket, [root, child], ticket, [root, child], ticket, [child], ticket, []);
    expect((await call(list, { limit: 1 })).structuredContent).toMatchObject({ count: 1, total: 2, nextOffset: 1 });
    expect((await call(list, { offset: 1 })).structuredContent).toMatchObject({ comments: [{ id: 9 }], nextOffset: null });
    expect((await call(list, { parent_id: "8" })).structuredContent).toMatchObject({ comments: [{ id: 9, parentId: 8 }] });
    expect(calls()[5].params.parent).toBe(8);
    expect((await call(list)).structuredContent).toMatchObject({ count: 0, comments: [] });
  });

  it("keeps invalid numeric entities readable without losing the page", async () => {
    results(ticket, [{ ...root, text: "&#99999999; &#x110000; &#x1F44D;" }, child]);
    expect((await call(list)).structuredContent).toMatchObject({
      comments: [{ text: "&#99999999; &#x110000; 👍" }, { id: 9 }],
    });
  });

  it("filters before paging when Leantime ignores parent or returns the root alongside replies", async () => {
    const otherRoot = { ...root, id: "20" };
    const otherReply = { ...child, id: 21, commentParent: "20" };
    const second = { ...child, id: 10 };
    results(ticket, [root], ticket, [root, otherRoot, otherReply, child, second],
      ticket, [root, { ...otherReply, moduleId: 43 }]);
    const args = { parent_id: 8, limit: 1 };
    expect((await call(list, args)).structuredContent).toMatchObject({ count: 0, total: 0, comments: [] });
    expect((await call(list, args)).structuredContent).toMatchObject({
      count: 1, total: 2, nextOffset: 1, comments: [{ id: 9, parentId: 8 }],
    });
    expect((await call(list, args)).isError).toBe(true);
  });

  it("moves long comments to the next page before the MCP text limit clips them", async () => {
    const rows = [root, child].map(row => ({ ...row, text: "a".repeat(13000) }));
    results(ticket, rows, ticket, rows);
    const first = await call(list);
    expect(first.structuredContent).toMatchObject({ count: 1, total: 2, nextOffset: 1, comments: [{ id: 8 }] });
    expect(JSON.stringify(first.content)).not.toContain("response truncated");
    expect((await call(list, { offset: 1 })).structuredContent).toMatchObject({ nextOffset: null, comments: [{ id: 9 }] });
  });

  it("posts escaped text to the ticket and accepts a boolean acknowledgement", async () => {
    results(ticket, true);
    const response = await call(add, { body: "A & B\r\n<code>✓</code>" });
    expect(response.structuredContent).toEqual({ posted: true, ticketId: 42, commentId: null, parentId: null });
    expect(calls()[1]).toMatchObject({
      method: addComment, params: { module: "ticket", entityId: 42,
        values: { text: "<p>A &amp; B<br>&lt;code&gt;✓&lt;/code&gt;</p>", father: 0 } },
    });
  });

  it.each([8, "9"])("replies to %s in the root thread and returns the new id", async parent_id => {
    results(ticket, [root, child], 10);
    const response = await call(reply, { parent_id, body: "Đã test" });
    expect(response.structuredContent).toEqual({ posted: true, ticketId: 42, parentId: 8, commentId: 10 });
    expect(calls().map(c => c.method)).toEqual([getTicket, getComments, addComment]);
    expect(calls()[2].params.values).toEqual({ text: "<p>Đã test</p>", father: 8 });
  });

  it("recognizes scalar results wrapped by older JSON-RPC controllers", async () => {
    results(ticket, [true], ticket, ["123"]);
    expect((await call(add, { body: "Hi" })).structuredContent).toMatchObject({ posted: true, commentId: null });
    expect((await call(add, { body: "Hi" })).structuredContent).toMatchObject({ posted: true, commentId: 123 });
  });

  it("rejects invalid ids, empty messages and misdirected writes before making requests", async () => {
    for (const id of [true, 0, -1, "1.5", "1e2", "9007199254740992", "  "]) {
      expect((await call(list, { ticket_id: id })).isError).toBe(true);
      expect((await call(reply, { parent_id: id, body: "Hi" })).isError).toBe(true);
    }
    expect((await call(add, { body: " \n " })).isError).toBe(true);
    expect((await call(add, { parent_id: 8, body: "Hi" })).isError).toBe(true);
    expect((await call(reply, { body: "Hi" })).isError).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it("stops on inaccessible tickets, foreign rows, orphan replies and malformed data", async () => {
    for (const missing of [false, [false], { id: 43 }]) {
      results(missing);
      expect((await call(add, { body: "Hi" })).isError).toBe(true);
    }
    for (const rows of [[], [child], [{ ...root, moduleId: 43 }], [{ ...root, module: "project" }], false, null]) {
      results(ticket, rows);
      expect((await call(reply, { parent_id: 8, body: "Hi" })).isError).toBe(true);
    }
    results(ticket, [child], ticket, false);
    expect((await call(reply, { parent_id: 9, body: "Hi" })).isError).toBe(true);
    expect((await call(list)).isError).toBe(true);
    expect(calls().some(c => c.method === addComment)).toBe(false);
  });

  it("never infers success from ambiguous results or retries a failed write", async () => {
    for (const value of [false, [false], 0, null, {}, [1, 2]]) {
      results(ticket, value);
      expect((await call(add, { body: "Hi" })).isError).toBe(true);
    }
    expect(request).toHaveBeenCalledTimes(12);
  });

  it("keeps server details private and warns about uncertain writes", async () => {
    for (const error of [
      new Response("private detail", { status: 500 }),
      Response.json({ error: { code: -32001, message: "private detail" } }),
      Response.json({ id: 99, jsonrpc: "2.0", result: true }),
      Response.json({ id: 1, jsonrpc: "1.0", result: true }),
      new Response("private detail"),
      new Error("private detail"),
    ]) {
      results(ticket);
      if (error instanceof Error) request.mockRejectedValueOnce(error);
      else request.mockResolvedValueOnce(error);
      const response = await call(add, { body: "Hi" });
      expect(response.isError).toBe(true);
      expect(JSON.stringify(response.content)).toContain("before retrying");
      expect(JSON.stringify(response.content)).not.toContain("private detail");
    }
    expect(request).toHaveBeenCalledTimes(12);
  });
});
