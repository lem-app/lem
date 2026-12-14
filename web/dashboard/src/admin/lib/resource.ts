// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// One read of the admin API for a page: loaded on mount and whenever its
// key (the request it stands for) changes, and again on refresh(). The old
// data stays while a new read runs (the page dims it); no
// auto-refresh.

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createClient, type AdminApi } from '../api/client';

export const ApiContext = createContext<AdminApi>(createClient());

export function useApi(): AdminApi {
  return useContext(ApiContext);
}

export interface Resource<T> {
  data: T | null;
  error: unknown;
  loading: boolean;
  /** When the shown data was read (the browser's clock), for "Updated …". */
  loadedAt: number | null;
  refresh: () => void;
}

export function useResource<T>(
  key: string,
  load: (api: AdminApi, signal: AbortSignal) => Promise<T>,
): Resource<T> {
  const api = useApi();
  const loadRef = useRef(load);
  loadRef.current = load;
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{
    data: T | null;
    error: unknown;
    loading: boolean;
    loadedAt: number | null;
  }>({ data: null, error: null, loading: true, loadedAt: null });
  useEffect(() => {
    const ac = new AbortController();
    setState((s) => ({ ...s, loading: true }));
    loadRef.current(api, ac.signal).then(
      (data) => {
        if (!ac.signal.aborted) setState({ data, error: null, loading: false, loadedAt: Date.now() });
      },
      (error: unknown) => {
        if (!ac.signal.aborted) setState((s) => ({ ...s, error, loading: false }));
      },
    );
    return () => ac.abort();
  }, [api, key, tick]);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, refresh };
}
