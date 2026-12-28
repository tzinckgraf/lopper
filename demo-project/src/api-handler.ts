import { canAccessAdminPanel } from "./auth-service";
import { buildMonthlyInvoice } from "./billing-service";
import { buildWelcomeEmail } from "./notification-service";
import { getUserById } from "./user-repo";

export interface DashboardResponse {
  userId: string;
  isAdmin: boolean;
  welcomeBanner: string;
  invoiceTotalCents: number;
}

export function handleDashboardRequest(requestedUserId: string): DashboardResponse {
  const user = getUserById(requestedUserId);
  const userIdCopy: string = user.id;
  const invoice = buildMonthlyInvoice(userIdCopy, 4900);
  return {
    userId: userIdCopy,
    isAdmin: canAccessAdminPanel(userIdCopy),
    welcomeBanner: buildWelcomeEmail(userIdCopy),
    invoiceTotalCents: invoice.amountCents,
  };
}
