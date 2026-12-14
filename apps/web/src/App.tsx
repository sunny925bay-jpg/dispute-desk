import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { retryDelay, shouldRetry } from './api/client';
import { Layout } from './components/Layout';
import { RequireAuth } from './components/RequireAuth';
import { WakeBanner } from './components/WakeBanner';
import { DisputeDetailPage } from './pages/DisputeDetailPage';
import { DisputeListPage } from './pages/DisputeListPage';
import { LedgerPage } from './pages/LedgerPage';
import { LoginPage } from './pages/LoginPage';
import { NotFoundPage } from './pages/NotFoundPage';

export function App() {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: shouldRetry,
            retryDelay,
            refetchOnWindowFocus: true,
            staleTime: 10_000,
          },
          mutations: { retry: false },
        },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <BrowserRouter>
        {/* Above every route, so it also shows while the first session check is retrying. */}
        <WakeBanner />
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
