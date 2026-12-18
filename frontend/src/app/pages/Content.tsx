import { DateInput } from '../../scaffold/components/ui/DateInput.tsx'
import { useEffect, useRef, useState } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { api } from '../../api.ts'
import type {
  ContentBlob,
  GrantTemplate,
  BonusScheduleVariant,
  GrantProgramSettings,
  GrantTemplateCreate,
  LoanRateCreate,
  LoanRateRow,
  LoanRefinanceCreate,
  LoanRefinanceRow,
} from '../../api.ts'
import { GRANT_TYPE_NAMES, type GrantTypeName } from '../grantTypes.ts'
import { useMe } from '../../scaffold/hooks/useMe.ts'
import { resetContentCache } from '../hooks/useContent.ts'
import ModalPortal from '../../scaffold/components/ModalPortal.tsx'
import { SectionNavigation } from '../../scaffold/components/SectionNavigation.tsx'

const categories = [
  { hash: '#templates', label: 'Grant Templates', description: 'Default vesting, exercise and loan due dates by grant year and type' },
  { hash: '#variants', label: 'Bonus Vesting Variants', description: 'The A, B and C vesting schedules for the 2020 Bonus grant' },
  { hash: '#rates', label: 'Loan Rates', description: 'Annual interest rates for purchase, tax and interest loans' },
  { hash: '#refinances', label: 'Loan Refinance Chains', description: 'Refinance dates, rates and due dates for purchase and tax loans' },
  { hash: '#settings', label: 'Program Settings', description: 'Fallback tax rates, the down-payment minimum and flexible loan payoff' },
]
type WrapFn = (fn: () => Promise<unknown>, successMsg: string) => Promise<boolean>
type Mode = 'add' | 'edit'

