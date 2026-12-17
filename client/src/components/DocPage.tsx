import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { apiDelete, apiGet, apiPatch, apiPost, errorMessage, type ListResult, type Row } from '../lib/api';
import { useAuth } from '../lib/auth';
import { addDaysInput, fmtDate, fmtMoney, fmtNumber, humanize, statusTone, todayInput } from '../lib/format';
import { useLookup, type LookupOption } from '../lib/lookups';
import { Badge, Banner, Button, Card, ConfirmDialog, EmptyState, Field, IconButton, LoadingBlock, Modal, PageHeader, useToast } from './ui';
import { Icon } from './icons';

export type DocAction = {
  id: string;
  label: string;
  show: (status: string) => boolean;
  success: string;
  confirm?: string;
  icon?: 'send' | 'mail' | 'check' | 'file' | 'refresh' | 'box' | 'credit' | 'zap';
  tone?: 'primary' | 'default';
};

export type DocUiConfig = {
  title: string;
  singular: string;
  sub: string;
  module: string;
  endpoint: string;
  partnerField: 'customer_id' | 'vendor_id';
  partnerRef: 'customers' | 'vendors';
  partnerLabel: string;
  dateFields: { key: string; label: string }[];
  currency?: boolean;
  initialStatus: string;
  transitions: Record<string, string[]>;
  balance?: boolean;
  actions?: DocAction[];
};

type ItemRow = { product_id: string; description: string; quantity: string; unit_price: string; tax_rate: string };
type HeaderValues = { partner: string; currency: string; notes: string } & Record<string, string>;
type DocDetail = Row & { items?: Row[] };

const PAGE_SIZE = 15;
const EMPTY_ITEM: ItemRow = { product_id: '', description: '', quantity: '1', unit_price: '', tax_rate: '' };
const STATUS_BADGE_ONLY = true;

