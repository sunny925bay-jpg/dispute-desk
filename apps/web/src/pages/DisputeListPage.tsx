import { useEffect, useState } from 'react';
import type { ComponentProps } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { useDisputes } from '../api/hooks';
import { DISPUTE_STATUSES, type DisputeStatus } from '../api/types';
import { Deadline } from '../components/Deadline';
import { Empty, ErrorState, Loading } from '../components/States';
import { StatusBadge } from '../components/StatusBadge';
import { STATUS_LABEL } from '../lib/labels';
import { fmt } from '../lib/money';
import styles from './DisputeListPage.module.css';

type OnSubmit = NonNullable<ComponentProps<'form'>['onSubmit']>;

const PAGE_SIZE = 20;

function parseStatuses(v: string | null): DisputeStatus[] {
  return (v ?? '')
    .split(',')
    .filter((s): s is DisputeStatus => (DISPUTE_STATUSES as readonly string[]).includes(s));
}

export function DisputeListPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const statuses = parseStatuses(params.get('status'));
  const q = params.get('q') ?? '';
  const cursor = params.get('cursor');
  // Cursors of the pages before this one, so "Previous page" works (kept in history state).
  const trail = ((location.state as { trail?: string[] } | null)?.trail ?? []).slice();
  const [search, setSearch] = useState(q);
  // Keep the search box in sync when the URL's q changes (back/forward), without an effect.
  const [shownQ, setShownQ] = useState(q);
  if (shownQ !== q) {
    setShownQ(q);
    setSearch(q);
  }
  const list = useDisputes({ statuses, q, cursor, limit: PAGE_SIZE });

  useEffect(() => {
    document.title = 'Disputes · Dispute Desk';
  }, []);

  const update = (next: { statuses?: DisputeStatus[]; q?: string }) => {
    const p = new URLSearchParams();
    const st = next.statuses ?? statuses;
    const qq = next.q ?? q;
    if (st.length > 0) p.set('status', st.join(','));
    if (qq) p.set('q', qq);
    setParams(p); // filters reset pagination
  };

  const toggle = (s: DisputeStatus) => {
    update({ statuses: statuses.includes(s) ? statuses.filter((x) => x !== s) : [...statuses, s] });
  };

  const onSearch: OnSubmit = (e) => {
    e.preventDefault();
    update({ q: search.trim() });
  };

  const goNext = (next: string) => {
    const p = new URLSearchParams(params);
    p.set('cursor', next);
    void navigate({ search: p.toString() }, { state: { trail: [...trail, cursor ?? ''] } });
  };
  const goPrev = () => {
    const p = new URLSearchParams(params);
    const prev = trail.pop();
    if (prev) p.set('cursor', prev);
    else p.delete('cursor');
    void navigate({ search: p.toString() }, { state: { trail } });
  };

  const pageNumber = trail.length + 1;

  return (
    <>
      <h1>Disputes</h1>
      <section aria-labelledby="filters-heading" className={`card ${styles.filters}`}>
        <h2 id="filters-heading" className="visually-hidden">
          Filters
        </h2>
        <form role="search" className={styles.search} onSubmit={onSearch}>
          <div className="field">
            <label htmlFor="q">Search</label>
            <p id="q-hint" className="hint">
              Stripe dispute or charge id, or reason
            </p>
            <div className={styles.searchRow}>
              <input
                id="q"
                type="search"
                aria-describedby="q-hint"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                }}
              />
              <button type="submit" className="button">
                Search
              </button>
            </div>
          </div>
        </form>
        <fieldset className={styles.statuses}>
          <legend>Status</legend>
          {DISPUTE_STATUSES.map((s) => (
            <label key={s} className={styles.check}>
              <input
                type="checkbox"
                checked={statuses.includes(s)}
                onChange={() => {
                  toggle(s);
                }}
              />
              {STATUS_LABEL[s]}
            </label>
          ))}
        </fieldset>
      </section>

      <section aria-labelledby="results-heading" aria-busy={list.isFetching}>
        <h2 id="results-heading" className="visually-hidden">
          Results
        </h2>
        {list.isPending ? (
          <Loading label="Loading disputes…" />
        ) : list.error ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : list.data.items.length === 0 ? (
          <Empty>
            {statuses.length > 0 || q
              ? 'No disputes match these filters.'
              : 'No disputes yet. They appear here when Stripe sends a dispute webhook.'}
          </Empty>
        ) : (
          <>
            <table className={styles.table}>
              <caption className="visually-hidden">
                Disputes, newest first, page {pageNumber}
              </caption>
              <thead>
                <tr>
                  <th scope="col">Case</th>
                  <th scope="col" className="num">
                    Amount
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">Evidence deadline</th>
                  <th scope="col">Reason</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((d) => (
                  <tr key={d.id}>
                    <td data-label="Case">
                      <Link to={`/disputes/${String(d.id)}`}>
                        Case #{d.id}
                        <span className="visually-hidden">, {d.stripeDisputeId}</span>
                      </Link>
                      <div className={`mono ${styles.sub}`} aria-hidden="true">
                        {d.stripeDisputeId}
                      </div>
                    </td>
                    <td data-label="Amount" className="num">
                      {fmt(d.amount)}
                    </td>
                    <td data-label="Status">
                      <StatusBadge status={d.status} />
                    </td>
                    <td data-label="Deadline">
                      <Deadline dueBy={d.evidenceDueBy} status={d.status} />
                    </td>
                    <td data-label="Reason">{d.reason.replaceAll('_', ' ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <nav aria-label="Pagination" className={styles.pager}>
              <button
                type="button"
                className="button secondary"
                disabled={!cursor}
                onClick={goPrev}
              >
                Previous page
              </button>
              <span aria-live="polite">Page {pageNumber}</span>
              <button
                type="button"
                className="button secondary"
                disabled={!list.data.nextCursor}
                onClick={() => {
                  if (list.data.nextCursor) goNext(list.data.nextCursor);
                }}
              >
                Next page
              </button>
            </nav>
          </>
        )}
      </section>
    </>
  );
}
