import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { AppError, BadRequest, Forbidden, NotFound } from '../../lib/errors.js';
import { getTenantStore } from '../../lib/tenant/context.js';
import { aiEnabled } from '../../lib/ai.js';
import { createNotification } from '../notification/notification.service.js';
import { createRisk } from '../risk/risk.service.js';
import { setTaskProgress, applyAutoSchedule, updateTask, createTask, addDependency, updateDependency, deleteDependency } from '../schedule/schedule.service.js';
import { DEPENDENCY_TYPES } from '../schedule/schedule.schemas.js';
import { applyScheduleDraft, ApplyScheduleDraftSchema, type DraftEdit } from '../schedule/scheduleSuggest.service.js';
import { createChangeRequest } from '../charter/charter.service.js';
import { startApproval, resolveWorkflow, createWorkflow } from '../approval/approval.service.js';
import { RISK_KINDS, RESPONSE_STRATEGIES } from '../risk/risk.schemas.js';
import { recordBaseline } from './aiActionOutcomes.service.js';
import { updateDirectLine, addDirectLine, addIndirectLine } from '../cost/cost.service.js';
import { MATERIAL_TYPES, INDIRECT_TYPES } from '../cost/cost.schemas.js';
import { applyBaselineLock } from '../projects/baseline.service.js';

// =====================================================================
// Stage C — semi-autonomous AI actions.
//
// The AI DRAFTS a concrete, whitelisted write; it is persisted as an AiActionProposal and routed
// through the EXISTING approval engine (as an AI_ACTION entity). A human approver clears it, and
// only THEN does the real, audited service run — with the approver as the actor. The AI never
// touches the DB. Advisory + human-in-the-loop + dormant-by-default, exactly like the read-only AI
// features, but now the human's click EXECUTES rather than just informs.
//
// Gating is stronger than the other AI features: global env (ANTHROPIC_API_KEY) AND a SEPARATE
// per-tenant opt-in (Tenant.aiActionsEnabled) — a tenant must explicitly consent to AI-drafted
// change actions, distinct from enabling the narrative/advisory features (aiNarrativeEnabled).
// =====================================================================

export const AI_ACTION_TYPES = [
  'CREATE_RISK', 'UPDATE_TASK_PROGRESS', 'CREATE_CHANGE_REQUEST', 'TIDY_SCHEDULE', 'REASSIGN_MANPOWER',
  // Gantt-editing family (Fase 2) — reschedule a task, edit a dependency link, add a task.
  'RESCHEDULE_TASK', 'EDIT_DEPENDENCY', 'CREATE_TASK', 'ADD_WBS_PACKAGE',
  // Cost family — add ONE budget line, or generate a WHOLE budget (fills an empty Cost tab).
  'CREATE_COST_ITEM', 'GENERATE_COST_BUDGET',
  // Autopilot (multi-step) — one ordered PLAN of several of the above actions, run as one unit.
  'EXECUTE_PLAN',
  // Program/portfolio autopilot (Phase 3) — one ordered PLAN whose steps may touch SEVERAL projects of
  // a program, run as one unit and cleared by ONE union approval.
  'EXECUTE_PROGRAM_PLAN',
] as const;
export type AiActionType = (typeof AI_ACTION_TYPES)[number];

// The action types a plan STEP may hold — every action except the two plan wrappers themselves (a
// plan, single- or multi-project, can never nest another plan).
const PLAN_WRAPPER_TYPES = ['EXECUTE_PLAN', 'EXECUTE_PROGRAM_PLAN'] as const;
type PlanWrapperType = (typeof PLAN_WRAPPER_TYPES)[number];
export const PLAN_STEP_TYPES = AI_ACTION_TYPES.filter(
  (t) => !(PLAN_WRAPPER_TYPES as readonly string[]).includes(t),
) as Exclude<AiActionType, PlanWrapperType>[];
export type PlanStepType = (typeof PLAN_STEP_TYPES)[number];

const MS_PER_DAY = 86_400_000;

// Qualitative score (1-5) → probability fraction, mirroring the risk-suggest bulk-create mapping.
// EMV impact is left at 0 for the PM to refine (same as AiRiskSuggest); the score drives the matrix.
const SCORE_TO_PCT: Record<number, number> = { 1: 0.1, 2: 0.3, 3: 0.5, 4: 0.7, 5: 0.9 };

// ---- Per-action parameter schemas (narrow; the AI must fit inside these) -------------------------

const createRiskParams = z.object({
  title: z.string().min(3).max(200),
  description: z.string().max(4000).optional(),
  category: z.string().max(120).optional(),
  kind: z.enum(RISK_KINDS).default('THREAT'),
  probabilityScore: z.coerce.number().int().min(1).max(5),
  impactScore: z.coerce.number().int().min(1).max(5),
  responseStrategy: z.enum(RESPONSE_STRATEGIES).optional(),
});

const updateTaskProgressParams = z.object({
  taskId: z.string().uuid(),
  progressPct: z.coerce.number().min(0).max(100),
});

const createChangeRequestParams = z.object({
  title: z.string().min(3).max(160),
  description: z.string().min(5).max(4000),
  chargeable: z.boolean().default(false),
  amountIdr: z.coerce.number().nonnegative().optional(),
  magnitude: z.enum(['MINOR', 'MAJOR']).default('MINOR'),
  impactAreas: z.array(z.enum(['CHARTER', 'COST', 'SCHEDULE', 'RESOURCE', 'QUALITY', 'RISK'])).min(1),
}).refine((d) => !d.chargeable || (d.amountIdr != null && d.amountIdr > 0), {
  message: 'A chargeable change request needs an amount greater than zero',
});

const tidyScheduleParams = z.object({
  mode: z.enum(['push', 'asap']).default('push'),
});

// Reassign a task's manpower line from an over-allocated resource to a lighter-loaded one. Moves the
// capacity load AND recomputes cost from the new resource's rate (a budget edit → requires an
// unlocked baseline; on a locked project the executor fails cleanly with that message).
const reassignManpowerParams = z.object({
  costItemId: z.string().uuid(),
  toResourceId: z.string().uuid(),
});

// Plan-date bounds mirror the schedule schemas' DoS guard (a single request must not spin the
// working-day walker for billions of iterations on the shared server).
const PLAN_MIN = new Date('2000-01-01T00:00:00.000Z');
const PLAN_MAX = new Date('2100-12-31T00:00:00.000Z');
const planDate = () => z.coerce.date().min(PLAN_MIN, 'date is out of the supported range').max(PLAN_MAX, 'date is out of the supported range');
const DUR_MAX = 3650; // ≤10 years, matches the scheduler's lag cap

// Move a task on the Gantt: new start and/or new end (or a duration in calendar days). When only a
// new start is given the existing duration is preserved. propagate (default true) runs the push-only
// auto-scheduler afterwards so dependent tasks shift to keep the network valid.
const rescheduleTaskParams = z.object({
  taskId: z.string().uuid(),
  startDate: planDate().optional(),
  endDate: planDate().optional(),
  durationDays: z.coerce.number().int().min(0).max(DUR_MAX).optional(),
  propagate: z.boolean().default(true),
}).refine((d) => d.startDate != null || d.endDate != null || d.durationDays != null, {
  message: 'Give at least one of startDate, endDate or durationDays',
});

