import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import {
  ApiError,
  ServerWakingError,
  clearWaking,
  retryDelay,
  sessionEndedStore,
  setCsrfToken,
  shouldRetry,
} from './api/client';
import { keys } from './api/hooks';
import { Layout } from './components/Layout';
import { RequireAuth } from './components/RequireAuth';
import { WakeBanner } from './components/WakeBanner';
import { DisputeDetailPage } from './pages/DisputeDetailPage';
import { DisputeListPage } from './pages/DisputeListPage';
import { LedgerPage } from './pages/LedgerPage';
import { LoginPage } from './pages/LoginPage';
import { NotFoundPage } from './pages/NotFoundPage';

/**
 * When any request comes back 401 (session expired, revoked, or signed out elsewhere), drop
 * everything cached and send the agent to sign in, remembering where they were.
 */
function SessionEndedRedirect() {
  const ended = useSyncExternalStore(sessionEndedStore.subscribe, sessionEndedStore.get);
  const navigate = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();
  useEffect(() => {
    if (!ended) return;
    sessionEndedStore.set(false);
    if (location.pathname === '/login') return;
    setCsrfToken(null);
    qc.clear();
    void navigate('/login', {
      replace: true,
      state: { from: location.pathname + location.search, expired: true },
    });
  }, [ended, location.pathname, location.search, navigate, qc]);
  return null;
}

export function App() {
  const [client] = useState(() => {
    const qc: QueryClient = new QueryClient({
      queryCache: new QueryCache({
        onError: (err) => {
          // Retries are exhausted: stop claiming "this page retries automatically".
          if (err instanceof ServerWakingError) clearWaking();
        },
      }),
      mutationCache: new MutationCache({
        onError: (err) => {
          // A stale CSRF token (e.g. after signing in from another tab): fetch the current one
          // so the agent's retry succeeds.
          if (err instanceof ApiError && err.code === 'csrf_failed') {
            void qc.invalidateQueries({ queryKey: keys.session });
          }
        },
      }),
      defaultOptions: {
        queries: { retry: shouldRetry, retryDelay, refetchOnWindowFocus: true, staleTime: 10_000 },
        mutations: { retry: false },
      },
    });
    return qc;
  });
  return (
    <QueryClientProvider client={client}>
      <BrowserRouter>
        {/* Above every route, so it also shows while the first session check is retrying. */}
        <WakeBanner />
        <SessionEndedRedirect />
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route
            element={
              <RequireAuth>
                <Layout />
              </RequireAuth>
            }
          >
            <Route path="/" element={<Navigate to="/disputes" replace />} />
            <Route path="/disputes" element={<DisputeListPage />} />
            <Route path="/disputes/:id" element={<DisputeDetailPage />} />
            <Route path="/ledger" element={<LedgerPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
