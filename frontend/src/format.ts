const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December']

/** "2026-12" -> "December 2026" */
/** Decimal units so on-disk labels line up with advertised download sizes. */
export function fmtBytes(n: number): string {
  if (!n) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log10(n) / 3))
  return `${(n / 1000 ** i).toFixed(i ? 1 : 0)} ${units[i]}`
}

/** Backend job phases -> user-facing labels (shared by titlebar and model cards). */
export const PHASE_LABELS: Record<string, string> = {
  starting: 'Starting',
  queued: 'Queued',
  scanning: 'Finding files',
  hashing: 'Checking files',
  embedding: 'Understanding images',
  processing: 'Processing files',
  saving: 'Saving the index',
  ocr: 'Reading text in images',
  paused: 'Paused',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

export const phaseLabel = (phase: string): string => PHASE_LABELS[phase] ?? phase

export function monthLabel(ym: string): string {
  const [y, m] = ym.split('-').map(Number)
  return `${MONTHS[m - 1] || m} ${y}`
}

export function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : p
}
