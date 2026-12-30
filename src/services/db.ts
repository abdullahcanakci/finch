/** Small helpers over D1 so services read as queries, not plumbing. */
export const first = <T>(db: D1Database, sql: string, ...args: unknown[]) =>
  db.prepare(sql).bind(...args).first<T>();

export const all = async <T>(db: D1Database, sql: string, ...args: unknown[]): Promise<T[]> =>
  (await db.prepare(sql).bind(...args).all<T>()).results;

export const run = (db: D1Database, sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).run();

export const stmt = (db: D1Database, sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args);

/** "?, ?, ?" for an IN list. */
export const marks = (n: number): string => Array.from({ length: n }, () => "?").join(", ");

/** D1 runs a batch as one transaction. Long ones are split, so each stays a short one. */
export async function batches(db: D1Database, statements: D1PreparedStatement[], size = 100): Promise<void> {
  for (let start = 0; start < statements.length; start += size) await db.batch(statements.slice(start, start + size));
}
