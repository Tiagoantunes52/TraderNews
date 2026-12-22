-- Source document link for alerts that are about one (8-K filings).
ALTER TABLE "Alert" ADD COLUMN "url" TEXT;

-- CreateTable
CREATE TABLE "Filing" (
    "id" TEXT NOT NULL,
    "stockId" TEXT NOT NULL,
    "accession" TEXT NOT NULL,
    "form" TEXT NOT NULL,
    "items" TEXT[],
    "acceptedAt" TIMESTAMP(3) NOT NULL,
    "url" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Filing_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Filing_stockId_accession_key" ON "Filing"("stockId", "accession");

-- CreateIndex
CREATE INDEX "Filing_stockId_acceptedAt_idx" ON "Filing"("stockId", "acceptedAt");

-- AddForeignKey
ALTER TABLE "Filing" ADD CONSTRAINT "Filing_stockId_fkey" FOREIGN KEY ("stockId") REFERENCES "Stock"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Enable Row Level Security with no policies: denies the Supabase Data API by default,
-- like every other table (see 20260606190323_harden_rls_policies). Prisma connects as
-- `postgres` (bypassrls), so the app is unaffected.
ALTER TABLE "Filing" ENABLE ROW LEVEL SECURITY;
