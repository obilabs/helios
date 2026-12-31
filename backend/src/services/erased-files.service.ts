/**
 * The files behind an erased person's recordings. helios_erase_person() lists
 * their storage paths in helios_erased_files; they are removed from storage
 * after it, because storage is not part of the database's transaction. A path
 * leaves the list only when storage confirms the removal: a failure is kept
 * with its count and tried again, later each time, up to once a day.
 */
import { db } from '../database/connection.js';
import { safeErrorFields } from '../lib/safe-error-fields.js';
import { logger } from '../utils/logger.js';
import { s3Service } from './s3.service.js';

const EVERY_MS = 60 * 60 * 1000;
const BATCH = 200;
let timer: NodeJS.Timeout | null = null;

/** Remove the files that are due: one person's, or anybody's. Says how many were removed and how many could not be. */
export async function removeErasedFiles(personId?: string): Promise<{ removed: number; failed: number }> {
  const due = (await db.query(
    `SELECT id, storage_path FROM helios_erased_files
      WHERE next_attempt_at <= now() AND ($1::uuid IS NULL OR person_id = $1)
      ORDER BY next_attempt_at, id LIMIT ${BATCH}`,
    [personId ?? null],
  )).rows as Array<{ id: string; storage_path: string }>;
  let removed = 0;
  for (const file of due) {
    // deleteFile answers false when storage did not confirm; the file may still be there.
    if (await s3Service.deleteFile(file.storage_path)) {
      await db.query('DELETE FROM helios_erased_files WHERE id = $1', [file.id]);
      removed += 1;
    } else {
      await db.query(
        `UPDATE helios_erased_files
            SET attempts = attempts + 1, last_error = 'Storage did not confirm the removal.',
                next_attempt_at = now() + make_interval(hours => LEAST(power(2, LEAST(attempts, 5))::int, 24))
          WHERE id = $1`,
        [file.id],
      );
    }
  }
  const failed = due.length - removed;
  if (failed) logger.warn('Files of an erased person are still in storage; tried again later', { failed });
  return { removed, failed };
}

const run = (): void => {
  removeErasedFiles().catch((error: unknown) => logger.warn('Could not look for files to remove', safeErrorFields(error)));
};

/** At start-up, then every hour. */
export function startErasedFilesJob(): void {
  if (timer) return;
  run();
  timer = setInterval(run, EVERY_MS);
  timer.unref();
}

export function stopErasedFilesJob(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
