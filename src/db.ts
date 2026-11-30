// Thin helpers over D1. D1 has no open transactions: anything that must be atomic is sent as one
// db.batch([...]), which commits or rolls back as a whole. Invariants that must hold whichever
// request runs first (last Owner, single-use invites) are database triggers.

/** A cash summary page not replaced by a revised sheet of the same day (17 Nov 2026). */
export const SUMMARY_IN_USE = "json_extract(coalesce(ocr_original, '{}'), '$.replacedBy') IS NULL";

export type DB = D1Database;

export function stmt(db: DB, sql: string, ...params: unknown[]): D1PreparedStatement {
  // A value left out (undefined) is bound as NULL (30 Nov 2026): live D1 refuses undefined ("D1_TYPE_ERROR") where the test
  // databases take it, so a field a screen did not send gave a crash instead of the route's own message.
  return db.prepare(sql).bind(...params.map((p) => (p === undefined ? null : p)));
}

export async function all<T = Record<string, unknown>>(db: DB, sql: string, ...params: unknown[]): Promise<T[]> {
  return (await stmt(db, sql, ...params).all<T>()).results;
}

export async function one<T = Record<string, unknown>>(db: DB, sql: string, ...params: unknown[]): Promise<T | null> {
  return stmt(db, sql, ...params).first<T>();
}

export async function run(db: DB, sql: string, ...params: unknown[]): Promise<D1Result> {
  return stmt(db, sql, ...params).run();
}

export const newId = () => crypto.randomUUID();
export const now = () => Date.now();

function message(e: unknown): string {
  const err = e as { message?: string; cause?: { message?: string } };
  return `${err?.message ?? ''} ${err?.cause?.message ?? ''}`;
}

export const isUniqueViolation = (e: unknown) => message(e).includes('UNIQUE constraint failed');
export const isLastOwner = (e: unknown) => message(e).includes('last_owner');
export const isInviteUnusable = (e: unknown) => message(e).includes('invite_unusable');
export const isShiftConfirmed = (e: unknown) => message(e).includes('shift_confirmed');
