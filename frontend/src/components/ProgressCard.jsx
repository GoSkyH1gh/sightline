import { X } from 'lucide-react'

const PHASE_LABELS = {
  queued: 'Queued',
  starting: 'Starting',
  scanning: 'Scanning files',
  hashing: 'Checking files',
  ocr: 'Reading text in images',
  embedding: 'Analyzing images',
  saving: 'Saving index',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

/** Live indexing progress, shown in the sidebar footer while a job runs. */
export default function ProgressCard({ progress, onCancel }) {
  if (!progress) return null
  const running = progress.is_running
  const total = progress.total || 0
  const processed = progress.processed || 0
  const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : null
  const label = PHASE_LABELS[progress.phase] || progress.phase

  return (
    <div className="progress-card" aria-label="Indexing progress">
      <div className="progress-top">
        <span>{running ? 'Indexing' : label}</span>
        <span className="phase">{label.toLowerCase()}</span>
        {running && (
          <button type="button" className="icon-btn" onClick={onCancel} aria-label="Cancel indexing" title="Cancel indexing">
            <X size={14} />
          </button>
        )}
      </div>
      <div
        className="progress-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct ?? 0}
        aria-label={`${label}: ${processed} of ${total}`}
      >
        <div style={{ width: pct != null ? `${pct}%` : '100%' }} />
      </div>
      <div className="progress-meta">
        <span>{processed.toLocaleString()} / {total.toLocaleString()}</span>
        {progress.queued > 0 && <span>{progress.queued} queued</span>}
      </div>
    </div>
  )
}
