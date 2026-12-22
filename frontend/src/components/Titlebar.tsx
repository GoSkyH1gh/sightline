import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

import { Search, Pause, Play, Square, RotateCcw, Settings as SettingsIcon } from 'lucide-react'

import type { Job } from '../api'

import Tooltip from './Tooltip'

interface IndexStatusProps {
  jobs: Job[] | null
  text: string
  active: boolean
  onPause: (id: number) => void
  onResume: (id: number) => void
  onCancel: (id: number) => void
  onStopAll: () => void
  onRetry: (id: number) => void
}

/**
 * Titlebar indexing status: one short sentence ("Idle", "Indexing 5 of 23",
 * "Paused"), amber while active. Clicking opens a small popover with the
 * active jobs and Pause/Resume/Stop controls. Replaces the Activity page.
 */
import { jobStatusText } from '../format'

function IndexStatus({ jobs, text, active, onPause, onResume, onCancel, onStopAll, onRetry }: IndexStatusProps) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); wrapRef.current?.querySelector<HTMLButtonElement>('.index-status')?.focus() } }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open])

  const activeJobs = (jobs || []).filter((j) => j.status === 'pending' || j.status === 'running')
  const failedJobs = (jobs || []).filter((j) => j.status === 'failed')
  const popId = useId()

  return (
    <div
      className="index-status-wrap"
      ref={wrapRef}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false) }}
    >
      <button
        type="button"
        className={`index-status${active ? ' active' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popId : undefined}
        aria-label={`Indexing status: ${text}`}
        onClick={() => setOpen((o) => !o)}
      >
        {text}
      </button>
      <span className="visually-hidden" role="status" aria-live="polite">{text}</span>
      {open && (
        <div
          id={popId}
          className="index-pop"
          role="dialog"
          aria-label="Indexing status"
          onMouseDown={(e) => e.preventDefault()}
        >
          {activeJobs.length === 0 && failedJobs.length === 0 ? (
            <p className="index-pop-empty">Nothing indexing right now. Add a folder in Settings to start.</p>
          ) : (
            <>
              <ul className="index-pop-jobs">
                {activeJobs.map((j) => {
                  const paused = j.status === 'running' && j.phase === 'paused'
                  const isModelJob = j.type === 'download_model' || j.type === 'switch_model'
                  const pct = j.total > 0 ? Math.min(100, Math.round((j.processed / j.total) * 100)) : null
                  const folder = typeof j.payload?.folder_path === 'string' ? j.payload.folder_path : ''
                  const folderName = folder.split(/[\\/]/).filter(Boolean).pop() || folder
                  const jobName = folderName || (isModelJob ? `Model: ${String(j.payload?.model ?? '')}` : 'Job')
                  return (
                    <li key={j.id} className="index-pop-job">
                      <div className="index-pop-job-head">
                        <Tooltip content={folder || jobName}>
                          <span className="index-pop-folder">{jobName}</span>
                        </Tooltip>
                        <span className="index-pop-phase">{paused ? 'Paused' : jobStatusText(j)}</span>
                      </div>
                      <div
                        className={`progress-bar${pct === null ? ' indeterminate' : ''}`}
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={pct ?? undefined}
                        aria-valuetext={pct !== null ? `${j.processed} of ${j.total} ${isModelJob ? 'bytes' : 'files'}, ${pct} percent` : undefined}
                        aria-label={jobName}
                      >
                        <div style={pct === null ? undefined : { width: `${pct}%` }} />
                      </div>
                      <div className="index-pop-actions">
                        {!paused && j.status === 'running' && !isModelJob && (
                          <button type="button" className="btn btn-sm" onClick={() => onPause(j.id)}><Pause size={12} /> Pause indexing</button>
                        )}
                        {paused && (
                          <button type="button" className="btn btn-sm" onClick={() => onResume(j.id)}><Play size={12} /> Resume</button>
                        )}
                        <button type="button" className="btn btn-danger btn-sm" onClick={() => onCancel(j.id)}>
                          <Square size={12} /> {isModelJob ? 'Stop download' : 'Stop indexing'}
                        </button>
                      </div>
                    </li>
                  )
                })}
              </ul>
              {failedJobs.length > 0 && (
              <ul className="index-pop-jobs failed">
              {failedJobs.map((j) => (
                <li key={`f-${j.id}`} className="index-pop-job failed">
                  <div className="index-pop-job-head">
                    <span className="index-pop-folder">{typeof j.payload?.folder_path === 'string' ? (j.payload.folder_path as string).split(/[\/]/).filter(Boolean).pop() : 'Job'}</span>
                    <span className="index-pop-phase">Failed</span>
                  </div>
                  <p className="index-pop-error">{j.error || 'The job failed.'}</p>
                  <div className="index-pop-actions">
                    <button type="button" className="btn btn-sm" onClick={() => onRetry(j.id)}>
                      <RotateCcw size={12} /> Retry job
                    </button>
                  </div>
                </li>
              ))}
              </ul>
              )}
              {activeJobs.length > 0 && (
                <button type="button" className="btn btn-danger btn-sm index-pop-stopall" onClick={onStopAll}>
                  Stop all indexing
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

interface TitlebarProps {
  statusText: string
  statusActive: boolean
  jobs: Job[] | null
  onPause: (id: number) => void
  onResume: (id: number) => void
  onCancel: (id: number) => void
  onStopAll: () => void
  onRetry: (id: number) => void
  onOpenSettings: () => void
  onKeyDown?: (e: ReactKeyboardEvent) => void
}

/** App titlebar: brand on the left, indexing status + settings on the right. */
export default function Titlebar({ statusText, statusActive, jobs, onPause, onResume, onCancel, onStopAll, onRetry, onOpenSettings }: TitlebarProps) {
  return (
    <header className="titlebar">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true"><Search size={17} strokeWidth={2.6} /></span>
        <span className="brand-name">Sightline</span>
      </div>
      <div className="titlebar-end">
        <IndexStatus
          jobs={jobs}
          text={statusText}
          active={statusActive}
          onPause={onPause}
          onResume={onResume}
          onCancel={onCancel}
          onStopAll={onStopAll}
          onRetry={onRetry}
        />
        <Tooltip content="Settings" side="left">
        <button type="button" className="icon-btn" aria-label="Settings" onClick={onOpenSettings}>
          <SettingsIcon size={16} />
        </button>
        </Tooltip>
      </div>
    </header>
  )
}
