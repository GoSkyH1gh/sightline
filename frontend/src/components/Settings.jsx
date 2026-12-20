import { useEffect, useRef, useState } from 'react'

import {
  ChevronDown, Cpu, Database, FolderOpen, HardDrive, Info, Loader2, RotateCcw, Scale, Search,
  Settings as SettingsIcon, Sparkles, Trash2, TriangleAlert,
} from 'lucide-react'

import { EmptyState, ErrorBanner } from './States'

import pkg from '../../package.json'
import licenses from '../licenses.json'

const LICENSE_COUNT = licenses.groups.reduce((n, g) => n + g.items.length, 0)
const PERMISSIVE = new Set(['MIT', 'MIT-CMU', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC',
  'Unlicense', 'MPL-2.0', 'PSF-2.0', 'Unicode-3.0', 'Zlib', '0BSD', 'CC0-1.0'])
const needsReview = (lic) =>
  !PERMISSIVE.has(lic) && !lic.includes(' OR ') && !lic.includes('/') && !lic.includes(' AND ') && !lic.startsWith('see ')

/** One labeled row inside a settings section. */
function Row({ label, hint, children, danger }) {
  return (
    <div className={`setting-row ${danger ? 'danger' : ''}`}>
      <div className="setting-text">
        <span className="setting-label">{label}</span>
        {hint && <span className="setting-hint">{hint}</span>}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  )
}

function Section({ icon, title, description, children }) {
  const Icon = icon
  return (
    <section className="settings-section" aria-labelledby={`settings-${title}`}>
      <header className="settings-section-head">
        <Icon size={15} className="settings-section-icon" aria-hidden="true" />
        <div>
          <h2 id={`settings-${title}`}>{title}</h2>
          {description && <p>{description}</p>}
        </div>
      </header>
      <div className="settings-section-body">{children}</div>
    </section>
  )
}

function Toggle({ checked, onChange, label }) {
  return (
    <label className="switch">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} aria-label={label} />
      <span className="switch-track" aria-hidden="true" />
    </label>
  )
}

