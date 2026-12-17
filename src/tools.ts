/**
 * Tool registration. Each tool is deterministic — the agent supplies any prose.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTicketTools } from "./ticket-tools.js";
import { fail, ok } from "./tool-response.js";
import {
  commit,
  createBranch,
  createOrUpdatePr,
  logForPr,
  prComment,
  prView,
  stagedDiff,
  status,
  undoLastCommit,
} from "./git.js";
import { postPr, resolveMentions, sendMessage } from "./slack.js";
import { getTicketDetail, listMyTickets, listUsers } from "./tickets.js";

const repoPath = z
  .string()
  .optional()
  .describe("Path to the git repository. Defaults to the server's working directory.");

export function registerTools(server: McpServer): void {
  // -- Leantime -------------------------------------------------------------

  server.registerTool(
    "leantime_list_my_tickets",
    {
      title: "List Leantime Tickets By Assignee",
      description: `List Leantime tickets for an assignee, newest first. Defaults to the configured user (LEANTIME_USER_ID).

Use this to let the user pick a ticket before creating a branch (the aibranch workflow). To browse a different person's tickets, first call leantime_list_users to find their id, then pass it as assignee_id. Read-only.

Args:
  - limit (number, optional): max tickets to return (1-100, default from LEANTIME_PICK_LIMIT or 30)
  - assignee_id (string|number, optional): filter by this user's id; defaults to LEANTIME_USER_ID. Pass "" or omit for the default.

Returns JSON: { count, assigneeId, tickets: [{ id, headline, statusLabel, projectName, assignee, dueDate, url, description }] }`,
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Max tickets to return"),
        assignee_id: z
          .union([z.string(), z.number()])
          .optional()
          .describe("Filter by this assignee's user id (from leantime_list_users); defaults to LEANTIME_USER_ID"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ limit, assignee_id }) => {
      try {
        const tickets = await listMyTickets(limit, assignee_id);
        const explicit = assignee_id != null && String(assignee_id).trim() !== "";
        const effective = explicit ? String(assignee_id) : process.env.LEANTIME_USER_ID || null;
        const result: Record<string, unknown> = {
          count: tickets.length,
          assigneeId: effective,
          filtered: effective != null,
          tickets,
        };
        if (effective == null) {
          result.note =
            "No assignee filter applied (LEANTIME_USER_ID is unset and no assignee_id was given). " +
            "These are ALL tickets. To narrow to one person, call leantime_list_users, let the user pick, " +
            "then call this tool again with their assignee_id.";
        }
        return ok(result);
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "leantime_list_users",
    {
      title: "List Leantime Users",
      description: `List Leantime users so you can help the user find their numeric LEANTIME_USER_ID.

This is the setup helper that replaces ai-git-fish's installer fzf user-picker: show this list, let the user identify themselves, then tell them to set LEANTIME_USER_ID in the MCP server env. Read-only.

Returns JSON: { count, users: [{ id, name, username, isConfigured }] }
(isConfigured is true for the id currently set in LEANTIME_USER_ID, if any.)`,
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const users = await listUsers();
        return ok({ count: users.length, users });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "leantime_get_ticket",
    {
      title: "Get Leantime Ticket",
      description: `Fetch one Leantime ticket's full detail, including an HTML-stripped description and a PR-ready markdown block.

Use this for context when writing a commit/PR, or to preview the markdown that gets embedded in a PR body. For comments and replies use leantime_list_comments. Read-only.

Args:
  - id (string|number): the ticket id

Returns ticket details including projectId, statusId, statusLabel, assigneeId, priority, dates, estimates, tags, acceptanceCriteria, url and markdown, or { found: false }.`,
      inputSchema: { id: z.union([z.string(), z.number()]).describe("Ticket id") },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ id }) => {
      try {
        const detail = await getTicketDetail(id);
        if (!detail) return ok({ found: false, id });
        return ok({ found: true, ...detail });
      } catch (e) {
        return fail(e);
      }
    }
  );

  registerTicketTools(server);

  // -- Git: read ------------------------------------------------------------

  server.registerTool(
    "git_status",
    {
      title: "Git Status",
      description: `Report the current branch, upstream ahead/behind counts, and staged/unstaged/untracked files.

Use to orient before committing or opening a PR, and to parse a ticket id from a branch named \`type/<id>-<slug>\`. Read-only.

Args:
  - repo_path (string, optional): repository path (default: server cwd)

Returns JSON: { branch, ahead, behind, staged[], unstaged[], untracked[] }`,
      inputSchema: { repo_path: repoPath },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ repo_path }) => {
      try {
        return ok({ ...(await status(repo_path)) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "git_staged_diff",
    {
      title: "Git Staged Diff",
      description: `Return the staged diff (\`git diff --cached\`) plus a per-file status list, for writing a commit message.

This is the first step of the aicommit workflow: read the diff, write a Conventional Commit message, then call git_commit. Read-only.

Args:
  - repo_path (string, optional): repository path (default: server cwd)
  - max_bytes (number, optional): truncate the diff above this size (default 100000)

Returns JSON: { diff, files: [{ path, status }], isEmpty, truncated }`,
      inputSchema: {
        repo_path: repoPath,
        max_bytes: z.number().int().min(1000).max(1000000).optional().describe("Truncate diff above this many bytes"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ repo_path, max_bytes }) => {
      try {
        return ok({ ...(await stagedDiff(repo_path, max_bytes)) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "git_log_for_pr",
    {
      title: "Git Log For PR",
      description: `List commits on the current branch since the base branch, for writing a PR title/body (the aipr workflow).

If base is omitted, it is auto-detected (origin/HEAD, else main/master). Read-only.

Args:
  - base (string, optional): base branch/ref to compare against
  - repo_path (string, optional): repository path (default: server cwd)

Returns JSON: { base, count, commits: [{ sha, subject, body }] }`,
      inputSchema: { base: z.string().optional().describe("Base branch/ref"), repo_path: repoPath },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ base, repo_path }) => {
      try {
        const { base: realBase, commits } = await logForPr(base, repo_path);
        return ok({ base: realBase, count: commits.length, commits });
      } catch (e) {
        return fail(e);
      }
    }
  );

  // -- Git: write -----------------------------------------------------------

  server.registerTool(
    "git_commit",
    {
      title: "Git Commit",
      description: `Commit the currently staged changes with the given message (the agent-authored Conventional Commit).

Fails with an actionable message if nothing is staged.

Args:
  - message (string): the full commit message (subject + optional body)
  - repo_path (string, optional): repository path (default: server cwd)

Returns JSON: { sha, shortStat }`,
      inputSchema: {
        message: z.string().min(1, "Commit message is required").describe("Full commit message"),
        repo_path: repoPath,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ message, repo_path }) => {
      try {
        return ok({ ...(await commit(message, repo_path)) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "git_create_branch",
    {
      title: "Git Create Branch",
      description: `Create (or switch to) a branch named \`type/<ticket_id>-<slug>\` (the aibranch workflow).

If slug is omitted, the ticket headline is fetched from Leantime and slugified (Vietnamese diacritics handled).

Args:
  - ticket_id (string|number): Leantime ticket id
  - type (string, optional): branch type prefix (default "feat")
  - slug (string, optional): explicit slug; auto-derived from the ticket headline if omitted
  - repo_path (string, optional): repository path (default: server cwd)

Returns JSON: { branch, created }`,
      inputSchema: {
        ticket_id: z.union([z.string(), z.number()]).describe("Leantime ticket id"),
        type: z.string().optional().describe("Branch type prefix, e.g. feat/fix/chore (default feat)"),
        slug: z.string().optional().describe("Explicit slug; auto-derived from ticket headline if omitted"),
        repo_path: repoPath,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ ticket_id, type, slug, repo_path }) => {
      try {
        return ok({ ...(await createBranch(type ?? "feat", ticket_id, slug, repo_path)) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "git_create_or_update_pr",
    {
      title: "Git Create Or Update PR",
      description: `Push the current branch and create or update its GitHub PR (the aipr workflow). Requires \`gh\` authenticated.

The agent supplies title and body. If ticket_id is given, the Leantime ticket markdown block is appended to the body. Detects an existing PR for the branch and edits it, otherwise creates a new one.

Args:
  - title (string): PR title
  - body (string): PR body (markdown)
  - ticket_id (string|number, optional): Leantime ticket to embed
  - base (string, optional): base branch for a new PR
  - draft (boolean, optional): open as draft (new PRs only)
  - repo_path (string, optional): repository path (default: server cwd)

Returns JSON: { url, number, action: "created" | "updated" }`,
      inputSchema: {
        title: z.string().min(1, "PR title is required").describe("PR title"),
        body: z.string().describe("PR body in markdown"),
        ticket_id: z.union([z.string(), z.number()]).optional().describe("Leantime ticket id to embed"),
        base: z.string().optional().describe("Base branch (new PRs only)"),
        draft: z.boolean().optional().describe("Open as draft (new PRs only)"),
        repo_path: repoPath,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ title, body, ticket_id, base, draft, repo_path }) => {
      try {
        return ok({
          ...(await createOrUpdatePr({ title, body, ticketId: ticket_id, base, draft, repoPath: repo_path })),
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "git_pr_view",
    {
      title: "Git PR View",
      description: `Fetch a GitHub PR's metadata and unified diff via gh, for reviewing it (the aireview workflow). Read-only.

Args:
  - pr (string|number): PR number or URL
  - max_bytes (number, optional): truncate the diff above this size (default 200000)
  - repo_path (string, optional): repository path (default: server cwd)

Returns JSON: { number, title, body, state, author, baseRefName, headRefName, url, additions, deletions, changedFiles, files: [{ path, additions, deletions }], diff, diffTruncated }`,
      inputSchema: {
        pr: z
          .union([z.string(), z.number()])
          .describe(
            "Full PR URL (preferred — identifies the repo, works from any cwd). A bare number only resolves when repo_path is the PR's repository."
          ),
        max_bytes: z.number().int().min(1000).max(2000000).optional().describe("Truncate diff above this many bytes"),
        repo_path: repoPath,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ pr, max_bytes, repo_path }) => {
      try {
        return ok({ ...(await prView(pr, repo_path, max_bytes)) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "git_pr_comment",
    {
      title: "Git PR Comment",
      description: `Post a comment on a GitHub PR via gh — used to publish a code review. Does NOT approve or merge the PR (human review required).

Args:
  - pr (string|number): PR number or URL
  - body (string): the comment body (markdown)
  - repo_path (string, optional): repository path (default: server cwd)

Returns JSON: { url }`,
      inputSchema: {
        pr: z
          .union([z.string(), z.number()])
          .describe(
            "Full PR URL (preferred — identifies the repo, works from any cwd). A bare number only resolves when repo_path is the PR's repository."
          ),
        body: z.string().min(1, "Comment body is required").describe("Comment body in markdown"),
        repo_path: repoPath,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ pr, body, repo_path }) => {
      try {
        return ok({ ...(await prComment(pr, body, repo_path)) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "slack_post_pr",
    {
      title: "Slack Post PR",
      description: `Send a formatted PR notification to the configured Slack channel (Incoming Webhook). Used by the aipr workflow after a PR is created/updated.

Requires SLACK_WEBHOOK_URL. Posts these fields: Author, PR (link), Preview, Ticket (if ticket_id given), Feat (the Leantime ticket title, else the PR title), Reviewers (@-mentions).

Preview: set PR_PREVIEW_URLS to a JSON map of app name → URL template (each with a {pr} placeholder) to list several deploy links, e.g. {"Frontend":"https://frontend-preview-{pr}--anymatemeproject.netlify.app","Landing":"https://landing-preview-{pr}--landingpageme.netlify.app"}. PR_PREVIEW_URL_TEMPLATE remains as a single-link fallback.

Mentions: by default uses SLACK_PR_REVIEWERS. Override with the mention arg — a comma-separated list of names (resolved via SLACK_USER_MAP), raw Slack ids (U.../S...), or "here"/"channel".

Args:
  - title (string): PR title (used as Feat when there's no ticket)
  - url (string): PR URL
  - number (number, optional): PR number, for the preview URL (parsed from url if omitted)
  - author (string, optional): PR author name
  - ticket_id (string|number, optional): Leantime ticket to include (its title becomes Feat)
  - mention (string, optional): comma-separated mention tokens; overrides SLACK_PR_REVIEWERS

Returns JSON: { ok: true }`,
      inputSchema: {
        title: z.string().min(1).describe("PR title"),
        url: z.string().min(1).describe("PR URL"),
        number: z.number().int().optional().describe("PR number (for the preview URL)"),
        author: z.string().optional().describe("PR author name"),
        ticket_id: z.union([z.string(), z.number()]).optional().describe("Leantime ticket id to include"),
        mention: z.string().optional().describe("Comma-separated mention tokens (names/ids/here/channel); overrides SLACK_PR_REVIEWERS"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ title, url, number, author, ticket_id, mention }) => {
      try {
        return ok({ ...(await postPr({ title, url, number, author, ticketId: ticket_id, mention })) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "slack_send_message",
    {
      title: "Slack Send Message",
      description: `Send a plain-text (markdown) message to the configured Slack channel (Incoming Webhook). Requires SLACK_WEBHOOK_URL.

Args:
  - text (string): the message (Slack mrkdwn)
  - mention (string, optional): comma-separated mention tokens (names via SLACK_USER_MAP, Slack ids, or here/channel) prepended to the message

Returns JSON: { ok: true }`,
      inputSchema: {
        text: z.string().min(1, "Message text is required").describe("Message text (Slack mrkdwn)"),
        mention: z.string().optional().describe("Comma-separated mention tokens prepended to the message"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ text, mention }) => {
      try {
        const mentions = resolveMentions(mention);
        const body = mentions.length ? `${mentions.join(" ")} ${text}` : text;
        await sendMessage(body);
        return ok({ ok: true });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "git_undo_last_commit",
    {
      title: "Git Undo Last Commit",
      description: `Soft-reset the last commit (\`git reset --soft HEAD~1\`): removes the commit but keeps all its changes staged. Safe — no work is lost.

Args:
  - repo_path (string, optional): repository path (default: server cwd)

Returns JSON: { undoneSha, message }`,
      inputSchema: { repo_path: repoPath },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ repo_path }) => {
      try {
        return ok({ ...(await undoLastCommit(repo_path)) });
      } catch (e) {
        return fail(e);
      }
    }
  );
}