// Add / edit / remove a dependency link. Update & remove identify the link by dependencyId OR by the
// predecessor→successor task pair (the AI knows task ids from get_schedule_detail, not link ids).
const editDependencyParams = z.object({
  op: z.enum(['add', 'update', 'remove']),
  predecessorTaskId: z.string().uuid().optional(),
  successorTaskId: z.string().uuid().optional(),
  dependencyId: z.string().uuid().optional(),
  type: z.enum(DEPENDENCY_TYPES).optional(),
  lagDays: z.coerce.number().int().min(-DUR_MAX).max(DUR_MAX).optional(),
}).refine(
  (d) => d.op !== 'add' || (d.predecessorTaskId != null && d.successorTaskId != null),
  { message: 'add needs predecessorTaskId and successorTaskId' },
).refine(
  (d) => d.op === 'add' || d.dependencyId != null || (d.predecessorTaskId != null && d.successorTaskId != null),
  { message: 'update/remove needs dependencyId or the predecessor+successor pair' },
);

// Create a new work package / milestone. startDate is required; end defaults to start + duration
// (calendar days, default 1) or equals start for a milestone.
const createTaskParams = z.object({
  name: z.string().min(2).max(200),
  parentTaskId: z.string().uuid().optional(),
  startDate: planDate(),
  endDate: planDate().optional(),
  durationDays: z.coerce.number().int().min(0).max(DUR_MAX).optional(),
  isMilestone: z.boolean().default(false),
});

// ---- Cost family ---------------------------------------------------------------------------------

// Sane upper bounds so one line can't carry an absurd amount (defensive; the human still approves).
const COST_QTY_MAX = 1_000_000;
const COST_UNIT_MAX = 1e15;
const COST_MANDAYS_MAX = 100_000;

// One budget line. `kind` picks the branch; only that branch's fields are required (superRefine). A
// MANPOWER line MUST reference a pooled resourceId so the rate/role/label are INHERITED (Anett never
// invents a rate). MATERIAL is any non-manpower direct type (priced qty×unitCost). INDIRECT is an
// overhead line (flat amount). OTHER types need a subCategory.
const createCostItemParams = z.object({
  kind: z.enum(['MANPOWER', 'MATERIAL', 'INDIRECT']),
  // manpower
  resourceId: z.string().uuid().optional(),
  planMandays: z.coerce.number().positive().max(COST_MANDAYS_MAX).optional(),
  taskId: z.string().uuid().optional(),
  // material (direct, non-manpower)
  materialType: z.enum(MATERIAL_TYPES).optional(),
  label: z.string().min(1).max(200).optional(),
  qty: z.coerce.number().positive().max(COST_QTY_MAX).optional(),
  unitCost: z.coerce.number().nonnegative().max(COST_UNIT_MAX).optional(),
  // indirect (overhead)
  indirectType: z.enum(INDIRECT_TYPES).optional(),
  description: z.string().min(1).max(300).optional(),
  amount: z.coerce.number().nonnegative().max(COST_UNIT_MAX).optional(),
  // required when the chosen material/indirect type is OTHER
  subCategory: z.string().max(120).optional(),
}).superRefine((d, ctx) => {
  const need = (path: string, msg: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message: msg });
  if (d.kind === 'MANPOWER') {
    if (!d.resourceId) need('resourceId', 'Manpower needs a pooled resourceId (rate is inherited)');
    if (d.planMandays == null) need('planMandays', 'Manpower needs planMandays');
  } else if (d.kind === 'MATERIAL') {
    if (!d.materialType) need('materialType', 'Material needs a type');
    if (!d.label) need('label', 'Material needs a label');
    if (d.qty == null) need('qty', 'Material needs qty');
    if (d.unitCost == null) need('unitCost', 'Material needs unitCost');
    if (d.materialType === 'OTHER' && !d.subCategory?.trim()) need('subCategory', 'Specify the category for OTHER');
  } else {
    if (!d.indirectType) need('indirectType', 'Indirect needs a type');
    if (!d.description) need('description', 'Indirect needs a description');
    if (d.amount == null) need('amount', 'Indirect needs an amount');
    if (d.indirectType === 'OTHER' && !d.subCategory?.trim()) need('subCategory', 'Specify the category for OTHER');
  }
});
type CreateCostItemInput = z.infer<typeof createCostItemParams>;

// Apply ONE cost line via the audited cost services (which recompute the baseline BAC per row). Shared
// by CREATE_COST_ITEM and each item of GENERATE_COST_BUDGET.
async function applyCostItem(projectId: string, p: CreateCostItemInput, actorId: string): Promise<void> {
  if (p.kind === 'MANPOWER') {
    await addDirectLine(projectId, { type: 'MANPOWER', resourceId: p.resourceId, planMandays: p.planMandays, taskId: p.taskId }, actorId);
  } else if (p.kind === 'MATERIAL') {
    await addDirectLine(projectId, { type: p.materialType!, label: p.label, qty: p.qty, unitCost: p.unitCost, subCategory: p.subCategory }, actorId);
  } else {
    await addIndirectLine(projectId, { type: p.indirectType!, description: p.description!, amount: p.amount!, subCategory: p.subCategory }, actorId);
  }
}

// A whole budget = an ordered list of cost lines applied as one unit (fills an empty Cost tab).
const generateCostBudgetParams = z.object({
  items: z.array(createCostItemParams).min(1).max(60),
});
type GenerateCostBudgetInput = z.infer<typeof generateCostBudgetParams>;

// Reschedule ONE existing task by date/duration via the audited updateTask (full-replace: carry every
// field forward, override only the dates; preserve the owner set). Shared by RESCHEDULE_TASK and the
// edits[] of ADD_WBS_PACKAGE. Does NOT propagate — the caller decides.
export async function rescheduleOne(projectId: string, edit: { taskId: string; startDate?: Date; endDate?: Date; durationDays?: number }, actorId: string): Promise<void> {
  const t = await prisma.task.findFirst({ where: { id: edit.taskId, projectId } });
  if (!t) throw BadRequest('Task not found on this project');
  const planStart = edit.startDate ?? t.planStart;
  let planEnd: Date;
  if (edit.endDate) planEnd = edit.endDate;
  else if (edit.durationDays != null) planEnd = new Date(planStart.getTime() + edit.durationDays * MS_PER_DAY);
  else planEnd = new Date(planStart.getTime() + (t.planEnd.getTime() - t.planStart.getTime())); // preserve duration
  if (planEnd.getTime() < planStart.getTime()) throw BadRequest('The task would end before it starts');
  await updateTask(projectId, edit.taskId, {
    name: t.name, wbsCode: t.wbsCode, description: t.description, deliverable: t.deliverable,
    acceptanceCriteria: t.acceptanceCriteria, parentTaskId: t.parentTaskId,
    planStart, planEnd, actualStart: t.actualStart, actualFinish: t.actualFinish,
    picUserId: t.picUserId, picResourceId: t.picResourceId,
    progressPct: t.progressPct, weight: t.weight == null ? null : Number(t.weight),
    isMilestone: t.isMilestone, sortOrder: t.sortOrder,
  }, actorId);
}

// ---- Autopilot (multi-step) plan schema ----------------------------------------------------------

