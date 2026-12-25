-- The hourly maintenance sweeps filter Invoice on (status, expiresAt): expire
-- stale PENDING rows, delete EXPIRED rows past retention. Without this they
-- scan the whole table once few rows are left to match.
-- CreateIndex
CREATE INDEX "Invoice_status_expiresAt_idx" ON "Invoice"("status", "expiresAt");

-- The invoice lookup searches attempts by payment hash alone; the existing
-- unique index leads with walletId and cannot serve it.
-- CreateIndex
CREATE INDEX "CardPaymentAttempt_paymentHash_idx" ON "CardPaymentAttempt"("paymentHash");

-- Every query that names paymentHash is answered by the unique index on that
-- column, and nothing filters WithdrawLink by walletId alone.
-- DropIndex
DROP INDEX "WithdrawLink_walletId_paymentHash_idx";
