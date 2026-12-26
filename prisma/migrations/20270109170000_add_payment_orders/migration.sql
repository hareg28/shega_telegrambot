CREATE TABLE "PaymentOrder" (
    "id" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "supplierName" TEXT NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "paymentReference" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentOrder_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PaymentOrder_orderNumber_key" ON "PaymentOrder"("orderNumber");
CREATE INDEX "PaymentOrder_method_createdAt_idx" ON "PaymentOrder"("method", "createdAt");

ALTER TABLE "PurchaseRequest" ADD COLUMN "paymentOrderNumber" TEXT;

ALTER TABLE "PaymentOrder"
ADD CONSTRAINT "PaymentOrder_createdById_fkey"
FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
