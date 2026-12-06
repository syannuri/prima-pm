-- Anett Phase 3 — program/portfolio autopilot.
-- Tenant opt-in (stronger than aiAutopilotEnabled) + a nullable program anchor on AI proposals so a
-- single cross-project plan can be scoped to one program while still anchored at a lead project.

ALTER TABLE "Tenant" ADD COLUMN "aiProgramAutopilotEnabled" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "AiActionProposal" ADD COLUMN "programId" TEXT;

CREATE INDEX "AiActionProposal_programId_idx" ON "AiActionProposal"("programId");

ALTER TABLE "AiActionProposal" ADD CONSTRAINT "AiActionProposal_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE SET NULL ON UPDATE CASCADE;
