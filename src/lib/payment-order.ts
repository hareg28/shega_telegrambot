import type { PaymentMethod, Prisma } from "@prisma/client";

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
  const orders = await tx.paymentOrder.findMany({
    select: { orderNumber: true },
  });
  const maxSequence = orders.reduce((max, order) => {
    const match = order.orderNumber.match(/^PO-(\d+)$/i);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);

  return tx.paymentOrder.create({
    data: {
      orderNumber: `PO-${String(maxSequence + 1).padStart(3, "0")}`,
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