// Per-step parameter schemas, keyed by action type — the SAME narrow schemas the single-action
// registry uses, so a plan step can never smuggle in a shape the executor would reject. EXECUTE_PLAN
// is deliberately absent (a plan cannot nest a plan).
const STEP_PARAM_SCHEMAS: Record<PlanStepType, z.ZodTypeAny> = {
  CREATE_RISK: createRiskParams,
  UPDATE_TASK_PROGRESS: updateTaskProgressParams,
  CREATE_CHANGE_REQUEST: createChangeRequestParams,
  TIDY_SCHEDULE: tidyScheduleParams,
  REASSIGN_MANPOWER: reassignManpowerParams,
  RESCHEDULE_TASK: rescheduleTaskParams,
  EDIT_DEPENDENCY: editDependencyParams,
  CREATE_TASK: createTaskParams,
  ADD_WBS_PACKAGE: ApplyScheduleDraftSchema,
  CREATE_COST_ITEM: createCostItemParams,
  GENERATE_COST_BUDGET: generateCostBudgetParams,
};

// One ordered step: a whitelisted action + its params (validated against that action's own schema) +
// an optional short justification. params is kept as raw JSON here (z.unknown) and RE-PARSED by the
// executor at run time so coercion/defaults apply identically to a single action.
const planStepSchema = z.object({
  actionType: z.enum(PLAN_STEP_TYPES as [PlanStepType, ...PlanStepType[]]),
  params: z.unknown(),
  rationale: z.string().max(2000).optional(),
}).superRefine((step, ctx) => {
  const schema = STEP_PARAM_SCHEMAS[step.actionType];
  const parsed = schema.safeParse(step.params);
  if (!parsed.success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['params'], message: `invalid parameters for ${step.actionType}` });
  }
});
export type PlanStep = z.infer<typeof planStepSchema>;

// Cap steps so one plan can't fan out into an unbounded batch of writes / re-baselines.
const MAX_PLAN_STEPS = 12;

// A whole autopilot plan: a human-readable goal + 1..MAX_PLAN_STEPS ordered steps. Stored verbatim in
// the proposal params and executed in order (stop-on-first-failure) by the EXECUTE_PLAN executor.
const executePlanParams = z.object({
  goal: z.string().min(3).max(400),
  steps: z.array(planStepSchema).min(1).max(MAX_PLAN_STEPS),
});
export type ExecutePlanParams = z.infer<typeof executePlanParams>;

// True when every step of a validated plan is schedule-editing family (the only actions that
// direct-apply on an unlocked baseline). Used to decide a plan's routing: an all-schedule plan may
// direct-apply just like a single schedule edit; a plan touching risk/CR/etc. always routes so a
// human still signs off on those non-schedule writes.
function planIsAllScheduleFamily(params: unknown): boolean {
  const parsed = executePlanParams.safeParse(params);
  if (!parsed.success) return false;
  return parsed.data.steps.every((s) => DIRECT_APPLY_WHEN_UNLOCKED.has(s.actionType as AiActionType));
}

// ---- Program/portfolio autopilot (Phase 3) -------------------------------------------------------

// One step of a PROGRAM plan: a single-project step (the SAME whitelisted actions + narrow param
// schemas as EXECUTE_PLAN) but tagged with the project it runs against, so one plan can fan across
// several projects of a program. params is kept raw and RE-PARSED by the executor, identically to a
// single action.
const programPlanStepSchema = z.object({
  projectId: z.string().min(1),
  actionType: z.enum(PLAN_STEP_TYPES as [PlanStepType, ...PlanStepType[]]),
  params: z.unknown(),
  rationale: z.string().max(2000).optional(),
}).superRefine((step, ctx) => {
  const parsed = STEP_PARAM_SCHEMAS[step.actionType].safeParse(step.params);
  if (!parsed.success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['params'], message: `invalid parameters for ${step.actionType}` });
  }
});
export type ProgramPlanStep = z.infer<typeof programPlanStepSchema>;

// A program plan spans projects, so allow more steps than a single-project plan — but still bounded so
// one approval can't fan out into an unbounded batch of writes / per-project re-baselines.
const MAX_PROGRAM_PLAN_STEPS = 24;

// A whole program/portfolio plan: a goal + the anchoring program + 1..MAX ordered cross-project steps.
// Stored verbatim in the proposal params; the executor groups steps by project and runs each group in
// order (stop-on-first-failure).
const executeProgramPlanParams = z.object({
  goal: z.string().min(3).max(400),
  programId: z.string().min(1),
  steps: z.array(programPlanStepSchema).min(1).max(MAX_PROGRAM_PLAN_STEPS),
});
export type ExecuteProgramPlanParams = z.infer<typeof executeProgramPlanParams>;

// The distinct, de-duplicated project ids a validated program plan touches (preserves first-seen
// order). Drives union approval routing (Fase 2) and per-project execution grouping (Fase 3).
export function programPlanTouchedProjectIds(params: unknown): string[] {
  const parsed = executeProgramPlanParams.safeParse(params);
  if (!parsed.success) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of parsed.data.steps) {
    if (seen.has(s.projectId)) continue;
    seen.add(s.projectId);
    out.push(s.projectId);
  }
  return out;
}

// ---- The action registry: schema + human describe + audited executor -----------------------------

