import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { apiDelete, apiGet, apiPatch, apiPost, errorMessage, type ListResult, type Row } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, fmtNumber, humanize, statusTone } from '../lib/format';
import { useLookup, type LookupOption } from '../lib/lookups';
import type { FieldSpec, ResourceSpec } from '../lib/resources';
import { Icon } from './icons';
import {
  Badge, Banner, Button, Card, ConfirmDialog, EmptyState, Field, IconButton, LoadingBlock, Modal, PageHeader,
  useToast,
} from './ui';

type Values = Record<string, string>;

const PAGE_SIZE = 20;
const BADGE_KEYS = new Set(['status', 'stage', 'priority', 'employment_type', 'type', 'payment_method', 'payment_terms']);

function initialValues(spec: ResourceSpec, record: Row | null): Values {
  const out: Values = {};
  for (const f of spec.fields) {
    if (record) {
      const v = record[f.key];
      if (v === null || v === undefined) out[f.key] = '';
      else if (f.type === 'boolean') out[f.key] = v ? 'true' : 'false';
      else if (f.type === 'date') out[f.key] = String(v).slice(0, 10);
      else if (f.type === 'time') out[f.key] = String(v).slice(0, 5);
      else out[f.key] = String(v);
    } else {
      out[f.key] = f.type === 'boolean' ? (f.key.startsWith('is_') ? 'true' : 'false') : '';
    }
  }
  return out;
}

function buildPayload(fields: FieldSpec[], values: Values, isEdit: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const raw = values[f.key];
    if (f.type === 'boolean') {
      out[f.key] = raw === 'true';
      continue;
    }
    const empty = raw === undefined || raw === '';
    if (empty) {
      // Omit empty values on create; explicitly clear on edit.
      if (isEdit && !f.required) out[f.key] = null;
      continue;
    }
    if (f.type === 'number' || f.type === 'integer') out[f.key] = Number(raw);
    else if (f.type === 'ref') out[f.key] = raw;
    else out[f.key] = raw.trim();
  }
  return out;
}