function DocModal({
  cfg, docId, options, onClose, onChanged,
}: {
  cfg: DocUiConfig;
  docId: string | 'new';
  options: Record<string, LookupOption[]>;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { can } = useAuth();
  const toast = useToast();
  const canWrite = can(`${cfg.module}:write`);
  const isNew = docId === 'new';

  const [doc, setDoc] = useState<DocDetail | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [err, setErr] = useState<string | null>(null);
  const [header, setHeader] = useState<HeaderValues>(() => {
    const h: HeaderValues = { partner: '', currency: 'USD', notes: '' };
    cfg.dateFields.forEach((d, i) => { h[d.key] = i === 0 ? todayInput() : addDaysInput(14); });
    return h;
  });
  const [items, setItems] = useState<ItemRow[]>([{ ...EMPTY_ITEM }]);
  const [busy, setBusy] = useState(false);
  const [fieldErr, setFieldErr] = useState<Record<string, string>>({});
  const [formErr, setFormErr] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<DocAction | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const applyDoc = (d: DocDetail) => {
    setDoc(d);
    const h: HeaderValues = { partner: d[cfg.partnerField] ? String(d[cfg.partnerField]) : '', currency: d.currency ? String(d.currency) : 'USD', notes: d.notes ? String(d.notes) : '' };
    for (const df of cfg.dateFields) h[df.key] = d[df.key] ? String(d[df.key]).slice(0, 10) : '';
    setHeader(h);
    const rows: ItemRow[] = (d.items ?? []).map((it) => ({
      product_id: it.product_id ? String(it.product_id) : '',
      description: it.description ? String(it.description) : '',
      quantity: it.quantity !== null && it.quantity !== undefined ? String(Number(it.quantity)) : '1',
      unit_price: it.unit_price !== null && it.unit_price !== undefined ? String(Number(it.unit_price)) : '',
      tax_rate: it.tax_rate !== null && it.tax_rate !== undefined ? String(Number(it.tax_rate)) : '',
    }));
    setItems(rows.length > 0 ? rows : [{ ...EMPTY_ITEM }]);
  };

  const load = useCallback(async () => {
    if (isNew) return;
    setLoading(true);
    setErr(null);
    try {
      const d = await apiGet<DocDetail>(`${cfg.endpoint}/${docId}`);
      applyDoc(d);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg.endpoint, docId, isNew]);

  useEffect(() => {
    void load();
  }, [load]);

  const status = doc?.status ? String(doc.status) : isNew ? cfg.initialStatus : '';
  const editable = canWrite && (isNew || status === cfg.initialStatus);

  const setH = (k: string, v: string) => setHeader((s) => ({ ...s, [k]: v }));
  const setItem = (idx: number, k: keyof ItemRow, v: string) => setItems((s) => s.map((it, i) => (i === idx ? { ...it, [k]: v } : it)));
  const addItem = () => setItems((s) => [...s, { ...EMPTY_ITEM }]);
  const removeItem = (idx: number) => setItems((s) => (s.length <= 1 ? [{ ...EMPTY_ITEM }] : s.filter((_, i) => i !== idx)));

  const validate = (): boolean => {
    const e: Record<string, string> = {};
    if (!header.partner) e.partner = `${cfg.partnerLabel} is required`;
    if (cfg.currency && !header.currency.trim()) e.currency = 'Currency is required';
    for (const df of cfg.dateFields) {
      if (!header[df.key]) e[df.key] = `${df.label} is required`;
    }
    if (items.length === 0) e.items = 'Add at least one line item';
    items.forEach((it, i) => {
      const q = Number(it.quantity);
      if (!Number.isFinite(q) || q <= 0) e[`item-${i}-qty`] = 'Quantity must be greater than 0';
      if (!it.product_id && !it.description.trim()) e[`item-${i}-desc`] = 'Choose a product or enter a description';
      if (it.unit_price.trim() !== '') {
        const p = Number(it.unit_price);
        if (!Number.isFinite(p) || p < 0) e[`item-${i}-price`] = 'Enter a valid price';
      }
      if (it.tax_rate.trim() !== '') {
        const t = Number(it.tax_rate);
        if (!Number.isFinite(t) || t < 0 || t > 100) e[`item-${i}-tax`] = 'Tax rate must be between 0 and 100';
      }
    });
    setFieldErr(e);
    return Object.keys(e).length === 0;
  };

  const buildItemsPayload = () => items.map((it) => {
    const out: Record<string, unknown> = { quantity: Number(it.quantity) };
    if (it.product_id) out.product_id = it.product_id;
    if (it.description.trim()) out.description = it.description.trim();
    if (it.unit_price.trim() !== '') out.unit_price = Number(it.unit_price);
    if (it.tax_rate.trim() !== '') out.tax_rate = Number(it.tax_rate);
    return out;
  });

  const save = async () => {
    setFormErr(null);
    if (!validate()) return;
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        [cfg.partnerField]: header.partner,
        notes: header.notes,
        items: buildItemsPayload(),
      };
      for (const df of cfg.dateFields) payload[df.key] = header[df.key] || null;
      if (cfg.currency) payload.currency = header.currency.trim().toUpperCase();
      if (isNew) {
        const created = await apiPost<DocDetail>(cfg.endpoint, payload);
        toast.ok(`${cfg.singular} created`);
        onChanged();
        if (created && created.id) {
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
          // Switch the modal into viewing the newly created record.
          applyDoc(created);
        } else {
          onClose();
        }
      } else {
        const updated = await apiPatch<DocDetail>(`${cfg.endpoint}/${String(doc?.id)}`, payload);
        toast.ok(`${cfg.singular} updated`);
        if (updated && updated.id) applyDoc(updated); else await load();
        onChanged();
      }
    } catch (e) {
      setFormErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    void save();
  };

  const transition = async (next: string) => {
    if (!doc) return;
    setBusy(true);
    try {
      await apiPost(`${cfg.endpoint}/${String(doc.id)}/status`, { status: next });
      toast.ok(`Status changed to ${humanize(next)}`);
      await load();
      onChanged();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (a: DocAction) => {
    if (!doc) return;
    setConfirmAction(null);
    setBusy(true);
    try {
      await apiPost(`${cfg.endpoint}/${String(doc.id)}/${a.id}`, {});
      toast.ok(a.success);
      await load();
      onChanged();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const doDelete = async () => {
    if (!doc) return;
    setBusy(true);
    try {
      await apiDelete(`${cfg.endpoint}/${String(doc.id)}`);
      toast.ok(`${cfg.singular} deleted`);
      setConfirmDelete(false);
      onChanged();
      onClose();
    } catch (e) {
      toast.error(errorMessage(e));
      setConfirmDelete(false);
    } finally {
      setBusy(false);
    }
  };

  const partnerOptions = options[cfg.partnerRef] ?? [];
  const productOptions = options.products ?? [];
  const productLabel = useMemo(() => {
    const m: Record<string, string> = {};
    for (const o of productOptions) m[o.id] = o.label;
    return m;
  }, [productOptions]);
  const partnerLookup = useMemo(() => {
    const m: Record<string, string> = {};
    for (const o of partnerOptions) m[o.id] = o.label;
    return m;
  }, [partnerOptions]);

  const nextStatuses = doc && !isNew ? cfg.transitions[status] ?? [] : [];
  const actions = doc && !isNew && canWrite ? (cfg.actions ?? []).filter((a) => a.show(status)) : [];

  const title = isNew
    ? `New ${cfg.singular.toLowerCase()}`
    : doc
      ? `${cfg.singular} ${String(doc.number ?? '')}`
      : cfg.singular;

  const itemsTable = (
    <div className="table-wrap">
      <table className="table lines">
        <thead>
          <tr>
            <th style={{ minWidth: 170 }}>Product</th>
            <th style={{ minWidth: 190 }}>Description</th>
            <th className="num">Qty</th>
            <th className="num">Unit price</th>
            <th className="num">Tax %</th>
            <th className="num">Line total</th>
            {editable && <th />}
          </tr>
        </thead>
        <tbody>
          {items.map((it, i) => (
            <tr key={i}>
              <td>
                {editable ? (
                  <select className="select" value={it.product_id} onChange={(e) => setItem(i, 'product_id', e.target.value)} aria-label={`Item ${i + 1} product`}>
                    <option value="">— none —</option>
                    {productOptions.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                  </select>
                ) : (
                  it.product_id ? productLabel[it.product_id] ?? '—' : '—'
                )}
              </td>
              <td>
                {editable ? (
                  <input className="input" value={it.description} placeholder="Description" onChange={(e) => setItem(i, 'description', e.target.value)} aria-label={`Item ${i + 1} description`} />
                ) : (
                  it.description || '—'
                )}
                {fieldErr[`item-${i}-desc`] && <div className="field-error">{fieldErr[`item-${i}-desc`]}</div>}
              </td>
              <td className="num">
                {editable ? (
                  <input className="input" type="number" min="0" step="any" value={it.quantity} onChange={(e) => setItem(i, 'quantity', e.target.value)} aria-label={`Item ${i + 1} quantity`} style={{ width: 84 }} />
                ) : (
                  fmtNumber(it.quantity, 2)
                )}
                {fieldErr[`item-${i}-qty`] && <div className="field-error">{fieldErr[`item-${i}-qty`]}</div>}
              </td>
              <td className="num">
                {editable ? (
                  <input className="input" type="number" min="0" step="any" value={it.unit_price} placeholder="List price" onChange={(e) => setItem(i, 'unit_price', e.target.value)} aria-label={`Item ${i + 1} unit price`} style={{ width: 104 }} />
                ) : (
                  it.unit_price !== '' ? fmtMoney(Number(it.unit_price), header.currency) : '—'
                )}
                {fieldErr[`item-${i}-price`] && <div className="field-error">{fieldErr[`item-${i}-price`]}</div>}
              </td>
              <td className="num">
                {editable ? (
                  <input className="input" type="number" min="0" max="100" step="any" value={it.tax_rate} placeholder="0" onChange={(e) => setItem(i, 'tax_rate', e.target.value)} aria-label={`Item ${i + 1} tax rate`} style={{ width: 76 }} />
                ) : (
                  it.tax_rate !== '' ? `${it.tax_rate}%` : '—'
                )}
                {fieldErr[`item-${i}-tax`] && <div className="field-error">{fieldErr[`item-${i}-tax`]}</div>}
              </td>
              <td className="num">
                {editable
                  ? fmtMoney((Number(it.quantity) || 0) * (Number(it.unit_price) || 0) * (1 + (Number(it.tax_rate) || 0) / 100), header.currency)
                  : fmtMoney(Number(it.line_total ?? it.amount ?? 0), header.currency)}
              </td>
              {editable && (
                <td className="text-right">
                  <IconButton icon="trash" tone="danger" label={`Remove item ${i + 1}`} onClick={() => removeItem(i)} />
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  const footer = (
    <>
      {!isNew && doc && canWrite && status === cfg.initialStatus && (
        <Button variant="ghost" icon="trash" onClick={() => setConfirmDelete(true)} disabled={busy} className="mr-auto">Delete</Button>
      )}
      <Button variant="ghost" onClick={onClose} disabled={busy}>{editable ? 'Cancel' : 'Close'}</Button>
      {editable && (
        <Button variant="primary" icon="check" onClick={() => void save()} loading={busy}>
          {isNew ? `Create ${cfg.singular.toLowerCase()}` : 'Save changes'}
        </Button>
      )}
    </>
  );

  return (
    <Modal title={title} onClose={onClose} wide footer={footer}>
      {loading ? (
        <LoadingBlock label={`Loading ${cfg.singular.toLowerCase()}…`} />
      ) : err ? (
        <Banner tone="error">{err}</Banner>
      ) : (
        <>
          {formErr && <Banner tone="error" onClose={() => setFormErr(null)}>{formErr}</Banner>}

          {!editable && doc && (
            <div className="doc-actions row wrap">
              <Badge tone={statusTone(status)} dot>{humanize(status)}</Badge>
              {canWrite && nextStatuses.map((n) => (
                <Button key={n} variant="default" size="sm" onClick={() => void transition(n)} disabled={busy}>
                  Mark as {humanize(n)}
                </Button>
              ))}
              {actions.map((a) => (
                <Button
                  key={a.id}
                  variant={a.tone === 'primary' ? 'primary' : 'default'}
                  size="sm"
                  icon={a.icon ?? 'zap'}
                  disabled={busy}
                  onClick={() => (a.confirm ? setConfirmAction(a) : void runAction(a))}
                >
                  {a.label}
                </Button>
              ))}
            </div>
          )}

          {editable ? (
            <form onSubmit={onSubmit} noValidate>
              <div className="form-grid">
                <Field label={cfg.partnerLabel} required error={fieldErr.partner}>
                  <select className="select" value={header.partner} onChange={(e) => setH('partner', e.target.value)} aria-label={cfg.partnerLabel}>
                    <option value="">— select {cfg.partnerLabel.toLowerCase()} —</option>
                    {partnerOptions.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                  </select>
                </Field>
                {cfg.dateFields.map((df) => (
                  <Field key={df.key} label={df.label} required error={fieldErr[df.key]}>
                    <input className="input" type="date" value={header[df.key]} onChange={(e) => setH(df.key, e.target.value)} />
                  </Field>
                ))}
                {cfg.currency && (
                  <Field label="Currency" required error={fieldErr.currency}>
                    <input className="input" value={header.currency} maxLength={3} onChange={(e) => setH('currency', e.target.value)} placeholder="USD" />
                  </Field>
                )}
              </div>

              <h4 className="section-title">Line items</h4>
              {fieldErr.items && <div className="field-error">{fieldErr.items}</div>}
              {itemsTable}
              <div className="row" style={{ marginTop: 8 }}>
                <Button variant="ghost" size="sm" icon="plus" onClick={addItem}>Add item</Button>
              </div>

              <div className="form-grid" style={{ marginTop: 14 }}>
                <Field label="Notes" hint="Internal or customer-facing notes for this document">
                  <textarea className="textarea" rows={2} value={header.notes} onChange={(e) => setH('notes', e.target.value)} />
                </Field>
              </div>
              {header.partner && partnerLookup[header.partner] && (
                <p className="hint">{cfg.partnerLabel}: {partnerLookup[header.partner]}</p>
              )}
              <button type="submit" style={{ display: 'none' }} aria-hidden="true" tabIndex={-1} />
            </form>
          ) : doc ? (
            <>
              <div className="doc-meta grid-3">
                <div>
                  <span className="muted small">{cfg.partnerLabel}</span>
                  <div>{String(doc[`${cfg.partnerRef === 'customers' ? 'customer' : 'vendor'}_name`] ?? partnerLookup[String(doc[cfg.partnerField] ?? '')] ?? '—')}</div>
                </div>
                {cfg.dateFields.map((df) => (
                  <div key={df.key}>
                    <span className="muted small">{df.label}</span>
                    <div>{doc[df.key] ? fmtDate(doc[df.key]) : '—'}</div>
                  </div>
                ))}
                {cfg.currency && (
                  <div>
                    <span className="muted small">Currency</span>
                    <div>{String(doc.currency ?? 'USD')}</div>
                  </div>
                )}
              </div>
              <h4 className="section-title">Line items</h4>
              {itemsTable}
              <div className="doc-totals">
                <div className="row between"><span>Subtotal</span><span>{fmtMoney(Number(doc.subtotal ?? 0), String(doc.currency ?? 'USD'))}</span></div>
                <div className="row between"><span>Tax</span><span>{fmtMoney(Number(doc.tax_total ?? doc.tax_amount ?? 0), String(doc.currency ?? 'USD'))}</span></div>
                <div className="row between total"><span>Total</span><strong>{fmtMoney(Number(doc.total ?? 0), String(doc.currency ?? 'USD'))}</strong></div>
                {cfg.balance && doc.balance_due !== undefined && doc.balance_due !== null && (
                  <div className="row between"><span>Balance due</span><strong>{fmtMoney(Number(doc.balance_due), String(doc.currency ?? 'USD'))}</strong></div>
                )}
              </div>
              {doc.notes ? (
                <div className="doc-notes">
                  <span className="muted small">Notes</span>
                  <p>{String(doc.notes)}</p>
                </div>
              ) : null}
              {isNew && (
                <p className="hint"><Icon name="check" size={13} /> {cfg.singular} created.</p>
              )}
            </>
          ) : null}
        </>
      )}

      {confirmAction && (
        <ConfirmDialog
          title={confirmAction.label}
          message={confirmAction.confirm ?? `Run “${confirmAction.label}”?`}
          confirmLabel={confirmAction.label}
          tone="primary"
          busy={busy}
          onConfirm={() => void runAction(confirmAction)}
          onCancel={() => setConfirmAction(null)}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          title={`Delete ${cfg.singular.toLowerCase()}?`}
          message={<span>This permanently removes <strong>{String(doc?.number ?? cfg.singular)}</strong> and its line items.</span>}
          busy={busy}
          onConfirm={() => void doDelete()}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </Modal>
  );
}

export default function DocPage({ cfg, extra }: { cfg: DocUiConfig; extra?: ReactNode }) {
  const { can } = useAuth();
  const canRead = can(`${cfg.module}:read`);
  const canWrite = can(`${cfg.module}:write`);
  const { labels } = useLookup([cfg.partnerRef, 'products']);

  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | 'new' | null>(null);

  useEffect(() => {
    const t = setTimeout(() => { setQuery(search.trim()); setOffset(0); }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const load = useCallback(async () => {
    if (!canRead) { setLoading(false); return; }
    setLoading(true);
    setErr(null);
    try {
      const res = await apiGet<ListResult<Row>>(cfg.endpoint, {
        limit: PAGE_SIZE, offset, status: status || undefined, search: query || undefined,
      });
      setRows(res.data ?? []);
      setTotal(res.total ?? 0);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [cfg.endpoint, offset, status, query, canRead]);

  useEffect(() => { void load(); }, [load]);

  const statuses = useMemo(() => {
    const s = new Set(Object.keys(cfg.transitions));
    for (const list of Object.values(cfg.transitions)) for (const n of list) s.add(n);
    return Array.from(s);
  }, [cfg]);

  const header = (
    <PageHeader
      eyebrow={cfg.module.toUpperCase()}
      title={cfg.title}
      sub={cfg.sub}
      actions={(
        <>
          <Button variant="ghost" icon="refresh" onClick={() => void load()} disabled={loading}>Refresh</Button>
          {canWrite && <Button variant="primary" icon="plus" onClick={() => setOpen('new')}>New {cfg.singular.toLowerCase()}</Button>}
        </>
      )}
    />
  );

  if (!canRead) {
    return (
      <>
        {header}
        <EmptyState icon="lock" title="Access restricted" sub={`Your role does not include permission to view ${cfg.title.toLowerCase()}.`} />
      </>
    );
  }

  const pageStart = total === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(offset + PAGE_SIZE, total);
  const partnerKey = `${cfg.partnerRef === 'customers' ? 'customer' : 'vendor'}_name`;

  return (
    <>
      {header}
      {err && <Banner tone="error" onClose={() => setErr(null)}>{err}</Banner>}

      <Card
        flush
        title={(
          <div className="row wrap gap-sm">
            <div className="search-box">
              <Icon name="search" size={16} />
              <input
                className="input"
                placeholder={`Search by number or ${cfg.partnerLabel.toLowerCase()}…`}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label={`Search ${cfg.title}`}
              />
            </div>
            <select className="select" value={status} onChange={(e) => { setStatus(e.target.value); setOffset(0); }} aria-label="Filter by status" style={{ width: 170 }}>
              <option value="">All statuses</option>
              {statuses.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}
            </select>
          </div>
        )}
        hint={loading ? 'Loading…' : `${total} record${total === 1 ? '' : 's'}`}
      >
        {loading && rows.length === 0 ? (
          <LoadingBlock label={`Loading ${cfg.title.toLowerCase()}…`} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon="file"
            title={status || query ? 'No documents match your filters' : `No ${cfg.title.toLowerCase()} yet`}
            sub={canWrite ? `Create your first ${cfg.singular.toLowerCase()}.` : 'Nothing has been added to this module yet.'}
            action={canWrite && !status && !query ? (
              <Button variant="primary" icon="plus" onClick={() => setOpen('new')}>New {cfg.singular.toLowerCase()}</Button>
            ) : undefined}
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Number</th>
                    <th>{cfg.partnerLabel}</th>
                    <th>Status</th>
                    <th>{cfg.dateFields[0]?.label ?? 'Date'}</th>
                    {cfg.balance && <th className="num">Balance due</th>}
                    <th className="num">Total</th>
                    <th className="text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const st = String(row.status ?? '');
                    return (
                      <tr key={String(row.id)}>
                        <td><strong>{String(row.number ?? '—')}</strong></td>
                        <td>{String(row[partnerKey] ?? labels[cfg.partnerRef]?.[String(row[cfg.partnerField] ?? '')] ?? '—')}</td>
                        <td>{STATUS_BADGE_ONLY && st ? <Badge tone={statusTone(st)} dot>{humanize(st)}</Badge> : '—'}</td>
                        <td>{row[cfg.dateFields[0]?.key ?? ''] ? fmtDate(row[cfg.dateFields[0].key]) : '—'}</td>
                        {cfg.balance && <td className="num">{row.balance_due !== undefined && row.balance_due !== null ? fmtMoney(Number(row.balance_due), String(row.currency ?? 'USD')) : '—'}</td>}
                        <td className="num"><strong>{fmtMoney(Number(row.total ?? 0), String(row.currency ?? 'USD'))}</strong></td>
                        <td className="text-right nowrap">
                          <Button variant="ghost" size="sm" onClick={() => setOpen(String(row.id))}>Open</Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="pager">
              <span className="muted small">Showing {pageStart}–{pageEnd} of {total}</span>
              <div className="row">
                <Button variant="ghost" size="sm" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>Previous</Button>
                <Button variant="ghost" size="sm" disabled={offset + PAGE_SIZE >= total || loading} onClick={() => setOffset(offset + PAGE_SIZE)}>Next</Button>
              </div>
            </div>
          </>
        )}
      </Card>

      {extra}

      {open && (
        <DocModal
          cfg={cfg}
          docId={open}
          options={labels}
          onClose={() => setOpen(null)}
          onChanged={() => void load()}
        />
      )}
    </>
  );
}
