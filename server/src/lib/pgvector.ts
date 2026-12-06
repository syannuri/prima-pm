import { prisma } from './prisma.js';

// P4 — pgvector helpers shared by the chunk index (write) and chunk retrieval (read).
//
// The native `ChunkEmbedding.embedding vector(1024)` column is a DERIVED CACHE of the plain-JSON
// `vector` column: retrieval ranks in-DB via an HNSW index when the extension is present, and falls
// back to Node brute-force over `vector` when it is not (e.g. VPS before pgvector is installed). A
// process-memoized probe decides which path to take — the answer can't change at runtime.

let probe: boolean | null = null;

export async function pgvectorAvailable(): Promise<boolean> {
  if (probe !== null) return probe;
  try {
    const rows = await prisma.$queryRawUnsafe<unknown[]>("select 1 from pg_extension where extname = 'vector'");
    probe = rows.length > 0;
  } catch {
    probe = false;
  }
  return probe;
}

// Tests reset the memoized probe so they can exercise both the ANN and the fallback path.
export function __resetPgvectorProbe(): void { probe = null; }

// Render a number[] as a pgvector text literal ('[0.1,0.2,…]') for a `$n::vector` cast. Non-finite
// components are coerced to 0 so a bad embedding can never produce invalid SQL.
export function toVectorLiteral(v: number[]): string {
  return `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(',')}]`;
}
