import { useState } from 'react'

import { Activity as ActivityIcon, Pause, Play, Square, FolderPlus, FolderX, RotateCcw } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

import { EmptyState } from './States'

import type { Job, JobStatus } from '../api'

const JOB_TYPE_LABELS: Record<string, string> = {
  index_folder: 'Index folder',
  remove_folder: 'Remove folder',
  switch_model: 'Switch model',
  compact: 'Rebuild search index',
}

const JOB_ICONS: Record<string, LucideIcon> = { index_folder: FolderPlus, remove_folder: FolderX }

const PHASE_LABELS: Record<string, string> = {
  queued: 'Queued',
  starting: 'Starting',
  scanning: 'Scanning files',
  hashing: 'Checking files',
  processing: 'Indexing files',
  ocr: 'Reading text in images',
  embedding: 'Analyzing images',
  saving: 'Saving index',
  running: 'Running',
  paused: 'Paused',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

const STATUS_LABELS: Record<JobStatus, string> = { pending: 'Queued', running: 'Running', paused: 'Paused', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' }
const STATUS_ORDER: Partial<Record<JobStatus, number>> = { running: 0, pending: 1, paused: 1, failed: 2, cancelled: 3, done: 4 }

function relTime(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000
  if (Number.isNaN(s) || s < 0) return ''
  if (s < 10) return 'just now'
  if (s < 60) return `${Math.floor(s)}s ago`
  const m = s / 60
  if (m < 60) return `${Math.floor(m)} min ago`
  const h = m / 60
  if (h < 24) return `${Math.floor(h)} h ago`
  return new Date(iso).toLocaleDateString()
}

interface JobRowProps {
  job: Job
  busy: boolean
  onPause: (id: number) => Promise<unknown>
  onResume: (id: number) => Promise<unknown>
  onCancel: (id: number) => Promise<unknown>
  onRetry: (id: number) => Promise<unknown>
}

function JobRow({ job, onPause, onResume, onCancel, onRetry, busy }: JobRowProps) {
  const paused = job.status === 'running' && job.phase === 'paused'
  const badge = paused ? 'paused' : job.status
  const badgeLabel = paused ? 'Paused' : STATUS_LABELS[job.status] || job.status
  const folder = job.payload?.folder_path || ''
  const total = job.total || 0
  const processed = job.processed || 0
  const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : null
  const phaseLabel = paused ? 'Paused' : PHASE_LABELS[job.phase] || job.phase
  const Icon = JOB_ICONS[job.type] || FolderPlus
  const running = job.status === 'running'

  return (
    <article className={`job-card ${running ? 'is-running' : ''}`} aria-label={`${JOB_TYPE_LABELS[job.type] || job.type}, ${badgeLabel}`}>
      <div className="job-head">
        <span className={`job-icon ${running ? 'busy' : ''}`} aria-hidden="true">
          <Icon size={15} />
        </span>
        <span className="job-main">
          <span className="job-type">{JOB_TYPE_LABELS[job.type] || job.type}</span>
          {folder && <span className="job-path" title={folder}>{folder}</span>}
        </span>
        <span className={`job-badge ${badge}`}>{badgeLabel}</span>
        <span className="job-time">{relTime(job.created_at)}</span>
      </div>

      {running && (
        <div
          className={`progress-bar ${pct == null ? 'indeterminate' : ''}`}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct ?? undefined}
          aria-valuetext={pct != null ? `${phaseLabel}: ${processed} of ${total}` : phaseLabel}
          aria-label={`${phaseLabel}: ${processed} of ${total}`}
        >
          <div style={pct != null ? { width: `${pct}%`, opacity: paused ? 0.4 : 1 } : undefined} />
        </div>
      )}

      {running && (
        <div className="progress-meta">
          <span>{pct != null ? `${phaseLabel}: ${processed.toLocaleString()} of ${total.toLocaleString()}` : phaseLabel}</span>
          <span>Job {job.id}</span>
        </div>
      )}

      {job.status === 'pending' && (
        <div className="progress-meta">
          <span>Waiting for the current job to finish</span>
          <span>Job {job.id}</span>
        </div>
      )}

      {job.status === 'done' && total > 0 && (
        <div className="progress-meta">
          <span>Done: {processed.toLocaleString()} of {total.toLocaleString()} files</span>
          <span>Job {job.id}</span>
        </div>
      )}

      {job.status === 'failed' && (
        <div className="job-actions">
          <p className="job-error">{job.error || 'Job failed'}</p>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onRetry(job.id)}>
            <RotateCcw size={12} /> Retry
          </button>
        </div>
      )}

      {(running || job.status === 'pending') && (
        <div className="job-actions">
          {running && !paused && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onPause(job.id)}>
              <Pause size={12} /> Pause
            </button>
          )}
          {paused && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onResume(job.id)}>
              <Play size={12} /> Resume
            </button>
          )}
          <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => onCancel(job.id)}>
            <Square size={12} /> {job.type === 'index_folder' ? 'Stop indexing' : 'Cancel job'}
          </button>
        </div>
      )}
    </article>
  )
}

