import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, setCsrfToken } from './client';
import type { DisputeDetail, DisputePage, DisputeStatus, SessionInfo, TrialBalance } from './types';

export const keys = {
  session: ['session'] as const,
  disputes: (p: ListParams) => ['disputes', p] as const,
  dispute: (id: number) => ['dispute', id] as const,
  trialBalance: ['trial-balance'] as const,
};

export function useSession() {
  return useQuery({
    queryKey: keys.session,
    queryFn: async () => {
      const s = await api<SessionInfo>('GET', '/api/auth/session');
      setCsrfToken(s.csrfToken);
      return s;
    },
    staleTime: 5 * 60_000,
  });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { username: string; password: string }) =>
      api<SessionInfo>('POST', '/api/auth/login', body),
    onSuccess: (s) => {
      setCsrfToken(s.csrfToken);
      qc.setQueryData(keys.session, s);
    },
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<undefined>('POST', '/api/auth/logout'),
    // Only forget the session once the server has really ended it.
    onSuccess: () => {
      setCsrfToken(null);
      qc.clear();
    },
  });
}

export interface ListParams {
  statuses: DisputeStatus[];
  q: string;
  cursor: string | null;
  limit: number;
}

export function useDisputes(p: ListParams) {
  const qs = new URLSearchParams();
  if (p.statuses.length > 0) qs.set('status', p.statuses.join(','));
  if (p.q) qs.set('q', p.q);
  if (p.cursor) qs.set('cursor', p.cursor);
  qs.set('limit', String(p.limit));
  return useQuery({
    queryKey: keys.disputes(p),
    queryFn: () => api<DisputePage>('GET', `/api/disputes?${qs.toString()}`),
    placeholderData: keepPreviousData,
  });
}

export function useDispute(id: number, enabled = true) {
  return useQuery({
    enabled,
    queryKey: keys.dispute(id),
    queryFn: () => api<DisputeDetail>('GET', `/api/disputes/${id}`),
  });
}

export function useTrialBalance() {
  return useQuery({
    queryKey: keys.trialBalance,
    queryFn: () => api<TrialBalance>('GET', '/api/ledger/trial-balance'),
  });
}

function useCaseMutation<V>(id: number, call: (v: V) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: call,
    onSettled: async () => {
      // Always refetch: on success to show the result, on 409 to show what changed.
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.dispute(id) }),
        qc.invalidateQueries({ queryKey: ['disputes'] }),
        qc.invalidateQueries({ queryKey: keys.trialBalance }),
      ]);
    },
  });
}

export function useSubmitEvidence(id: number) {
  return useCaseMutation(id, (expectedVersion: number) =>
    api<DisputeDetail>('POST', `/api/disputes/${id}/submit-evidence`, { expectedVersion }),
  );
}

export function useRefund(id: number) {
  return useCaseMutation(id, (v: { expectedVersion: number; amountCents: number; note: string }) =>
    api<DisputeDetail>('POST', `/api/disputes/${id}/refunds`, v),
  );
}

export function useAddNote(id: number) {
  return useCaseMutation(id, (body: string) =>
    api<{ id: number }>('POST', `/api/disputes/${id}/notes`, { body }),
  );
}