function Control({
  f, value, onChange, options,
}: { f: FieldSpec; value: string; onChange: (v: string) => void; options: Record<string, LookupOption[]> }) {
  const id = `f-${f.key}`;
  if (f.type === 'select') {
    return (
      <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">— select —</option>
        {(f.options ?? []).map((o) => (
          <option key={o} value={o}>{humanize(o)}</option>
        ))}
      </select>
    );
  }
  if (f.type === 'ref') {
    const opts = f.ref ? options[f.ref] ?? [] : [];
    return (
      <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">— none —</option>
        {opts.map((o) => (
          <option key={o.id} value={o.id}>{o.label}</option>
        ))}
      </select>
    );
  }
  if (f.type === 'boolean') {
    return (
      <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="true">Yes</option>
        <option value="false">No</option>
      </select>
    );
  }
  if (f.type === 'text') {
    return <textarea id={id} className="textarea" rows={3} value={value} onChange={(e) => onChange(e.target.value)} />;
  }
  const type =
    f.type === 'email' ? 'email' :
    f.type === 'number' || f.type === 'integer' ? 'number' :
    f.type === 'date' ? 'date' :
    f.type === 'time' ? 'time' : 'text';
  return (
    <input
      id={id}
      className="input"
      type={type}
      value={value}
      step={f.type === 'number' ? 'any' : f.type === 'integer' ? '1' : undefined}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function ResourceForm({
  spec, record, options, onClose, onSaved,
}: {
  spec: ResourceSpec;
  record: Row | null;
  options: Record<string, LookupOption[]>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const isEdit = record !== null;
  const [values, setValues] = useState<Values>(() => initialValues(spec, record));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formErr, setFormErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const set = (k: string, v: string) => setValues((s) => ({ ...s, [k]: v }));

  const validate = (): boolean => {
    const e: Record<string, string> = {};
    for (const f of spec.fields) {
      const v = (values[f.key] ?? '').trim();
      if (f.required && v === '') {
        e[f.key] = `${f.label} is required`;
        continue;
      }
      if (v === '') continue;
      if (f.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) {
        e[f.key] = 'Enter a valid email address';
      }
      if (f.type === 'number' || f.type === 'integer') {
        const n = Number(v);
        if (!Number.isFinite(n)) e[f.key] = 'Enter a valid number';
        else if (f.type === 'integer' && !Number.isInteger(n)) e[f.key] = 'Enter a whole number';
      }
    }
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const save = async () => {
    setFormErr(null);
    if (!validate()) return;
    setBusy(true);
    try {
      const payload = buildPayload(spec.fields, values, isEdit);
      if (isEdit) await apiPatch(`/${spec.name}/${String(record?.id)}`, payload);
      else await apiPost(`/${spec.name}`, payload);
      toast.ok(`${spec.singular} ${isEdit ? 'updated' : 'created'}`);
      onSaved();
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

  return (
    <Modal
      title={isEdit ? `Edit ${spec.singular.toLowerCase()}` : `New ${spec.singular.toLowerCase()}`}
      onClose={onClose}
      wide
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" onClick={() => void save()} loading={busy} icon="check">
            {isEdit ? 'Save changes' : `Create ${spec.singular.toLowerCase()}`}
          </Button>
        </>
      )}
    >
      <form onSubmit={onSubmit} noValidate>
        {formErr && <Banner tone="error">{formErr}</Banner>}
        <div className="form-grid">
          {spec.fields.map((f) => (
            <Field key={f.key} label={f.label} required={f.required} error={errors[f.key]}>
              <Control f={f} value={values[f.key] ?? ''} onChange={(v) => set(f.key, v)} options={options} />
            </Field>
          ))}
        </div>
        <button type="submit" style={{ display: 'none' }} aria-hidden="true" tabIndex={-1} />
      </form>
    </Modal>
  );
}

export default function ResourcePage({ spec }: { spec: ResourceSpec }) {
  const { can } = useAuth();
  const toast = useToast();
  const canRead = can(`${spec.module}:read`);
  const canWrite = can(`${spec.module}:write`);

  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Row | null>(null);
  const [deleting, setDeleting] = useState<Row | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(search.trim());
      setOffset(0);
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const load = useCallback(async () => {
    if (!canRead) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setErr(null);
    try {
      const res = await apiGet<ListResult<Row>>(`/${spec.name}`, {
        limit: PAGE_SIZE,
        offset,
        search: query || undefined,
      });
      setRows(res.data ?? []);
      setTotal(res.total ?? 0);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [spec.name, offset, query, canRead]);

  useEffect(() => {
    void load();
  }, [load]);

  const refs = useMemo(
    () => Array.from(new Set(spec.fields.filter((f) => f.type === 'ref' && f.ref).map((f) => f.ref as string))),
    [spec],
  );
  const { options, labels } = useLookup(refs);

  const fieldByKey = useMemo(() => {
    const m: Record<string, FieldSpec> = {};
    for (const f of spec.fields) m[f.key] = f;
    return m;
  }, [spec]);

  const renderCell = (row: Row, key: string, f?: FieldSpec): ReactNode => {
    const v = row[key];
    if (v === null || v === undefined || v === '') return <span className="muted">—</span>;
    if (f?.type === 'ref' && f.ref) {
      const lbl = labels[f.ref]?.[String(v)];
      return lbl ?? <span className="muted">…</span>;
    }
    if (f?.type === 'date') return fmtDate(v);
    if (f?.type === 'time') return String(v).slice(0, 5);
    if (f?.type === 'boolean') return v ? 'Yes' : 'No';
    if (f?.type === 'number' || f?.type === 'integer') return fmtNumber(v, f.type === 'number' ? 2 : 0);
    if (BADGE_KEYS.has(key) && typeof v === 'string' && (f?.type === 'select' || f?.type === 'string')) {
      return <Badge tone={statusTone(v)}>{humanize(v)}</Badge>;
    }
    const text = String(v);
    return text.length > 60 ? <span title={text}>{text.slice(0, 57)}…</span> : text;
  };

  const openCreate = () => {
    setEditing(null);
    setFormOpen(true);
  };
  const openEdit = (row: Row) => {
    setEditing(row);
    setFormOpen(true);
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await apiDelete(`/${spec.name}/${String(deleting.id)}`);
      toast.ok(`${spec.singular} deleted`);
      setDeleting(null);
      void load();
    } catch (e) {
      toast.error(errorMessage(e));
      setDeleting(null);
    } finally {
      setDeleteBusy(false);
    }
  };

  const header = (
    <PageHeader
      eyebrow={spec.module.toUpperCase()}
      title={spec.label}
      sub={`Manage ${spec.label.toLowerCase()} for your company workspace. Changes are saved to the database immediately.`}
      actions={(
        <>
          <Button variant="ghost" icon="refresh" onClick={() => void load()} disabled={loading}>Refresh</Button>
          {canWrite && (
            <Button variant="primary" icon="plus" onClick={openCreate} disabled={!canRead}>
              New {spec.singular.toLowerCase()}
            </Button>
          )}
        </>
      )}
    />
  );

  if (!canRead) {
    return (
      <>
        {header}
        <EmptyState
          icon="lock"
          title="Access restricted"
          sub={`Your role does not include permission to view ${spec.label.toLowerCase()}. Ask a company administrator if you need access.`}
        />
      </>
    );
  }

  const pageStart = total === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(offset + PAGE_SIZE, total);
  const cols = spec.columns.length > 0 ? spec.columns : spec.fields.map((f) => f.key);

  return (
    <>
      {header}

      {err && <Banner tone="error" onClose={() => setErr(null)}>{err}</Banner>}

      <Card
        flush
        title={(
          <div className="search-box">
            <Icon name="search" size={16} />
            <input
              className="input"
              placeholder={`Search ${spec.label.toLowerCase()}…`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label={`Search ${spec.label}`}
            />
          </div>
        )}
        hint={loading ? 'Loading…' : `${total} record${total === 1 ? '' : 's'}`}
      >
        {loading && rows.length === 0 ? (
          <LoadingBlock label={`Loading ${spec.label.toLowerCase()}…`} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={spec.icon}
            title={query ? `No ${spec.label.toLowerCase()} match “${query}”` : `No ${spec.label.toLowerCase()} yet`}
            sub={canWrite ? `Create your first ${spec.singular.toLowerCase()} to get started.` : 'Nothing has been added to this module yet.'}
            action={canWrite && !query ? (
              <Button variant="primary" icon="plus" onClick={openCreate}>New {spec.singular.toLowerCase()}</Button>
            ) : undefined}
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    {cols.map((c) => (
                      <th key={c}>{fieldByKey[c]?.label ?? humanize(c)}</th>
                    ))}
                    <th className="text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={String(row.id)}>
                      {cols.map((c) => (
                        <td key={c}>{renderCell(row, c, fieldByKey[c])}</td>
                      ))}
                      <td className="text-right nowrap">
                        {canWrite ? (
                          <>
                            <IconButton icon="edit" label={`Edit ${spec.singular.toLowerCase()}`} onClick={() => openEdit(row)} />
                            <IconButton icon="trash" tone="danger" label={`Delete ${spec.singular.toLowerCase()}`} onClick={() => setDeleting(row)} />
                          </>
                        ) : (
                          <span className="muted">View only</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="pager">
              <span className="muted small">
                Showing {pageStart}–{pageEnd} of {total}
              </span>
              <div className="row">
                <Button variant="ghost" size="sm" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>
                  Previous
                </Button>
                <Button variant="ghost" size="sm" disabled={offset + PAGE_SIZE >= total || loading} onClick={() => setOffset(offset + PAGE_SIZE)}>
                  Next
                </Button>
              </div>
            </div>
          </>
        )}
      </Card>

      {formOpen && (
        <ResourceForm
          spec={spec}
          record={editing}
          options={options}
          onClose={() => setFormOpen(false)}
          onSaved={() => {
            setFormOpen(false);
            void load();
          }}
        />
      )}

      {deleting && (
        <ConfirmDialog
          title={`Delete ${spec.singular.toLowerCase()}?`}
          message={(
            <span>
              This permanently removes <strong>{String(deleting[spec.fields[0]?.key ?? 'id'] ?? 'this record')}</strong> from your company workspace. This action cannot be undone.
            </span>
          )}
          busy={deleteBusy}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleting(null)}
        />
      )}
    </>
  );
}
