-- CreateTable
CREATE TABLE "Outbox" (
    "id" TEXT NOT NULL,
    "queue" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "claimedUntil" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,

    CONSTRAINT "Outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PollerCursor" (
    "name" TEXT NOT NULL,
    "cursor" TEXT,
    "lastRunAt" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastFetched" INTEGER NOT NULL DEFAULT 0,
    "lastIngested" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PollerCursor_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "PlexaiUserSnapshot" (
    "plexaiUserId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "status" TEXT,
    "plan" TEXT,
    "planEndsAt" TIMESTAMP(3),
    "firstLoginAt" TIMESTAMP(3),
    "lastLoginAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    "remoteUpdatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlexaiUserSnapshot_pkey" PRIMARY KEY ("plexaiUserId")
);

-- CreateIndex
CREATE INDEX "Outbox_sentAt_createdAt_idx" ON "Outbox"("sentAt", "createdAt");

-- CreateIndex
CREATE INDEX "PlexaiUserSnapshot_lastLoginAt_idx" ON "PlexaiUserSnapshot"("lastLoginAt");

-- CreateIndex
CREATE INDEX "PlexaiUserSnapshot_email_idx" ON "PlexaiUserSnapshot"("email");

