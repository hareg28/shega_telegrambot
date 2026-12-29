import type { PaymentMethod, Prisma } from "@prisma/client";

const prefixByMethod: Record<PaymentMethod, string> = {
  CASH: "PO1",
  CHECK: "PO2",
  CARD: "PO3",
};

export async function createPaymentOrder(
  tx: Prisma.TransactionClient,
  input: {
    method: PaymentMethod;
    supplierName: string;
    total: number;
    withholdingAmount: number;
    netAmount: number;
    paymentReference?: string | null;
    createdById: string;
  }
) {
  const prefix = prefixByMethod[input.method];
  const orders = await tx.paymentOrder.findMany({
    where: { method: input.method },
    select: { orderNumber: true },
  });
  const maxSequence = orders.reduce((max, order) => {
    const match = order.orderNumber.match(new RegExp(`^${prefix}-(\\d+)$`));
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);

  return tx.paymentOrder.create({
    data: {
      orderNumber: `${prefix}-${String(maxSequence + 1).padStart(4, "0")}`,
      method: input.method,
      supplierName: input.supplierName,
      total: input.total,
      withholdingAmount: input.withholdingAmount,
      netAmount: input.netAmount,
      paymentReference: input.paymentReference || null,
      createdById: input.createdById,
    },
  });
}
