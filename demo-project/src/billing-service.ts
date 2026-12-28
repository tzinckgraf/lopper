import type { InvoiceSummary } from "./models";
import { getUserById } from "./user-repo";

export function buildMonthlyInvoice(userId: string, amountCents: number): InvoiceSummary {
  const user = getUserById(userId);
  return {
    userId: user.id,
    amountCents,
    currency: "USD",
  };
}