interface ActionDef<P> {
  schema: z.ZodType<P>;
  // Short human phrase for the inbox / notifications (embedded as "{describe} on <project> …").
  describe: (params: P) => Promise<string>;
  // Runs the REAL write via the existing audited service, with the approver as actor.
  execute: (projectId: string, params: P, actorId: string) => Promise<void>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const REGISTRY: Record<AiActionType, ActionDef<any>> = {
  CREATE_RISK: {
    schema: createRiskParams,
    describe: async (p: z.infer<typeof createRiskParams>) =>
      `an AI-proposed action (create risk "${p.title}", P${p.probabilityScore}×I${p.impactScore})`,
    execute: async (projectId, p: z.infer<typeof createRiskParams>, actorId) => {
      await createRisk(projectId, {
        title: p.title,
        description: p.description,
        category: p.category,
        kind: p.kind,
        status: 'IDENTIFIED',
        probabilityScore: p.probabilityScore,
        impactScore: p.impactScore,
        probabilityPct: SCORE_TO_PCT[p.probabilityScore] ?? 0.5,
        impactCostIdr: 0,
        responseStrategy: p.responseStrategy,
        includeInReserve: true,
      }, actorId);
    },
  },
  UPDATE_TASK_PROGRESS: {
    schema: updateTaskProgressParams,
    describe: async (p: z.infer<typeof updateTaskProgressParams>) => {
      const task = await prisma.task.findFirst({ where: { id: p.taskId }, select: { name: true } });
      return `an AI-proposed action (set "${task?.name ?? 'a task'}" progress to ${p.progressPct}%)`;
    },
    execute: async (projectId, p: z.infer<typeof updateTaskProgressParams>, actorId) => {
      await setTaskProgress(projectId, p.taskId, p.progressPct, actorId);
    },
  },
  CREATE_CHANGE_REQUEST: {
    schema: createChangeRequestParams,
    describe: async (p: z.infer<typeof createChangeRequestParams>) =>
      `an AI-proposed action (draft change request "${p.title}")`,
    execute: async (projectId, p: z.infer<typeof createChangeRequestParams>, actorId) => {
      await createChangeRequest(projectId, {
        title: p.title,
        description: p.description,
        chargeable: p.chargeable,
        amountIdr: p.amountIdr,
        magnitude: p.magnitude,
        impactAreas: p.impactAreas,
      }, actorId);
    },
  },
  TIDY_SCHEDULE: {
    schema: tidyScheduleParams,
    describe: async (p: z.infer<typeof tidyScheduleParams>) =>
      `an AI-proposed action (tidy the schedule, ${p.mode === 'asap' ? 'compact/ASAP' : 'push-only'})`,
    execute: async (projectId, p: z.infer<typeof tidyScheduleParams>, actorId) => {
      await applyAutoSchedule(projectId, { dryRun: false, actorId, mode: p.mode });
    },
  },
  REASSIGN_MANPOWER: {
    schema: reassignManpowerParams,
    describe: async (p: z.infer<typeof reassignManpowerParams>) => {
      const line = await prisma.costItemDirect.findFirst({ where: { id: p.costItemId }, select: { label: true, task: { select: { name: true } } } });
      const res = await prisma.resource.findFirst({ where: { id: p.toResourceId }, select: { name: true } });
      return `an AI-proposed action (reassign "${line?.task?.name ?? line?.label ?? 'manpower'}" to ${res?.name ?? 'a resource'})`;
    },
    execute: async (projectId, p: z.infer<typeof reassignManpowerParams>, actorId) => {
      const line = await prisma.costItemDirect.findFirst({
        where: { id: p.costItemId, projectId, type: 'MANPOWER' },
        select: { id: true, planMandays: true, taskId: true },
      });
      if (!line) throw BadRequest('Manpower line not found on this project');
      const res = await prisma.resource.findFirst({ where: { id: p.toResourceId }, select: { id: true } });
      if (!res) throw BadRequest('Target resource not found');
      // resourceId given → the server fills role/rate/label; preserve mandays + task link.
      await updateDirectLine(projectId, line.id, {
        type: 'MANPOWER', resourceId: p.toResourceId, planMandays: Number(line.planMandays), taskId: line.taskId ?? undefined,
      }, actorId);
    },
  },
  RESCHEDULE_TASK: {
    schema: rescheduleTaskParams,
    describe: async (p: z.infer<typeof rescheduleTaskParams>) => {
      const task = await prisma.task.findFirst({ where: { id: p.taskId }, select: { name: true } });
      return `an AI-proposed action (reschedule "${task?.name ?? 'a task'}")`;
    },
    execute: async (projectId, p: z.infer<typeof rescheduleTaskParams>, actorId) => {
      await rescheduleOne(projectId, p, actorId);
      if (p.propagate) await applyAutoSchedule(projectId, { dryRun: false, actorId, mode: 'push' });
    },
  },
  EDIT_DEPENDENCY: {
    schema: editDependencyParams,
    describe: async (p: z.infer<typeof editDependencyParams>) =>
      `an AI-proposed action (${p.op} a task dependency)`,
    execute: async (projectId, p: z.infer<typeof editDependencyParams>, actorId) => {
      if (p.op === 'add') {
        await addDependency(projectId, p.successorTaskId!, { predecessorId: p.predecessorTaskId!, type: p.type ?? 'FS', lagDays: p.lagDays ?? 0 }, actorId);
        return;
      }
      // Resolve the link id from the pair when not given directly.
      let depId = p.dependencyId ?? null;
      if (!depId) {
        const dep = await prisma.taskDependency.findFirst({
          where: { predecessorId: p.predecessorTaskId, successorId: p.successorTaskId, predecessor: { projectId } },
          select: { id: true },
        });
        if (!dep) throw BadRequest('No dependency found between those tasks');
        depId = dep.id;
      }
      if (p.op === 'remove') { await deleteDependency(projectId, depId, actorId); return; }
      // update — type & lagDays are both required by the edit; fall back to the stored values.
      const cur = await prisma.taskDependency.findFirst({ where: { id: depId, predecessor: { projectId } }, select: { type: true, lagDays: true } });
      if (!cur) throw BadRequest('Dependency not found on this project');
      await updateDependency(projectId, depId, { type: p.type ?? cur.type, lagDays: p.lagDays ?? cur.lagDays }, actorId);
    },
  },
  CREATE_TASK: {
    schema: createTaskParams,
    describe: async (p: z.infer<typeof createTaskParams>) =>
      `an AI-proposed action (add ${p.isMilestone ? 'milestone' : 'task'} "${p.name}")`,
    execute: async (projectId, p: z.infer<typeof createTaskParams>, actorId) => {
      const planStart = p.startDate;
      const planEnd = p.isMilestone
        ? planStart
        : p.endDate ?? new Date(planStart.getTime() + (p.durationDays ?? 1) * MS_PER_DAY);
      if (planEnd.getTime() < planStart.getTime()) throw BadRequest('The task would end before it starts');
      await createTask(projectId, {
        name: p.name, parentTaskId: p.parentTaskId,
        planStart, planEnd, progressPct: 0, isMilestone: p.isMilestone, sortOrder: 0,
      }, actorId);
    },
  },
  // A persona/scope-aware WBS package: append new phases/tasks (applyScheduleDraft) AND optionally
  // reschedule existing tasks (edits[]), applied as ONE change. On a LOCKED/active project this routes
  // to approval and finalizeProposal wraps the whole execute in the controlled re-baseline.
  ADD_WBS_PACKAGE: {
    schema: ApplyScheduleDraftSchema,
    describe: async (p: z.infer<typeof ApplyScheduleDraftSchema>) => {
      const tasks = p.phases.reduce((n, ph) => n + ph.tasks.length, 0);
      const edits = p.edits?.length ?? 0;
      return `an AI-proposed action (add ${tasks} task(s) in ${p.phases.length} phase(s)${edits ? ` + reschedule ${edits}` : ''})`;
    },
    execute: async (projectId, p: z.infer<typeof ApplyScheduleDraftSchema>, actorId) => {
      // Append the new phases/tasks (applyScheduleDraft ignores `edits` — we apply those below).
      await applyScheduleDraft(projectId, { phases: p.phases, edits: p.edits }, p.startDate, actorId,
        { link: p.link, fit: p.fit, level: p.level, assign: p.assign });
      for (const e of (p.edits ?? []) as DraftEdit[]) await rescheduleOne(projectId, e, actorId);
    },
  },
  // Cost — add ONE budget line (manpower/material/indirect). Recomputes the baseline BAC per row.
  CREATE_COST_ITEM: {
    schema: createCostItemParams,
    describe: async (p: CreateCostItemInput) => {
      if (p.kind === 'MANPOWER') {
        const r = p.resourceId ? await prisma.resource.findFirst({ where: { id: p.resourceId }, select: { name: true } }) : null;
        return `an AI-proposed action (add manpower budget for ${r?.name ?? 'a resource'}, ${p.planMandays} mandays)`;
      }
      if (p.kind === 'MATERIAL') return `an AI-proposed action (add budget line "${p.label}", ${p.qty}×${p.unitCost})`;
      return `an AI-proposed action (add indirect cost "${p.description}", ${p.amount})`;
    },
    execute: async (projectId, p: CreateCostItemInput, actorId) => {
      await applyCostItem(projectId, p, actorId);
    },
  },
  // Cost — generate a WHOLE budget as one unit: several lines applied in order (fills an empty Cost tab).
  // Stop-on-first-failure with a per-item index in the error, mirroring EXECUTE_PLAN.
  GENERATE_COST_BUDGET: {
    schema: generateCostBudgetParams,
    describe: async (p: GenerateCostBudgetInput) => `an AI-proposed action (generate a budget of ${p.items.length} line${p.items.length === 1 ? '' : 's'})`,
    execute: async (projectId, p: GenerateCostBudgetInput, actorId) => {
      for (let i = 0; i < p.items.length; i++) {
        try {
          await applyCostItem(projectId, p.items[i], actorId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'failed';
          throw new Error(`cost line ${i + 1}/${p.items.length}: ${msg}`);
        }
      }
    },
  },
  // Autopilot (multi-step): run an ordered list of the above actions as ONE unit. Stop-on-first-failure
  // — a failing step aborts the plan and its 1-based index/type is surfaced in the error (→ failureNote),
  // leaving earlier steps applied (same per-call transaction model as single actions). When the plan
  // touches the schedule on a LOCKED project, the WHOLE step loop runs inside a SINGLE controlled
  // re-baseline (unlock once → apply all → re-baseline changed tasks → re-lock once). EXECUTE_PLAN is
  // NOT in DIRECT_APPLY_WHEN_UNLOCKED, so finalizeProposal runs this executor directly and lets the plan
  // manage its own re-baseline (avoiding a double unlock).
  EXECUTE_PLAN: {
    schema: executePlanParams,
    describe: async (p: ExecutePlanParams) =>
      `an AI autopilot plan: "${p.goal}" (${p.steps.length} step${p.steps.length === 1 ? '' : 's'})`,
    execute: async (projectId, p: ExecutePlanParams, actorId) => {
      const runSteps = async () => {
        for (let i = 0; i < p.steps.length; i++) {
          const s = p.steps[i];
          const def = actionDef(s.actionType); // never EXECUTE_PLAN — the step schema forbids nesting
          const parsed = def.schema.safeParse(s.params);
          if (!parsed.success) throw new Error(`step ${i + 1}/${p.steps.length} (${s.actionType}): invalid parameters`);
          try {
            await def.execute(projectId, parsed.data, actorId);
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'execution failed';
            throw new Error(`step ${i + 1}/${p.steps.length} (${s.actionType}): ${msg}`);
          }
        }
      };
      const hasScheduleStep = p.steps.some((s) => DIRECT_APPLY_WHEN_UNLOCKED.has(s.actionType as AiActionType));
      if (hasScheduleStep && (await isBaselineLocked(projectId))) {
        await runWithControlledRebaseline(projectId, `AI autopilot plan (approved): ${p.goal}`.slice(0, 180), actorId, runSteps);
      } else {
        await runSteps();
      }
    },
  },
  // Program/portfolio autopilot (multi-PROJECT): run an ordered plan whose steps span several projects
  // of a program as ONE unit. Steps are grouped by project (preserving the plan's order within each
  // project) and each project's group runs in sequence; a group that touches the schedule on a LOCKED
  // project is wrapped in THAT project's own single controlled re-baseline. Stop-on-first-failure — the
  // first failing step aborts the whole plan and its project + 1-based index/type surface in the error
  // (→ failureNote). Earlier steps stay applied (per-call transaction model, as EXECUTE_PLAN). ALWAYS
  // routes to approval (never direct-applies), so a human still signs off on a cross-project batch.
  EXECUTE_PROGRAM_PLAN: {
    schema: executeProgramPlanParams,
    describe: async (p: ExecuteProgramPlanParams) => {
      const projects = programPlanTouchedProjectIds(p);
      return `an AI program autopilot plan: "${p.goal}" (${p.steps.length} step${p.steps.length === 1 ? '' : 's'} across ${projects.length} project${projects.length === 1 ? '' : 's'})`;
    },
    execute: async (_anchorProjectId, p: ExecuteProgramPlanParams, actorId) => {
      // Group steps by project, preserving each step's 1-based index within the whole plan (for error
      // messages) and the plan's order within a project.
      const byProject = new Map<string, { idx: number; step: ProgramPlanStep }[]>();
      p.steps.forEach((step, idx) => {
        const arr = byProject.get(step.projectId) ?? [];
        arr.push({ idx, step });
        byProject.set(step.projectId, arr);
      });
      for (const projectId of programPlanTouchedProjectIds(p)) {
        const group = byProject.get(projectId) ?? [];
        const proj = await prisma.project.findFirst({ where: { id: projectId }, select: { code: true, name: true } });
        const plabel = proj?.code ?? proj?.name ?? projectId;
        const runGroup = async () => {
          for (const { idx, step } of group) {
            const def = actionDef(step.actionType); // never a plan wrapper — the step schema forbids nesting
            const parsed = def.schema.safeParse(step.params);
            if (!parsed.success) throw new Error(`[${plabel}] step ${idx + 1}/${p.steps.length} (${step.actionType}): invalid parameters`);
            try {
              await def.execute(projectId, parsed.data, actorId);
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'execution failed';
              throw new Error(`[${plabel}] step ${idx + 1}/${p.steps.length} (${step.actionType}): ${msg}`);
            }
          }
        };
        const hasScheduleStep = group.some(({ step }) => DIRECT_APPLY_WHEN_UNLOCKED.has(step.actionType as AiActionType));
        if (hasScheduleStep && (await isBaselineLocked(projectId))) {
          await runWithControlledRebaseline(projectId, `AI program plan (approved): ${p.goal}`.slice(0, 180), actorId, runGroup);
        } else {
          await runGroup();
        }
      }
    },
  },
};

function actionDef(actionType: string): ActionDef<unknown> {
  const def = REGISTRY[actionType as AiActionType];
  if (!def) throw BadRequest(`Unknown AI action type "${actionType}"`);
  return def;
}

// A DB-free human label for a stored proposal — used for list surfaces where doing per-row name
// lookups (as the richer REGISTRY.describe does) would fan out into many queries. Best-effort: an
// unrecognised type or bad params degrades to a generic phrase.
function describeRow(actionType: string, params: unknown): string {
  const def = REGISTRY[actionType as AiActionType];
  const parsed = def?.schema.safeParse(params);
  if (!def || !parsed?.success) return 'an AI-proposed action';
  const p = parsed.data as Record<string, unknown>;
  switch (actionType as AiActionType) {
    case 'CREATE_RISK': return `create risk "${p.title}" (P${p.probabilityScore}×I${p.impactScore})`;
    case 'UPDATE_TASK_PROGRESS': return `set a task's progress to ${p.progressPct}%`;
    case 'CREATE_CHANGE_REQUEST': return `draft change request "${p.title}"`;
    case 'TIDY_SCHEDULE': return `tidy the schedule (${p.mode === 'asap' ? 'compact/ASAP' : 'push-only'})`;
    case 'REASSIGN_MANPOWER': return 'reassign a task\'s manpower to another resource';
    case 'RESCHEDULE_TASK': return 'reschedule a task on the Gantt';
    case 'EDIT_DEPENDENCY': return `${String(p.op)} a task dependency`;
    case 'CREATE_TASK': return `add ${p.isMilestone ? 'milestone' : 'task'} "${p.name}"`;
    case 'ADD_WBS_PACKAGE': {
      const tasks = Array.isArray(p.phases) ? p.phases.reduce((n: number, ph: { tasks?: unknown[] }) => n + (ph.tasks?.length ?? 0), 0) : 0;
      const edits = Array.isArray(p.edits) ? p.edits.length : 0;
      return `add a WBS package (${tasks} task(s)${edits ? ` + reschedule ${edits}` : ''})`;
    }
    case 'CREATE_COST_ITEM': {
      if (p.kind === 'MANPOWER') return `add a manpower budget line (${p.planMandays} mandays)`;
      if (p.kind === 'MATERIAL') return `add budget line "${p.label}"`;
      return `add indirect cost "${p.description}"`;
    }
    case 'GENERATE_COST_BUDGET': {
      const items = Array.isArray(p.items) ? p.items.length : 0;
      return `generate a budget (${items} line${items === 1 ? '' : 's'})`;
    }
    case 'EXECUTE_PLAN': {
      const steps = Array.isArray(p.steps) ? p.steps.length : 0;
      const goal = typeof p.goal === 'string' ? p.goal : 'a goal';
      return `run an autopilot plan for "${goal}" (${steps} step${steps === 1 ? '' : 's'})`;
    }
    case 'EXECUTE_PROGRAM_PLAN': {
      const stepsArr = Array.isArray(p.steps) ? (p.steps as { projectId?: unknown }[]) : [];
      const projects = new Set(stepsArr.map((s) => s.projectId).filter(Boolean)).size;
      const goal = typeof p.goal === 'string' ? p.goal : 'a goal';
      return `run a program autopilot plan for "${goal}" (${stepsArr.length} step${stepsArr.length === 1 ? '' : 's'} across ${projects} project${projects === 1 ? '' : 's'})`;
    }
    default: return 'an AI-proposed action';
  }
}

// ---- Gating -------------------------------------------------------------------------------------

// Env + per-tenant aiActionsEnabled. Drives the client's show/hide of the propose buttons.
export async function aiActionsAvailableForProject(projectId: string): Promise<boolean> {
  if (!aiEnabled()) return false;
  const proj = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: { tenantId: true, tenant: { select: { aiActionsEnabled: true } } },
  });
  if (!proj) return false;
  const hasTenant = Boolean(getTenantStore()?.tenantId || proj.tenantId);
  return hasTenant ? proj.tenant?.aiActionsEnabled === true : true;
}

