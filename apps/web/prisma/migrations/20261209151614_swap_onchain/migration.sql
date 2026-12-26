-- AlterTable
ALTER TABLE "Swap" ADD COLUMN     "bip21" TEXT,
ADD COLUMN     "network" TEXT NOT NULL DEFAULT 'lightning',
ADD COLUMN     "payinAddress" TEXT,
ALTER COLUMN "bolt11" DROP NOT NULL;
