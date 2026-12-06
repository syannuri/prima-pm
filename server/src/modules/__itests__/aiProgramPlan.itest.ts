import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { hashPassword } from '../../lib/password.js';
import { proposeProgramPlan } from '../aiActions/aiActions.service.js';
import { decideApproval } from '../approval/approval.service.js';

// Program/portfolio autopilot (Phase 3) — Anett composes ONE plan whose steps span SEVERAL projects of
// a program (EXECUTE_PROGRAM_PLAN), cleared by ONE union approval (the PM of every touched project +
// ADMIN). Like Stage C, proposeProgramPlan does NOT call the LLM (the plan arrives as params). Runs
// with MULTITENANCY_ENFORCE=false, so PROJECT_PM resolves via project.pmUserId and ADMIN via User.role.

let adminId: string, pmAId: string, pmBId: string;
let programId: string;
let projectAId: string, projectBId: string, strayProjectId: string;
let taskAId: string, taskBId: string;
let noProgTenantProjectId: string, noProgProgramId: string;
let prevKey: string | undefined;

beforeAll(async () => {
  const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT LIKE '_prisma%'`;
  if (tables.length) await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((x) => `"${x.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);

  prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';

  const admin = await prisma.user.create({ data: { name: 'PP Admin', email: 'pp-admin@corp.test', role: 'ADMIN', passwordHash: await hashPassword('Admin-Pass-1'), isActive: true } });
  const pmA = await prisma.user.create({ data: { name: 'PP PM A', email: 'pp-pma@corp.test', role: 'PROJECT_MANAGER', passwordHash: await hashPassword('Pm-Pass-1'), isActive: true } });
  const pmB = await prisma.user.create({ data: { name: 'PP PM B', email: 'pp-pmb@corp.test', role: 'PROJECT_MANAGER', passwordHash: await hashPassword('Pm-Pass-2'), isActive: true } });
  adminId = admin.id; pmAId = pmA.id; pmBId = pmB.id;

  // A tenant opted into all three gates (actions → autopilot → program autopilot).
  const tenant = await prisma.tenant.create({ data: { name: 'PP Tenant', slug: 'pp-tenant', aiActionsEnabled: true, aiAutopilotEnabled: true, aiProgramAutopilotEnabled: true } });
  const program = await prisma.program.create({ data: { name: 'PP Program', code: 'PRG', tenantId: tenant.id } });
  programId = program.id;
  const projectA = await prisma.project.create({ data: { code: 'PRG-A', name: 'Program Proj A', status: 'IN_PROGRESS', deliveryApproach: 'PREDICTIVE', pmUserId: pmA.id, tenantId: tenant.id, programId: program.id } });
  const projectB = await prisma.project.create({ data: { code: 'PRG-B', name: 'Program Proj B', status: 'IN_PROGRESS', deliveryApproach: 'PREDICTIVE', pmUserId: pmB.id, tenantId: tenant.id, programId: program.id } });
  // A project in the SAME tenant but NOT part of the program — exercises the membership guard.
  const stray = await prisma.project.create({ data: { code: 'PRG-X', name: 'Not In Program', status: 'IN_PROGRESS', deliveryApproach: 'PREDICTIVE', pmUserId: pmA.id, tenantId: tenant.id } });
  projectAId = projectA.id; projectBId = projectB.id; strayProjectId = stray.id;
  taskAId = (await prisma.task.create({ data: { projectId: projectAId, wbsCode: '1', name: 'A Design', planStart: new Date('2030-02-01'), planEnd: new Date('2030-02-06'), progressPct: 0 } })).id;
  taskBId = (await prisma.task.create({ data: { projectId: projectBId, wbsCode: '1', name: 'B Design', planStart: new Date('2030-02-01'), planEnd: new Date('2030-02-06'), progressPct: 0 } })).id;

  // A tenant with autopilot but NOT program autopilot — exercises the stronger gate (403).
  const tNo = await prisma.tenant.create({ data: { name: 'PP NoProg', slug: 'pp-noprog', aiActionsEnabled: true, aiAutopilotEnabled: true, aiProgramAutopilotEnabled: false } });
  const prNo = await prisma.program.create({ data: { name: 'NoProg Program', code: 'NPG', tenantId: tNo.id } });
  noProgProgramId = prNo.id;
  noProgTenantProjectId = (await prisma.project.create({ data: { code: 'NPG-A', name: 'NoProg Proj', status: 'IN_PROGRESS', deliveryApproach: 'PREDICTIVE', pmUserId: pmA.id, tenantId: tNo.id, programId: prNo.id } })).id;
});

