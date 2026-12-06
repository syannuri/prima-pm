-- Anett P4 — native pgvector ANN for chunk RAG.
-- PREREQUISITE (run ONCE per database as a SUPERUSER, NOT part of this migration because
-- `migrate deploy` runs as the app role which is not superuser):
--     CREATE EXTENSION IF NOT EXISTS vector;
-- (LAN prima_pm + prima_pm_test already done; VPS must run it before deploying this migration.)
--
-- Adds a native vector(1024) copy of ChunkEmbedding.vector (voyage-3 width) + an HNSW cosine index so
-- retrieval ranks in-DB (ORDER BY embedding <=> q) instead of loading every chunk vector into Node.
-- The column is NULLABLE: existing/unbackfilled rows and the brute-force fallback keep working.

ALTER TABLE "ChunkEmbedding" ADD COLUMN "embedding" vector(1024);

CREATE INDEX "ChunkEmbedding_embedding_hnsw_idx" ON "ChunkEmbedding" USING hnsw ("embedding" vector_cosine_ops);
