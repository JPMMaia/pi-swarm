// spawnSubAgent: run one isolated in-memory pi agent session for a role
// and return its final text + usage. The sub-agent never sees the leader's
// conversation; only this compact result comes back.

import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  type AgentSessionEvent,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { ROLE_PROMPTS, type SwarmRole } from "./roles.js";

export interface SubAgentResult {
  text: string;

  usage: { input: number; output: number; totalTokens: number };
  error?: string;
}

const ROLE_TOOLS: Record<SwarmRole, string[]> = {
  planner: ["read", "grep", "find", "ls", "write", "swarm_ask_user"],
  reviewer: ["read", "grep", "find", "ls"],
  implementer: ["read", "bash", "edit", "write"],
  verifier: ["read", "grep", "find", "ls", "bash"],
};

export interface SpawnOptions {
  role: SwarmRole;
  task: string;
  cwd: string;
  ctx: ExtensionContext;
  model?: Model<any>;
  thinking?: ThinkingLevel;
  abortSignal?: AbortSignal;
  onEvent?: (description: string) => void;
  customTools?: ToolDefinition[];
}

interface SessionLike {
  messages: Array<{ role: string; content: Array<{ type: string; text?: string }>; usage?: { input: number; output: number; totalTokens: number; cost?: { total?: number } } }>;
  prompt(text: string): Promise<unknown>;
  abort(): void;
  dispose(): void;
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
}

export async function spawnSubAgent(opts: SpawnOptions): Promise<SubAgentResult> {
  const model = opts.model ?? opts.ctx.model;
  if (!model) throw new Error("no model available for sub-agent (set a role model in config or a session model)");

  const loader = new DefaultResourceLoader({
    cwd: opts.cwd,
    agentDir: getAgentDir(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    systemPromptOverride: () => ROLE_PROMPTS[opts.role],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: opts.cwd,
    model,
    thinkingLevel: opts.thinking,
    tools: ROLE_TOOLS[opts.role],
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(opts.cwd),
    ...(opts.customTools?.length ? { customTools: opts.customTools } : {}),
  }) as { session: SessionLike };

  const result: SubAgentResult = { text: "", usage: { input: 0, output: 0, totalTokens: 0 } };
  const onAbort = () => session.abort();
  opts.abortSignal?.addEventListener("abort", onAbort, { once: true });

  // Stream what the sub-agent is doing (tool calls + text) back to the leader UI
  const unsubscribe = session.subscribe((e: AgentSessionEvent) => {
    if (!opts.onEvent) return;
    switch (e.type) {
      case "tool_execution_start": {
        const hint = shortArg(e.args);
        opts.onEvent(`${opts.role}: ${e.toolName}${hint ? ` ${hint}` : ""}`);
        break;
      }
      case "tool_execution_end":
        if (e.isError) opts.onEvent(`${opts.role}: ${e.toolName} failed`);
        break;
      case "message_end": {
        if (e.message.role !== "assistant") break;
        const text = (e.message.content ?? [])
          .filter((c): c is { type: "text"; text: string } => c.type === "text" && "text" in c && typeof c.text === "string")
          .map((c) => c.text)
          .join("\n")
          .trim();
        if (text) {
          const flat = text.replace(/\s+/g, " ");
          opts.onEvent(`${opts.role}: ${flat.slice(0, 120)}${flat.length > 120 ? "…" : ""}`);
        }
        break;
      }
    }
  });

  try {
    opts.onEvent?.(`${opts.role} started`);
    await session.prompt(opts.task);
    collect(session, result);
    if (opts.abortSignal?.aborted) result.error = "aborted";
    opts.onEvent?.(`${opts.role} finished`);
  } catch (err) {
    collect(session, result);
    result.error = (err as Error)?.message ?? String(err);
  } finally {
    opts.abortSignal?.removeEventListener("abort", onAbort);
    unsubscribe();
    session.dispose();
  }
  return result;
}

function shortArg(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const a = args as Record<string, unknown>;
  const v = typeof a.path === "string" ? a.path : typeof a.command === "string" ? a.command : undefined;
  if (!v) return undefined;
  const t = v.replace(/\s+/g, " ").trim();
  return t.length > 60 ? t.slice(0, 60) + "…" : t;
}

function collect(session: SessionLike, result: SubAgentResult): void {
  for (const m of session.messages) {
    if (m.role !== "assistant") continue;
    result.usage.input += m.usage?.input ?? 0;
    result.usage.output += m.usage?.output ?? 0;
    result.usage.totalTokens += m.usage?.totalTokens ?? 0;
  }
  const last = [...session.messages].reverse().find((m) => m.role === "assistant");
  if (last) {
    result.text = last.content
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string)
      .join("\n");
  }
}