// Throw the right status when actions are off: 503 (env unset) or 403 (tenant not opted in).
async function assertActionsEnabled(projectId: string): Promise<void> {
  if (!aiEnabled()) throw new AppError(503, 'Fitur AI belum dikonfigurasi di server.', 'AI_DISABLED');
  const proj = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: { tenantId: true, tenant: { select: { aiActionsEnabled: true } } },
  });
  if (!proj) throw NotFound('Project not found');
  const hasTenant = Boolean(getTenantStore()?.tenantId || proj.tenantId);
  if (hasTenant && proj.tenant?.aiActionsEnabled !== true) {
    throw Forbidden('Aksi AI belum diaktifkan untuk workspace ini.');
  }
}

// Autopilot (multi-step) needs its OWN opt-in on top of aiActionsEnabled — a stronger consent for
// letting Anett run a whole ordered plan as one unit. Drives the client's show/hide of the autopilot
// affordance (a plan proposal implies both action + autopilot consent).
export async function aiAutopilotAvailableForProject(projectId: string): Promise<boolean> {
  if (!(await aiActionsAvailableForProject(projectId))) return false;
  const proj = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: { tenantId: true, tenant: { select: { aiAutopilotEnabled: true } } },
  });
  if (!proj) return false;
  const hasTenant = Boolean(getTenantStore()?.tenantId || proj.tenantId);
  return hasTenant ? proj.tenant?.aiAutopilotEnabled === true : true;
}

