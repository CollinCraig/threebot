// Per-Bot open-tasks tools on the Bots' own MCP server ("bot").
// Scoped strictly to the calling Bot's folder via `context.botFor(args.threadId)`, mirroring
// `server/routine-progress-mcp.mts`: a Bot can only read and update its own `.bot/open-tasks.json`.
import {
  OPEN_TASK_FIELD_MAX,
  OPEN_TASK_STATUSES,
  OPEN_TASK_TITLE_MAX,
  OPEN_TASKS_MAX_OPEN,
  readOpenTasks,
  upsertOpenTask,
} from "./open-tasks.mts";
import type { BotRef } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
type ToolArgs = Record<string, unknown>;

const threadIdProp = {
  type: "string",
  description: "Your main conversation's T3 thread id (in AGENTS.md, or mainThreadId in .bot/bot.json).",
};

/** The open-tasks tools, listed beside Vault, Projects, and Routine Progress on the `bot` MCP server. */
export const OPEN_TASKS_TOOLS = [
  {
    name: "open_tasks_list",
    title: "List open tasks",
    description:
      "List your active and paused open tasks (active then paused, newest first). Check this after finishing a detour or topic change so an earlier paused task is not dropped.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: threadIdProp,
        includeClosed: {
          type: "boolean",
          description: "Also include recent done and cancelled tasks. Defaults to false.",
        },
      },
      required: ["threadId"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "open_tasks_save",
    title: "Save or update an open task",
    description:
      `Create or update a task in your open-tasks list (at most ${OPEN_TASKS_MAX_OPEN} active/paused tasks). Record the concise title, status (active, paused, done, cancelled), lastVerified checkpoint, and exact nextStep to resume from. Pass id to update an existing task; omit id to create a new one. Never include passwords, keys, or tokens.`,
    inputSchema: {
      type: "object",
      properties: {
        threadId: threadIdProp,
        id: {
          type: "string",
          description: "Existing task id to update, or a short lowercase slug (letters, digits, - and _). Omit to generate one.",
        },
        title: {
          type: "string",
          description: `Concise plain-English task name (at most ${OPEN_TASK_TITLE_MAX} characters).`,
        },
        status: {
          type: "string",
          enum: [...OPEN_TASK_STATUSES],
          description: 'Task status: "active", "paused", "done", or "cancelled". Defaults to "active" on create, or keeps the current status on update.',
        },
        lastVerified: {
          type: "string",
          description: `Short description of the last verified result or checkpoint (at most ${OPEN_TASK_FIELD_MAX} characters; empty string clears it).`,
        },
        nextStep: {
          type: "string",
          description: `Short description of the exact next step to resume from (at most ${OPEN_TASK_FIELD_MAX} characters; empty string clears it).`,
        },
      },
      required: ["threadId", "title"],
    },
  },
];

const toolJson = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const toolError = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** `context.botFor` comes from the bot MCP server; it scopes open tasks strictly to the caller's Bot folder. */
export function createOpenTasksTools({ log = (_line: string) => {} }: { log?: (line: string) => void } = {}) {
  return async function callOpenTasksTool(
    name: string,
    args: ToolArgs = {},
    context: { botFor?: (threadId: unknown) => Promise<BotRef> } = {},
  ): Promise<ToolResult> {
    try {
      if (!context.botFor) return toolError("Open tasks need a Bot's threadId.");
      const bot = await context.botFor(args.threadId);
      if (!bot.workspaceRoot) return toolError("This Bot has no folder to keep open tasks in.");
      switch (name) {
        case "open_tasks_list": {
          if (args.includeClosed !== undefined && typeof args.includeClosed !== "boolean") {
            return toolError("includeClosed must be a boolean.");
          }
          const tasks = await readOpenTasks(bot.workspaceRoot, { includeClosed: args.includeClosed === true });
          return toolJson({ tasks });
        }
        case "open_tasks_save": {
          const saved = await upsertOpenTask(bot.workspaceRoot, {
            id: args.id,
            title: args.title,
            status: args.status,
            lastVerified: args.lastVerified,
            nextStep: args.nextStep,
          });
          log(`open-tasks: ${bot.slug} ${saved.created ? "created" : "updated"} task ${saved.task.id} (${saved.task.status})`);
          return toolJson({ task: saved.task, created: saved.created, openCount: saved.tasks.length });
        }
        default:
          return toolError(`Unknown tool ${name}`);
      }
    } catch (error) {
      return toolError(String((error as { message?: unknown } | null | undefined)?.message ?? error));
    }
  };
}
