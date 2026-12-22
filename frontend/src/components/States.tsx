import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import { FolderOpen, SearchX, AlertTriangle, Images, Copy, CheckCircle2, Loader2, Cpu, Sparkles, ImagePlus } from 'lucide-react'

import Select from './Select'
import { bootProgress } from '../api'
import type { BootProgress, DeviceId, Hardware, ModelOption } from '../api'

/** Hardware info as onboarding needs it; a settings-only fallback provides just the options. */
export interface OnboardingHardware extends Partial<Hardware> {
  model_options: ModelOption[]
  device_options: DeviceId[]
}

/** Centered empty state: icon + heading + explanation + primary action. */
export function EmptyState({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <div className="empty-icon">{icon}</div>
      <h2>{title}</h2>
      <p>{children}</p>
      {action}
    </div>
  )
}

/**
 * Retry button with visible feedback: disabled and relabelled while the retry
 * is in flight (and for a short minimum, so a fast success still shows the
 * state change) instead of silently doing nothing on click.
 */
export function RetryButton({ onRetry, className = 'btn btn-primary' }: { onRetry?: () => void; className?: string }) {
  const [busy, setBusy] = useState(false)
  return (
    <button
      type="button"
      className={className}
      disabled={busy}
      aria-busy={busy}
      onClick={() => {
        if (busy) return
        setBusy(true)
        onRetry?.()
        setTimeout(() => setBusy(false), 1200)
      }}
    >
      {busy ? 'Trying again…' : 'Try again'}
    </button>
  )
}

interface BootScreenProps {
  error?: { message: string } | null
  onRetry?: () => void
  phase?: 'boot' | 'settings'
}

// Backend boot phases mapped to an overall percentage, so the bar keeps moving
// even through phases that have no measurable sub-progress (pct -1).
const BOOT_PHASE_PCT: Record<string, number> = {
  start: 2,
  db: 6,
  hardware: 12,
  download: 12, // scaled by the real pct up to 72
  'load-model': 78,
  'load-index': 90,
  watcher: 95,
  ready: 100,
}

function bootOverallPct(p: BootProgress): number {
  if (p.phase === 'download' && p.pct >= 0) return Math.min(72, 12 + Math.round((p.pct * 60) / 100))
  return BOOT_PHASE_PCT[p.phase] ?? (p.pct >= 0 ? p.pct : 4)
}

/**
 * Fullscreen first-boot screen shown while the local backend is starting
 * (model download/load can take a minute on first launch). Rendered instead of
 * the app shell, so no skeletons wait on the backend. Polls the shell's
 * boot_progress command to show real phase text and a progress bar.
 */
export function BootScreen({ error, onRetry, phase }: BootScreenProps) {
  const isBoot = (phase ?? 'boot') === 'boot'
  const [progress, setProgress] = useState<BootProgress | null>(null)
  useEffect(() => {
    if (!isBoot || error) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      const p = await bootProgress()
      if (!cancelled && p) setProgress(p)
      timer = setTimeout(poll, 800)
    }
    void poll()
    return () => { cancelled = true; if (timer) clearTimeout(timer) }
  }, [isBoot, error])
  const overall = progress ? bootOverallPct(progress) : null
  return (
    <main className="boot-screen">
      <div className="empty-state">
        <div className="brand boot-brand">
          <span className="brand-mark" aria-hidden="true"><Sparkles size={17} strokeWidth={2.4} /></span>
          <span className="brand-name">Sightline</span>
        </div>
        {error
          ? (
            <>
              <div className="empty-icon"><AlertTriangle size={26} aria-hidden="true" /></div>
              <h1>Couldn't load your settings</h1>
              <p>The settings request failed. Try again.</p>
              <RetryButton onRetry={onRetry} />
            </>
          )
          : isBoot ? (
            <>
              <div className="empty-icon"><Loader2 size={26} className="spin" aria-hidden="true" /></div>
              <h1>Setting things up</h1>
              <div className="boot-progress">
                <div
                  className={`progress-bar boot-progress-bar${overall === null ? ' indeterminate' : ''}`}
                  role="progressbar"
                  aria-label="Startup progress"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={overall ?? undefined}
                >
                  <div style={overall === null ? undefined : { width: `${overall}%` }} />
                </div>
                <p className="boot-progress-label" role="status" aria-live="polite">
                  {progress?.message ?? 'Starting up'}
                </p>
              </div>
              <p className="boot-progress-hint">
                The first launch can take a minute while the model is prepared on this machine.
              </p>
            </>
          ) : (
            <>
              <div className="empty-icon"><Loader2 size={26} className="spin" aria-hidden="true" /></div>
              <h1>Loading your settings</h1>
              <p>One moment while Sightline starts.</p>
            </>
          )}
      </div>
    </main>
  )
}