interface ActivityProps {
  jobs: Job[] | null
  onPause: (id: number) => Promise<unknown>
  onResume: (id: number) => Promise<unknown>
  onCancel: (id: number) => Promise<unknown>
  onRetry: (id: number) => Promise<unknown>
  onStopAll: () => Promise<unknown>
}

/**
 * Activity view: index jobs in an Active section and a Recent history,
 * with progress bars and pause/resume/stop controls. Polled from /api/jobs.
 */
export default function Activity({ jobs, onPause, onResume, onCancel, onRetry, onStopAll }: ActivityProps) {
  // per-job in-flight guard so double-clicks don't fire duplicate requests
  const [pending, setPending] = useState<Set<number>>(new Set())
  const [stoppingAll, setStoppingAll] = useState(false)
  const wrap = (fn: (id: number) => Promise<unknown>, id: number) => async () => {
    if (pending.has(id)) return
    setPending((s) => new Set(s).add(id))
    try { await fn(id) } finally { setPending((s) => { const n = new Set(s); n.delete(id); return n }) }
  }
  const stopAll = async () => {
    if (stoppingAll) return
    setStoppingAll(true)
    try { await onStopAll() } finally { setStoppingAll(false) }
  }

  const list = [...(jobs || [])].sort(
    (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || b.id - a.id
  )
  const active = list.filter((j) => j.status === 'pending' || j.status === 'running')
  const history = list.filter((j) => j.status !== 'pending' && j.status !== 'running')

  return (
    <>
      <div className="gallery-head">
        <h1 className="gallery-title">Activity</h1>
        <span className="gallery-sub">
          {active.length > 0 ? `${active.length} active` : 'Nothing running'}
        </span>
        {active.length > 0 && (
          <button type="button" className="btn btn-danger btn-sm" onClick={stopAll} disabled={stoppingAll} style={{ marginLeft: 'auto' }}>
            {active.every((j) => j.type === 'index_folder') ? 'Stop all indexing' : 'Stop all jobs'}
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

      {active.length > 0 && (
        <section aria-label="Active jobs">
          <h2 className="activity-section">Active</h2>
          <div className="activity-list">
            {active.map((j) => (
              <JobRow key={j.id} job={j} busy={pending.has(j.id)} onPause={wrap(onPause, j.id)} onResume={wrap(onResume, j.id)} onCancel={wrap(onCancel, j.id)} onRetry={wrap(onRetry, j.id)} />
            ))}
          </div>
        </section>
      )}

      {history.length > 0 && (
        <section aria-label="Recent jobs">
          <h2 className="activity-section">Recent</h2>
          <div className="activity-list">
            {history.map((j) => (
              <JobRow key={j.id} job={j} busy={pending.has(j.id)} onPause={wrap(onPause, j.id)} onResume={wrap(onResume, j.id)} onCancel={wrap(onCancel, j.id)} onRetry={wrap(onRetry, j.id)} />
            ))}
          </div>
        </section>
      )}
    </>
  )
}
