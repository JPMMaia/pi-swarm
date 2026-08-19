// State, config, persistence, and detection helpers for the swarm extension.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface PlanStep {
  id: number;
  title: string;
  description: string;
  files: string[];
  testStrategy: string;
  acceptanceCriteria: string;
  status: "pending" | "in_progress" | "done" | "skipped" | "failed";
  notes?: string;
}

export interface VerificationFailure {
  kind: "missing" | "regression";
  detail: string;
}

export type SwarmPhase =
  | "idle"
  | "planning"
  | "reviewing"
  | "awaiting_approval"
  | "implementing"
  | "verifying"
  | "done"
  | "aborted";

export interface SwarmState {
  goal: string;
  phase: SwarmPhase;
  round: number; // verification/gap-planning round (1 = first)
  reviewRounds: number;
  verifyRounds: number;
  planPath: string | null; // absolute path of the plan file
  logPath: string | null; // absolute path of the sub-agent activity log
  steps: PlanStep[];
  currentStep: number; // index into steps
  testCommand: string | null;
  failures: VerificationFailure[];
  startedAt: string;
  updatedAt: string;
}

export type RoleModelSpec = { model?: string; thinking?: string };

export interface SwarmConfig {
  models: Record<string, RoleModelSpec>; // planner/reviewer/implementer/verifier
  testCommand?: string;
  maxReviewRounds: number;
  maxStepRetries: number;
  maxVerificationRounds: number;
  enableGitCheckpoints: boolean;
  autoApprove: boolean;
}

