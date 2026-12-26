CREATE TABLE "PettyCashOrder" (
    "id" TEXT NOT NULL,
    "poiNumber" TEXT NOT NULL,
    "purchaserId" TEXT NOT NULL,
    "total" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PettyCashOrder_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PettyCashOrder_poiNumber_key" ON "PettyCashOrder"("poiNumber");
CREATE INDEX "PettyCashOrder_purchaserId_idx" ON "PettyCashOrder"("purchaserId");

ALTER TABLE "PurchaseRequest" ADD COLUMN "pettyCashOrderId" TEXT;
CREATE INDEX "PurchaseRequest_pettyCashOrderId_idx" ON "PurchaseRequest"("pettyCashOrderId");

ALTER TABLE "PettyCashOrder"
ADD CONSTRAINT "PettyCashOrder_purchaserId_fkey"
FOREIGN KEY ("purchaserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PurchaseRequest"
ADD CONSTRAINT "PurchaseRequest_pettyCashOrderId_fkey"
FOREIGN KEY ("pettyCashOrderId") REFERENCES "PettyCashOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
