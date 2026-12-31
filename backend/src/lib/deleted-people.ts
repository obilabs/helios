/** Where deleted people do not show: everywhere but their own page (routes/deleted-people.routes.ts). */
import type { NextFunction, Request, Response } from 'express';
import { db } from '../database/connection.js';
import { sessionHolds } from '../utils/roles.js';
import { notFound, serverError } from './api-reply.js';

/**
 * A read of one person answers for someone deleted only to a caller who may
 * see the deleted people page; for anybody else there is nobody there. Put it
 * after the permission and heliosIdOnly.
 */
export async function deletedForAdmins(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (sessionHolds(req.user, 'admin:full')) return next();
  try {
    const r = await db.query('SELECT deleted_at IS NOT NULL AS deleted FROM people WHERE id = $1', [req.params['person_id']]);
    if (r.rows[0]?.deleted !== true) return next();
    notFound(res, 'User not found');
  } catch {
    serverError(res);
  }
}

/**
 * Why a department, location, cost center or job title cannot be removed yet,
 * or null: it is still on somebody's record. Someone deleted keeps theirs, so
 * a restore brings it back.
 */
export async function stillAssigned(column: 'department_id' | 'location_id' | 'cost_center_id' | 'job_title_id', id: string, what: string, here = `Cannot delete ${what} with assigned users. Please reassign users first.`): Promise<string | null> {
  const n = (await db.query(
    `SELECT count(*) FILTER (WHERE deleted_at IS NULL)::int AS here, count(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS deleted FROM people WHERE ${column} = $1`, [id],
  )).rows[0];
  if (n?.here > 0) return here;
  if (n?.deleted > 0) return `Cannot delete ${what}: deleted people still have it, so that restoring them brings it back. An owner can erase them on the Deleted people page.`;
  return null;
}