// Gate a plan: it must clear the action gate AND the separate autopilot opt-in. 503 (env) / 403 (tenant).
async function assertAutopilotEnabled(projectId: string): Promise<void> {
  await assertActionsEnabled(projectId); // env + aiActionsEnabled
  const proj = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: { tenantId: true, tenant: { select: { aiAutopilotEnabled: true } } },
  });
  if (!proj) throw NotFound('Project not found');
  const hasTenant = Boolean(getTenantStore()?.tenantId || proj.tenantId);
  if (hasTenant && proj.tenant?.aiAutopilotEnabled !== true) {
    throw Forbidden('Autopilot AI belum diaktifkan untuk workspace ini.');
  }
}

// Program/portfolio autopilot (Phase 3) needs its OWN opt-in on TOP of the autopilot consent — the
// strongest gate, since one approval can drive writes across several projects at once. Keyed on the
// plan's anchor project (its tenant); per-project membership is enforced when the plan is proposed.
export async function aiProgramAutopilotAvailableForProject(projectId: string): Promise<boolean> {
  if (!(await aiAutopilotAvailableForProject(projectId))) return false;
  const proj = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: { tenantId: true, tenant: { select: { aiProgramAutopilotEnabled: true } } },
  });
  if (!proj) return false;
  const hasTenant = Boolean(getTenantStore()?.tenantId || proj.tenantId);
  return hasTenant ? proj.tenant?.aiProgramAutopilotEnabled === true : true;
}

// Gate a program plan: it must clear the action gate, the autopilot opt-in, AND the program-autopilot
// opt-in. 503 (env) / 403 (tenant).
async function assertProgramAutopilotEnabled(projectId: string): Promise<void> {
  await assertAutopilotEnabled(projectId); // env + aiActionsEnabled + aiAutopilotEnabled
  const proj = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: { tenantId: true, tenant: { select: { aiProgramAutopilotEnabled: true } } },
  });
  if (!proj) throw NotFound('Project not found');
  const hasTenant = Boolean(getTenantStore()?.tenantId || proj.tenantId);
  if (hasTenant && proj.tenant?.aiProgramAutopilotEnabled !== true) {
    throw Forbidden('Program Autopilot AI belum diaktifkan untuk workspace ini.');
  }
}

// ---- Default routing ----------------------------------------------------------------------------

// If no AI_ACTION workflow is configured, seed a sensible default so proposals are usable out of the
// box WITHOUT ever auto-applying: one ANY step to the Project PM + any ADMIN. Admins can later edit
// or replace it in Settings → Governance (it's a normal workflow row).
async function ensureAiActionWorkflow(actorId: string): Promise<void> {
  const existing = await resolveWorkflow('AI_ACTION');
  if (existing) return;
  await createWorkflow({
    name: 'Default AI action approval',
    appliesTo: 'AI_ACTION',
    enabled: true,
    steps: [{
      name: 'Review AI action',
      mode: 'ANY',
      approvers: [{ kind: 'PROJECT_PM' }, { kind: 'ROLE', role: 'ADMIN' }],
    }],
  }, actorId);
}

// ---- Propose ------------------------------------------------------------------------------------

export interface ProposeInput { projectId: string; actionType: string; params: unknown; rationale?: string | null; confidence?: string | null }
export interface ProposeResult { id: string; routed: boolean; applied: boolean }

