import { useCallback, useEffect, useState } from 'react';
import { api, apiGet, type ListResult } from './api';
import { LOOKUP_LABELS } from './resources';

export type LookupOption = { id: string; label: string };

const cache = new Map<string, Promise<LookupOption[]>>();

function endpointFor(ref: string): string {
  // Users are not exposed as a generic resource; company users endpoint provides them.
  return ref === 'users' ? '/company/users' : `/${ref}`;
}

function normalize(res: unknown): Record<string, unknown>[] {
  if (Array.isArray(res)) return res as Record<string, unknown>[];
  if (res && typeof res === 'object' && Array.isArray((res as { data?: unknown }).data)) {
    return (res as { data: Record<string, unknown>[] }).data;
  }
  return [];
}

export function loadLookup(ref: string): Promise<LookupOption[]> {
  const key = ref;
  let p = cache.get(key);
  if (!p) {
    p = (async () => {
      const res = await (ref === 'users' ? api(endpointFor(ref)) : apiGet(endpointFor(ref), { limit: 200 }));
      const labelOf = LOOKUP_LABELS[ref];
      return normalize(res)
        .filter((r) => r && r.id !== undefined)
        .map((r) => ({
          id: String(r.id),
          label: labelOf ? labelOf(r) : String(r.name ?? r.id),
        }));
    })().catch((e) => {
      cache.delete(key); // allow retry later
      throw e;
    });
    cache.set(key, p);
  }
  return p;
}

export function invalidateLookup(ref: string): void {
  cache.delete(ref);
}

/** Resolve ids to labels for the given ref resource names. */
export function useLookup(refs: string[]): {
  options: Record<string, LookupOption[]>;
  labels: Record<string, Record<string, string>>;
  loading: boolean;
} {
  const key = refs.slice().sort().join('|');
  const [options, setOptions] = useState<Record<string, LookupOption[]>>({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const list = key ? key.split('|') : [];
    if (list.length === 0) {
      setLoading(false);
      return;
    }
    setLoading(true);
    Promise.all(
      list.map(async (ref) => {
        try {
          return [ref, await loadLookup(ref)] as const;
        } catch {
          return [ref, [] as LookupOption[]] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<string, LookupOption[]> = {};
      for (const [ref, opts] of entries) next[ref] = opts;
      setOptions(next);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [key]);

  const labels: Record<string, Record<string, string>> = {};
  for (const [ref, opts] of Object.entries(options)) {
    const m: Record<string, string> = {};
    for (const o of opts) m[o.id] = o.label;
    labels[ref] = m;
  }
  return { options, labels, loading };
}

export function useLookupRefresh(): () => void {
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  void tick;
  return refresh;
}

export type { ListResult };
