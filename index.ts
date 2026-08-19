// swarm: leader/planner/implementer orchestration extension for pi.
// The leader (this pi session) keeps only compact summaries; all exploration,
// planning, implementation, and verification happen in isolated in-process
// sub-agent sessions.

import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { runSwarm, type SwarmEnv } from "./engine.js";
import { type SwarmRole } from "./roles.js";
import { loadConfig, restoreState, truncateHead, type SwarmConfig, type SwarmState } from "./state.js";

const ROLES: SwarmRole[] = ["planner", "reviewer", "implementer", "verifier"];
const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

let activeRun: { controller: AbortController } | null = null;

export default function swarmExtension(pi: ExtensionAPI) {
  // ------------------------------------------------------------------ config
  function configFor(ctx: ExtensionContext): SwarmConfig {
    // global defaults at ~/.pi/swarm.json (or agent dir), project override at <cwd>/.pi/swarm.json
    return loadConfig(ctx.cwd, getAgentDir());
  }

  function resolveModels(ctx: ExtensionContext, config: SwarmConfig) {
    const models = {} as Record<SwarmRole, Model<any> | undefined>;
    const thinking = {} as Record<SwarmRole, ThinkingLevel | undefined>;
    for (const role of ROLES) {
      const spec = config.models[role];
      if (spec?.model) {
        const slash = spec.model.indexOf("/");
        if (slash > 0) {
          models[role] = ctx.modelRegistry.find(spec.model.slice(0, slash), spec.model.slice(slash + 1));
        }
      }
      if (spec?.thinking && (THINKING_LEVELS as string[]).includes(spec.thinking)) {
        thinking[role] = spec.thinking as ThinkingLevel;
      }
    }
    return { models, thinking };
  }

  const widget = (ctx: ExtensionContext, lines: string[]) => {
    if (ctx.hasUI) ctx.ui.setWidget("swarm", lines.length ? lines : undefined, { placement: "belowEditor" });
  };

  // ------------------------------------------------------------------- tools
  pi.registerTool({
    name: "swarm_run",
    label: "Swarm Run",
    description:
      "Delegate a coding goal to a planner/implementer swarm. Spawns sub-agents that explore, plan (TDD, small steps), review, implement step-by-step, and verify against the full test suite. Provide a goal to start fresh; call with no goal to resume an interrupted run. Long-running: poll swarm_status while it works.",
    parameters: Type.Object({ goal: Type.Optional(Type.String({ description: "The goal to implement. Omit to resume the current/last run." })) }, { additionalProperties: false }),
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      if (activeRun) {
        return { content: [{ type: "text", text: "A swarm run is already in progress. Poll swarm_status or swarm_cancel." }], details: {} };
      }
      const config = configFor(ctx);
      const controller = new AbortController();
      activeRun = { controller };
      if (signal) signal.addEventListener("abort", () => controller.abort(), { once: true });
      const { models, thinking } = resolveModels(ctx, config);
      const env: SwarmEnv = { pi, ctx, config, extensionDir: "", models, thinking };
      try {
        const { summary, state } = await runSwarm(env, { goal: params.goal, signal: controller.signal, onWidget: (lines) => widget(ctx, lines) });
        return { content: [{ type: "text", text: truncateHead(summary) }], details: state };
      } catch (err) {
        return { content: [{ type: "text", text: `Swarm error: ${(err as Error)?.message ?? String(err)}` }], isError: true, details: {} };
      } finally {
        if (activeRun?.controller === controller) activeRun = null;
        widget(ctx, []);
      }
    },
  });

  pi.registerTool({
    name: "swarm_status",
    label: "Swarm Status",
    description: "Report the current swarm run state: phase, step progress, plan path, and recent failures.",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async (_id, _params, _signal, _onUpdate, ctx) => {
      const state = restoreState(ctx.sessionManager);
      if (!state) return { content: [{ type: "text", text: "No swarm run in this session." }], details: {} };
      const lines = [
        `goal: ${state.goal}`,
        `phase: ${state.phase} (round ${state.round}, reviews ${state.reviewRounds}, verifies ${state.verifyRounds})`,
        state.planPath ? `plan: ${state.planPath}` : "",
        state.logPath ? `log: ${state.logPath}` : "",
        ...state.steps.map((s) => `  ${s.id}. [${s.status}] ${s.title}${s.notes ? ` — ${truncateHead(s.notes, 120)}` : ""}`),
      ].filter(Boolean);
      return { content: [{ type: "text", text: lines.join("\n") }], details: state };
    },
  });

  pi.registerTool({
    name: "swarm_cancel",
    label: "Swarm Cancel",
    description: "Abort the in-progress swarm run. Completed steps and state are preserved; you can resume later with swarm_run.",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async () => {
      if (!activeRun) return { content: [{ type: "text", text: "No swarm run in progress." }], details: {} };
      activeRun.controller.abort();
      return { content: [{ type: "text", text: "Swarm run cancellation requested; it will stop at the next checkpoint." }], details: {} };
    },
  });

  // --------------------------------------------------------------- commands
  const startSwarm = async (goal: string, ctx: ExtensionContext) => {
    if (activeRun) {
      ctx.ui.notify("A swarm run is already in progress.", "warning");
      return;
    }
    const config = configFor(ctx);
    const controller = new AbortController();
    activeRun = { controller };
    if (ctx.signal) ctx.signal.addEventListener("abort", () => controller.abort(), { once: true });
    const { models, thinking } = resolveModels(ctx, config);
    const env: SwarmEnv = { pi, ctx, config, extensionDir: "", models, thinking };
    const { summary } = await runSwarm(env, { goal, signal: controller.signal, onWidget: (lines) => widget(ctx, lines) });
    if (activeRun?.controller === controller) activeRun = null;
    widget(ctx, []);
    ctx.ui.notify(summary, summary.startsWith("Swarm complete") ? "info" : "warning");
  };

  pi.registerCommand("swarm", {
    description: "Start a swarm run: /swarm <goal> (or /swarm to resume)",
    handler: async (args, ctx) => {
      const goal = args.trim();
      if (!goal) {
        // resume path
        const state = restoreState(ctx.sessionManager);
        if (!state || ["done", "aborted"].includes(state.phase)) {
          ctx.ui.notify("No resumable swarm run. Usage: /swarm <goal>", "warning");
          return;
        }
        if (activeRun) return ctx.ui.notify("A swarm run is already in progress.", "warning");
        const config = configFor(ctx);
        const controller = new AbortController();
        activeRun = { controller };
        if (ctx.signal) ctx.signal.addEventListener("abort", () => controller.abort(), { once: true });
        const { models, thinking } = resolveModels(ctx, config);
        const { summary } = await runSwarm(envFor(ctx, config, models, thinking), { signal: controller.signal, onWidget: (lines) => widget(ctx, lines) });
        if (activeRun?.controller === controller) activeRun = null;
        widget(ctx, []);
        ctx.ui.notify(summary, "info");
        return;
      }
      await startSwarm(goal, ctx);
    },
  });

  function envFor(ctx: ExtensionContext, config: SwarmConfig, models: Record<SwarmRole, Model<any> | undefined>, thinking: Record<SwarmRole, ThinkingLevel | undefined>): SwarmEnv {
    return { pi, ctx, config, extensionDir: "", models, thinking };
  }

  pi.registerCommand("swarm-status", {
    description: "Show the current swarm run state",
    handler: async (_args, ctx) => {
      const state = restoreState(ctx.sessionManager);
      if (!state) return ctx.ui.notify("No swarm run in this session.", "info");
      ctx.ui.notify(
        `swarm: ${state.phase} (round ${state.round}) — ${state.steps.map((s) => s.status === "done" ? "✓" : s.status === "skipped" ? "↓" : "·").join("")}`,
        "info",
      );
    },
  });

  pi.registerCommand("swarm-cancel", {
    description: "Abort the in-progress swarm run",
    handler: async (_args, ctx) => {
      if (!activeRun) return ctx.ui.notify("No swarm run in progress.", "info");
      activeRun.controller.abort();
      ctx.ui.notify("Swarm run cancellation requested.", "info");
    },
  });

  // ---------------------------------------------------- session restore UI
  pi.on("session_start", async (_e, ctx) => {
    const state = restoreState(ctx.sessionManager);
    if (!state) return;
    if (["done", "aborted"].includes(state.phase)) {
      widget(ctx, [`swarm: last run ${state.phase} — ${truncateHead(state.goal, 30)}`]);
    } else {
      widget(ctx, [
        `swarm: resumable run in ${state.phase} — /swarm to resume`,
        state.logPath ? `log: ${state.logPath}` : "",
      ].filter(Boolean));
    }
  });

  // ---------------------------------------------------- entry renderer
  pi.registerEntryRenderer("swarm-state", (entry) => {
    const data = entry.data as SwarmState | undefined;
    if (!data) return undefined;
    const line = `swarm: ${data.phase} — ${data.goal.slice(0, 60)} (round ${data.round})`;
    return new Text(line, 1, 1);
  });
}

export type { SwarmState };