const fmtBytes = (n) => {
  if (!n) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const i = Math.min(units.length - 1, Math.floor(Math.log2(n) / 10))
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`
}

/**
 * Settings view, grouped by concern: Indexing, Search, Appearance,
 * Storage & privacy, About. Backend settings save immediately (PUT
 * /api/settings); appearance is a local pref.
 */
export default function Settings({
  settings, hardware, onSave, onSwitchModel, storage, onRefreshStorage, onReset, onCompact, onOpenDataDir,
  theme, onThemeChange, status,
}) {
  const [busy, setBusy] = useState(null) // 'reset' | 'compact'
  const [armed, setArmed] = useState(false)
  const [batchInput, setBatchInput] = useState(String(settings?.batch_size ?? 200))
  const [threshold, setThreshold] = useState(settings?.near_dup_threshold ?? 0.97)
  const [pendingModel, setPendingModel] = useState(null) // { model, device } awaiting confirm
  const [switching, setSwitching] = useState(false)
  const saveTimer = useRef(null)

  useEffect(() => { setBatchInput(String(settings?.batch_size ?? 200)) }, [settings?.batch_size])
  useEffect(() => { setThreshold(settings?.near_dup_threshold ?? 0.97) }, [settings?.near_dup_threshold])

  useEffect(() => () => clearTimeout(saveTimer.current), [])

  if (!settings) {
    return (
      <div>
        <div className="gallery-head"><h1 className="gallery-title">Settings</h1></div>
        <div className="loading-inline"><div className="spinner" /> Loading settings…</div>
      </div>
    )
  }

  const save = (patch) => onSave(patch)

  const modelOptions = hardware?.model_options?.length
    ? hardware.model_options
    : [{ id: settings.model, label: settings.model, size: '' }]
  const pending = pendingModel ?? { model: settings.model, device: settings.device }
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

  const saveBatch = () => {
    const n = Number(batchInput)
    if (Number.isInteger(n) && n >= 16 && n <= 1000) save({ batch_size: n })
    else setBatchInput(String(settings.batch_size))
  }

  const saveThresholdSoon = (v) => {
    setThreshold(v)
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => save({ near_dup_threshold: Number(v.toFixed(3)) }), 600)
  }

  const doReset = async () => {
    if (!armed) {
      setArmed(true)
      setTimeout(() => setArmed(false), 4000)
      return
    }
    setArmed(false)
    setBusy('reset')
    try {
      await onReset()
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

  return (
    <div className="settings-view">
      <div className="gallery-head">
        <h1 className="gallery-title">Settings</h1>
        <span className="gallery-sub">everything is stored locally on this device</span>
      </div>

      <Section
        icon={Cpu}
        title="Model & performance"
        description="What powers search and where it runs. Switching the model rebuilds the index — every folder is re-indexed automatically."
      >
        <Row label="Running on" hint="Where embeddings are computed right now.">
          <span className="setting-stat">{status?.device_label ?? '…'}</span>
        </Row>
        <Row
          label="Model"
          hint={hardware?.recommended?.reason ?? 'Larger models give sharper results but need more memory and time.'}
        >
          <select
            className="setting-select"
            value={pending.model}
            aria-label="Embedding model"
            onChange={(e) => setPendingModel({ ...pending, model: e.target.value })}
          >
            {modelOptions.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}{o.size ? ` (${o.size})` : ''}{hardware?.recommended?.model === o.id ? ' — recommended for this PC' : ''}
              </option>
            ))}
          </select>
        </Row>
        <Row label="Device" hint="Automatic uses the GPU when one is available, otherwise the CPU.">
          <select
            className="setting-select"
            value={pending.device}
            aria-label="Device"
            onChange={(e) => setPendingModel({ ...pending, device: e.target.value })}
          >
            <option value="auto">Automatic</option>
            <option value="directml">GPU (DirectML)</option>
            <option value="cpu">CPU only</option>
          </select>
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
      </Section>

      <Section
        icon={Sparkles}
        title="Indexing"
        description="How new folders are processed when you add them."
      >
        <Row
          label="Read text inside images (OCR)"
          hint="Lets you search for words visible in screenshots and scans. Slower on big folders; the checkbox next to Index overrides this per folder."
        >
          <Toggle
            label="Read text inside images by default"
            checked={settings.ocr_default}
            onChange={(v) => save({ ocr_default: v })}
          />
        </Row>
        <Row
          label="Watch folders for changes"
          hint="New, moved or deleted files in indexed folders are picked up automatically."
        >
          <Toggle
            label="Watch folders automatically"
            checked={settings.auto_watch}
            onChange={(v) => save({ auto_watch: v })}
          />
        </Row>
        <Row
          label="Files per batch"
          hint="Smaller batches use less memory and save progress more often; larger batches are faster."
        >
          <input
            type="number"
            className="setting-number"
            min={16}
            max={1000}
            step={50}
            value={batchInput}
            aria-label="Files per batch"
            onChange={(e) => setBatchInput(e.target.value)}
            onBlur={saveBatch}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
          />
        </Row>
      </Section>

      <Section
        icon={Search}
        title="Search"
        description="Defaults applied to every new search."
      >
        <Row
          label="Text match"
          hint="Also match words found inside images and documents (OCR / extracted text), not just visual similarity."
        >
          <Toggle
            label="Enable text match by default"
            checked={settings.search_hybrid_default}
            onChange={(v) => save({ search_hybrid_default: v })}
          />
        </Row>
        <Row label="Results per search" hint="How many results to fetch before filters.">
          <select
            className="setting-select"
            value={settings.search_top_k}
            aria-label="Results per search"
            onChange={(e) => save({ search_top_k: Number(e.target.value) })}
          >
            <option value={100}>100</option>
            <option value={300}>300</option>
            <option value={500}>500</option>
            <option value={1000}>1000</option>
          </select>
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
              onChange={(e) => saveThresholdSoon(Number(e.target.value))}
            />
            <span className="setting-slider-val">{threshold.toFixed(3)}</span>
          </div>
        </Row>
      </Section>

      <Section
        icon={SettingsIcon}
        title="Appearance"
        description="Stored on this device only."
      >
        <Row label="Theme" hint="System follows your OS light/dark preference.">
          <select
            className="setting-select"
            value={theme}
            aria-label="Theme"
            onChange={(e) => onThemeChange(e.target.value)}
          >
            <option value="system">System</option>
            <option value="dark">Dark</option>
            <option value="light">Light</option>
          </select>
        </Row>
      </Section>

      <Section
        icon={HardDrive}
        title="Storage & privacy"
        description="Sightline runs entirely on this machine: the API binds to 127.0.0.1 only, guarded by a per-launch token, and your files never leave the device."
      >
        <Row label="Data folder" hint="Database, vector index and thumbnails live here.">
          <div className="setting-path">
            <code>{storage?.data_dir ?? '…'}</code>
            <button type="button" className="btn btn-sm" onClick={onOpenDataDir} disabled={!storage}>
              <FolderOpen size={13} /> Open
            </button>
          </div>
        </Row>
        {storage && (
          <Row label="Index size on disk" hint={`${storage.num_files.toLocaleString()} files in ${storage.num_folders} folder${storage.num_folders === 1 ? '' : 's'} · ${storage.num_tags.toLocaleString()} tags · ${storage.vector_count.toLocaleString()} vectors${storage.num_tombstones ? ` (${storage.num_tombstones.toLocaleString()} pending removal)` : ''}`}>
            <span className="setting-stat">
              db {fmtBytes(storage.db_bytes)} · vectors {fmtBytes(storage.vector_bytes)} · thumbnails {fmtBytes(storage.thumbs_bytes)} ·{' '}
              <strong>{fmtBytes(storage.total_bytes)}</strong>
              <button type="button" className="icon-btn" aria-label="Refresh storage stats" title="Refresh" onClick={onRefreshStorage}>
                <RotateCcw size={13} />
              </button>
            </span>
          </Row>
        )}
        {!storage && <ErrorBanner error={new Error('Storage stats unavailable')} onDismiss={() => {}} onRetry={onRefreshStorage} />}
        <Row
          label="Compact vector index"
          hint="Rebuilds the vector index without deleted entries. Safe to run anytime; large indexes take a moment."
        >
          <button type="button" className="btn btn-sm" onClick={doCompact} disabled={busy === 'compact'}>
            {busy === 'compact' ? <Loader2 size={13} className="spin" /> : <Database size={13} />}
            {busy === 'compact' ? 'Queued…' : 'Compact now'}
          </button>
        </Row>
        <Row
          label="Clear entire index"
          hint="Removes all indexed files, tags and vectors from the database. Your original files are never touched. Indexed folders stay registered and will rebuild on the next index."
          danger
        >
          <button
            type="button"
            className="btn btn-danger btn-sm"
            onClick={doReset}
            disabled={busy === 'reset'}
            aria-label={armed ? 'Confirm: clear the entire index' : 'Clear the entire index'}
          >
            <Trash2 size={13} /> {armed ? 'Click again to confirm' : busy === 'reset' ? 'Clearing…' : 'Clear index'}
          </button>
        </Row>
      </Section>

      <Section
        icon={Info}
        title="About"
        description=""
      >
        <Row label="Sightline" hint="Local-first visual search for your photos, screenshots and documents.">
          <span className="setting-stat">v{pkg.version}</span>
        </Row>
        <Row label="Embedding model" hint="Model used for visual similarity and tagging.">
          <span className="setting-stat mono">{status?.model_name ?? '…'}</span>
        </Row>
        <Row label="Backend" hint="Local sidecar API on 127.0.0.1, bearer-token protected.">
          <span className="setting-stat mono">v{pkg.version} · python</span>
        </Row>
      </Section>

      <section className="settings-section" aria-labelledby="settings-licenses">
        <details className="licenses-block">
          <summary id="settings-licenses">
            <Scale size={15} className="settings-section-icon" aria-hidden="true" />
            <span>
              <span className="licenses-title">Third-party licenses</span>
              <span className="licenses-sub">
                {LICENSE_COUNT} bundled components · all under permissive licenses (MIT, Apache-2.0, BSD and similar)
              </span>
            </span>
            <ChevronDown size={15} className="licenses-chevron" aria-hidden="true" />
          </summary>
          <div className="licenses-body">
            <p className="licenses-note">
              Sightline is built on open-source components. This is the complete list of
              what ships with the app, with each component's license.
            </p>
            {licenses.groups.map((g) => (
              <details className="license-group" key={g.id}>
                <summary>
                  {g.title} — {g.items.length}{' '}
                  <span className="license-summary">
                    {Object.entries(g.summary).map(([lic, c]) => `${c}× ${lic}`).join(', ')}
                  </span>
                </summary>
                <ul className="license-list">
                  {g.items.map((i) => (
                    <li key={`${g.id}-${i.name}-${i.version}`}>
                      <span className="license-name">
                        {i.url ? (
                          <a href={i.url} target="_blank" rel="noreferrer">{i.name}</a>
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

      {!settings && <EmptyState icon={<TriangleAlert size={26} />} title="Settings unavailable" />}
    </div>
  )
}