// Fase 3 — the schedule-editing family applies DIRECTLY when the baseline is unlocked (an edit the
// requester could make by hand, done for them on their explicit ask). A locked baseline keeps the
// human-in-the-loop approval route, so a controlled schedule change still goes through a decision.
// Schedule-editing family + cost-line family. Both need an UNLOCKED (combined) baseline: they apply
// directly when the baseline is open, and on a LOCKED/active project they route for approval and are
// applied via the controlled re-baseline (unlock → apply → re-baseline → re-lock).
const DIRECT_APPLY_WHEN_UNLOCKED = new Set<AiActionType>(['RESCHEDULE_TASK', 'EDIT_DEPENDENCY', 'CREATE_TASK', 'TIDY_SCHEDULE', 'ADD_WBS_PACKAGE', 'CREATE_COST_ITEM', 'GENERATE_COST_BUDGET']);

export async function isBaselineLocked(projectId: string): Promise<boolean> {
  const p = await prisma.project.findFirst({ where: { id: projectId }, select: { baselineLockedAt: true } });
  return Boolean(p?.baselineLockedAt);
}

// Validate + persist a proposal, then either apply it directly (schedule-editing family on an
// unlocked baseline) or route it into the approval engine. Returns the proposal id plus:
//   applied=true  → the write already happened (baseline was unlocked)
//   routed=true   → it landed in an approver's inbox (awaiting a human decision)
//   both false    → stored PENDING but no approver was resolvable (a human must fix the workflow)
export async function proposeAction(input: ProposeInput, actorId: string): Promise<ProposeResult> {
  // A program/portfolio plan spans projects and must go through proposeProgramPlan (program-membership
  // validation + anchor + union routing) — never this single-project path.
  if (input.actionType === 'EXECUTE_PROGRAM_PLAN') throw BadRequest('A program plan must be proposed via the program-plan path');
  // A multi-step plan needs the stronger autopilot consent; every other action needs the action gate.
  if (input.actionType === 'EXECUTE_PLAN') await assertAutopilotEnabled(input.projectId);
  else await assertActionsEnabled(input.projectId);
  const def = actionDef(input.actionType);
  const parsed = def.schema.safeParse(input.params);
  if (!parsed.success) throw BadRequest('AI action parameters are invalid', parsed.error.flatten());

  const proposal = await prisma.aiActionProposal.create({
    data: {
      projectId: input.projectId,
      actionType: input.actionType,
      params: parsed.data as object,
      rationale: input.rationale ?? null,
      confidence: input.confidence ?? null,
      proposedById: actorId,
      status: 'PENDING',
    },
  });

  // Direct-apply path — reuse finalizeProposal so the write, APPLIED/FAILED stamping, outcome
  // baseline and failure notice are identical to the approve path. A failed execution surfaces its
  // real reason to the caller (Anett relays it) rather than leaving a silent FAILED row. A plan may
  // direct-apply too, but ONLY when every step is schedule-editing family — a plan that also creates a
  // risk/CR always routes so a human still signs off on those non-schedule writes.
  const canDirectApply = DIRECT_APPLY_WHEN_UNLOCKED.has(input.actionType as AiActionType)
    || (input.actionType === 'EXECUTE_PLAN' && planIsAllScheduleFamily(parsed.data));
  if (canDirectApply && !(await isBaselineLocked(input.projectId))) {
    await finalizeProposal(proposal.id, input.projectId, 'APPROVED', actorId);
    const final = await prisma.aiActionProposal.findUnique({ where: { id: proposal.id }, select: { status: true, failureNote: true } });
    if (final?.status === 'FAILED') throw BadRequest(final.failureNote ?? 'Could not apply the AI action');
    return { id: proposal.id, routed: false, applied: true };
  }

  const payload = { actionType: input.actionType, params: parsed.data, rationale: input.rationale ?? null, requestedById: actorId };
  let started = await startApproval({ entityType: 'AI_ACTION', entityId: proposal.id, projectId: input.projectId, payload }, actorId);
  if (!started) {
    // No AI_ACTION workflow matched → seed the default and route once more.
    await ensureAiActionWorkflow(actorId);
    started = await startApproval({ entityType: 'AI_ACTION', entityId: proposal.id, projectId: input.projectId, payload }, actorId);
  }
  return { id: proposal.id, routed: Boolean(started), applied: false };
}

export interface ProposeProgramPlanInput {
  programId: string;
  goal: string;
  steps: unknown; // raw program-plan steps; validated here against executeProgramPlanParams
  rationale?: string | null;
  confidence?: string | null;
}

// Validate + persist a PROGRAM plan, then ALWAYS route it to ONE union approval — a cross-project
// batch never direct-applies, so a human still signs off even when every touched baseline is open.
// The proposal is filed under an anchor project (the first touched project, for the FK + per-project
// surfaces) but scoped to the program; its approval reaches the PM of EVERY touched project (union
// routing in approval.service). Every touched project must belong to the named program. prisma is
// tenant-scoped (fail-closed), so the program + projects are auto-bounded to the active workspace.
export async function proposeProgramPlan(input: ProposeProgramPlanInput, actorId: string): Promise<ProposeResult> {
  const parsed = executeProgramPlanParams.safeParse({ goal: input.goal, programId: input.programId, steps: input.steps });
  if (!parsed.success) throw BadRequest('AI program plan parameters are invalid', parsed.error.flatten());
  const plan = parsed.data;
  const touched = programPlanTouchedProjectIds(plan);
  if (touched.length === 0) throw BadRequest('A program plan must touch at least one project');

  // Gate on the anchor (first touched project) before any further lookups — fail fast on consent.
  const anchorProjectId = touched[0];
  await assertProgramAutopilotEnabled(anchorProjectId);

  // The program must exist (not archived) and EVERY touched project must belong to it.
  const program = await prisma.program.findFirst({ where: { id: plan.programId, archivedAt: null }, select: { id: true } });
  if (!program) throw NotFound('Program not found');
  const members = await prisma.project.findMany({
    where: { id: { in: touched }, programId: plan.programId, deletedAt: null },
    select: { id: true },
  });
  const memberSet = new Set(members.map((m) => m.id));
  const stray = touched.filter((id) => !memberSet.has(id));
  if (stray.length) throw BadRequest(`A plan step targets a project not in this program: ${stray.join(', ')}`);

  const proposal = await prisma.aiActionProposal.create({
    data: {
      projectId: anchorProjectId,
      programId: plan.programId,
      actionType: 'EXECUTE_PROGRAM_PLAN',
      params: plan as object,
      rationale: input.rationale ?? null,
      confidence: input.confidence ?? null,
      proposedById: actorId,
      status: 'PENDING',
    },
  });

  const payload = { actionType: 'EXECUTE_PROGRAM_PLAN', params: plan, rationale: input.rationale ?? null, requestedById: actorId };
  let started = await startApproval({ entityType: 'AI_ACTION', entityId: proposal.id, projectId: anchorProjectId, payload }, actorId);
  if (!started) {
    // No AI_ACTION workflow matched → seed the default and route once more.
    await ensureAiActionWorkflow(actorId);
    started = await startApproval({ entityType: 'AI_ACTION', entityId: proposal.id, projectId: anchorProjectId, payload }, actorId);
  }
  return { id: proposal.id, routed: Boolean(started), applied: false };
}

// Recent proposals for a project (any status) — drives a small "AI actions" history/status surface.
export async function listProjectProposals(projectId: string) {
  return prisma.aiActionProposal.findMany({
    where: { projectId },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: { id: true, actionType: true, params: true, rationale: true, confidence: true, status: true, failureNote: true, createdAt: true, appliedAt: true },
  });
}

