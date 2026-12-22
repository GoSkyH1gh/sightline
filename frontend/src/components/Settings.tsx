import { cloneElement, isValidElement, useEffect, useId, useRef, useState } from 'react'
import type { ReactElement, ReactNode, RefObject } from 'react'

import {
  ChevronDown, Cpu, Database, Download, FolderOpen, HardDrive, Info, Keyboard, Loader2, Palette, RotateCcw, Scale, Search,
  Sparkles, Trash2, X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

import { ErrorBanner } from './States'
import Select from './Select'
import Tooltip from './Tooltip'
import LibrarySection from './LibrarySection'

import { openExternalUrl } from '../api'
import type {
  DeviceId, Job, ModelInfo, Settings as SettingsData, SettingsPatch, Status, Storage,
} from '../api'
import type { OnboardingHardware } from './States'
import type { ThemePref } from '../theme'

import { fmtBytes, phaseLabel } from '../format'

import pkg from '../../package.json'
import licenses from '../licenses.json'

interface LicenseItem { name: string; version?: string; license: string; url?: string }
interface LicenseGroup { id: string; title: string; summary: Record<string, number>; items: LicenseItem[] }
interface LicensesFile { groups: LicenseGroup[] }
const licensesData = licenses as unknown as LicensesFile

const LICENSE_COUNT = licensesData.groups.reduce((n, g) => n + g.items.length, 0)
const PERMISSIVE = new Set(['MIT', 'MIT-CMU', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC',
  'Unlicense', 'MPL-2.0', 'PSF-2.0', 'Unicode-3.0', 'Zlib', '0BSD', 'CC0-1.0'])
const needsReview = (lic: string): boolean =>
  !PERMISSIVE.has(lic) && !lic.includes(' OR ') && !lic.includes('/') && !lic.includes(' AND ') && !lic.startsWith('see ')

interface RowProps { label: string; hint?: string; children?: ReactNode; danger?: boolean }

/** One labeled row inside a settings section. */
function Row({ label, hint, children, danger }: RowProps) {
  const hintId = useId()
  // associate the hint with the control so screen readers announce it
  const withHint = (node: ReactNode): ReactNode =>
    hint && isValidElement(node)
      ? cloneElement(node as ReactElement<{ 'aria-describedby'?: string; describedBy?: string }>, {
          'aria-describedby': hintId,
          describedBy: hintId,
        })
      : node
  const control = Array.isArray(children) ? children.map(withHint) : withHint(children)
  return (
    <div className={`setting-row ${danger ? 'danger' : ''}`}>
      <div className="setting-text">
        <span className="setting-label">{label}</span>
        {hint && <span className="setting-hint" id={hintId}>{hint}</span>}
      </div>
      <div className="setting-control">{control}</div>
    </div>
  )
}

interface SectionCardProps { icon: LucideIcon; title: string; description?: string; children?: ReactNode }

function SectionCard({ icon, title, description, children }: SectionCardProps) {
  const Icon = icon
  // aria-labelledby tokenizes on whitespace, so the id must be a slug
  const id = `settings-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
  return (
    <section className="settings-section" aria-labelledby={id}>
      <header className="settings-section-head">
        <Icon size={15} className="settings-section-icon" aria-hidden="true" />
        <div>
          <h2 id={id}>{title}</h2>
          {description && <p>{description}</p>}
        </div>
      </header>
      <div className="settings-section-body">{children}</div>
    </section>
  )
}

interface ToggleProps { checked: boolean; onChange: (v: boolean) => void; label: string; describedBy?: string }

function Toggle({ checked, onChange, label, describedBy }: ToggleProps) {
  return (
    <label className="switch">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} aria-label={label} aria-describedby={describedBy} />
      <span className="switch-track" aria-hidden="true" />
    </label>
  )
}


interface SectionDef { id: string; icon: LucideIcon; label: string }

const SECTIONS: SectionDef[] = [
  { id: 'library', icon: FolderOpen, label: 'Library' },
  { id: 'model', icon: Cpu, label: 'Search quality' },
  { id: 'indexing', icon: Sparkles, label: 'Indexing' },
  { id: 'search', icon: Search, label: 'Search' },
  { id: 'appearance', icon: Palette, label: 'Appearance' },
  { id: 'storage', icon: HardDrive, label: 'Storage & privacy' },
  { id: 'about', icon: Info, label: 'About' },
]

/**
 * Settings view: a category nav on the left, the selected category on the
 * right (two-pane like native desktop settings). Backend settings save
 * immediately (PUT /api/settings); appearance is a local pref.
 */
type BusyAction = 'reset' | 'factory' | 'compact'

interface PendingModel { model: string; device: DeviceId }

interface SettingsProps {
  settings: SettingsData | null
  settingsError: { message: string } | null
  onRetrySettings: () => void
  initialSection?: string
  hardware: OnboardingHardware | null
  onSave: (patch: SettingsPatch, opts?: { silent?: boolean }) => void
  onSwitchModel: (patch: { model: string; device: DeviceId }) => Promise<unknown>
  storage: Storage | null
  storageError: { message: string } | null
  onRefreshStorage: () => void
  onReset: () => Promise<unknown>
  onFactoryReset: () => Promise<unknown>
  onCompact: () => Promise<unknown>
  onOpenDataDir: () => void
  theme: ThemePref
  onThemeChange: (t: ThemePref) => void
  status: Status | null
  models: { models: ModelInfo[] } | null
  jobs: Job[] | null
  onDownloadModel: (id: string) => void
  onDeleteModel: (id: string) => void
  onCancelJob: (id: number) => void
  onRetryJob: (id: number) => void
  onClose: () => void
  folders: string[]
  onAddFolder: (path: string, ocr: boolean) => void
  onRemoveFolder: (folder: string) => void
  onReindexFolder: (folder: string) => void
  folderInput: string
  setFolderInput: (v: string) => void
  folderInputRef: RefObject<HTMLInputElement | null>
  ocrOnIndex: boolean
  setOcrOnIndex: (v: boolean) => void
  onAddClick: () => void
  onFindDuplicates: () => void
}

export default function Settings({
  settings, settingsError, onRetrySettings, initialSection, hardware, onSave, onSwitchModel, storage, storageError, onRefreshStorage, onReset, onFactoryReset, onCompact, onOpenDataDir,
  theme, onThemeChange, status, models, jobs, onDownloadModel, onDeleteModel, onCancelJob, onRetryJob,
  onClose, folders, onAddFolder, onRemoveFolder, onReindexFolder, folderInput, setFolderInput, folderInputRef,
  ocrOnIndex, setOcrOnIndex, onAddClick, onFindDuplicates,
}: SettingsProps) {
  // remounts on every open, so initialSection applies per open
  const [section, setSection] = useState(initialSection ?? 'library')
  const [busy, setBusy] = useState<BusyAction | null>(null)
  const [armed, setArmed] = useState(false)
  const [armedAll, setArmedAll] = useState(false)
  const [armedDelete, setArmedDelete] = useState<string | null>(null) // model id armed for deletion
  const armedAtRef = useRef(0) // when the current arm happened (double-click guard)
  const armTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (armTimerRef.current) clearTimeout(armTimerRef.current) }, [])
  const [batchInput, setBatchInput] = useState(String(settings?.batch_size ?? 200))
  const [batchError, setBatchError] = useState<string | null>(null)
  const [threshold, setThreshold] = useState(settings?.near_dup_threshold ?? 0.97)
  const [pendingModel, setPendingModel] = useState<PendingModel | null>(null) // awaiting confirm
  const [switching, setSwitching] = useState(false)
  const [storageDismissed, setStorageDismissed] = useState(false)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // keyed on the settings OBJECT, not the primitive: a failed save's server
  // resync replaces the object with unchanged values and must still snap
  // these inputs back (while typing, the object identity is stable, so no clobber)
  useEffect(() => { setBatchInput(String(settings?.batch_size ?? 200)) }, [settings])
  useEffect(() => { setThreshold(settings?.near_dup_threshold ?? 0.97) }, [settings])

  const thresholdRef = useRef(threshold)
  useEffect(() => { thresholdRef.current = threshold }, [threshold])
  const onSaveRef = useRef(onSave)
  useEffect(() => { onSaveRef.current = onSave })
  useEffect(() => () => {
    // flush a pending debounced save on unmount, so closing Settings inside
    // the 600 ms window doesn't silently drop the last slider value
    if (saveTimer.current) {
      clearTimeout(saveTimer.current)
      saveTimer.current = null
      onSaveRef.current({ near_dup_threshold: Number(thresholdRef.current.toFixed(3)) }, { silent: true })
    }
  }, [])

  if (!settings) {
    return (
      <div>
        <div className="gallery-head"><h1 className="gallery-title">Settings</h1></div>
        {settingsError ? (
          <ErrorBanner
            error={{ message: `Couldn't load settings: ${settingsError.message}` }}
            onRetry={onRetrySettings}
          />
        ) : (
          <div className="loading-inline"><div className="spinner" /> Loading settings…</div>
        )}
      </div>
    )
  }

  const save = (patch: SettingsPatch, opts?: { silent?: boolean }) => onSave(patch, opts)

  const saveBatch = () => {
    const n = Number(batchInput)
    if (Number.isInteger(n) && n >= 16 && n <= 1000) {
      setBatchError(null)
      save({ batch_size: n })
    } else {
      setBatchError('Enter a whole number from 16 to 1000.')
      setBatchInput(String(settings.batch_size))
    }
  }

  const saveThresholdSoon = (v: number) => {
    setThreshold(v)
    clearTimeout(saveTimer.current ?? undefined)
    saveTimer.current = setTimeout(() => save({ near_dup_threshold: Number(v.toFixed(3)) }, { silent: true }), 600)
  }

  const arm = (set: (v: never) => void) => {
    armedAtRef.current = Date.now()
    if (armTimerRef.current) clearTimeout(armTimerRef.current)
    armTimerRef.current = setTimeout(() => set(null as never), 4000)
  }
  // a double-click lands two clicks ~200ms apart; only a later click confirms
  const confirmTooFast = () => Date.now() - armedAtRef.current < 400

  const doReset = async () => {
    if (!armed) {
      setArmed(true)
      arm(setArmed)
      return
    }
    if (confirmTooFast()) return
    setArmed(false)
    if (armTimerRef.current) clearTimeout(armTimerRef.current)
    setBusy('reset')
    try {
      await onReset()
    } finally {
      setBusy(null)
    }
  }

  const doFactoryReset = async () => {
    if (!armedAll) {
      setArmedAll(true)
      arm(setArmedAll)
      return
    }
    if (confirmTooFast()) return
    setArmedAll(false)
    if (armTimerRef.current) clearTimeout(armTimerRef.current)
    setBusy('factory')
    try {
      await onFactoryReset()
    } finally {
      setBusy(null)
    }
  }

  const doCompact = async () => {
    setBusy('compact')
    try {
      await onCompact()
    } finally {
      setBusy(null)
    }
  }

  // model list: from /api/models when loaded, else fall back to the hardware options
  const modelRows: ModelInfo[] = models?.models?.length
    ? models.models
    : (hardware?.model_options ?? []).map((o): ModelInfo => ({
        id: o.id, repo: o.repo, label: o.label, size_hint: o.size, hint: o.hint,
        // the active model is by definition downloaded — never show Download on it
        installed: o.id === settings.model, bytes: 0, active: o.id === settings.model, job: null,
      }))
  const pending: PendingModel = pendingModel ?? { model: settings.model, device: settings.device }
  // user-facing label for the active model (raw ids stay internal)
  const activeModelLabel =
    modelRows.find((m) => m.id === status?.model_name)?.label ??
    hardware?.model_options?.find((o) => o.id === status?.model_name)?.label ??
    status?.model_name ?? '…'
  const modelDirty = pendingModel && (pending.model !== settings.model || pending.device !== settings.device)

  const applyModelSwitch = async () => {
    setSwitching(true)
    try {
      await onSwitchModel({ model: pending.model, device: pending.device })
      setPendingModel(null)
    } catch { /* App already toasted the error */ }
    finally {
      setSwitching(false)
    }
  }

  return (
    <div className="settings-view">
      <div className="gallery-head">
        <h1 className="gallery-title">Settings</h1>
        <span className="gallery-sub">Everything is stored locally on this device</span>
        <button type="button" className="icon-btn overlay-close" aria-label="Close settings" onClick={onClose}>
          <X size={16} />
        </button>
      </div>

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings categories">
          {SECTIONS.map((s) => {
            const Icon = s.icon
            return (
              <button
                key={s.id}
                type="button"
                className="settings-nav-item"
                aria-current={section === s.id ? 'page' : undefined}
                onClick={() => setSection(s.id)}
              >
                <Icon size={15} className="nav-icon" aria-hidden="true" />
                {s.label}
              </button>
            )
          })}
        </nav>

        <div className="settings-content">
          {section === 'library' && (
            <SectionCard
              icon={FolderOpen}
              title="Library"
              description="Folders Sightline indexes and watches. You can also scope any search to one folder with the Folder filter."
            >
              <LibrarySection
                folders={folders}
                onAddFolder={onAddFolder}
                onRemoveFolder={onRemoveFolder}
                onReindexFolder={onReindexFolder}
                folderInput={folderInput}
                setFolderInput={setFolderInput}
                folderInputRef={folderInputRef}
                ocrOnIndex={ocrOnIndex}
                setOcrOnIndex={setOcrOnIndex}
                onAddClick={onAddClick}
                onFindDuplicates={onFindDuplicates}
              />
            </SectionCard>
          )}
          {section === 'model' && (
            <SectionCard
              icon={Cpu}
              title="Search quality"
              description="Models are downloaded once from Hugging Face (huggingface.co) and then run fully locally on this device; nothing else is sent anywhere. Switching the active model re-indexes your folders."
            >
              <Row label="Running on" hint="Where search runs right now.">
                <span className="setting-stat">{status?.device_label ?? '…'}</span>
              </Row>
              <div className="model-manager" role="group" aria-label="Available models">
                {modelRows.map((m) => {
                  const job = (jobs || []).find((j) =>
                    (j.type === 'download_model' || j.type === 'switch_model') &&
                    j.payload?.model === m.id &&
                    (j.status === 'pending' || j.status === 'running' || j.status === 'failed'))
                    ?? m.job ?? null
                  const activeJob = job && job.status !== 'failed' ? job : null
                  const failedJob = job && job.status === 'failed' ? job : null
                  const pct = activeJob && activeJob.total > 0 ? Math.min(100, Math.round((activeJob.processed / activeJob.total) * 100)) : null
                  // Exactly one of the five VISION.md states per card. A model
                  // is "active" only when downloaded AND active -- never shown
                  // together with Download.
                  const state: 'active' | 'downloading' | 'failed' | 'ready' | 'not-downloaded' =
                    m.active && m.installed ? 'active'
                      : activeJob ? 'downloading'
                        : failedJob ? 'failed'
                          : m.installed ? 'ready'
                            : 'not-downloaded'
                  return (
                    <div
                      key={m.id}
                      className={`model-card${state === 'active' ? ' active' : ''}${pending.model === m.id && modelDirty ? ' pending' : ''}`} data-model-id={m.id}
                    >
                      <div className="model-card-head">
                        <span className="model-card-label">
                          {m.label} <span className="model-card-size mono">{m.size_hint}</span>
                          {hardware?.recommended?.model === m.id && (
                            <span className="recommended-chip">Recommended</span>
                          )}
                        </span>
                        {state === 'active' && <span className="model-chip active">Active</span>}
                        {state === 'downloading' && <span className="model-chip">Downloading</span>}
                        {state === 'failed' && <span className="model-chip">Failed</span>}
                        {state === 'ready' && <span className="model-chip">Ready ({fmtBytes(m.bytes)} on disk)</span>}
                        {state === 'not-downloaded' && <span className="model-chip">Not downloaded</span>}
                      </div>
                      <span className="model-card-repo-row">
                        <span className="model-card-repo mono">{m.repo.split('/').pop() ?? m.repo}</span>
                        <Tooltip
                          content={<span>{m.repo}{m.hint && <span className="tooltip-sub">{m.hint}</span>}</span>}
                        >
                          <button type="button" className="icon-btn model-info" aria-label={`About the ${m.label} model`}>
                            <Info size={12} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      </span>
                                            {activeJob && (
                        <div className="model-card-progress">
                          <div
                            className={`progress-bar${pct === null ? ' indeterminate' : ''}`}
                            role="progressbar"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={pct ?? undefined}
                            aria-label={`Progress for ${m.label}`}
                          >
                            <div style={pct === null ? undefined : { width: `${pct}%` }} />
                          </div>
                          <span className="model-card-phase">
                            {phaseLabel(activeJob.phase, activeJob.phase_args)}{activeJob.total > 0 ? `, ${fmtBytes(activeJob.processed)} of ${fmtBytes(activeJob.total)}` : ''}
                          </span>
                        </div>
                      )}
                      {failedJob && (
                        <p className="model-card-error" role="alert">
                          {failedJob.error || 'The download failed.'}
                        </p>
                      )}
                      <div className="model-card-actions">
                        {state === 'ready' && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setPendingModel({ ...pending, model: m.id })}
                          >
                            Set active
                          </button>
                        )}
                        {state === 'not-downloaded' && (
                          <button type="button" className="btn btn-sm" onClick={() => onDownloadModel(m.id)}>
                            <Download size={13} /> Download
                          </button>
                        )}
                        {state === 'downloading' && activeJob && (
                          <button type="button" className="btn btn-sm" onClick={() => onCancelJob(activeJob.id)}>
                            Cancel
                          </button>
                        )}
                        {state === 'failed' && failedJob && (
                          <button type="button" className="btn btn-sm" onClick={() => onRetryJob(failedJob.id)}>
                            Retry download
                          </button>
                        )}
                        {state === 'ready' && (
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            aria-live="polite"
                            aria-label={armedDelete === m.id ? `Delete ${m.label} — click again to confirm` : `Delete ${m.label}`}
                            onClick={() => {
                              if (armedDelete === m.id) {
                                if (confirmTooFast()) return
                                setArmedDelete(null)
                                if (armTimerRef.current) clearTimeout(armTimerRef.current)
                                onDeleteModel(m.id)
                              } else {
                                setArmedDelete(m.id)
                                armedAtRef.current = Date.now()
                                if (armTimerRef.current) clearTimeout(armTimerRef.current)
                                armTimerRef.current = setTimeout(() => setArmedDelete((a) => (a === m.id ? null : a)), 4000)
                              }
                            }}
                          >
                            <Trash2 size={13} /> {armedDelete === m.id ? 'Click again to confirm' : 'Delete'}
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
              <Row label="Device" hint="Automatic uses the GPU when one is available, otherwise the CPU.">
                <Select
                  ariaLabel="Device"
                  value={pending.device}
                  options={[
                    { value: 'auto', label: 'Automatic' },
                    { value: 'directml', label: 'GPU' },
                    { value: 'cpu', label: 'CPU' },
                  ]}
                  onChange={(v) => setPendingModel({ ...pending, device: v as DeviceId })}
                />
              </Row>
              {modelDirty && (
                <div className="switch-confirm" role="alert">
                  <span>
                    Switching re-indexes all {storage ? `${storage.num_folders} folder${storage.num_folders === 1 ? '' : 's'}` : 'folders'} with the new model.
                  </span>
                  <span className="switch-confirm-actions">
                    <button type="button" className="btn btn-primary btn-sm" disabled={switching} onClick={applyModelSwitch}>
                      {switching ? <Loader2 size={13} className="spin" /> : null}
                      {switching ? 'Queuing…' : 'Apply and re-index'}
                    </button>
                    <button type="button" className="btn btn-sm" disabled={switching} onClick={() => setPendingModel(null)}>Cancel</button>
                  </span>
                </div>
              )}
            </SectionCard>
          )}

          {section === 'indexing' && (
            <SectionCard
              icon={Sparkles}
              title="Indexing"
              description="How new folders are processed when you add them."
            >
              <Row
                label="Read text inside images"
                hint="Lets you search for words visible in screenshots and scans. Slower on big folders; the Match text in images toggle in the search row overrides this per search."
              >
                <Toggle
                  label="Read text inside images"
                  checked={settings.ocr_default}
                  onChange={(v) => save({ ocr_default: v })}
                />
              </Row>
              <Row
                label="Watch folders for changes"
                hint="New, moved or deleted files in indexed folders are picked up automatically."
              >
                <Toggle
                  label="Watch folders for changes"
                  checked={settings.auto_watch}
                  onChange={(v) => save({ auto_watch: v })}
                />
              </Row>
              <Row
                label="Files per batch"
                hint="Smaller batches use less memory and save progress more often; larger batches are faster (16 to 1000)."
              >
                <input
                  type="number"
                  className="setting-number"
                  min={16}
                  max={1000}
                  step={50}
                  value={batchInput}
                  aria-label="Files per batch"
                  aria-invalid={batchError ? true : undefined}
                  aria-describedby={batchError ? 'batch-size-error' : undefined}
                  onChange={(e) => setBatchInput(e.target.value)}
                  onBlur={saveBatch}
                  onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
                />
                {batchError && <span className="setting-error" role="alert" id="batch-size-error">{batchError}</span>}
              </Row>
            </SectionCard>
          )}

          {section === 'search' && (
            <SectionCard
              icon={Search}
              title="Search"
              description="Defaults applied to every new search."
            >
              <Row
                label="Match text in images"
                hint="Also match words found inside images and documents (extracted text), not just visual similarity."
              >
                <Toggle
                  label="Match text in images"
                  checked={settings.search_hybrid_default}
                  onChange={(v) => save({ search_hybrid_default: v })}
                />
              </Row>
              <Row label="Results per search" hint="How many results to fetch before filters.">
                <Select
                  ariaLabel="Results per search"
                  value={String(settings.search_top_k)}
                  options={[100, 300, 500, 1000].map((n) => ({ value: String(n), label: String(n) }))}
                  onChange={(v) => save({ search_top_k: Number(v) })}
                />
              </Row>
              <Row
                label="Near-duplicate sensitivity"
                hint="Higher means only almost-identical images are grouped as duplicates."
              >
                <div className="setting-slider">
                  <input
                    type="range"
                    min={0.9}
                    max={0.999}
                    step={0.005}
                    value={threshold}
                    aria-label="Near-duplicate sensitivity"
                    aria-valuetext={`${Math.round(threshold * 100)} percent`}
                    onChange={(e) => saveThresholdSoon(Number(e.target.value))}
                  />
                  <span className="setting-slider-val">{threshold.toFixed(3)}</span>
                </div>
              </Row>
            </SectionCard>
          )}

          {section === 'appearance' && (
            <SectionCard
              icon={Palette}
              title="Appearance"
              description="Stored on this device only."
            >
              <Row label="Theme" hint="System follows your OS light/dark preference.">
                <Select
                  ariaLabel="Theme"
                  value={theme}
                  options={[
                    { value: 'system', label: 'System' },
                    { value: 'dark', label: 'Dark' },
                    { value: 'light', label: 'Light' },
                  ]}
                  onChange={(v) => onThemeChange(v as ThemePref)}
                />
              </Row>
            </SectionCard>
          )}

          {section === 'storage' && (
            <SectionCard
              icon={HardDrive}
              title="Storage & privacy"
              description="The whole index lives in one folder on this device and can be wiped at any time."
            >
              <Row label="Data folder" hint="Everything Sightline stores lives in this folder on this device.">
                <div className="setting-path">
                  <code>{storage?.data_dir ?? '…'}</code>
                  <button type="button" className="btn btn-sm" onClick={onOpenDataDir} disabled={!storage}>
                    <FolderOpen size={13} /> Open data folder
                  </button>
                </div>
              </Row>
              {storage && (
                <Row label="Index size on disk" hint={`${storage.num_files.toLocaleString()} indexed files in ${storage.num_folders} folder${storage.num_folders === 1 ? '' : 's'}${storage.num_tombstones ? `, ${storage.num_tombstones.toLocaleString()} pending removal` : ''}`}>
                  <span className="setting-stat storage-stat">
                    <span className="storage-stat-main">
                      <span><strong>{fmtBytes(storage.total_bytes)} total</strong> on this device</span>
                      <Tooltip content="Refresh storage stats">
                        <button type="button" className="icon-btn" aria-label="Refresh storage stats" onClick={onRefreshStorage}>
                          <RotateCcw size={13} />
                        </button>
                      </Tooltip>
                    </span>
                    <span className="storage-stat-sub">
                      {([['library data', storage.db_bytes], ['search data', storage.vector_bytes], ['thumbnails', storage.thumbs_bytes], ['models', storage.models_bytes ?? 0]] as [string, number][]).filter(([, b]) => b > 0).map(([l, b]) => `${fmtBytes(b)} ${l}`).join(', ')}
                    </span>
                  </span>
                </Row>
              )}
              {!storage && storageError && !storageDismissed && (
                <ErrorBanner error={storageError} onDismiss={() => setStorageDismissed(true)} onRetry={onRefreshStorage} />
              )}
              <Row
                label="Rebuild the index"
                hint="Removes deleted files from the search index. Safe to run anytime; large indexes take a moment."
              >
                <button type="button" className="btn btn-sm" onClick={doCompact} disabled={busy === 'compact'}>
                  {busy === 'compact' ? <Loader2 size={13} className="spin" /> : <Database size={13} />}
                  {busy === 'compact' ? 'Queuing…' : 'Rebuild the index'}
                </button>
              </Row>
              <Row
                label="Clear the index"
                hint="Removes all indexed files from the search index. Your original files are never touched. Indexed folders stay registered; stop any running jobs first so they do not re-add files right after the wipe."
                danger
              >
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  aria-live="polite"
                  onClick={doReset}
                  disabled={busy === 'reset'}
                  aria-label={armed ? 'Clear the index — click again to confirm' : 'Clear the index'}
                >
                  <Trash2 size={13} /> {armed ? 'Click again to confirm' : busy === 'reset' ? 'Clearing…' : 'Clear the index'}
                </button>
              </Row>
              <Row
                label="Danger zone"
                hint="Wipes the index, thumbnails, job history, registered folders and all settings, and brings back the first-run setup on next launch. Your original files are never touched."
                danger
              >
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  aria-live="polite"
                  onClick={doFactoryReset}
                  disabled={busy === 'factory'}
                  aria-label={armedAll ? 'Reset everything — click again to confirm' : 'Reset everything'}
                >
                  <Trash2 size={13} /> {armedAll ? 'Click again to confirm' : busy === 'factory' ? 'Resetting…' : 'Reset everything'}
                </button>
              </Row>
            </SectionCard>
          )}

          {section === 'about' && (
            <>
              <SectionCard
                icon={Info}
                title="About"
                description=""
              >
                <Row label="Sightline" hint="Searches the photos and documents on this computer. Nothing leaves this device.">
                  <span className="setting-stat">v{pkg.version}</span>
                </Row>
                <Row label="Search model" hint="Model used for visual search and similarity.">
                  <span className="setting-stat">{activeModelLabel}</span>
                </Row>
                <Row label="Privacy" hint="Files and the search index stay on this device. Nothing is uploaded.">
                  <span className="setting-stat">On this device</span>
                </Row>
              </SectionCard>

              <SectionCard icon={Keyboard} title="Keyboard shortcuts" description="">
                <ul className="shortcuts-list">
                  <li><span className="shortcut-keys"><kbd>/</kbd> or <kbd>Ctrl</kbd>+<kbd>K</kbd></span><span>Focus the search field</span></li>
                  <li><span className="shortcut-keys"><kbd>←</kbd> <kbd>→</kbd> <kbd>↑</kbd> <kbd>↓</kbd></span><span>Move through your photos; <kbd>Home</kbd> and <kbd>End</kbd> jump to the ends</span></li>
                  <li><span className="shortcut-keys"><kbd>Enter</kbd></span><span>Open the focused photo</span></li>
                  <li><span className="shortcut-keys"><kbd>Esc</kbd></span><span>Close the viewer, menu, or panel</span></li>
                  <li><span className="shortcut-keys"><kbd>←</kbd> <kbd>→</kbd></span><span>Previous and next photo in the viewer</span></li>
                  <li><span className="shortcut-keys"><kbd>Z</kbd></span><span>Zoom the open photo to 100%</span></li>
                  <li><span className="shortcut-keys">Right-click or <kbd>Menu</kbd></span><span>Actions for a photo: find similar, copy path, reveal in folder, remove from index</span></li>
                </ul>
              </SectionCard>

              <section className="settings-section" aria-labelledby="settings-licenses">
                <details className="licenses-block">
                  <summary id="settings-licenses">
                    <Scale size={15} className="settings-section-icon" aria-hidden="true" />
                    <span>
                      <span className="licenses-title">Third-party licenses</span>
                      <span className="licenses-sub">
                        {LICENSE_COUNT} bundled components, each license listed below
                      </span>
                    </span>
                    <ChevronDown size={15} className="licenses-chevron" aria-hidden="true" />
                  </summary>
                  <div className="licenses-body">
                    <p className="licenses-note">
                      Sightline is built on open-source components. This is the complete list of
                      what ships with the app, with each component's license.
                    </p>
                    {licensesData.groups.map((g) => (
                      <details className="license-group" key={g.id}>
                        <summary>
                          {g.title}: {g.items.length} {g.items.length === 1 ? 'component' : 'components'}{' '}
                          <span className="license-summary">
                            ({Object.entries(g.summary).map(([lic, c]) => `${c} ${lic}`).join(', ')})
                          </span>
                        </summary>
                        <ul className="license-list">
                          {g.items.map((i) => (
                            <li key={`${g.id}-${i.name}-${i.version}`}>
                              <span className="license-name">
                                {i.url ? (
                                  <a
                                    href={i.url}
                                    rel="noreferrer"
                                    onClick={(e) => { e.preventDefault(); void openExternalUrl(i.url!) }}
                                  >{i.name}</a>
                                ) : i.name}
                                {i.version && <span className="license-ver">{i.version}</span>}
                              </span>
                              <span className={`license-tag ${needsReview(i.license) ? 'review' : ''}`}>{i.license}</span>
                            </li>
                          ))}
                        </ul>
                      </details>
                    ))}
                  </div>
                </details>
              </section>
            </>
          )}
        </div>
      </div>

    </div>
  )
}