export const DEFAULT_CONFIG: SwarmConfig = {
  models: {},
  maxReviewRounds: 3,
  maxStepRetries: 1,
  maxVerificationRounds: 2,
  enableGitCheckpoints: true,
  autoApprove: false,
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function mergeConfig(base: SwarmConfig, partial: unknown): SwarmConfig {
  if (!isPlainObject(partial)) return base;
  const models: Record<string, RoleModelSpec> = { ...base.models };
  if (isPlainObject(partial.models)) {
    for (const [k, v] of Object.entries(partial.models)) {
      if (isPlainObject(v)) models[k] = { model: str(v.model), thinking: str(v.thinking) };
    }
  }
  return {
    ...base,
    models,
    testCommand: str(partial.testCommand) ?? base.testCommand,
    maxReviewRounds: num(partial.maxReviewRounds) ?? base.maxReviewRounds,
    maxStepRetries: num(partial.maxStepRetries) ?? base.maxStepRetries,
    maxVerificationRounds: num(partial.maxVerificationRounds) ?? base.maxVerificationRounds,
    enableGitCheckpoints: typeof partial.enableGitCheckpoints === "boolean" ? partial.enableGitCheckpoints : base.enableGitCheckpoints,
    autoApprove: typeof partial.autoApprove === "boolean" ? partial.autoApprove : base.autoApprove,
  };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function readJsonFile(path: string): unknown | undefined {
  try {
    if (!existsSync(path)) return undefined;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Global defaults (<agentDir>/swarm.json) overridden by project <cwd>/.pi/swarm.json. */
export function loadConfig(cwd: string, agentDir: string): SwarmConfig {
  let cfg = { ...DEFAULT_CONFIG };
  const globalCfg = readJsonFile(join(agentDir, "swarm.json"));
  if (globalCfg !== undefined) cfg = mergeConfig(cfg, globalCfg);
  const projectCfg = readJsonFile(join(cwd, CONFIG_DIR_NAME, "swarm.json"));
  if (projectCfg !== undefined) cfg = mergeConfig(cfg, projectCfg);
  return cfg;
}

// ---------------------------------------------------------------------------
// Test command detection (project-agnostic)
// ---------------------------------------------------------------------------

export function detectTestCommand(cwd: string, override?: string): string | null {
  if (override) return override;
  try {
    const pkgPath = join(cwd, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = readJsonFile(pkgPath);
      if (isPlainObject(pkg) && isPlainObject(pkg.scripts) && typeof (pkg.scripts as Record<string, unknown>).test === "string") {
        return "npm test";
      }
    }
    if (existsSync(join(cwd, "pyproject.toml")) || existsSync(join(cwd, "pytest.ini"))) return "pytest";
    if (existsSync(join(cwd, "Cargo.toml"))) return "cargo test";
    if (existsSync(join(cwd, "go.mod"))) return "go test ./...";
    // .NET: any *.sln or top-level *.csproj
    const entries = safeReaddir(cwd);
    if (entries.some((f) => f.endsWith(".sln") || f.endsWith(".csproj"))) return "dotnet test";
  } catch {
    // fall through
  }
  return null;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Lenient JSON extraction
// ---------------------------------------------------------------------------

/**
 * Extract a JSON object from model output. Tries, in order:
 * 1. fenced ```json block, 2. fenced ``` block, 3. outermost {...} brace scan.
 * Returns undefined when nothing parseable is found.
 */
export function extractJson(text: string): Record<string, unknown> | undefined {
  const candidates: string[] = [];
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1].trim());
  candidates.push(...fenced);

  const start = text.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            candidates.push(text.slice(start, i + 1));
            break;
          }
        }
      }
    }
  }
  for (const c of candidates) {
    try {
      const v = JSON.parse(c);
      if (isPlainObject(v)) return v;
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Plan file handling
// ---------------------------------------------------------------------------

export function makePlanPath(cwd: string, round: number): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return join(cwd, "plans", `swarm-${stamp}${round > 1 ? `-r${round}` : ""}.md`);
}

export interface ParsedPlan {
  steps: PlanStep[];
  raw: string;
}

export function readPlanFile(path: string): ParsedPlan | { error: string } {
  if (!existsSync(path)) return { error: `plan file not found: ${path}` };
  const raw = readFileSync(path, "utf8");
  const json = extractJson(raw);
  if (!json || !Array.isArray(json.steps) || json.steps.length === 0) {
    return { error: "plan file has no valid JSON steps block" };
  }
  const steps: PlanStep[] = [];
  for (let i = 0; i < json.steps.length; i++) {
    const s = json.steps[i];
    if (!isPlainObject(s)) return { error: `step ${i + 1} is not an object` };
    steps.push({
      id: num(s.id) ?? i + 1,
      title: str(s.title) ?? `step ${i + 1}`,
      description: str(s.description) ?? "",
      files: Array.isArray(s.files) ? s.files.filter((f): f is string => typeof f === "string") : [],
      testStrategy: str(s.testStrategy) ?? "",
      acceptanceCriteria: str(s.acceptanceCriteria) ?? "",
      status: "pending",
    });
  }
  return { steps, raw };
}

/** Append a human-readable status section to the plan file (auditable history). */
export function appendPlanNote(path: string, note: string): void {
  try {
    appendFileSync(path, `\n\n---\n\n${note}\n`);
  } catch {
    // non-fatal
  }
}

// ---------------------------------------------------------------------------
// Persistence via pi.appendEntry("swarm-state", ...)
// ---------------------------------------------------------------------------

export function persistState(pi: ExtensionAPI, state: SwarmState): void {
  state.updatedAt = new Date().toISOString();
  pi.appendEntry("swarm-state", state);
}

/** Rebuild state from the most recent swarm-state session entry (resume after /reload or restart). */
export function restoreState(sessionManager: { getEntries(): ReadonlyArray<{ type: string; customType?: string; data?: unknown }> }): SwarmState | undefined {
  let found: SwarmState | undefined;
  for (const entry of sessionManager.getEntries()) {
    if (entry.type === "custom" && entry.customType === "swarm-state" && isPlainObject(entry.data)) {
      const d = entry.data;
      if (typeof d.goal === "string" && Array.isArray(d.steps)) {
        found = {
          goal: d.goal,
          phase: (typeof d.phase === "string" ? d.phase : "idle") as SwarmPhase,
          round: num(d.round) ?? 1,
          reviewRounds: num(d.reviewRounds) ?? 0,
          verifyRounds: num(d.verifyRounds) ?? 0,
          planPath: str(d.planPath) ?? null,
          logPath: str(d.logPath) ?? null,
          steps: d.steps.filter(isPlainObject).map((s) => ({
            id: num(s.id) ?? 0,
            title: str(s.title) ?? "",
            description: str(s.description) ?? "",
            files: Array.isArray(s.files) ? s.files.filter((f): f is string => typeof f === "string") : [],
            testStrategy: str(s.testStrategy) ?? "",
            acceptanceCriteria: str(s.acceptanceCriteria) ?? "",
            status: (s.status as PlanStep["status"]) ?? "pending",
            notes: str(s.notes),
          })),
          currentStep: num(d.currentStep) ?? 0,
          testCommand: str(d.testCommand) ?? null,
          failures: Array.isArray(d.failures)
            ? d.failures.filter(isPlainObject).map((f) => ({
                kind: f.kind === "regression" ? ("regression" as const) : ("missing" as const),
                detail: str(f.detail) ?? "",
              }))
            : [],
          startedAt: str(d.startedAt) ?? "",
          updatedAt: str(d.updatedAt) ?? "",
        };
      }
    }
  }
  return found;
}

export function newSwarmState(goal: string, cwd: string): SwarmState {
  mkdirSync(join(cwd, "plans"), { recursive: true });
  return {
    goal,
    phase: "planning",
    round: 1,
    reviewRounds: 0,
    verifyRounds: 0,
    planPath: null,
    logPath: null,
    steps: [],
    currentStep: 0,
    testCommand: detectTestCommand(cwd),
    failures: [],
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export function truncateHead(text: string, maxChars = 2000): string {
  if (text.length <= maxChars) return text;
  const keep = Math.floor(maxChars / 2);
  return text.slice(0, keep) + `\n…[${text.length - 2 * keep} chars elided]…\n` + text.slice(-keep);
}
