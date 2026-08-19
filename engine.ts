// Swarm engine: the state machine that drives planner -> reviewer ->
// approval -> implementer xN -> verifier, with bounded retry loops.

import { execSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { GAP_PLANNER_EXTRA, type SwarmRole } from "./roles.js";
import { spawnSubAgent } from "./subagent.js";
import {
  appendPlanNote,
  detectTestCommand,
  extractJson,
  makePlanPath,
  newSwarmState,
  persistState,
  readPlanFile,
  restoreState,
  truncateHead,
  type SwarmConfig,
  type SwarmState,
} from "./state.js";

export interface SwarmEnv {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  config: SwarmConfig;
  extensionDir: string;
  models: Record<SwarmRole, Model<any> | undefined>;
  thinking: Record<SwarmRole, ThinkingLevel | undefined>;
}

type UI = ExtensionContext["ui"];

const CHECKPOINT = {
  planning: "planning",
  reviewing: "reviewing",
  awaiting_approval: "approval",
  implementing: "implementing",
  verifying: "verifying",
  done: "done",
  aborted: "aborted",
} as const;

export async function runSwarm(
  env: SwarmEnv,
  opts: { goal?: string; signal: AbortSignal; onWidget: (lines: string[]) => void },
): Promise<{ summary: string; state: SwarmState }> {
  const { pi, ctx, config } = env;
  const signal = opts.signal;
  const onWidget = opts.onWidget;
  const hasUI = ctx.hasUI && ctx.mode === "tui";

  let state = opts.goal ? newSwarmState(opts.goal, ctx.cwd) : restoreState(ctx.sessionManager);
  if (!state) {
    return { summary: "No swarm run found. Start one with swarm_run <goal>.", state: undefined as unknown as SwarmState };
  }
  // resume into a resumable phase
  if (state.phase === "done" || state.phase === "aborted") {
    if (opts.goal) state = newSwarmState(opts.goal, ctx.cwd);
    else return { summary: `Swarm run already ${state.phase}. Start fresh with swarm_run <goal>.`, state };
  }
  if (config.testCommand) state.testCommand = config.testCommand;
  else state.testCommand ??= detectTestCommand(ctx.cwd);

  // sub-agent activity log: every note is appended here and the widget tails it
  if (!state.logPath || !existsSync(state.logPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    mkdirSync(join(ctx.cwd, "plans"), { recursive: true });
    state.logPath = join(ctx.cwd, "plans", `swarm-${stamp}-log.txt`);
  }
  persistState(pi, state);

  const writeLog = (msg: string) => {
    try {
      appendFileSync(state.logPath!, `${new Date().toISOString().slice(11, 19)} ${msg}\n`);
    } catch {
      // non-fatal
    }
  };
  const tail = (n: number): string[] => {
    try {
      return readFileSync(state.logPath!, "utf8").split("\n").filter((l: string) => l.trim()).slice(-n);
    } catch {
      return [];
    }
  };

  const ui: UI = ctx.ui;
  const widget = (extra: string[]) =>
    onWidget([
      `swarm: ${state.goal.slice(0, 40)} — round ${state.round}, ${(CHECKPOINT as Record<string, string>)[state.phase] ?? state.phase}`,
      state.planPath ? `plan: ${state.planPath.slice(ctx.cwd.length + 1)}` : "",
      state.logPath ? `log: ${state.logPath.slice(ctx.cwd.length + 1)}` : "",
      state.steps.length ? `steps: ${state.steps.map((s) => stepMark(s.status, s.id)).join(" ")}` : "",
      ...extra,
      ...tail(5),
    ].filter(Boolean));

  const note = (msg: string) => {
    writeLog(msg);
    widget([]);
  };

  const say = (msg: string) => {
    note(msg);
    if (hasUI) ui.notify(msg, "info");
  };
  const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

  // The planner can ask the human clarifying questions while planning. The
  // tool runs in the sub-agent but executes in this process, so it talks
  // straight to the leader's interactive UI (select + free-text input).
  const askUserTool = defineTool({
    name: "swarm_ask_user",
    label: "Ask User",
    description:
      "Ask the human user clarifying questions about the goal. Use BEFORE writing the plan, and only when something is genuinely ambiguous, under-specified, or a decision you cannot make from the repository alone materially changes the plan. At most 3 questions, each with 2-4 concrete options (first option = your recommendation). Do not use it for questions you can answer by reading the code.",
    parameters: Type.Object(
      {
        questions: Type.Array(
          Type.Object({
            question: Type.String({ description: "The question, specific, ending with a question mark" }),
            header: Type.String({ description: "Short topic label, max 16 characters", maxLength: 16 }),
            options: Type.Array(
              Type.Object({
                label: Type.String({ description: "Concise option text, max 60 characters", maxLength: 60 }),
                description: Type.String({ description: "What choosing this means / its trade-offs" }),
              }),
              { minItems: 2, maxItems: 4, description: "2-4 distinct options" },
            ),
          }),
          { minItems: 1, maxItems: 3, description: "1-3 questions" },
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params) => {
      if (!hasUI) {
        return { content: [{ type: "text", text: "No interactive UI is available right now. Make reasonable assumptions and record them in the Assumptions section of the plan." }], details: {} };
      }
      const answers: string[] = [];
      for (const q of params.questions) {
        const choice = await ctx.ui.select(`${q.header}: ${q.question}`, [...q.options.map((o) => o.label), "Type your own answer"]);
        if (choice === null || choice === undefined) {
          answers.push(`${q.header}: (no answer — pick the safest option and note it in Assumptions)`);
        } else if (choice === "Type your own answer") {
          const typed = (await ctx.ui.input(`${q.header}: ${q.question}`, ""))?.trim();
          answers.push(typed ? `${q.header}: ${typed}` : `${q.header}: (no answer — pick the safest option and note it in Assumptions)`);
        } else {
          const opt = q.options.find((o) => o.label === choice);
          answers.push(`${q.header}: ${choice}${opt?.description ? ` — ${opt.description}` : ""}`);
        }
        note(`ask_user ${q.header}: ${answers.at(-1)}`);
      }
      return { content: [{ type: "text", text: `User answers:\n${answers.join("\n")}` }], details: {} };
    },
  });

  const runRole = async (role: SwarmRole, task: string) => {
    const r = await spawnSubAgent({
      role,
      task,
      cwd: ctx.cwd,
      ctx,
      model: env.models[role],
      thinking: env.thinking[role],
      abortSignal: signal,
      onEvent: (d) => note(d),
      ...(role === "planner" ? { customTools: [askUserTool] } : {}),
    });
    persistState(pi, state);
    return r;
  };

  const aborted = () => {
    if (!signal.aborted) return false;
    state.phase = "aborted";
    persistState(pi, state);
    widget(["swarm: ABORTED"]);
    return true;
  };

  // ---- Phase: planning -------------------------------------------------
  const plannerTask = (feedback: string[]) => {
    const fb = feedback.length ? `\n\nA plan reviewer rejected the previous plan with:\n${feedback.map((f) => `- ${f}`).join("\n")}\nProduce a revised plan that addresses every item.` : "";
    return (
      `Goal: ${state.goal}\n\n` +
      `Write the plan to this exact file path (create it, overwriting any existing content): ${state.planPath}\n\n` +
      `Project test command (use this in testStrategy where a step's test is run by the project suite): ${state.testCommand ?? "none detected"}` +
      fb
    );
  };

  const doPlanning = async (feedback: string[]): Promise<boolean> => {
    state.phase = "planning";
    // Guarantee the plan path exists before asking the planner to write to it.
    // On a fresh run planPath starts null (only gap rounds set it explicitly),
    // and leaving it null would tell the planner to write to "null" and leave the
    // reviewer/verifier pointing at a path that never exists.
    if (!state.planPath) {
      state.planPath = makePlanPath(ctx.cwd, state.round);
    }
    persistState(pi, state);
    say(`Planner working (round ${state.round})…`);
    const r = await runRole("planner", plannerTask(feedback));
    if (aborted()) return false;
    const parsed = readPlanFile(state.planPath!);
    if ("error" in parsed) {
      const retry = await runRole("planner", `Your previous plan was rejected: ${parsed.error}.\n\n${plannerTask(feedback)}`);
      if (aborted()) return false;
      const parsed2 = readPlanFile(state.planPath!);
      if ("error" in parsed2) {
        state.phase = "aborted";
        persistState(pi, state);
        say(`Plan failed twice (${parsed2.error}). Aborted.`);
        return false;
      }
      state.steps = parsed2.steps;
    } else {
      state.steps = parsed.steps;
    }
    appendPlanNote(state.planPath!, `## Planning (round ${state.round})\n${state.steps.length} steps extracted.${feedback.length ? `\nReviewer feedback addressed: ${feedback.join("; ")}` : ""}`);
    say(`Plan ready: ${state.steps.length} steps.`);
    return true;
  };

  // ---- Phase: reviewing ------------------------------------------------
  let lastFeedback: string[] = [];
  const doReview = async (): Promise<"approved" | "change_requested" | "aborted" | "failed"> => {
    state.phase = "reviewing";
    state.reviewRounds++;
    persistState(pi, state);
    say(`Plan reviewer working (${state.reviewRounds}/${config.maxReviewRounds})…`);
    const r = await runRole("reviewer", `Read the plan file at: ${state.planPath}\n\nGoal it must cover: ${state.goal}\n\nJudge it and respond with your JSON verdict.`);
    if (aborted()) return "aborted";
    const v = extractJson(r.text);
    if (!v || !["approve", "change_requested"].includes(String(v.verdict))) {
      return "failed";
    }
    const feedback = Array.isArray(v.feedback) ? v.feedback.filter((f): f is string => typeof f === "string") : [];
    lastFeedback = feedback;
    appendPlanNote(state.planPath!, `## Review ${state.reviewRounds}\nverdict: ${String(v.verdict)}${feedback.length ? `\n${feedback.map((f) => `- ${f}`).join("\n")}` : ""}`);
    if (v.verdict === "approve") return "approved";
    if (state.reviewRounds >= config.maxReviewRounds) {
      if (hasUI) {
        const choice = await ui.select(`Reviewer still requests changes after ${state.reviewRounds} rounds.`, [
          "Force-approve and proceed",
          "Give reviewer one more round",
          "Abort",
        ]);
        if (choice === null || choice === undefined) return "aborted";
        if (choice.startsWith("Force")) return "approved";
        if (choice.startsWith("Give")) {
          state.reviewRounds = 0;
          return doReviewRecursive(lastFeedback);
        }
        return "aborted";
      }
      say("Max review rounds exceeded (no UI to confirm); force-approving.");
      return "approved";
    }
    return "change_requested";
  };

  const doReviewRecursive = async (feedback: string[]): Promise<"approved" | "change_requested" | "aborted" | "failed"> => {
    const ok = await doPlanning(feedback);
    if (!ok) return "aborted";
    return doReview();
  };

  // ---- Phase: approval -------------------------------------------------
  const doApproval = async (): Promise<"approved" | "rejected" | "aborted"> => {
    state.phase = "awaiting_approval";
    persistState(pi, state);
    if (config.autoApprove) return "approved";
    if (!hasUI) return "approved";
    const summary = state.steps.map((s) => `${s.id}. ${s.title} ${s.files.map((f) => `(${f})`).join("")}`).join("\n");
    const ok = await ui.confirm(`Swarm plan approval (${state.steps.length} steps)`, truncateHead(`Goal: ${state.goal}\n\n${summary}`));
    return ok ? "approved" : "rejected";
  };

  // ---- Phase: implementing ---------------------------------------------
  const gitCheckpoint = (stepNo: number) => {
    if (!config.enableGitCheckpoints) return;
    try {
      execSync("git rev-parse --is-inside-work-tree", { cwd: ctx.cwd, stdio: "ignore" });
      execSync("git add -A", { cwd: ctx.cwd, stdio: "ignore" });
      execSync(`git commit -m "swarm: wip before step ${stepNo}" --allow-empty`, { cwd: ctx.cwd, stdio: "ignore" });
    } catch {
      // not a git repo or nothing to commit — skip
    }
  };

  const implementStep = async (idx: number): Promise<"done" | "skip" | "abort"> => {
    const step = state.steps[idx];
    if (step.status === "done" || step.status === "skipped") return "done";
    step.status = "in_progress";
    state.currentStep = idx;
    persistState(pi, state);
    gitCheckpoint(step.id);
    say(`Step ${step.id}: ${step.title}`);

    const stepJson = JSON.stringify(
      { id: step.id, title: step.title, description: step.description, files: step.files, testStrategy: step.testStrategy, acceptanceCriteria: step.acceptanceCriteria },
      null,
      2,
    );
    const task = `Implement EXACTLY this one plan step. Do nothing else.\n\nStep JSON:\n${stepJson}\n\nProject test command: ${state.testCommand ?? "none detected — verify by inspection and say so in testSummary"}\n\nRepository root: ${ctx.cwd}\n\nWork there, run your tests, then respond with your JSON result.`;

    for (let attempt = 0; attempt <= config.maxStepRetries; attempt++) {
      if (signal.aborted) return "abort";
      const suffix = attempt > 0 ? `\n\nNOTE: your previous attempt ended red. Notes: ${step.notes ?? "n/a"}. Fix it.` : "";
      const r = await runRole("implementer", task + suffix);
      if (signal.aborted) return "abort";
      const res = extractJson(r.text);
      if (res && res.status === "green") {
        step.status = "done";
        step.notes = str(res.notes) ?? str(res.testSummary);
        say(`Step ${step.id} green. ${str(res.testSummary) ?? ""}`);
        persistState(pi, state);
        return "done";
      }
      step.notes = str(res?.notes) ?? truncateHead(r.text, 500);
      if (hasUI && attempt === config.maxStepRetries) {
        const choice = await ui.select(`Step ${step.id} failed after ${attempt + 1} attempt(s).`, [
          "Retry one more time",
          "Skip step and continue",
          "Abort run",
        ]);
        if (choice === null || choice === undefined) return "abort";
        if (choice.startsWith("Skip")) {
          step.status = "skipped";
          say(`Step ${step.id} skipped.`);
          persistState(pi, state);
          return "skip";
        }
        if (choice.startsWith("Retry")) {
          const r2 = await runRole("implementer", task + suffix + `\n\nNOTE: retrying after a failed attempt. ${step.notes ?? ""}`);
          if (signal.aborted) return "abort";
          const res2 = extractJson(r2.text);
          if (res2 && res2.status === "green") {
            step.status = "done";
            step.notes = str(res2.notes) ?? str(res2.testSummary);
            persistState(pi, state);
            return "done";
          }
          step.status = "skipped";
          say(`Step ${step.id} still red — skipped.`);
          persistState(pi, state);
          return "skip";
        }
        return "abort";
      }
      say(`Step ${step.id} red (attempt ${attempt + 1}), retrying…`);
    }
    step.status = "skipped";
    persistState(pi, state);
    return "skip";
  };

  const doImplement = async (): Promise<"ok" | "abort"> => {
    state.phase = "implementing";
    persistState(pi, state);
    for (let i = 0; i < state.steps.length; i++) {
      const outcome = await implementStep(i);
      if (outcome === "abort" || aborted()) return "abort";
      widget([]);
    }
    say("All steps processed. Verifying…");
    return "ok";
  };

  // ---- Phase: verifying -------------------------------------------------
  const doVerify = async (): Promise<{ goalMet: boolean; failures: SwarmState["failures"]; remainingWork: string } | "aborted"> => {
    state.phase = "verifying";
    state.verifyRounds++;
    persistState(pi, state);
    say(`Verifier working (${state.verifyRounds}/${config.maxVerificationRounds + 1})…`);
    const r = await runRole("verifier", `Verify this goal against the current repository state.\n\nGoal: ${state.goal}\n\nFull plan (for reference): ${state.planPath}\n\nProject test command: ${state.testCommand ?? "none detected — verify by inspection"}. Run the full suite and check every acceptance criterion from the plan's steps:\n${state.steps.map((s) => `${s.id}. ${s.title}: ${s.acceptanceCriteria}`).join("\n")}\n\nRepository root: ${ctx.cwd}\n\nRespond with your JSON result.`);
    if (aborted()) return "aborted";
    const res = extractJson(r.text);
    if (!res) {
      say("Verifier returned unparseable output — treating as not met.");
      return { goalMet: false, failures: [{ kind: "missing", detail: "verifier output unparseable" }], remainingWork: "re-verify" };
    }
    const failures: SwarmState["failures"] = (Array.isArray(res.failures) ? res.failures : []).filter((f) => typeof f === "object" && f !== null && typeof (f as { detail?: unknown }).detail === "string").map((f) => ({ kind: (f as { kind?: unknown }).kind === "regression" ? ("regression" as const) : ("missing" as const), detail: (f as { detail: string }).detail }));
    const out = { goalMet: res.goalMet === true, failures, remainingWork: str(res.remainingWork) ?? "" } as { goalMet: boolean; failures: SwarmState["failures"]; remainingWork: string };
    if (out.goalMet) appendPlanNote(state.planPath!, `## Verification ${state.verifyRounds}\ngoal met ✅`);
    else appendPlanNote(state.planPath!, `## Verification ${state.verifyRounds}\ngoal NOT met ❌\n${failures.map((f) => `- [${f.kind}] ${f.detail}`).join("\n")}`);
    return out;
  };

  // ---- Main loop ---------------------------------------------------------
  let outcome: "done" | "aborted" | "failed" = "failed";

  const resumeAfterPlanning = state.steps.length > 0 && state.planPath && ["implementing", "verifying", "awaiting_approval"].includes(state.phase);
  if (!resumeAfterPlanning) {
    // fresh run: plan <-> review loop
    let planned = false;
    let stop: "approved" | "change_requested" | "aborted" | "failed" = "change_requested";
    for (;;) {
      const ok = await doPlanning(lastFeedback);
      if (!ok) break;
      planned = true;
      stop = await doReview();
      if (stop !== "change_requested") break;
    }
    if (!planned) {
      state.phase = "aborted";
      persistState(pi, state);
      return { summary: "Swarm aborted during planning.", state };
    }
    if (stop === "aborted") {
      state.phase = "aborted";
      persistState(pi, state);
      return { summary: "Swarm aborted during review.", state };
    }
    if (stop === "failed") {
      // one retry of the reviewer before giving up
      stop = await doReview();
      if (stop !== "approved") {
        state.phase = "aborted";
        persistState(pi, state);
        return { summary: "Swarm aborted: reviewer verdict unparseable after retry.", state };
      }
    }
  }

  if (state.phase !== "aborted") {
    // approval gate: fresh plans, and resumes parked at the approval phase
    if (!resumeAfterPlanning || state.phase === "awaiting_approval") {
      const app = await doApproval();
      if (app === "rejected") {
        state.phase = "planning";
        persistState(pi, state);
        return { summary: "Approval rejected. Re-run swarm_run with a refined goal.", state };
      }
      if (app === "aborted") {
        state.phase = "aborted";
        persistState(pi, state);
        return { summary: "Swarm aborted.", state };
      }
    }

    const impl = await doImplement();
    if (impl === "abort") {
      outcome = "aborted";
    } else {
      // verify loop
      for (;;) {
        const v = await doVerify();
        if (v === "aborted") { outcome = "aborted"; break; }
        state.failures = v.failures;
        persistState(pi, state);
        if (v.goalMet) {
          state.phase = "done";
          outcome = "done";
          persistState(pi, state);
          widget(["swarm: DONE ✅"]);
          break;
        }
        if (state.verifyRounds >= config.maxVerificationRounds) {
          if (hasUI) {
            const choice = await ui.select(`Verifier found gaps after ${state.verifyRounds} rounds.`, [
              "Run another verification round",
              "Treat remaining work as done",
              "Abort",
            ]);
            if (choice === null || choice === undefined) { outcome = "aborted"; break; }
            if (choice.startsWith("Treat")) {
              state.phase = "done";
              outcome = "done";
              persistState(pi, state);
              break;
            }
            if (choice.startsWith("Run")) continue;
            outcome = "aborted";
            break;
          }
          say("Max verification rounds exceeded (no UI); marking done with known gaps.");
          state.phase = "done";
          outcome = "done";
          persistState(pi, state);
          break;
        }
        // gap plan
        state.round++;
        const gapPath = makePlanPath(ctx.cwd, state.round);
        state.planPath = gapPath;
        state.steps = [];
        state.reviewRounds = 0;
        state.phase = "planning";
        persistState(pi, state);
        say(`Gap planner working (round ${state.round})…`);
        const r = await runRole("planner", `Goal: ${state.goal}\n\nGap failures from verification round ${state.round - 1}:\n${v.failures.map((f) => `- [${f.kind}] ${f.detail}`).join("\n")}\nRemaining work: ${v.remainingWork}\n\nWrite the gap plan to this exact file path: ${gapPath}\nProject test command: ${state.testCommand ?? "none detected"}` + GAP_PLANNER_EXTRA.replace("__ROUND__", String(state.round)));
        if (aborted()) { outcome = "aborted"; break; }
        const parsed = readPlanFile(gapPath);
        if ("error" in parsed) {
          state.phase = "aborted";
          persistState(pi, state);
          return { summary: `Gap plan invalid: ${parsed.error}`, state };
        }
        state.steps = parsed.steps;
        persistState(pi, state);
        const impl2 = await doImplement();
        if (impl2 === "abort") {
          outcome = "aborted";
          break;
        }
      }
    }
  }

  if (outcome === "aborted") state.phase = "aborted";
  persistState(pi, state);
  const summary =
    outcome === "done"
      ? `Swarm complete: goal met in ${state.round} round(s), ${state.steps.length} step(s). Plan: ${state.planPath}`
      : outcome === "aborted"
        ? `Swarm aborted at ${state.phase}. Resume later with swarm_run.`
        : `Swarm failed.`;
  return { summary, state };
}

function stepMark(status: string, id: number): string {
  const marks: Record<string, string> = { done: "✓", skipped: "↓", in_progress: "●", failed: "✗" };
  return `${id}${marks[status] ?? "·"}`;
}


