import type { RequestLimitOptions } from '@/lib/middleware/request-limits'

/**
 * Upload ceiling for the analyze/import endpoints. A real archive is tens of MB
 * — far above the 1 MB `'upload'` preset — so these routes use a dedicated
 * limit. Note: a reverse proxy / platform body cap may also need raising in
 * production (Umbrel / Start9 / Docker deployments).
 */
export const BACKUP_UPLOAD_LIMIT: RequestLimitOptions = {
  maxBodySize: 100 * 1024 * 1024,
  maxFileSize: 100 * 1024 * 1024,
  maxFiles: 1
}

/**
 * Ceiling for the archive once unzipped, over all its files. Close to the
 * longest string the runtime can hold, which is what a table is parsed from.
 */
export const BACKUP_MAX_EXPANDED_BYTES = 512 * 1024 * 1024