export function OnboardingEmpty({ onChooseFolders }: { onChooseFolders: () => void }) {
  return (
    <EmptyState
      icon={<Images size={26} aria-hidden="true" />}
      title="Index a folder to get started"
      action={
        <button type="button" className="btn btn-primary" onClick={onChooseFolders}>
          <FolderOpen size={15} /> Choose folders
        </button>
      }
    >
      Point Sightline at folders of photos, screenshots, or scans. Everything is indexed
      on this computer.
    </EmptyState>
  )
}

const DEVICE_LABELS: Record<DeviceId, string> = { auto: 'Automatic', directml: 'GPU', cpu: 'CPU' }

export interface OnboardingChoice {
  model: string
  device: DeviceId
}

interface OnboardingFlowProps {
  hardware: OnboardingHardware | null
  current: { model: string; device: DeviceId } | null
  onChooseFolders: () => void
  onFinish: (choice: OnboardingChoice | null) => Promise<boolean>
}

/**
 * First-run setup: pick an embedding model (recommended one preselected from
 * the detected hardware) and where it runs, then choose folders to index.
 */
export function OnboardingFlow({ hardware, current, onChooseFolders, onFinish }: OnboardingFlowProps) {
  const recommended = hardware?.recommended
  const [model, setModel] = useState<string | undefined>(recommended?.model ?? current?.model)
  const [device, setDevice] = useState<DeviceId>(recommended?.device ?? current?.device ?? 'auto')
  const [busy, setBusy] = useState(false)
  const primaryRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => { primaryRef.current?.focus() }, []) // one focused screen, not <body>
  // hardware often arrives after first render: adopt its recommendation then,
  // but never override a model the user already picked by hand
  const chosenRef = useRef(false)
  useEffect(() => {
    if (recommended?.model && !chosenRef.current) setModel(recommended.model)
    if (recommended?.device && !chosenRef.current) setDevice(recommended.device)
  }, [recommended?.model, recommended?.device])
  const options = hardware?.model_options ?? []
  // if neither the recommendation nor the saved settings named a model, fall
  // back to the first option so the primary action is never disabled
  const selectedModel = model ?? options[0]?.id

  const gpuName = hardware?.gpu?.name
  // cpu_cores is only present when the real detect() succeeded; a fallback
  // object (options from settings) has none
  const hwLine = hardware?.cpu_cores
    ? `Detected: ${hardware.cpu_cores} CPU cores, ${hardware.ram_gb != null ? Math.round(hardware.ram_gb) : '?'} GB RAM${gpuName ? `, ${gpuName}${hardware.gpu?.vram_gb ? ` with ${Math.round(hardware.gpu.vram_gb)} GB VRAM` : ''}` : ', no GPU detected'}`
    : null

  const finish = async (choice: OnboardingChoice | null): Promise<boolean> => {
    setBusy(true)
    try {
      return await onFinish(choice)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="onboard">
      <div className="onboard-card">
        <div className="empty-icon"><Sparkles size={26} aria-hidden="true" /></div>
        <h1>Set up Sightline</h1>
        <p>
          Choose a model for this machine. The recommendation is based on your hardware
          {hwLine && <span className="onboard-hw mono"> ({hwLine})</span>}. Everything runs
          locally; nothing is uploaded anywhere.
        </p>

        <fieldset className="model-options">
          <legend className="visually-hidden">Search model</legend>
          {options.map((o) => {
            const isRec = recommended?.model === o.id
            return (
              <label key={o.id} className={`model-option ${selectedModel === o.id ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="onboard-model"
                  value={o.id}
                  checked={selectedModel === o.id}
                  onChange={() => { chosenRef.current = true; setModel(o.id) }}
                />
                <span className="model-option-main">
                  <span className="model-option-label">
                    {o.label} <span className="model-option-size mono">{o.size}</span>
                    {isRec && <span className="recommended-chip">Recommended</span>}
                  </span>
                  <span className="model-option-hint">{o.hint}</span>
                </span>
              </label>
            )
          })}
        </fieldset>

        {recommended?.reason && (
          <p className="onboard-reason"><Cpu size={13} aria-hidden="true" /> {recommended.reason}</p>
        )}
        {!hwLine && (
          <p className="onboard-reason">We couldn't read this machine's hardware details, so the default model is selected. You can change it in Settings later.</p>
        )}

        <div className="onboard-device">
          <span className="onboard-device-label">Run on</span>
          <Select
            ariaLabel="Run on"
            value={device}
            onChange={(v) => { chosenRef.current = true; setDevice(v as DeviceId) }}
            options={Object.entries(DEVICE_LABELS).map(([v, l]) => ({ value: v, label: l }))}
          />
        </div>

        <div className="onboard-actions">
          <button
            type="button"
            className="btn btn-primary"
            ref={primaryRef}
            disabled={busy || !selectedModel}
            onClick={async () => { const ok = await finish({ model: selectedModel, device }); if (ok) onChooseFolders() }}
          >
            {busy ? <Loader2 size={14} className="spin" /> : <FolderOpen size={15} />}
            Choose folders to index
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => finish({ model: selectedModel, device })}>
            Finish without indexing
          </button>
        </div>
        <p className="onboard-note">
          Choose folders to index and start right away, or finish now and add folders later from Settings,
          under Library. The model you pick is downloaded to this machine on first use. You can change it
          in Settings; switching re-indexes your folders.
        </p>
      </div>
    </div>
  )
}

export function NoResults({ query, onClear }: { query: string; onClear: () => void }) {
  return (
    <EmptyState
      icon={<SearchX size={26} aria-hidden="true" />}
      title={`No matches for \u201C${query}\u201D`}
      action={
        <button type="button" className="btn" onClick={onClear}>Clear search and show all photos</button>
      }
    >
      Try fewer or different words, or turn off Match text in images to search by appearance only.
    </EmptyState>
  )
}

export function NoSimilarResults({ onPickImage }: { onPickImage?: () => void }) {
  return (
    <EmptyState
      icon={<SearchX size={26} aria-hidden="true" />}
      title="No visually similar images"
      action={onPickImage && (
        <button type="button" className="btn" onClick={onPickImage}>
          <ImagePlus size={15} /> Search by image
        </button>
      )}
    >
      Try a different image, or a clearer photo of the subject.
    </EmptyState>
  )
}

export function SearchIdle({ onPickImage }: { onPickImage?: () => void }) {
  return (
    <EmptyState
      icon={<SearchX size={26} aria-hidden="true" />}
      title="Search your library"
      action={onPickImage && (
        <button type="button" className="btn" onClick={onPickImage}>
          <ImagePlus size={15} /> Search by image
        </button>
      )}
    >
      Describe what you are looking for, for example &ldquo;screenshot with a blue graph&rdquo;
      or &ldquo;dog at the beach&rdquo;. You can also drop an image anywhere in the window to
      find similar ones.
    </EmptyState>
  )
}

export function NoDuplicates() {
  return (
    <EmptyState icon={<CheckCircle2 size={26} aria-hidden="true" />} title="No duplicates found">
      Your library is clean. Sightline groups exact copies and near-identical images here
      once they are indexed.
    </EmptyState>
  )
}

interface BackendDownProps {
  onRetry?: () => void
  log?: string | null
  message?: string
}

export function BackendDown({ onRetry, log, message }: BackendDownProps) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="error-state" role="alert">
      <div className="empty-icon"><AlertTriangle size={26} aria-hidden="true" /></div>
      <h1>Sightline isn't responding</h1>
      <p>
        It runs on this machine, so restart Sightline to start it again. If it failed
        during startup, the details below show why.
      </p>
      <RetryButton onRetry={onRetry} />
      {(log || message) && (
        <details className="backend-log">
          <summary>Startup log (last lines)</summary>
          <pre>{[message, log].filter(Boolean).join(String.fromCharCode(10, 10))}</pre>
          <button
            type="button"
            className="btn btn-sm"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText([message, log].filter(Boolean).join(String.fromCharCode(10, 10)))
                setCopied(true)
                setTimeout(() => setCopied(false), 2000)
              } catch { /* clipboard unavailable; the text is still selectable */ }
            }}
          >
            {copied ? 'Copied' : 'Copy logs'}
          </button>
        </details>
      )}
    </div>
  )
}

/** Inline error banner with a retry action. */
export function ErrorBanner({ error, onRetry, onDismiss }: { error: { message: string } | null; onRetry?: () => void; onDismiss?: () => void }) {
  if (!error) return null
  return (
    <div className="error-banner" role="alert">
      <AlertTriangle size={16} className="flex-none" />
      <span>{error.message}</span>
      {onRetry && <RetryButton onRetry={onRetry} className="btn btn-sm" />}
      {onDismiss && (
        <button type="button" className="icon-btn" aria-label="Dismiss error" onClick={onDismiss}>
          &times;
        </button>
      )}
    </div>
  )
}

export function CopyIcon() { return <Copy size={26} /> }
