import { Activity as ActivityIcon, Pause, Play, Square } from 'lucide-react'

import { EmptyState } from './States'

const JOB_TYPE_LABELS = { index_folder: 'Index folder', remove_folder: 'Remove folder' }

const PHASE_LABELS = {
  queued: 'Queued',
  starting: 'Starting',
  scanning: 'Scanning files',
  hashing: 'Checking files',
  ocr: 'Reading text in images',
  embedding: 'Analyzing images',
  saving: 'Saving index',
  running: 'Running',
  paused: 'Paused',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

const STATUS_LABELS = { pending: 'Queued', running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' }
const STATUS_ORDER = { running: 0, pending: 1, failed: 2, cancelled: 3, done: 4 }

function formatTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return String(iso)
  }
}

/**
 * Activity view: every index job (running, queued, recent history) with
 * progress and pause/resume/stop controls. Polled from /api/jobs by App.
 */
export default function Activity({ jobs, onPause, onResume, onCancel, onStopAll }) {
  const list = [...(jobs || [])].sort(
    (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || b.id - a.id
  )
  const activeCount = list.filter((j) => j.status === 'pending' || j.status === 'running').length

  return (
    <>
      <div className="gallery-head">
        <h1 className="gallery-title">Activity</h1>
        <span className="gallery-sub">
          {activeCount > 0 ? `${activeCount} active` : 'nothing running'}
        </span>
        {activeCount > 0 && (
          <button type="button" className="btn btn-danger btn-sm" onClick={onStopAll} style={{ marginLeft: 'auto' }}>
            Stop all
          </button>
        )}
      </div>

      {!jobs && (
        <div className="activity-list" aria-hidden="true">
          {[0, 1, 2].map((i) => <div key={i} className="job-card skeleton" />)}
        </div>
      )}

      {jobs && list.length === 0 && (
        <EmptyState icon={<ActivityIcon size={26} />} title="Nothing indexing right now">
          Add a folder in the sidebar and its progress will show up here, with pause and stop controls.
        </EmptyState>
      )}

      <div className="activity-list">
        {list.map((j) => {
          const paused = j.status === 'running' && j.phase === 'paused'
          const badge = paused ? 'paused' : j.status
          const badgeLabel = paused ? 'Paused' : STATUS_LABELS[j.status] || j.status
          const folder = j.payload?.folder_path || ''
          const total = j.total || 0
          const pct = total > 0 ? Math.min(100, Math.round((j.processed / total) * 100)) : null
          const phaseLabel = paused ? 'Paused' : PHASE_LABELS[j.phase] || j.phase
          return (
            <article className="job-card" key={j.id} aria-label={`${JOB_TYPE_LABELS[j.type] || j.type}, ${badgeLabel}`}>
              <div className="job-head">
                <span className="job-type">{JOB_TYPE_LABELS[j.type] || j.type}</span>
                {folder && <span className="job-path" title={folder}>{folder}</span>}
                <span className={`job-badge ${badge}`}>{badgeLabel}</span>
              </div>

              {j.status === 'running' && (
                <>
                  <div
                    className="progress-bar"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct ?? 0}
                    aria-label={`${phaseLabel}: ${j.processed} of ${total}`}
                  >
                    <div style={{ width: pct != null ? `${pct}%` : '100%', opacity: paused ? 0.4 : 1 }} />
                  </div>
                  <div className="progress-meta">
                    <span>{phaseLabel}: {j.processed.toLocaleString()} of {total.toLocaleString()}</span>
                    <span>#{j.id}</span>
                  </div>
                </>
              )}

              {j.status === 'pending' && (
                <div className="progress-meta">
                  <span>Waiting for the indexer to pick this up</span>
                  <span>#{j.id}</span>
                </div>
              )}

              {j.status === 'failed' && <p className="job-error">{j.error || 'Job failed'}</p>}

              <div className="job-foot">
                <span className="job-time">{formatTime(j.created_at)}</span>
                <div className="job-actions">
                  {j.status === 'running' && !paused && (
                    <button type="button" className="btn btn-sm" onClick={() => onPause(j.id)}>
                      <Pause size={12} /> Pause
                    </button>
                  )}
                  {paused && (
                    <button type="button" className="btn btn-sm" onClick={() => onResume(j.id)}>
                      <Play size={12} /> Resume
                    </button>
                  )}
                  {(j.status === 'running' || j.status === 'pending') && (
                    <button type="button" className="btn btn-danger btn-sm" onClick={() => onCancel(j.id)}>
                      <Square size={12} /> Stop
                    </button>
                  )}
                </div>
              </div>
            </article>
          )
        })}
      </div>
    </>
  )
}
