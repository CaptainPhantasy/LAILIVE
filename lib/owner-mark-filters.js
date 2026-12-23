import { sql } from 'drizzle-orm';

// What the owner's choices in the Private workspace change outside it. The marks live in
// legacy_owner_marks (lib/owner-marks.js), made the first time the workspace is used, so
// every reader checks for the table first and behaves as before when it is not there.
//   Not a lead (test or spam) on an inquiry: it is not counted or reported as a lead.
//   Spam on a call: it is left out of the daily update.
//   Any outcome on a review request (Resolved, Hide, Trash): no reminder nudge about it.
// An item moved to Trash from one of these outcomes keeps it (trashed_from).
export async function hasOwnerMarks(db) {
  try { return Boolean((await db.execute(sql`SELECT to_regclass('public.legacy_owner_marks') IS NOT NULL AS present`)).rows[0]?.present); } catch { return false; }
}

// A SQL condition, true unless the owner marked this item with one of `marks`.
export function notMarked(on, kind, id, marks) {
  if (!on) return sql`true`;
  return sql`NOT EXISTS (SELECT 1 FROM legacy_owner_marks m WHERE m.kind=${kind} AND m.item_id=${id} AND (m.mark IN ${marks} OR m.trashed_from IN ${marks}))`;
}

// Of `ids`, the ones the owner marked with one of `marks`.
export async function markedIds(db, kind, ids, marks) {
  const list = [...new Set(ids.map(String).filter(Boolean))];
  if (!list.length || !(await hasOwnerMarks(db))) return new Set();
  const rows = (await db.execute(sql`SELECT item_id FROM legacy_owner_marks WHERE kind=${kind} AND item_id IN ${list} AND (mark IN ${marks} OR trashed_from IN ${marks})`)).rows;
  return new Set(rows.map(row => String(row.item_id)));
}

export const NOT_A_LEAD = ['not_a_lead'];
export const SPAM_CALL = ['spam'];
