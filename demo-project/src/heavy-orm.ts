/**
 * Simulates a heavy generated ORM / database layer (like @prisma/client)
 * that is ONLY used inside repository implementations—never exposed in public types.
 */
export interface InternalDbRow<T extends Record<string, unknown>> {
  pk: string;
  version: number;
  updatedAtIso: string;
  payload: { [K in keyof T]: T[K] };
}

export interface QueryFilter<T> {
  where: Partial<T>;
  limit?: number;
}

export function executeHeavyOrmQuery<T extends Record<string, unknown>>(
  table: string,
  filter: QueryFilter<T>,
  seed: T
): InternalDbRow<T> {
  return {
    pk: `${table}:${filter.limit ?? 1}`,
    version: 1,
    updatedAtIso: "2026-12-20T00:00:00Z",
    payload: seed,
  };
}
