import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './icons';

/* ------------------------------------------------------------------ basics */

export function Spinner({ large = false }: { large?: boolean }) {
  return <span className={`spinner${large ? ' lg' : ''}`} role="status" aria-label="Loading" />;
}

export function LoadingBlock({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="loading-block">
      <Spinner />
      <span>{label}</span>
    </div>
  );
}

export function EmptyState({ icon = 'layers', title, sub, action }: { icon?: IconName; title: string; sub?: string; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-ico"><Icon name={icon} size={24} /></div>
      <div className="empty-title">{title}</div>
      {sub && <div className="empty-sub">{sub}</div>}
      {action && <div className="mt-12">{action}</div>}
    </div>
  );
}

export function Banner({ tone = 'info', children, onClose }: { tone?: 'info' | 'error' | 'ok' | 'warn'; children: ReactNode; onClose?: () => void }) {
  return (
    <div className={`banner ${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <Icon name={tone === 'error' || tone === 'warn' ? 'alert' : tone === 'ok' ? 'check' : 'shield'} size={17} style={{ flex: 'none', marginTop: 1 }} />
      <div style={{ minWidth: 0 }}>{children}</div>
      {onClose && <button className="close" onClick={onClose} aria-label="Dismiss">×</button>}
    </div>
  );
}

export function Badge({ tone = 'neutral', children, dot = true, title }: { tone?: string; children: ReactNode; dot?: boolean; title?: string }) {
  return <span className={`badge ${tone}${dot ? '' : ' no-dot'}`} title={title}>{children}</span>;
}

export function Progress({ value }: { value: number }) {
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  return <div className="progress" role="progressbar" aria-valuenow={v} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${v}%` }} /></div>;
}

/* ------------------------------------------------------------------ buttons */

type BtnProps = {
  children: ReactNode;
  onClick?: () => void;
  type?: 'button' | 'submit';
  variant?: 'default' | 'primary' | 'danger' | 'ghost';
  size?: 'sm' | 'md' | 'lg';
  disabled?: boolean;
  loading?: boolean;
  icon?: IconName;
  className?: string;
  title?: string;
  form?: string;
};

export function Button({ children, onClick, type = 'button', variant = 'default', size = 'md', disabled, loading, icon, className, title, form }: BtnProps) {
  const v = variant === 'default' ? '' : variant === 'primary' ? ' btn-primary' : variant === 'danger' ? ' btn-danger' : ' btn-ghost';
  const s = size === 'sm' ? ' btn-sm' : size === 'lg' ? ' btn-lg' : '';
  return (
    <button
      type={type}
      form={form}
      onClick={onClick}
      disabled={disabled || loading}
      title={title}
      className={`btn${v}${s}${className ? ` ${className}` : ''}`}
    >
      {loading ? <Spinner /> : icon ? <Icon name={icon} size={size === 'sm' ? 14 : 16} /> : null}
      {children}
    </button>
  );
}

export function IconButton({ icon, label, onClick, tone }: { icon: IconName; label: string; onClick?: () => void; tone?: 'danger' }) {
  return (
    <button className="icon-btn" onClick={onClick} aria-label={label} title={label} style={tone === 'danger' ? { color: 'var(--danger)' } : undefined}>
      <Icon name={icon} size={17} />
    </button>
  );
}

/* ------------------------------------------------------------------ page header + cards */

