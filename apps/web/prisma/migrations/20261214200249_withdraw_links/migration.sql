-- CreateEnum
CREATE TYPE "WithdrawLinkStatus" AS ENUM ('ACTIVE', 'PENDING', 'PAID', 'REVOKED');

-- CreateTable
CREATE TABLE "WithdrawLink" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "amountSats" INTEGER NOT NULL,
    "description" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenEnc" TEXT NOT NULL,
    "status" "WithdrawLinkStatus" NOT NULL DEFAULT 'ACTIVE',
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "paymentHash" TEXT,
    "bolt11" TEXT,
    "claimedAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "preimage" TEXT,
    "feesPaidSats" INTEGER,
    "lastError" TEXT,
    "nextReconcileAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WithdrawLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WithdrawLink_tokenHash_key" ON "WithdrawLink"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "WithdrawLink_paymentHash_key" ON "WithdrawLink"("paymentHash");

-- CreateIndex
CREATE INDEX "WithdrawLink_userId_createdAt_idx" ON "WithdrawLink"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "WithdrawLink_walletId_paymentHash_idx" ON "WithdrawLink"("walletId", "paymentHash");

-- AddForeignKey
ALTER TABLE "WithdrawLink" ADD CONSTRAINT "WithdrawLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
