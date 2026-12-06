import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { runWithTenant, runAsSystem } from '../../lib/tenant/context.js';
import { backfillDefaultTenant } from '../../lib/tenant/backfill.js';
import { wipeDb } from '../../test/tenancy.harness.js';
import { __setEmbedder } from '../../lib/embeddings.js';
import { __resetPgvectorProbe, pgvectorAvailable } from '../../lib/pgvector.js';
import { reindexProject } from '../assistant/chunkIndex.service.js';
import { retrieveChunks } from '../assistant/knowledge.service.js';

// P4 — native pgvector ANN retrieval. A deterministic 1024-dim (voyage-3 width) embedder maps text to a
// sum of one-hot word buckets, so cosine ranks by shared vocabulary WITHOUT a key/network — real enough
// for the HNSW index + `<=>` operator to order hits. Verifies the embedding column is populated on
// reindex, that ANN returns the content-matching chunk, and that scoping holds (tenant + accessible set).

const DIM = 1024;
function embed1024(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  for (const w of new Set(text.toLowerCase().match(/[a-z]{3,}/g) ?? [])) {
    let h = 0; for (let i = 0; i < w.length; i++) h = (h * 31 + w.charCodeAt(i)) >>> 0;
    v[h % DIM] += 1;
  }
  return v;
}
const fakeEmbedder = { async embed(texts: string[]) { return texts.map(embed1024); } };

let prevFlag: string | undefined;
let prevKey: string | undefined;
let tid = '', otherTid = '';
let netProjectId = '', hrProjectId = '';

beforeAll(async () => {
  prevFlag = process.env.MULTITENANCY_ENFORCE; process.env.MULTITENANCY_ENFORCE = 'true';
  prevKey = process.env.VOYAGE_API_KEY; process.env.VOYAGE_API_KEY = 'test-voyage-key'; // arm embeddingsEnabled()
  __setEmbedder(fakeEmbedder);
  __resetPgvectorProbe();
  await wipeDb();
  await backfillDefaultTenant(prisma);
  tid = (await prisma.tenant.create({ data: { slug: 'pgv', name: 'Pgv' } })).id;
  otherTid = (await prisma.tenant.create({ data: { slug: 'pgv2', name: 'Pgv2' } })).id;

  await runWithTenant(tid, async () => {
    const pm = await prisma.user.create({ data: { name: 'pm', email: 'pm@pgv.test', role: 'PROJECT_MANAGER', passwordHash: 'x', isActive: true } });
    const net = await prisma.project.create({ data: { code: 'PGV-NET', name: 'Network Rollout' }, select: { id: true } });
    const hr = await prisma.project.create({ data: { code: 'PGV-HR', name: 'Payroll Revamp' }, select: { id: true } });
    netProjectId = net.id; hrProjectId = hr.id;
    // Two risks with sharply different vocabulary so a query clearly favours one project's chunk.
    await prisma.risk.create({ data: { projectId: netProjectId, code: 'R-N', title: 'Fibre backbone congestion', description: 'Backbone fibre congestion throttles switch throughput', probabilityScore: 4, impactScore: 4, riskScore: 16, severity: 'HIGH', probabilityPct: 0.6, impactCostIdr: 1, emv: 1 }, select: { id: true } });
    await prisma.risk.create({ data: { projectId: hrProjectId, code: 'R-H', title: 'Payroll tax miscalculation', description: 'Payroll tax bracket miscalculation causes salary errors', probabilityScore: 3, impactScore: 3, riskScore: 9, severity: 'MEDIUM', probabilityPct: 0.4, impactCostIdr: 1, emv: 1 }, select: { id: true } });
    await reindexProject(netProjectId);
    await reindexProject(hrProjectId);
  });
});

afterAll(async () => {
  __setEmbedder(null);
  __resetPgvectorProbe();
  if (prevKey === undefined) delete process.env.VOYAGE_API_KEY; else process.env.VOYAGE_API_KEY = prevKey;
  if (prevFlag === undefined) delete process.env.MULTITENANCY_ENFORCE; else process.env.MULTITENANCY_ENFORCE = prevFlag;
});

describe('pgvector ANN retrieval', () => {
  it('the extension is available on the test DB (sanity — else this suite tests the fallback)', async () => {
    __resetPgvectorProbe();
    expect(await pgvectorAvailable()).toBe(true);
  });

  it('reindex populates the native embedding column (not just the JSON vector)', async () => {
    const rows = await runAsSystem(() => prisma.$queryRawUnsafe<{ n: bigint }[]>(
      'SELECT count(*)::bigint AS n FROM "ChunkEmbedding" WHERE "projectId" = $1 AND embedding IS NOT NULL', netProjectId));
    expect(Number(rows[0].n)).toBeGreaterThan(0);
  });

  it('ANN returns the content-matching chunk and ranks it top across accessible projects', async () => {
    const { mode, hits } = await runWithTenant(tid, () => retrieveChunks('fibre backbone congestion throughput', [netProjectId, hrProjectId]));
    expect(mode).toBe('semantic');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].code).toBe('PGV-NET');
    expect(hits[0].entityType).toBe('risk');
    // The HR risk, if present at all, must rank below the network one for this query.
    expect(hits.every((h) => h.score <= hits[0].score)).toBe(true);
  });

  it('a payroll query favours the HR project instead', async () => {
    const { hits } = await runWithTenant(tid, () => retrieveChunks('payroll tax bracket salary errors', [netProjectId, hrProjectId]));
    expect(hits[0]?.code).toBe('PGV-HR');
  });

  it('scopes to the passed accessible set (no leak from a project not in the list)', async () => {
    const { hits } = await runWithTenant(tid, () => retrieveChunks('fibre backbone congestion', [hrProjectId]));
    expect(hits.every((h) => h.code !== 'PGV-NET')).toBe(true);
  });

  it('returns nothing for another tenant querying these project ids (tenant scope in raw SQL)', async () => {
    const { hits } = await runWithTenant(otherTid, () => retrieveChunks('fibre backbone congestion', [netProjectId, hrProjectId]));
    expect(hits).toEqual([]);
  });
});
