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
  downloading: 'Downloading model',
  Downloaded: 'Model downloaded',
  'loading-model': 'Loading model',
  paused: 'Paused',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

// Phase keys are machine-stable tokens; human detail comes from phase_args
// (JSON on the job row) so nothing here parses English out of a phase string.
export const phaseLabel = (phase: string, phaseArgs?: string | null): string => {
  let args: Record<string, unknown> | null = null
  if (phaseArgs) {
    try { args = JSON.parse(phaseArgs) as Record<string, unknown> } catch { args = null }
  }
  if (phase === 'done' && args && typeof args.skipped === 'number' && args.skipped > 0) {
    return `Done — ${args.skipped} skipped`
  }
  if (phase === 'downloading' && args && typeof args.label === 'string') {
    return `Downloading ${args.label}…`
  }
  return PHASE_LABELS[phase] ?? phase
}

/** One-line status-pill text for a running job: what is actually happening
 * right now (downloading/loading a model is not "indexing"). */
export const jobStatusText = (j: { type: string; phase: string; phase_args: string | null; total: number; processed: number }): string => {
  if (j.phase === 'paused') return 'Paused'
  if (j.type === 'download_model' || j.type === 'switch_model') {
    if (j.phase === 'downloading') {
      let label = ''
      try {
        const a = JSON.parse(j.phase_args || 'null') as { label?: unknown } | null
        if (a && typeof a.label === 'string') label = ` ${a.label}`
      } catch { /* phase_args are best-effort */ }
      return j.total > 0
        ? `Downloading model${label}: ${fmtBytes(j.processed)} of ${fmtBytes(j.total)}`
        : `Downloading model${label}…`
    }
    return phaseLabel(j.phase, j.phase_args)
  }
  const label = phaseLabel(j.phase, j.phase_args)
  return j.total > 0 ? `${label} ${j.processed} of ${j.total}` : label
}

/** File extension of a path, lowercased; dotfiles ('.jpg') count as extensionless,
  matching the backend walker's rule so UI badges never disagree with what indexed. */
export const extOf = (path: string): string => {
  const base = path.split(/[\\/]/).pop() || ''
  const clean = base.replace(/[ .]+$/, '')
  const i = clean.lastIndexOf('.')
  return i > 0 ? clean.slice(i + 1).toLowerCase() : ''
}

export function monthLabel(ym: string): string {
  const mm = /^(\d{4})-(\d{2})$/.exec(ym)
  if (!mm) return 'No date' // corrupt date (e.g. garbage EXIF) must not render as "NaN NaN"
  const month = Number(mm[2])
  if (month < 1 || month > 12) return 'No date'
  return `${MONTHS[month - 1] || month} ${mm[1]}`
}

export function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : p
}
