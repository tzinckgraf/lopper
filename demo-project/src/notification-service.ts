import { formatUserBadge, getUserById } from "./user-repo";

export function buildWelcomeEmail(userId: string): string {
  const user = getUserById(userId);
  return `Welcome, ${formatUserBadge(user)}!`;
}