afterAll(async () => {
  if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
});

beforeEach(async () => {
  await prisma.approvalRequest.deleteMany({});
  await prisma.approvalWorkflow.deleteMany({});
  await prisma.aiActionProposal.deleteMany({});
  await prisma.risk.deleteMany({});
  for (const [pid, tid] of [[projectAId, taskAId], [projectBId, taskBId]] as const) {
    await prisma.baselineVersion.deleteMany({ where: { projectId: pid } });
    await prisma.task.deleteMany({ where: { projectId: pid, id: { not: tid } } });
    await prisma.task.update({ where: { id: tid }, data: { planStart: new Date('2030-02-01'), planEnd: new Date('2030-02-06'), baselineStart: null, baselineFinish: null, progressPct: 0 } });
    await prisma.project.update({ where: { id: pid }, data: { baselineLockedAt: null, baselineLockedById: null } });
  }
});

const reqFor = (proposalId: string) => prisma.approvalRequest.findFirst({ where: { entityId: proposalId } });
const step = (projectId: string, actionType: string, params: unknown, rationale?: string) => ({ projectId, actionType, params, rationale });

describe('Program autopilot — cross-project AI plans (EXECUTE_PROGRAM_PLAN)', () => {
  it('503 when the global gate is off (ANTHROPIC_API_KEY unset)', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    await expect(proposeProgramPlan({ programId, goal: 'anything', steps: [step(projectAId, 'TIDY_SCHEDULE', { mode: 'push' })] }, pmAId))
      .rejects.toMatchObject({ statusCode: 503 });
    process.env.ANTHROPIC_API_KEY = 'test-key';
  });

  it('403 when the tenant enabled autopilot but NOT program autopilot (stronger opt-in)', async () => {
    await expect(proposeProgramPlan({ programId: noProgProgramId, goal: 'nope', steps: [step(noProgTenantProjectId, 'TIDY_SCHEDULE', { mode: 'push' })] }, pmAId))
      .rejects.toMatchObject({ statusCode: 403 });
  });

  it('400 on an empty plan (no steps)', async () => {
    await expect(proposeProgramPlan({ programId, goal: 'empty', steps: [] }, pmAId))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  it('400 when a step targets a project NOT in the named program', async () => {
    await expect(proposeProgramPlan({ programId, goal: 'stray', steps: [
      step(projectAId, 'TIDY_SCHEDULE', { mode: 'push' }),
      step(strayProjectId, 'TIDY_SCHEDULE', { mode: 'push' }),
    ] }, pmAId)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('400 when a step tries to nest a plan (no recursion)', async () => {
    await expect(proposeProgramPlan({ programId, goal: 'nested', steps: [
      step(projectAId, 'EXECUTE_PLAN', { goal: 'x', steps: [] }),
    ] }, pmAId)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('a cross-project plan ALWAYS routes to ONE approval; approving applies every step across both projects', async () => {
    const { id, applied, routed } = await proposeProgramPlan({ programId, goal: 'align the program', steps: [
      step(projectAId, 'RESCHEDULE_TASK', { taskId: taskAId, startDate: '2030-04-01' }, 'shift A'),
      step(projectBId, 'CREATE_RISK', { title: 'Program-wide dependency risk', probabilityScore: 3, impactScore: 3 }, 'log on B'),
    ] }, pmAId);
    expect(applied).toBe(false);
    expect(routed).toBe(true);

    // The proposal is anchored at the first touched project (A) and scoped to the program.
    const proposal = await prisma.aiActionProposal.findUnique({ where: { id } });
    expect(proposal?.projectId).toBe(projectAId);
    expect(proposal?.programId).toBe(programId);

    // Nothing applied yet.
    expect((await prisma.task.findUnique({ where: { id: taskAId } }))?.planStart.toISOString().slice(0, 10)).toBe('2030-02-01');
    expect(await prisma.risk.count({ where: { projectId: projectBId } })).toBe(0);

    const req = await reqFor(id);
    await decideApproval(req!.id, adminId, 'APPROVED');
    expect((await prisma.aiActionProposal.findUnique({ where: { id } }))?.status).toBe('APPLIED');
    // Both projects' steps landed.
    expect((await prisma.task.findUnique({ where: { id: taskAId } }))?.planStart.toISOString().slice(0, 10)).toBe('2030-04-01');
    expect((await prisma.risk.findFirst({ where: { projectId: projectBId } }))?.title).toBe('Program-wide dependency risk');
  });

  it('union routing: the PM of a NON-anchor touched project (B) may approve the whole plan', async () => {
    const { id } = await proposeProgramPlan({ programId, goal: 'union', steps: [
      step(projectAId, 'RESCHEDULE_TASK', { taskId: taskAId, startDate: '2030-05-01' }),
      step(projectBId, 'RESCHEDULE_TASK', { taskId: taskBId, startDate: '2030-05-01' }),
    ] }, pmAId);
    const req = await reqFor(id);
    // pmB is the PM of project B (a touched project), NOT the anchor (A) — union routing makes B eligible.
    await decideApproval(req!.id, pmBId, 'APPROVED');
    expect((await prisma.aiActionProposal.findUnique({ where: { id } }))?.status).toBe('APPLIED');
    expect((await prisma.task.findUnique({ where: { id: taskBId } }))?.planStart.toISOString().slice(0, 10)).toBe('2030-05-01');
  });

  it('a LOCKED touched project applies its schedule steps under that project\'s OWN controlled re-baseline', async () => {
    await prisma.project.update({ where: { id: projectBId }, data: { baselineLockedAt: new Date(), baselineLockedById: pmBId } });
    const versionsBeforeB = await prisma.baselineVersion.count({ where: { projectId: projectBId } });
    const versionsBeforeA = await prisma.baselineVersion.count({ where: { projectId: projectAId } });

    const { id } = await proposeProgramPlan({ programId, goal: 'recover across program', steps: [
      step(projectAId, 'RESCHEDULE_TASK', { taskId: taskAId, startDate: '2031-01-01' }),
      step(projectBId, 'RESCHEDULE_TASK', { taskId: taskBId, startDate: '2031-02-01' }),
    ] }, pmAId);
    const req = await reqFor(id);
    await decideApproval(req!.id, adminId, 'APPROVED');
    expect((await prisma.aiActionProposal.findUnique({ where: { id } }))?.status).toBe('APPLIED');

    // B was locked → its moved task is re-baselined and B captured exactly one new revision; it stayed locked.
    const movedB = await prisma.task.findUnique({ where: { id: taskBId } });
    expect(movedB!.planStart.toISOString().slice(0, 10)).toBe('2031-02-01');
    expect(movedB!.baselineStart?.getTime()).toBe(movedB!.planStart.getTime());
    expect((await prisma.project.findUnique({ where: { id: projectBId } }))!.baselineLockedAt).not.toBeNull();
    expect(await prisma.baselineVersion.count({ where: { projectId: projectBId } })).toBe(versionsBeforeB + 1);
    // A was unlocked → applied directly, no new revision captured for A.
    expect((await prisma.task.findUnique({ where: { id: taskAId } }))?.planStart.toISOString().slice(0, 10)).toBe('2031-01-01');
    expect(await prisma.baselineVersion.count({ where: { projectId: projectAId } })).toBe(versionsBeforeA);
  });

  it('stop-on-first-failure: a failing step aborts the plan (FAILED, note names the project + step)', async () => {
    const { id } = await proposeProgramPlan({ programId, goal: 'will fail', steps: [
      step(projectAId, 'RESCHEDULE_TASK', { taskId: taskAId, startDate: '2030-06-01' }),
      step(projectBId, 'RESCHEDULE_TASK', { taskId: '00000000-0000-0000-0000-000000000000', startDate: '2030-07-01' }),
    ] }, pmAId);
    const req = await reqFor(id);
    await decideApproval(req!.id, adminId, 'APPROVED');
    const failed = await prisma.aiActionProposal.findUnique({ where: { id } });
    expect(failed?.status).toBe('FAILED');
    expect(failed?.failureNote).toContain('PRG-B'); // project label in the note
  });

  it('rejecting a routed program plan marks it REJECTED and applies nothing', async () => {
    const { id } = await proposeProgramPlan({ programId, goal: 'should not run', steps: [
      step(projectBId, 'CREATE_RISK', { title: 'Nope program risk', probabilityScore: 2, impactScore: 2 }),
    ] }, pmAId);
    const req = await reqFor(id);
    await decideApproval(req!.id, adminId, 'REJECTED');
    expect((await prisma.aiActionProposal.findUnique({ where: { id } }))?.status).toBe('REJECTED');
    expect(await prisma.risk.count({ where: { projectId: projectBId, title: 'Nope program risk' } })).toBe(0);
  });
});
