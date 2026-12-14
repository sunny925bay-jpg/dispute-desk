import { Navigate, useLocation } from 'react-router';
import { ApiError } from '../api/client';
import { useSession } from '../api/hooks';
import { ErrorState, Loading } from './States';
import type { ReactNode } from 'react';

export function RequireAuth({ children }: { children: ReactNode }) {
  const session = useSession();
  const location = useLocation();
  if (session.isPending) {
    return (
      <main id="main" style={{ maxWidth: '72rem', margin: '0 auto', padding: '1.5rem 1rem' }}>
        <h1>Dispute Desk</h1>
        <Loading label="Checking your session…" />
      </main>
    );
  }
  if (session.error instanceof ApiError && session.error.status === 401) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }
  if (session.error)
    return <ErrorState error={session.error} onRetry={() => void session.refetch()} />;
  return <>{children}</>;
}