function TabButton({ active, label, onClick }: { active: boolean; label: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
        active
          ? 'bg-cs-brand dark:bg-rose-800 text-white '
          : 'text-cs-text-2 hover:bg-cs-raised hover:text-cs-text'
      }`}
    >
      {label}
    </button>
  )
}

function TextInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={
        (props.className ?? '') +
        ' w-full rounded-md border border-cs-border-strong bg-cs-surface px-2 py-1.5 text-xs text-cs-text '
      }
    />
  )
}

function Modal({ title, onClose, busy, error, children }: { title: string; onClose: () => void; busy: boolean; error: string; children: React.ReactNode }) {
  const dialog = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  const saving = useRef(busy)
  useEffect(() => { close.current = onClose; saving.current = busy }, [onClose, busy])
  useEffect(() => {
    const opener = document.activeElement
    dialog.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving.current) close.current()
      if (e.key !== 'Tab') return
      const controls = dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]')
      if (!controls?.length) return
      const first = controls[0], last = controls[controls.length - 1]
      if (e.shiftKey ? document.activeElement === first || document.activeElement === dialog.current : document.activeElement === last) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (opener instanceof HTMLElement) opener.focus()
    }
  }, [])
  return (
    <ModalPortal><div
      ref={dialog}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
      onClick={() => { if (!busy) onClose() }}
      role="dialog"
      aria-label={title}
      aria-modal="true"
      tabIndex={-1}
    >
      <div
        className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-lg bg-cs-surface p-5 shadow-xl "
        onClick={e => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-cs-text">{title}</h3>
          <button onClick={onClose} disabled={busy} aria-label="Close dialog" className="text-cs-text-2 hover:text-cs-text-2 ">✕</button>
        </div>
        {error && <p role="alert" className="mb-3 text-xs text-red-700 dark:text-red-400">{error}</p>}
        {children}
      </div>
    </div></ModalPortal>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="text-xs text-cs-muted">{label}</span>
      <div className="mt-0.5">{children}</div>
    </label>
  )
}

function GrantTypeSelect({ value, onChange, nullable = false, required = true }: {
  value: string | null
  onChange: (v: string | null) => void
  nullable?: boolean
  required?: boolean
}) {
  const hasLegacy = value != null && value !== '' && !GRANT_TYPE_NAMES.includes(value as GrantTypeName)
  return (
    <select
      value={value ?? ''}
      onChange={e => onChange(e.target.value === '' ? null : e.target.value)}
      required={required && !nullable}
      className="w-full rounded-md border border-cs-border-strong bg-cs-surface px-2 py-1.5 text-xs text-cs-text"
    >
      {nullable && <option value="">(none)</option>}
      {!nullable && (value === '' || value == null) && <option value="" disabled>Select…</option>}
      {GRANT_TYPE_NAMES.map(name => <option key={name} value={name}>{name}</option>)}
      {hasLegacy && <option value={value!}>{value} (legacy)</option>}
    </select>
  )
}

function FormActions({ mode, busy, onCancel, onDelete }: { mode: Mode; busy: boolean; onCancel: () => void; onDelete?: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 pt-3">
      <button type="submit" disabled={busy} className="rounded-md bg-cs-brand dark:bg-rose-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-cs-brand-hover dark:hover:bg-rose-900 disabled:opacity-50">Save</button>
      <button type="button" onClick={onCancel} disabled={busy} className="rounded-md border border-cs-border-strong px-3 py-1.5 text-xs font-medium text-cs-text-2 hover:bg-cs-raised disabled:opacity-50 ">Cancel</button>
      {mode === 'edit' && onDelete && (
        <button type="button" onClick={onDelete} disabled={busy} className="ml-auto rounded-md border border-rose-300 px-3 py-1.5 text-xs font-medium text-cs-brand dark:text-rose-300 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-900 dark:hover:bg-rose-950">Delete</button>
      )}
    </div>
  )
}

function AddButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button onClick={onClick} className="rounded-md bg-cs-brand dark:bg-rose-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-800">
      + {label}
    </button>
  )
}

function RowCount({ n, noun }: { n: number; noun: string }) {
  return <p className="text-xs text-cs-text-2">{n} {noun}{n === 1 ? '' : 's'}</p>
}

export default function Content() {
  const me = useMe()
  const { hash } = useLocation()
  const active = categories.find(category => category.hash === hash)
  const [blob, setBlob] = useState<ContentBlob | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')

  const reload = async () => {
    setError('')
    try {
      resetContentCache()
      const data = await api.getContent()
      setBlob(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load content')
    }
  }

  useEffect(() => { reload() }, [])

  if (!me) return null
  if (!(me.is_admin || me.is_content_admin)) {
    return <Navigate to="/" replace />
  }
  if (!blob) {
    return error
      ? <p role="alert" className="text-xs text-red-700 dark:text-red-400">{error}</p>
      : <p role="status" className="text-xs text-cs-text-2">Loading content…</p>
  }

  async function wrap(fn: () => Promise<unknown>, successMsg: string) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await fn()
      setNotice(successMsg)
      await reload()
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed')
      return false
    } finally {
      setBusy(false)
    }
  }

  return (
    <SectionNavigation
      title="Content Admin"
      categories={categories}
      active={active}
    >
      <h2 className="text-base font-semibold text-cs-text">{active?.label}</h2>
      <p className="text-xs text-cs-text-2">Saved changes take effect immediately.</p>
      {error && active?.hash === '#settings' && <p role="alert" className="text-xs text-red-700 dark:text-red-400">{error}</p>}
      {notice && <p role="status" className="text-xs text-green-800 dark:text-green-400">{notice}</p>}

      {active?.hash === '#templates' && <TemplatesTab blob={blob} wrap={wrap} busy={busy} error={error} clearError={() => setError('')} />}
      {active?.hash === '#variants' && <VariantsTab blob={blob} wrap={wrap} busy={busy} error={error} clearError={() => setError('')} />}
      {active?.hash === '#rates' && <RatesTab blob={blob} wrap={wrap} busy={busy} error={error} clearError={() => setError('')} />}
      {active?.hash === '#refinances' && <RefinancesTab blob={blob} wrap={wrap} busy={busy} error={error} clearError={() => setError('')} />}
      {active?.hash === '#settings' && <SettingsTab blob={blob} wrap={wrap} busy={busy} />}
    </SectionNavigation>
  )
}

// ── Grant Templates ──────────────────────────────────────────────────────

type TemplateDraft = GrantTemplateCreate & { id?: number }

function TemplatesTab({ blob, wrap, busy, error, clearError }: { blob: ContentBlob; wrap: WrapFn; busy: boolean; error: string; clearError: () => void }) {
  const [modal, setModal] = useState<{ mode: Mode; draft: TemplateDraft } | null>(null)

  const openAdd = () => setModal({
    mode: 'add',
    draft: {
      year: new Date().getFullYear() + 1,
      type: GRANT_TYPE_NAMES[0],
      vest_start: '',
      periods: 4,
      exercise_date: '',
      default_catch_up: false,
      show_dp_shares: false,
      default_purchase_due_date: null,
      default_tax_due_date: null,
      display_order: blob.grant_templates.length,
    },
  })
  const openEdit = (t: GrantTemplate) => setModal({ mode: 'edit', draft: { ...t } })
  const close = () => { setModal(null); clearError() }
  const patch = (p: Partial<TemplateDraft>) => modal && setModal({ ...modal, draft: { ...modal.draft, ...p } })

  const handleSave = async () => {
    if (!modal) return
    const { id: _id, ...data } = modal.draft
    if (modal.mode === 'add') {
      if (await wrap(() => api.createGrantTemplate(data), 'Grant template added')) close()
    } else {
      if (await wrap(() => api.updateGrantTemplate(modal.draft.id!, data), 'Grant template saved')) close()
    }
  }
  const handleDelete = async () => {
    if (!modal || modal.mode !== 'edit' || modal.draft.id == null || !confirm('Delete this content record?')) return
    if (await wrap(() => api.deleteGrantTemplate(modal.draft.id!), 'Grant template removed')) close()
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <RowCount n={blob.grant_templates.length} noun="template" />
        <AddButton onClick={openAdd} label="Add template" />
      </div>

      <div className="overflow-x-auto rounded-md border border-cs-border">
        <table className="w-full min-w-[420px] text-xs">
          <thead className="bg-cs-raised">
            <tr>
              <th className="px-2 py-1 text-left">Year</th>
              <th className="px-2 py-1 text-left">Type</th>
              <th className="px-2 py-1 text-left">Vest start</th>
              <th className="px-2 py-1 text-left">Periods</th>
            </tr>
          </thead>
          <tbody>
            {blob.grant_templates.map(t => (
              <tr
                key={t.id}
                onClick={() => openEdit(t)}
                className="cursor-pointer border-t border-cs-border hover:bg-cs-raised "
              >
                <td className="px-2 py-1"><button type="button" onClick={e => { e.stopPropagation(); openEdit(t) }} aria-label={`Edit ${t.year} ${t.type} template`} className="text-cs-brand dark:text-rose-300 underline">{t.year}</button></td>
                <td className="px-2 py-1">{t.type}</td>
                <td className="px-2 py-1">{t.vest_start}</td>
                <td className="px-2 py-1">{t.periods}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {modal && (
        <Modal
          busy={busy}
          error={error}
          title={modal.mode === 'add' ? 'Add grant template' : `Edit ${modal.draft.year} ${modal.draft.type}`}
          onClose={close}
        >
          <form onSubmit={e => { e.preventDefault(); handleSave() }} className="space-y-3">
            <Field label="Year"><TextInput type="number" value={modal.draft.year} onChange={e => patch({ year: Number(e.target.value) })} required /></Field>
            <Field label="Type"><GrantTypeSelect value={modal.draft.type} onChange={v => patch({ type: v ?? '' })} /></Field>
            <Field label="Vest start"><DateInput value={modal.draft.vest_start} onChange={e => patch({ vest_start: e.target.value })} required /></Field>
            <Field label="Periods"><TextInput type="number" min={1} value={modal.draft.periods} onChange={e => patch({ periods: Number(e.target.value) })} required /></Field>
            <Field label="Exercise date"><DateInput value={modal.draft.exercise_date} onChange={e => patch({ exercise_date: e.target.value })} required /></Field>
            <Field label="Display order"><TextInput type="number" value={modal.draft.display_order ?? 0} onChange={e => patch({ display_order: Number(e.target.value) })} /></Field>
            {modal.draft.type === 'Purchase' && (
              <>
                <label className="flex items-center gap-2 text-xs">
                  <input type="checkbox" checked={!!modal.draft.default_catch_up} onChange={e => patch({
                    default_catch_up: e.target.checked,
                    // Clear the tax due date if catch-up flips off (Purchase has no other path to tax loans).
                    default_tax_due_date: !e.target.checked ? null : modal.draft.default_tax_due_date,
                  })} />
                  Default catch-up
                </label>
                <label className="flex items-center gap-2 text-xs">
                  <input type="checkbox" checked={!!modal.draft.show_dp_shares} onChange={e => patch({ show_dp_shares: e.target.checked })} />
                  Show DP shares
                </label>
              </>
            )}
            {modal.draft.type === 'Purchase' && (
              <Field label="Purchase-loan due date (YYYY-MM-DD)">
                <DateInput
                  value={modal.draft.default_purchase_due_date ?? ''}
                  onChange={e => patch({ default_purchase_due_date: e.target.value || null })}
                />
              </Field>
            )}
            {/* Tax-loan due date is only meaningful when the template can generate tax
 loans: Bonus/Free templates (when the user enters $0 cost basis at wizard
 time) or Purchase templates with a catch-up sub-schedule. */}
            {(modal.draft.type === 'Bonus' || modal.draft.type === 'Free' || modal.draft.default_catch_up) && (
              <Field label="Tax-loan due date (YYYY-MM-DD)">
                <DateInput
                  value={modal.draft.default_tax_due_date ?? ''}
                  onChange={e => patch({ default_tax_due_date: e.target.value || null })}
                  placeholder="leave empty to inherit from purchase loan"
                />
              </Field>
            )}
            <FormActions mode={modal.mode} busy={busy} onCancel={close} onDelete={handleDelete} />
          </form>
        </Modal>
      )}
    </section>
  )
}

// ── Bonus Variants ───────────────────────────────────────────────────────

type VariantDraft = Omit<BonusScheduleVariant, 'id'> & { id?: number }

function VariantsTab({ blob, wrap, busy, error, clearError }: { blob: ContentBlob; wrap: WrapFn; busy: boolean; error: string; clearError: () => void }) {
  const [modal, setModal] = useState<{ mode: Mode; draft: VariantDraft } | null>(null)

  const openAdd = () => setModal({
    mode: 'add',
    draft: {
      grant_year: new Date().getFullYear(),
      grant_type: GRANT_TYPE_NAMES[0],
      variant_code: '',
      periods: 3,
      label: '',
      is_default: false,
    },
  })
  const openEdit = (v: BonusScheduleVariant) => setModal({ mode: 'edit', draft: { ...v } })
  const close = () => { setModal(null); clearError() }
  const patch = (p: Partial<VariantDraft>) => modal && setModal({ ...modal, draft: { ...modal.draft, ...p } })

  const handleSave = async () => {
    if (!modal) return
    const { id: _id, ...data } = modal.draft
    if (modal.mode === 'add') {
      if (await wrap(() => api.createBonusVariant(data), 'Bonus variant added')) close()
    } else {
      if (await wrap(() => api.updateBonusVariant(modal.draft.id!, data), 'Bonus variant saved')) close()
    }
  }
  const handleDelete = async () => {
    if (!modal || modal.mode !== 'edit' || modal.draft.id == null || !confirm('Delete this content record?')) return
    if (await wrap(() => api.deleteBonusVariant(modal.draft.id!), 'Bonus variant removed')) close()
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <RowCount n={blob.bonus_schedule_variants.length} noun="variant" />
        <AddButton onClick={openAdd} label="Add variant" />
      </div>

      <div className="overflow-x-auto rounded-md border border-cs-border">
        <table className="w-full min-w-[420px] text-xs">
          <thead className="bg-cs-raised">
            <tr>
              <th className="px-2 py-1 text-left">Year</th>
              <th className="px-2 py-1 text-left">Type</th>
              <th className="px-2 py-1 text-left">Code</th>
              <th className="px-2 py-1 text-left">Periods</th>
              <th className="px-2 py-1 text-left">Default</th>
            </tr>
          </thead>
          <tbody>
            {blob.bonus_schedule_variants.map(v => (
              <tr
                key={v.id}
                onClick={() => openEdit(v)}
                className="cursor-pointer border-t border-cs-border hover:bg-cs-raised "
              >
                <td className="px-2 py-1">{v.grant_year}</td>
                <td className="px-2 py-1">{v.grant_type}</td>
                <td className="px-2 py-1"><button type="button" onClick={e => { e.stopPropagation(); openEdit(v) }} aria-label={`Edit ${v.grant_year} ${v.variant_code} variant`} className="text-cs-brand dark:text-rose-300 underline">{v.variant_code}</button></td>
                <td className="px-2 py-1">{v.periods}</td>
                <td className="px-2 py-1">{v.is_default ? 'yes' : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {modal && (
        <Modal
          busy={busy}
          error={error}
          title={modal.mode === 'add' ? 'Add bonus variant' : `Edit variant ${modal.draft.variant_code}`}
          onClose={close}
        >
          <form onSubmit={e => { e.preventDefault(); handleSave() }} className="space-y-3">
            <Field label="Grant year"><TextInput type="number" value={modal.draft.grant_year} onChange={e => patch({ grant_year: Number(e.target.value) })} required /></Field>
            <Field label="Grant type"><GrantTypeSelect value={modal.draft.grant_type} onChange={v => patch({ grant_type: v ?? '' })} /></Field>
            <Field label="Variant code"><TextInput value={modal.draft.variant_code} onChange={e => patch({ variant_code: e.target.value })} required /></Field>
            <Field label="Periods"><TextInput type="number" min={1} value={modal.draft.periods} onChange={e => patch({ periods: Number(e.target.value) })} required /></Field>
            <Field label="Label"><TextInput value={modal.draft.label} onChange={e => patch({ label: e.target.value })} /></Field>
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={modal.draft.is_default} onChange={e => patch({ is_default: e.target.checked })} />
              Default variant for this year/type
            </label>
            <FormActions mode={modal.mode} busy={busy} onCancel={close} onDelete={handleDelete} />
          </form>
        </Modal>
      )}
    </section>
  )
}

// ── Loan Rates ───────────────────────────────────────────────────────────

type RateDraft = LoanRateCreate & { id?: number }

function RatesTab({ blob, wrap, busy, error, clearError }: { blob: ContentBlob; wrap: WrapFn; busy: boolean; error: string; clearError: () => void }) {
  const [kind, setKind] = useState<'interest' | 'tax' | 'purchase_original'>('interest')
  const [modal, setModal] = useState<{ mode: Mode; draft: RateDraft } | null>(null)

  const rows = blob.loan_rates_all
    .filter(r => r.loan_kind === kind)
    .sort((a, b) => (a.grant_type ?? '').localeCompare(b.grant_type ?? '') || a.year - b.year)

  const openAdd = () => setModal({
    mode: 'add',
    draft: {
      loan_kind: kind,
      year: new Date().getFullYear(),
      rate: 0,
      grant_type: kind === 'tax' ? 'Bonus' : null,
    },
  })
  const openEdit = (r: LoanRateRow) => setModal({ mode: 'edit', draft: { ...r } })
  const close = () => { setModal(null); clearError() }
  const patch = (p: Partial<RateDraft>) => modal && setModal({ ...modal, draft: { ...modal.draft, ...p } })

  const handleSave = async () => {
    if (!modal) return
    const { id: _id, ...data } = modal.draft
    if (modal.mode === 'add') {
      if (await wrap(() => api.createLoanRate(data), 'Loan rate added')) close()
    } else {
      if (await wrap(() => api.updateLoanRate(modal.draft.id!, data), 'Loan rate saved')) close()
    }
  }
  const handleDelete = async () => {
    if (!modal || modal.mode !== 'edit' || modal.draft.id == null || !confirm('Delete this content record?')) return
    if (await wrap(() => api.deleteLoanRate(modal.draft.id!), 'Loan rate removed')) close()
  }

  const draftKind = modal?.draft.loan_kind ?? kind

  return (
    <section className="space-y-3">
      <div className="flex gap-1">
        <TabButton active={kind === 'interest'} label="Interest" onClick={() => setKind('interest')} />
        <TabButton active={kind === 'tax'} label="Tax" onClick={() => setKind('tax')} />
        <TabButton active={kind === 'purchase_original'} label="Purchase (original)" onClick={() => setKind('purchase_original')} />
      </div>

      <div className="flex items-center justify-between gap-2">
        <RowCount n={rows.length} noun="rate" />
        <AddButton onClick={openAdd} label="Add rate" />
      </div>

      <div className="overflow-x-auto rounded-md border border-cs-border">
        <table className="w-full min-w-[360px] text-xs">
          <thead className="bg-cs-raised">
            {kind === 'interest' && <tr><th className="px-2 py-1 text-left">Year</th><th className="px-2 py-1 text-left">Rate</th></tr>}
            {kind === 'tax' && <tr><th className="px-2 py-1 text-left">Grant type</th><th className="px-2 py-1 text-left">Year</th><th className="px-2 py-1 text-left">Rate</th></tr>}
            {kind === 'purchase_original' && <tr><th className="px-2 py-1 text-left">Year</th><th className="px-2 py-1 text-left">Rate</th></tr>}
          </thead>
          <tbody>
            {rows.map(r => (
              <tr
                key={r.id}
                onClick={() => openEdit(r)}
                className="cursor-pointer border-t border-cs-border hover:bg-cs-raised "
              >
                {kind === 'tax' && <td className="px-2 py-1">{r.grant_type}</td>}
                <td className="px-2 py-1"><button type="button" onClick={e => { e.stopPropagation(); openEdit(r) }} aria-label={`Edit ${r.year} ${r.loan_kind} rate${kind === 'tax' ? ` for ${r.grant_type}` : ''}`} className="text-cs-brand dark:text-rose-300 underline">{r.year}</button></td>
                <td className="px-2 py-1">{(r.rate * 100).toFixed(3)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {modal && (
        <Modal
          busy={busy}
          error={error}
          title={modal.mode === 'add' ? `Add ${draftKind} rate` : `Edit ${draftKind} rate ${modal.draft.year}`}
          onClose={close}
        >
          <form onSubmit={e => { e.preventDefault(); handleSave() }} className="space-y-3">
            <Field label="Kind">
              <input
                value={draftKind}
                disabled
                className="w-full rounded-md border border-cs-border-strong bg-cs-raised px-2 py-1.5 text-xs text-cs-muted "
              />
            </Field>
            {draftKind === 'tax' && (
              <Field label="Grant type">
                <GrantTypeSelect value={modal.draft.grant_type ?? ''} onChange={v => patch({ grant_type: v })} />
              </Field>
            )}
            <Field label="Year"><TextInput type="number" value={modal.draft.year} onChange={e => patch({ year: Number(e.target.value) })} required /></Field>
            <Field label="Rate (%)">
              <TextInput type="number" step="0.01" value={+(modal.draft.rate * 100).toFixed(4)} onChange={e => patch({ rate: Number(e.target.value) / 100 })} required />
            </Field>
            {draftKind === 'purchase_original' && (
              <p className="text-[11px] text-cs-muted">
                Due date for purchase loans lives on the Purchase grant template.
              </p>
            )}
            <FormActions mode={modal.mode} busy={busy} onCancel={close} onDelete={handleDelete} />
          </form>
        </Modal>
      )}
    </section>
  )
}

// ── Refinance Chains ─────────────────────────────────────────────────────

type RefiDraft = LoanRefinanceCreate & { id?: number }

function RefinancesTab({ blob, wrap, busy, error, clearError }: { blob: ContentBlob; wrap: WrapFn; busy: boolean; error: string; clearError: () => void }) {
  const [modal, setModal] = useState<{ mode: Mode; draft: RefiDraft } | null>(null)

  const openAdd = () => setModal({
    mode: 'add',
    draft: {
      chain_kind: 'purchase',
      grant_year: new Date().getFullYear(),
      grant_type: 'Purchase',
      orig_loan_year: null,
      order_idx: 0,
      date: '',
      rate: 0,
      loan_year: new Date().getFullYear(),
      due_date: '',
      orig_due_date: null,
    },
  })
  const openEdit = (r: LoanRefinanceRow) => setModal({ mode: 'edit', draft: { ...r } })
  const close = () => { setModal(null); clearError() }
  const patch = (p: Partial<RefiDraft>) => modal && setModal({ ...modal, draft: { ...modal.draft, ...p } })

  const handleSave = async () => {
    if (!modal) return
    const { id: _id, ...data } = modal.draft
    if (modal.mode === 'add') {
      if (await wrap(() => api.createLoanRefinance(data), 'Refinance added')) close()
    } else {
      if (await wrap(() => api.updateLoanRefinance(modal.draft.id!, data), 'Refinance saved')) close()
    }
  }
  const handleDelete = async () => {
    if (!modal || modal.mode !== 'edit' || modal.draft.id == null || !confirm('Delete this content record?')) return
    if (await wrap(() => api.deleteLoanRefinance(modal.draft.id!), 'Refinance removed')) close()
  }

  const sorted = [...blob.loan_refinances_all].sort((a, b) =>
    a.chain_kind.localeCompare(b.chain_kind)
    || a.grant_year - b.grant_year
    || (a.grant_type ?? '').localeCompare(b.grant_type ?? '')
    || (a.orig_loan_year ?? 0) - (b.orig_loan_year ?? 0)
    || a.order_idx - b.order_idx
  )

  const isTax = modal?.draft.chain_kind === 'tax'

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <RowCount n={sorted.length} noun="refinance" />
        <AddButton onClick={openAdd} label="Add refinance" />
      </div>

      <div className="overflow-x-auto rounded-md border border-cs-border">
        <table className="w-full min-w-[560px] text-xs">
          <thead className="bg-cs-raised">
            <tr>
              <th className="px-2 py-1 text-left">Chain</th>
              <th className="px-2 py-1 text-left">Grant</th>
              <th className="px-2 py-1 text-left">#</th>
              <th className="px-2 py-1 text-left">Date</th>
              <th className="px-2 py-1 text-left">Rate</th>
              <th className="px-2 py-1 text-left">Due</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map(r => (
              <tr
                key={r.id}
                onClick={() => openEdit(r)}
                className="cursor-pointer border-t border-cs-border hover:bg-cs-raised "
              >
                <td className="px-2 py-1">{r.chain_kind}</td>
                <td className="px-2 py-1">{r.grant_year} {r.grant_type}{r.chain_kind === 'tax' && r.orig_loan_year != null ? ` / orig ${r.orig_loan_year}` : ''}</td>
                <td className="px-2 py-1">{r.order_idx}</td>
                <td className="px-2 py-1"><button type="button" onClick={e => { e.stopPropagation(); openEdit(r) }} aria-label={`Edit ${r.grant_year} ${r.date} refinance`} className="text-cs-brand dark:text-rose-300 underline">{r.date}</button></td>
                <td className="px-2 py-1">{(r.rate * 100).toFixed(3)}%</td>
                <td className="px-2 py-1">{r.due_date}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {modal && (
        <Modal
          busy={busy}
          error={error}
          title={modal.mode === 'add' ? 'Add refinance' : `Edit refinance ${modal.draft.date}`}
          onClose={close}
        >
          <form onSubmit={e => { e.preventDefault(); handleSave() }} className="space-y-3">
            <Field label="Chain kind">
              <select
                value={modal.draft.chain_kind}
                disabled={modal.mode === 'edit'}
                onChange={e => patch({ chain_kind: e.target.value as 'purchase' | 'tax' })}
                className="w-full rounded-md border border-cs-border-strong bg-cs-surface px-2 py-1.5 text-xs text-cs-text disabled:bg-cs-raised disabled:text-cs-muted "
              >
                <option value="purchase">purchase</option>
                <option value="tax">tax</option>
              </select>
            </Field>
            <Field label="Grant year"><TextInput type="number" value={modal.draft.grant_year} onChange={e => patch({ grant_year: Number(e.target.value) })} required /></Field>
            <Field label="Grant type"><GrantTypeSelect value={modal.draft.grant_type ?? ''} onChange={v => patch({ grant_type: v })} /></Field>
            {isTax && (
              <Field label="Original loan year">
                <TextInput type="number" value={modal.draft.orig_loan_year ?? ''} onChange={e => patch({ orig_loan_year: e.target.value === '' ? null : Number(e.target.value) })} />
              </Field>
            )}
            <Field label="Order"><TextInput type="number" min={0} value={modal.draft.order_idx} onChange={e => patch({ order_idx: Number(e.target.value) })} required /></Field>
            <Field label="Refi date"><DateInput value={modal.draft.date} onChange={e => patch({ date: e.target.value })} required /></Field>
            <Field label="Rate (%)"><TextInput type="number" step="0.01" value={+(modal.draft.rate * 100).toFixed(4)} onChange={e => patch({ rate: Number(e.target.value) / 100 })} required /></Field>
            <Field label="Loan year"><TextInput type="number" value={modal.draft.loan_year} onChange={e => patch({ loan_year: Number(e.target.value) })} required /></Field>
            <Field label="Due date"><DateInput value={modal.draft.due_date} onChange={e => patch({ due_date: e.target.value })} required /></Field>
            {isTax && (
              <Field label="Original due date">
                <DateInput value={modal.draft.orig_due_date ?? ''} onChange={e => patch({ orig_due_date: e.target.value === '' ? null : e.target.value })} />
              </Field>
            )}
            <FormActions mode={modal.mode} busy={busy} onCancel={close} onDelete={handleDelete} />
          </form>
        </Modal>
      )}
    </section>
  )
}

// ── Program Settings (singleton) ─────────────────────────────────────────

const settingFields = [
  { key: 'tax_fallback_federal', label: 'Federal tax fallback (%)', multiplier: 100, max: 100 },
  { key: 'tax_fallback_state', label: 'State tax fallback (%)', multiplier: 100, max: 100 },
  { key: 'dp_min_percent', label: 'Min DP (% of purchase)', multiplier: 100, max: 100 },
  { key: 'dp_min_cap', label: 'Min DP cap ($)', multiplier: 1 },
] as const
type SettingKey = typeof settingFields[number]['key']

function settingsDraft(settings: GrantProgramSettings) {
  return Object.fromEntries(settingFields.map(({ key, multiplier }) =>
    [key, String(+(settings[key] * multiplier).toFixed(4))])) as Record<SettingKey, string>
}

function SettingsTab({ blob, wrap, busy }: { blob: ContentBlob; wrap: WrapFn; busy: boolean }) {
  const [form, setForm] = useState(() => settingsDraft(blob.grant_program_settings))
  const [flexible, setFlexible] = useState(blob.grant_program_settings.flexible_payoff_enabled)
  const [errors, setErrors] = useState<Partial<Record<SettingKey, string>>>({})

  // Reset only on a new server readback, not on a rejected save or busy render.
  const [previousBlob, setPreviousBlob] = useState(blob)
  if (previousBlob !== blob) {
    setPreviousBlob(blob)
    setForm(settingsDraft(blob.grant_program_settings))
    setFlexible(blob.grant_program_settings.flexible_payoff_enabled)
    setErrors({})
  }

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const nextErrors: Partial<Record<SettingKey, string>> = {}
    for (const field of settingFields) {
      const value = Number(form[field.key])
      if (!form[field.key].trim() || !Number.isFinite(value) || value < 0 || ('max' in field && value > field.max)) {
        nextErrors[field.key] = 'max' in field ? 'Enter a percentage from 0 to 100.' : 'Enter a non-negative dollar amount.'
      }
    }
    setErrors(nextErrors)
    const firstInvalid = Object.keys(nextErrors)[0]
    if (firstInvalid) {
      e.currentTarget.querySelector<HTMLInputElement>(`#program-${firstInvalid}`)?.focus()
      return
    }
    const values = Object.fromEntries(settingFields.map(({ key, multiplier }) =>
      [key, Number(form[key]) / multiplier])) as Record<SettingKey, number>
    wrap(() => api.updateGrantProgramSettings({ ...values, flexible_payoff_enabled: flexible }), 'Program settings saved')
  }

  return (
    <form noValidate onSubmit={handleSubmit} className="grid grid-cols-1 gap-3 md:grid-cols-2">
      {settingFields.map(({ key, label, ...field }) => {
        const id = `program-${key}`
        return (
          <div key={key} className="flex flex-col text-xs">
            <label htmlFor={id} className="mb-1 font-medium text-cs-text-2">{label}</label>
            <TextInput id={id} type="number" min={0} max={'max' in field ? field.max : undefined} step="any" required
              value={form[key]} aria-invalid={!!errors[key]} aria-describedby={errors[key] ? `${id}-error` : undefined}
              onChange={e => {
                setForm(f => ({ ...f, [key]: e.target.value }))
                setErrors(previous => ({ ...previous, [key]: undefined }))
              }} />
            {errors[key] && <p id={`${id}-error`} role="alert" className="mt-1 text-xs text-red-700 dark:text-red-400">{errors[key]}</p>}
          </div>
        )
      })}

      <div className="col-span-full rounded-md border border-cs-border p-3 text-[11px] text-cs-text-2 ">
        <span className="font-medium text-cs-text-2 ">Derived price years: </span>
        <span className="font-mono">{blob.grant_program_settings.price_years_start}</span>–<span className="font-mono">{blob.grant_program_settings.price_years_end}</span>
        {' '}(from Grant Templates and Loan Rates; updates automatically).
      </div>

      <div className="col-span-full rounded-md border border-cs-border p-3 text-xs ">
        <label className="inline-flex items-start gap-2">
          <input
            type="checkbox"
            checked={flexible}
            onChange={e => setFlexible(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="font-medium text-cs-text-2 ">Flexible loan-payoff methods</span>
            <span className="block text-[11px] text-cs-muted">
              When off, loan-payoff sales are forced to the same-tranche method regardless of user preference.
            </span>
          </span>
        </label>
      </div>

      <div className="col-span-full">
        <button
          type="submit"
          disabled={busy}
          className="rounded-md bg-cs-brand dark:bg-rose-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-cs-brand-hover dark:hover:bg-rose-900 disabled:opacity-50"
        >
          Save settings
        </button>
      </div>
    </form>
  )
}
