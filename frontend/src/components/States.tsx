import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import { FolderOpen, SearchX, AlertTriangle, Images, Copy, CheckCircle2, Loader2, Cpu, Sparkles, ImagePlus, Check, ChevronDown, ChevronRight, Folder, FolderPlus, X } from 'lucide-react'

import Select from './Select'
import Tooltip from './Tooltip'
import { bootProgress, isTauri, ocrEstimate } from '../api'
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

export function OnboardingEmpty({ onChooseFolders, noModel, foldersCount = 0, onOpenSettings }: { onChooseFolders: () => void; noModel?: boolean; foldersCount?: number; onOpenSettings?: () => void }) {
  if (noModel) {
    return (
      <EmptyState
        icon={<Cpu size={26} aria-hidden="true" />}
        title="No search model yet"
        action={onOpenSettings && (
          <button type="button" className="btn btn-primary" onClick={onOpenSettings}>
            Choose a model
          </button>
        )}
      >
        {foldersCount > 0
          ? `${foldersCount} folder${foldersCount === 1 ? '' : 's'} added, but indexing needs a model. Pick one in Settings under Search quality — it downloads once, then runs on this machine.`
          : 'Setup was skipped, so no model is downloaded and search is off. Pick one in Settings under Search quality — it downloads once, then runs on this machine.'}
      </EmptyState>
    )
  }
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
  ocr: boolean
}

interface OnboardingFlowProps {
  hardware: OnboardingHardware | null
  current: { model: string; device: DeviceId; ocr_default: boolean } | null
  onPickFolders: () => Promise<string[]>
  onFinish: (choice: OnboardingChoice | null, folders: string[]) => Promise<boolean>
}

/** Human duration for a millisecond span ("about 90 seconds", "about 1.5 minutes"). */
const fmtSpan = (ms: number): string => {
  const s = ms / 1000
  if (s < 90) return `about ${Math.max(1, Math.round(s))} seconds`
  const m = s / 60
  if (m < 90) return `about ${Math.round(m * 10) / 10} minutes`
  return `about ${Math.round(m / 60)} hours`
}

const folderName = (f: string) => f.split(/[\\/]/).filter(Boolean).pop() || f

interface SetupSectionProps {
  id: string
  index: number
  title: string
  /** Set once the section is answered: shows a checkmark + summary when collapsed. */
  summary: string | null
  open: number
  onToggle: (i: number) => void
  children: ReactNode
}

/** One expandable step of the setup accordion; only one section is open at a
 * time. The body stays mounted and animates open/closed via grid rows, so a
 * closed section is visibility:hidden (out of the tab order and a11y tree). */
function SetupSection({ id, index, title, summary, open, onToggle, children }: SetupSectionProps) {
  const isOpen = open === index
  const done = summary !== null
  return (
    <section className={`setup-section${isOpen ? ' open' : ''}${done ? ' done' : ''}`}>
      <button
        type="button"
        className="setup-header"
        id={`${id}-header`}
        aria-expanded={isOpen}
        aria-controls={`${id}-body`}
        onClick={() => onToggle(index)}
      >
        {done
          ? <Check size={14} className="setup-badge setup-check" aria-hidden="true" />
          : <span className="setup-badge setup-step" aria-hidden="true">{index + 1}</span>}
        <span className="setup-title">{title}</span>
        {done && <span className="setup-summary">{summary}</span>}
        <ChevronDown size={15} className={`setup-chevron${isOpen ? ' up' : ''}`} aria-hidden="true" />
      </button>
      <div className="setup-body" id={`${id}-body`} role="region" aria-labelledby={`${id}-header`}>
        <div className="setup-body-clip">
          <div className="setup-body-pad">{children}</div>
        </div>
      </div>
    </section>
  )
}

/**
 * First-run setup, one screen with three expandable sections: search model
 * (recommended one preselected from the detected hardware) -> OCR toggle (with
 * a per-image cost measured on this machine) -> folders to index. Each
 * section has a Next button, so exploring options never yanks the screen
 * away. "Finish setup" enables once a model and at least one folder are
 * chosen; "Skip setup" installs no model at all.
 */
