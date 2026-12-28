import type { Role, User } from "./models";
import { getUserById } from "./user-repo";

export function canAccessAdminPanel(userId: string): boolean {
  const user: User = getUserById(userId);
  const allowed: Role = "admin";
  return user.role === allowed;
}