export function PageHeader({ eyebrow, title, sub, actions, crumb }: { eyebrow?: string; title: string; sub?: string; actions?: ReactNode; crumb?: ReactNode }) {
  return (
    <div className="page-head">
      <div className="titles">
        {crumb && <div className="crumb">{crumb}</div>}
        {eyebrow && <div className="eyebrow">{eyebrow}</div>}
        <h1>{title}</h1>
        {sub && <div className="sub">{sub}</div>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </div>
  );
}

export function Card({ title, hint, actions, children, flush, className }: { title?: ReactNode; hint?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean; className?: string }) {
  return (
    <section className={`card${className ? ` ${className}` : ''}`}>
      {(title || actions) && (
        <header className="card-head">
          <div style={{ minWidth: 0 }}>
            {title && <h2>{title}</h2>}
            {hint && <div className="hint">{hint}</div>}
          </div>
          {actions && <div className="row">{actions}</div>}
        </header>
      )}
      <div className={`card-body${flush ? ' flush' : ''}`}>{children}</div>
    </section>
  );
}

export function Stat({ label, value, sub, tone = 'brand', icon }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'brand' | 'ok' | 'warn' | 'danger' | 'violet' | 'teal'; icon?: IconName }) {
  return (
    <div className={`kpi ${tone}`}>
      <div className="k-label">
        {icon && <span className="k-icon"><Icon name={icon} size={16} /></span>}
        <span>{label}</span>
      </div>
      <div className="k-value">{value}</div>
      {sub !== undefined && <div className="k-sub">{sub}</div>}
    </div>
  );
}

/* ------------------------------------------------------------------ forms */

export function Field({ label, required, hint, error, children, className }: { label?: string; required?: boolean; hint?: string; error?: string; children: ReactNode; className?: string }) {
  return (
    <label className={`field${className ? ` ${className}` : ''}`}>
      {label && <span className="label">{label}{required && <span className="req">*</span>}</span>}
      {children}
      {hint && !error && <span className="hint">{hint}</span>}
      {error && <span className="field-error">{error}</span>}
    </label>
  );
}

/* ------------------------------------------------------------------ modal */

export function Modal({ title, children, onClose, footer, wide }: { title: ReactNode; children: ReactNode; onClose: () => void; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [onClose]);

  return createPortal(
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" ref={ref}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="icon-btn" onClick={onClose} aria-label="Close dialog"><Icon name="x" size={17} /></button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({ title, message, confirmLabel = 'Delete', busy, onConfirm, onCancel, tone = 'danger' }: { title: string; message: ReactNode; confirmLabel?: string; busy?: boolean; onConfirm: () => void; onCancel: () => void; tone?: 'danger' | 'primary' }) {
  return (
    <Modal
      title={title}
      onClose={onCancel}
      footer={
        <>
          <Button onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button variant={tone} onClick={onConfirm} loading={busy}>{confirmLabel}</Button>
        </>
      }
    >
      <div style={{ color: 'var(--text-2)' }}>{message}</div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ toasts */

type Toast = { id: number; tone: 'ok' | 'error' | 'info'; text: string };
type ToastCtx = { push: (tone: Toast['tone'], text: string) => void; ok: (text: string) => void; error: (text: string) => void };

const ToastContext = createContext<ToastCtx | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const idRef = useRef(1);

  const remove = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const push = useCallback((tone: Toast['tone'], text: string) => {
    const id = idRef.current++;
    setToasts((t) => [...t.slice(-3), { id, tone, text }]);
    window.setTimeout(() => remove(id), tone === 'error' ? 7000 : 4200);
  }, [remove]);

  const value = useMemo<ToastCtx>(() => ({ push, ok: (t) => push('ok', t), error: (t) => push('error', t) }), [push]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>
            <Icon name={t.tone === 'ok' ? 'check' : t.tone === 'error' ? 'alert' : 'bell'} size={16} style={{ flex: 'none', marginTop: 1 }} />
            <span>{t.text}</span>
            <button onClick={() => remove(t.id)} aria-label="Dismiss notification">×</button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastCtx {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within ToastProvider');
  return ctx;
}

/* ------------------------------------------------------------------ misc */

export function Tabs<T extends string>({ tabs, active, onChange }: { tabs: { id: T; label: string }[]; active: T; onChange: (id: T) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.id} role="tab" aria-selected={active === t.id} className={`tab${active === t.id ? ' active' : ''}`} onClick={() => onChange(t.id)}>
          {t.label}
        </button>
      ))}
    </div>
  );
}