// The proposals the current user RAISED (via Anett), across every project they can access — the
// requester's own tracking surface on the approvals page. AiActionProposal is tenant-scoped, so this
// is auto-bounded to the active workspace. Human label is derived from the row (no extra query).
export async function listMyRaisedProposals(userId: string) {
  const rows = await prisma.aiActionProposal.findMany({
    where: { proposedById: userId },
    orderBy: { createdAt: 'desc' },
    take: 30,
    select: {
      id: true, actionType: true, params: true, rationale: true, status: true, failureNote: true,
      createdAt: true, appliedAt: true,
      project: { select: { id: true, name: true, code: true } },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    actionType: r.actionType,
    label: describeRow(r.actionType, r.params),
    rationale: r.rationale,
    status: r.status,
    failureNote: r.failureNote,
    createdAt: r.createdAt,
    appliedAt: r.appliedAt,
    project: r.project,
  }));
}

// ---- Controlled re-baseline (schedule edits on a LOCKED / active project) -----------------------

// A locked baseline freezes the WBS + schedule, so the schedule-editing family cannot write while a
// project is active. When such an action is APPROVED, we run it as a controlled re-baseline: unlock
// → apply → re-baseline exactly the tasks the change moved (or created) → re-lock, which captures a
// new baseline revision. The human approval IS the authorization, so this needs no separate
// BASELINE_UNLOCK sign-off. Untouched tasks keep their frozen baseline, so their earned-value
// variance is preserved (a surgical re-baseline, not a project-wide reset).

async function snapshotTaskPlans(projectId: string): Promise<Map<string, string>> {
  const tasks = await prisma.task.findMany({ where: { projectId }, select: { id: true, planStart: true, planEnd: true } });
  return new Map(tasks.map((t) => [t.id, `${t.planStart.getTime()}|${t.planEnd.getTime()}`]));
}

// Copy the current plan into the baseline for exactly the tasks whose plan changed or that are new
// (mirrors setScheduleBaseline's baseline*←plan* semantics, but scoped to the touched rows).
async function rebaselineChangedTasks(projectId: string, before: Map<string, string>): Promise<void> {
  const tasks = await prisma.task.findMany({ where: { projectId }, select: { id: true, planStart: true, planEnd: true, weight: true } });
  for (const t of tasks) {
    if (before.get(t.id) === `${t.planStart.getTime()}|${t.planEnd.getTime()}`) continue; // unchanged → keep frozen baseline
    await prisma.task.update({
      where: { id: t.id },
      data: { baselineStart: t.planStart, baselineFinish: t.planEnd, baselineWeight: t.weight },
    });
  }
}

async function runWithControlledRebaseline(
  projectId: string,
  reason: string,
  actorId: string,
  run: () => Promise<void>,
): Promise<void> {
  // Remember the exact prior lock state so a failed apply restores it (no drift, no spurious version).
  const proj = await prisma.project.findUnique({ where: { id: projectId }, select: { baselineLockedAt: true, baselineLockedById: true } });
  const before = await snapshotTaskPlans(projectId);
  await applyBaselineLock(projectId, undefined, actorId, false); // unlock — direct, not routed through approval
  try {
    await run();
    await rebaselineChangedTasks(projectId, before);
    await applyBaselineLock(projectId, reason, actorId, true); // re-lock — captures a new baseline revision
  } catch (err) {
    // Restore the exact prior locked state; do not capture a revision for a change that never landed.
    await prisma.project.update({
      where: { id: projectId },
      data: { baselineLockedAt: proj?.baselineLockedAt ?? new Date(), baselineLockedById: proj?.baselineLockedById ?? actorId },
    });
    throw err;
  }
}

// ---- Finalize (called by approval.finalize on the terminal decision) ----------------------------

// Approved → run the executor with the approver as actor; mark APPLIED, or FAILED if it throws (no
// effect is left half-applied — each executor is a single audited service call/transaction).
// Rejected → mark the proposal declined. Idempotent-ish: only acts on a still-PENDING proposal.
export async function finalizeProposal(
  proposalId: string,
  projectId: string,
  outcome: 'APPROVED' | 'REJECTED',
  actorId: string,
): Promise<void> {
  const proposal = await prisma.aiActionProposal.findFirst({ where: { id: proposalId, projectId } });
  if (!proposal || proposal.status !== 'PENDING') return;

  if (outcome === 'REJECTED') {
    await prisma.aiActionProposal.update({ where: { id: proposalId }, data: { status: 'REJECTED' } });
    return;
  }

  const def = actionDef(proposal.actionType);
  const parsed = def.schema.safeParse(proposal.params);
  if (!parsed.success) {
    await prisma.aiActionProposal.update({ where: { id: proposalId }, data: { status: 'FAILED', failureNote: 'stored parameters no longer valid' } });
    return;
  }
  try {
    // Schedule-editing family on a LOCKED (active) baseline → run it as a controlled re-baseline so
    // the approved change actually lands instead of dead-ending on assertBaselineUnlocked. Every other
    // case (any action on an unlocked baseline, or a non-schedule action) runs the executor directly.
    const isScheduleFamily = DIRECT_APPLY_WHEN_UNLOCKED.has(proposal.actionType as AiActionType);
    if (isScheduleFamily && (await isBaselineLocked(projectId))) {
      await runWithControlledRebaseline(
        projectId,
        `AI schedule change (approved): ${describeRow(proposal.actionType, parsed.data)}`,
        actorId,
        () => def.execute(projectId, parsed.data, actorId),
      );
    } else {
      await def.execute(projectId, parsed.data, actorId);
    }
    const appliedAt = new Date();
    await prisma.aiActionProposal.update({ where: { id: proposalId }, data: { status: 'APPLIED', appliedAt } });
    // Outcome learning — stamp a baseline + schedule measurement. Best-effort; never breaks finalize.
    await recordBaseline({ id: proposalId, actionType: proposal.actionType, projectId }, appliedAt);
  } catch (err) {
    const note = err instanceof Error ? err.message : 'execution failed';
    await prisma.aiActionProposal.update({ where: { id: proposalId }, data: { status: 'FAILED', failureNote: note.slice(0, 500) } });
    // Best-effort heads-up to the proposer that the approved action could not be applied.
    if (proposal.proposedById) {
      await createNotification({
        userId: proposal.proposedById,
        type: 'APPROVAL_APPROVED',
        title: 'AI action could not be applied',
        body: `The approved AI action failed to apply: ${note.slice(0, 200)}`,
        projectId,
      }).catch(() => undefined);
    }
  }
}

// ---- Describe (for the approval engine's entityLabel + the inbox) -------------------------------

// Human phrase for a proposal, resilient to malformed stored params (best-effort).
export async function describeProposal(proposalId: string): Promise<string> {
  const proposal = await prisma.aiActionProposal.findFirst({ where: { id: proposalId } });
  if (!proposal) return 'an AI-proposed action';
  const def = REGISTRY[proposal.actionType as AiActionType];
  if (!def) return 'an AI-proposed action';
  const parsed = def.schema.safeParse(proposal.params);
  if (!parsed.success) return 'an AI-proposed action';
  try {
    return await def.describe(parsed.data);
  } catch {
    return 'an AI-proposed action';
  }
}
