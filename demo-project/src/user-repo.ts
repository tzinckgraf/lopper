import { executeHeavyOrmQuery } from "./heavy-orm";
import type { User } from "./models";

/**
 * Notice: `heavy-orm` is used inside the function body, NOT in the exported signature!
 * When Oxc generates `user-repo.d.ts`, `import { executeHeavyOrmQuery } from "./heavy-orm"`
 * is completely stripped out!
 */
export function getUserById(id: string): User {
  const row = executeHeavyOrmQuery(
    "users",
    { where: { id }, limit: 1 },
    {
      id,
      email: `${id}@example.com`,
      displayName: `User ${id}`,
      role: "member" as const,
    }
  );
  return row.payload;
}

export function formatUserBadge(user: User): string {
  return `[${user.role.toUpperCase()}] ${user.displayName} <${user.email}>`;
}