export function OnboardingFlow({ hardware, current, onPickFolders, onFinish }: OnboardingFlowProps) {
  const recommended = hardware?.recommended
  const [model, setModel] = useState<string | undefined>(recommended?.model ?? (current?.model || undefined))
  const [device, setDevice] = useState<DeviceId>(recommended?.device ?? current?.device ?? 'auto')
  const [ocr, setOcr] = useState<boolean>(current?.ocr_default ?? true)
  const [open, setOpen] = useState(0)
  const [folders, setFolders] = useState<string[]>([])
  const [folderInput, setFolderInput] = useState('')
  const [busy, setBusy] = useState(false)
  // tri-state so the benchmark line can show a skeleton while measuring and
  // a plain error when the backend can't measure (null) or the call fails
  type OcrEst = { state: 'loading' } | { state: 'ok'; ms: number; provider: string | null } | { state: 'error' }
  const [ocrEst, setOcrEst] = useState<OcrEst>({ state: 'loading' })
  // focus the card itself on mount: a focused screen (not <body>) for
  // keyboard users, without a focus ring around a random control
  const cardRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { cardRef.current?.focus() }, [])
  // hardware often arrives after first render: adopt its recommendation then,
  // but never override a model the user already picked by hand
  const chosenRef = useRef(false)
  useEffect(() => {
    if (recommended?.model && !chosenRef.current) setModel(recommended.model)
    if (recommended?.device && !chosenRef.current) setDevice(recommended.device)
  }, [recommended?.model, recommended?.device])

  // measure the OCR cost on this machine when the OCR section is opened (and
  // re-measure if the device choice changes while it is open)
  useEffect(() => {
    if (open !== 1) return
    let cancelled = false
    setOcrEst({ state: 'loading' })
    void ocrEstimate(device)
      .then((r) => {
        if (cancelled) return
        if (r.ms_per_image != null) setOcrEst({ state: 'ok', ms: r.ms_per_image, provider: r.provider })
        else setOcrEst({ state: 'error' })
      })
      .catch(() => { if (!cancelled) setOcrEst({ state: 'error' }) })
    return () => { cancelled = true }
  }, [open, device])

  const options = hardware?.model_options ?? []
  // if neither the recommendation nor the saved settings named a model, fall
  // back to the first option so the primary action is never disabled
  const selectedModel = model ?? options[0]?.id
  const selectedOption = options.find((o) => o.id === selectedModel)

  const gpuName = hardware?.gpu?.name
  // cpu_cores is only present when the real detect() succeeded; a fallback
  // object (options from settings) has none
  const hwLine = hardware?.cpu_cores
    ? `Detected: ${hardware.cpu_cores} CPU cores, ${hardware.ram_gb != null ? Math.round(hardware.ram_gb) : '?'} GB RAM${gpuName ? `, ${gpuName}${hardware.gpu?.vram_gb ? ` with ${Math.round(hardware.gpu.vram_gb)} GB VRAM` : ''}` : ', no GPU detected'}`
    : null

  const finish = async (choice: OnboardingChoice | null): Promise<boolean> => {
    setBusy(true)
    try {
      return await onFinish(choice, folders)
    } finally {
      setBusy(false)
    }
  }

  const addFolders = (paths: string[]) => {
    const fresh = paths.map((p) => p.trim()).filter((p) => p && !folders.includes(p))
    if (fresh.length) setFolders((f) => [...f, ...fresh])
  }
  const addTyped = () => {
    if (folderInput.trim()) {
      addFolders([folderInput.trim()])
      setFolderInput('')
    }
  }

  const canFinish = !!selectedModel && folders.length > 0 && !busy

  return (
    <div className="onboard">
      <div className="onboard-card" tabIndex={-1} ref={cardRef}>
        <div className="empty-icon"><Sparkles size={26} aria-hidden="true" /></div>
        <h1>Set up Sightline</h1>
        <p>
          Pick a search model and the folders to search. Everything runs on this machine;
          nothing is uploaded. You can skip this and set it up later in Settings.
        </p>

        <div className="setup-sections">
          <SetupSection
            id="setup-model"
            index={0}
            title="Search model"
            summary={selectedOption ? `${selectedOption.label} · ${selectedOption.size}` : null}
            open={open}
            onToggle={setOpen}
          >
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
              <p className="onboard-reason">We couldn't read this machine's hardware, so the default model is selected. You can change it later.</p>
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

            <div className="setup-next">
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setOpen(1)}>
                Next <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
          </SetupSection>

          <SetupSection
            id="setup-ocr"
            index={1}
            title="Read text in images"
            summary={ocr ? 'On' : 'Off'}
            open={open}
            onToggle={setOpen}
          >
            <label className="switch setup-ocr-head">
              <input
                type="checkbox"
                checked={ocr}
                aria-label="Enable OCR"
                onChange={(e) => setOcr(e.target.checked)}
              />
              <span className="switch-track" aria-hidden="true" />
              <span className="setup-ocr-label">Enable OCR</span>
            </label>
            <p className="setup-ocr-hint">
              Find words inside screenshots, scans and documents, not just how things look.
            </p>
            <p className="setup-ocr-est" aria-live="polite">
              {ocrEst.state === 'loading' && <span className="ocr-est-skeleton" role="status" aria-label="Measuring OCR speed on this machine" />}
              {ocrEst.state === 'ok' && (
                <>Measured on this machine: about {Math.round(ocrEst.ms)} ms per image{ocrEst.provider === 'cpu' ? ' on CPU' : ''}, so 1,000 images add {fmtSpan(ocrEst.ms * 1000)} of indexing.</>
              )}
              {ocrEst.state === 'error' && 'Estimate could not be loaded.'}
            </p>
            <div className="setup-next">
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setOpen(2)}>
                Next <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
          </SetupSection>

          <SetupSection
            id="setup-folders"
            index={2}
            title="Folders to index"
            summary={folders.length > 0 ? `${folders.length} folder${folders.length === 1 ? '' : 's'}` : null}
            open={open}
            onToggle={setOpen}
          >
            {folders.length > 0 && (
              <ul className="library-folder-list setup-folder-list">
                {folders.map((f) => (
                  <li key={f} className="library-folder-row">
                    <Folder size={14} className="nav-icon" aria-hidden="true" />
                    <Tooltip content={f}>
                      <span className="folder-path">{f}</span>
                    </Tooltip>
                    <span className="library-folder-actions">
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Remove ${folderName(f)}`}
                        onClick={() => setFolders((fs) => fs.filter((x) => x !== f))}
                      >
                        <X size={14} />
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {isTauri() ? (
              // desktop shell: the native picker is the flow — one clear button,
              // no path typing
              <button
                type="button"
                className="btn btn-primary setup-browse"
                onClick={() => void onPickFolders().then(addFolders)}
              >
                <FolderPlus size={16} aria-hidden="true" />
                {folders.length > 0 ? 'Add another folder' : 'Browse folders'}
              </button>
            ) : (
              // browser dev has no native picker: path input is the fallback
              <div className="folder-add-row setup-folder-add">
                <input
                  value={folderInput}
                  onChange={(e) => setFolderInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addTyped() } }}
                  placeholder="Folder path, e.g. C:\Users\You\Pictures"
                  aria-label="Folder path"
                />
                <button type="button" className="btn" onClick={addTyped} disabled={!folderInput.trim()}>
                  Add folder
                </button>
              </div>
            )}
            <p className="setup-hint">
              Indexed in the background once you finish. Add more later in Settings under Library.
            </p>
          </SetupSection>
        </div>

        <div className="onboard-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canFinish}
            onClick={() => void finish({ model: selectedModel as string, device, ocr })}
          >
            {busy ? <Loader2 size={14} className="spin" /> : <CheckCircle2 size={15} />}
            Finish setup
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void finish(null)}>
            Skip setup
          </button>
        </div>
        <p className="onboard-note">
          Skip setup installs no model; you can pick one later in Settings under Search quality.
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
