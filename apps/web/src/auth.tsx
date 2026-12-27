import type { AuthConfig, MeResponse } from '@cbt/core';
import { useQuery } from '@tanstack/react-query';
import { useEffect, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { api, ApiError } from './api';
import { withBase } from './lib/base';

export const useAuthConfig = () =>
  useQuery({ queryKey: ['auth-config'], queryFn: () => api.get<AuthConfig>('/api/auth/config'), staleTime: 60_000 });

export const useMe = () =>
  useQuery({
    queryKey: ['me'],
    queryFn: () => api.get<MeResponse>('/api/auth/me'),
    retry: (count, err) => !(err instanceof ApiError && err.status === 401) && count < 2,
  });

/** The signed-in user (or the viewed user). Only use under <RequireAuth>. */
export function useCurrentUser(): MeResponse {
  const me = useMe();
  if (!me.data) throw new Error('useCurrentUser outside RequireAuth');
  return me.data;
}

/** Where single sign-on starts, coming back to `next` (a path inside the app) afterwards. */
export const ssoStartUrl = (next?: string | null): string =>
  withBase(`/api/auth/oidc/start${next && next !== '/' ? `?next=${encodeURIComponent(next)}` : ''}`);

const RECHECK_KEY = 'cbt-sso-recheck';
const RECHECK_RETRY_MS = 10 * 60_000;
/** Decided once per page load, so the re-check never interrupts someone who is already working. */
let recheckNow: boolean | null = null;

/**
 * Whether to go back through the provider now. Only as the app loads, and not again for a while
 * if the last try did not come back signed in (the provider may be down), so it cannot loop.
 */
function shouldRecheckSso(due: boolean): boolean {
  if (recheckNow !== null) return recheckNow;
  recheckNow = false;
  if (!due) return false;
  try {
    const last = Number(window.sessionStorage.getItem(RECHECK_KEY) ?? 0);
    if (Date.now() - last < RECHECK_RETRY_MS) return false;
    window.sessionStorage.setItem(RECHECK_KEY, String(Date.now()));
    recheckNow = true;
  } catch {
    // No storage to remember the try in: leave it to the next sign-in.
  }
  return recheckNow;
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const config = useAuthConfig();
  const me = useMe();
  const location = useLocation();
  // A single sign-on session due its re-check goes back through the provider as the app loads.
  // The provider answers without asking anything while it still knows the person.
  const rechecking = !!me.data && shouldRecheckSso(me.data.ssoRecheck && !me.data.viewingAs);
  const here = location.pathname + location.search;
  useEffect(() => {
    if (rechecking) window.location.replace(ssoStartUrl(here));
  }, [rechecking, here]);
  if (rechecking) return <div className="page-loading">Checking your sign-in…</div>;
  if (config.data?.needsSetup) return <Navigate to="/setup" replace />;
  // A stale "signed out" result may still be cached while we re-check after signing in.
  if (me.isLoading || config.isLoading || (me.isError && me.isFetching)) {
    return <div className="page-loading">Loading…</div>;
  }
  if (me.error instanceof ApiError && me.error.status === 401) {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  if (!me.data) return <div className="page-loading">Could not reach the server.</div>;
  return <>{children}</>;
}
