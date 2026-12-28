export type Role = "admin" | "member" | "viewer";

export interface User {
  id: string;
  email: string;
  displayName: string;
  role: Role;
}

export interface InvoiceSummary {
  userId: string;
  amountCents: number;
  currency: "USD" | "EUR";
}
