import { useEffect, useId, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import { Link, useParams } from 'react-router';
import { ApiError, ServerWakingError } from '../api/client';
import { useAddNote, useDispute, useRefund, useSubmitEvidence } from '../api/hooks';
import type { DisputeDetail, LedgerEntry } from '../api/types';
import { Deadline } from '../components/Deadline';
import { ErrorState, Loading } from '../components/States';
import { StatusBadge } from '../components/StatusBadge';
import { parseAmount } from '../lib/amount';
import { ACCOUNT_LABEL, ACTOR_LABEL, describeEvent } from '../lib/labels';
import { fmt } from '../lib/money';
import styles from './DisputeDetailPage.module.css';

type OnSubmit = NonNullable<ComponentProps<'form'>['onSubmit']>;

function errorText(err: unknown): string {
  if (err instanceof ServerWakingError) {
    return 'The server is waking up and did not answer. Nothing was changed; please try again in a moment.';
  }
  if (err instanceof ApiError) {
    if (err.code === 'version_conflict') {
      return 'This case was changed by someone else (or by Stripe) while you were viewing it. The latest version is now shown; please review it and try again.';
    }
    if (err.code === 'csrf_failed') {
      return 'Your session was refreshed in another tab. Please try again.';
    }
    return err.message;
  }
  return 'Something went wrong. Please try again.';
}

/**
 * Result of an action. On success the message receives focus: the button that was used is
 * often disabled afterwards (the action no longer applies), and focus must not fall to <body>.
 */
function Feedback({ error, success }: { error: unknown; success: string | null }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (success || error) ref.current?.focus();
  }, [success, error]);
  if (error) {
    return (
      <p ref={ref} tabIndex={-1} role="alert" className={styles.err}>
        {errorText(error)}
      </p>
    );
  }
  return (
    <p ref={ref} tabIndex={-1} role="status" className={styles.ok}>
      {success ?? ''}
    </p>
  );
}

function SubmitEvidence({ d }: { d: DisputeDetail }) {
  const submit = useSubmitEvidence(d.dispute.id);
  const [done, setDone] = useState<string | null>(null);
  const hintId = useId();
  const allowed = d.allowedActions.submitEvidence;
  return (
    <div className={styles.action}>
      <h3>Mark evidence submitted</h3>
      <p id={hintId} className="hint">
        {allowed
          ? 'Use after you have submitted evidence in Stripe. This records the dispute countered fee.'
          : `Not available: only possible while evidence is due (this case is ${d.dispute.status.replace('_', ' ')}).`}
      </p>
      <button
        type="button"
        className="button"
        // Disabled only when the action is not allowed. While saving, the button stays focusable
        // (aria-disabled) and repeat clicks are ignored, so focus is never dropped mid-request.
        disabled={!allowed}
        aria-disabled={submit.isPending || undefined}
        aria-describedby={hintId}
        onClick={() => {
          if (submit.isPending) return;
          setDone(null);
          submit.mutate(d.dispute.version, {
            onSuccess: () => {
              setDone('Evidence marked as submitted.');
            },
          });
        }}
      >
        {submit.isPending ? 'Saving…' : 'Mark evidence submitted'}
      </button>
      <Feedback error={submit.error} success={done} />
    </div>
  );
}

type RefundField = 'amount' | 'note';

function Refund({ d }: { d: DisputeDetail }) {
  const refund = useRefund(d.dispute.id);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [invalid, setInvalid] = useState<{ field: RefundField; message: string } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLInputElement>(null);
  const allowed = d.allowedActions.refund;
  const currency = d.dispute.amount.currency;
  const fieldError = (f: RefundField) => (invalid?.field === f ? `refund-${f}-error` : undefined);

  const reject = (field: RefundField, message: string) => {
    setInvalid({ field, message });
    (field === 'amount' ? amountRef : noteRef).current?.focus();
  };

  const onSubmit: OnSubmit = (e) => {
    e.preventDefault();
    if (refund.isPending) return;
    setDone(null);
    const parsed = parseAmount(amount, currency);
    if (!parsed.ok) {
      reject(
        'amount',
        parsed.reason === 'zero'
          ? 'Enter an amount greater than zero.'
          : `Enter an amount in ${currency} using a dot for decimals, for example 12.50 (commas only between thousands, as in 1,250.00).`,
      );
      return;
    }
    if (parsed.cents > d.refundable.amountCents) {
      reject('amount', `At most ${fmt(d.refundable)} can still be refunded.`);
      return;
    }
    if (!note.trim()) {
      reject('note', 'Add a short reason for the refund.');
      return;
    }
    setInvalid(null);
    refund.mutate(
      { expectedVersion: d.dispute.version, amountCents: parsed.cents, note: note.trim() },
      {
        onSuccess: () => {
          setDone(`Refunded ${fmt({ amountCents: parsed.cents, currency })}.`);
          setAmount('');
          setNote('');
        },
      },
    );
  };

  return (
    <form className={styles.action} onSubmit={onSubmit} noValidate aria-labelledby="refund-heading">
      <h3 id="refund-heading">Partial refund</h3>
      <p className="hint" id="refund-hint">
        {allowed
          ? `Up to ${fmt(d.refundable)} can still be refunded (already refunded: ${fmt(d.refunded)}).`
          : d.dispute.status === 'lost' || d.dispute.status === 'expired'
            ? 'Not available: the cardholder already has the funds back through the chargeback.'
            : 'Not available: the full disputed amount has already been refunded.'}
      </p>
      <fieldset disabled={!allowed} className={styles.fields}>
        <div className="field">
          <label htmlFor="refund-amount">Amount ({currency})</label>
          <input
            ref={amountRef}
            id="refund-amount"
            inputMode="decimal"
            autoComplete="off"
            value={amount}
            aria-describedby={['refund-hint', fieldError('amount')].filter(Boolean).join(' ')}
            aria-invalid={invalid?.field === 'amount' || undefined}
            onChange={(e) => {
              setAmount(e.target.value);
            }}
          />
          {invalid?.field === 'amount' ? (
            <p id="refund-amount-error" role="alert" className={styles.err}>
              {invalid.message}
            </p>
          ) : null}
        </div>
        <div className="field">
          <label htmlFor="refund-note">Reason</label>
          <input
            ref={noteRef}
            id="refund-note"
            maxLength={500}
            value={note}
            aria-describedby={fieldError('note')}
            aria-invalid={invalid?.field === 'note' || undefined}
            onChange={(e) => {
              setNote(e.target.value);
            }}
          />
          {invalid?.field === 'note' ? (
            <p id="refund-note-error" role="alert" className={styles.err}>
              {invalid.message}
            </p>
          ) : null}
        </div>
        <button type="submit" className="button" aria-disabled={refund.isPending || undefined}>
          {refund.isPending ? 'Refunding…' : 'Issue refund'}
        </button>
      </fieldset>
      <Feedback error={refund.error} success={done} />
    </form>
  );
}

function Notes({ d }: { d: DisputeDetail }) {
  const add = useAddNote(d.dispute.id);
  const [body, setBody] = useState('');
  const [done, setDone] = useState<string | null>(null);
  return (
    <form
      className={styles.action}
      onSubmit={(e) => {
        e.preventDefault();
        if (add.isPending || !body.trim()) return;
        setDone(null);
        add.mutate(body.trim(), {
          onSuccess: () => {
            setBody('');
            setDone('Note added.');
          },
        });
      }}
    >
      <h3>Add an internal note</h3>
      <div className="field">
        <label htmlFor="note-body">Note</label>
        <textarea
          id="note-body"
          maxLength={2000}
          value={body}
          onChange={(e) => {
            setBody(e.target.value);
          }}
        />
      </div>
      <button
        type="submit"
        className="button"
        aria-disabled={add.isPending || !body.trim() || undefined}
      >
        {add.isPending ? 'Saving…' : 'Add note'}
      </button>
      <Feedback error={add.error} success={done} />
    </form>
  );
}

function LedgerEntries({ entries }: { entries: LedgerEntry[] }) {
  return (
    <div className={styles.entries}>
      {entries.map((e) => (
        <table key={e.id} className={styles.ledger}>
          <caption>
            <span className={styles.kind}>{e.kind.replaceAll('_', ' ')}</span> · {e.description} ·{' '}
            <time dateTime={e.createdAt}>{new Date(e.createdAt).toLocaleString()}</time>
          </caption>
          <thead>
            <tr>
              <th scope="col">Account</th>
              <th scope="col" className="num">
                Debit
              </th>
              <th scope="col" className="num">
                Credit
              </th>
            </tr>
          </thead>
          <tbody>
            {e.postings.map((p, i) => (
              <tr key={i}>
                <th scope="row">{ACCOUNT_LABEL[p.account] ?? p.account}</th>
                <td className="num">{p.amountCents > 0 ? fmt(p) : ''}</td>
                <td className="num">
                  {p.amountCents < 0 ? fmt({ ...p, amountCents: -p.amountCents }) : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </div>
  );
}

export function DisputeDetailPage() {
  const { id } = useParams();
  // Plain positive integers only ("abc", "1e1", "0x1" are not case ids).
  const caseId = id && /^[1-9]\d{0,15}$/.test(id) ? Number(id) : null;
  const q = useDispute(caseId ?? 0, caseId !== null);

  useEffect(() => {
    document.title =
      caseId === null ? 'Case not found · Dispute Desk' : `Case #${String(caseId)} · Dispute Desk`;
  }, [caseId]);

  if (caseId === null) {
    return (
      <>
        <h1>Case not found</h1>
        <p>
          There is no such case. <Link to="/disputes">Go to the dispute list</Link>
        </p>
      </>
    );
  }
  const d = q.data;

  return (
    <>
      <p>
        <Link to="/disputes">← All disputes</Link>
      </p>
      {/* The h1 exists in every state, so route-change focus lands on it and stays there. */}
      <div className={styles.titleRow}>
        <h1>Case #{caseId}</h1>
        {d ? <StatusBadge status={d.dispute.status} /> : null}
      </div>
      {q.isPending ? (
        <Loading label="Loading case…" />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : d ? (
        <div className={styles.grid}>
          <section aria-labelledby="summary-heading" className="card">
            <h2 id="summary-heading">Summary</h2>
            <dl className={styles.dl}>
              <dt>Disputed amount</dt>
              <dd className={styles.amount}>{fmt(d.dispute.amount)}</dd>
              <dt>Evidence deadline</dt>
              <dd>
                {d.dispute.evidenceDueBy ? (
                  <>
                    <Deadline dueBy={d.dispute.evidenceDueBy} status={d.dispute.status} />
                    <div className="hint">{new Date(d.dispute.evidenceDueBy).toLocaleString()}</div>
                  </>
                ) : (
                  'None given by Stripe'
                )}
              </dd>
              <dt>Reason</dt>
              <dd>{d.dispute.reason.replaceAll('_', ' ')}</dd>
              <dt>Stripe dispute</dt>
              <dd className="mono">{d.dispute.stripeDisputeId}</dd>
              <dt>Charge</dt>
              <dd className="mono">{d.dispute.stripeChargeId}</dd>
              <dt>Version</dt>
              <dd>{d.dispute.version}</dd>
            </dl>
          </section>

          <section aria-labelledby="actions-heading" className="card">
            <h2 id="actions-heading">Actions</h2>
            <SubmitEvidence d={d} />
            <Refund d={d} />
            <Notes d={d} />
          </section>

          <section aria-labelledby="timeline-heading" className="card">
            <h2 id="timeline-heading">Timeline</h2>
            <ol className={styles.timeline}>
              {d.timeline.map((e) => (
                <li key={e.id}>
                  <div>
                    <strong>{describeEvent(e)}</strong>{' '}
                    <span className="hint">
                      by {ACTOR_LABEL[e.actorType]}
                      {e.actorType === 'agent' ? ` (${e.actorId})` : ''}
                    </span>
                  </div>
                  {e.type === 'note_added' && typeof e.data.body === 'string' ? (
                    <blockquote className={styles.note}>{e.data.body}</blockquote>
                  ) : null}
                  {e.type === 'refund_issued' &&
                  typeof e.data.amountCents === 'number' &&
                  typeof e.data.currency === 'string' ? (
                    <p className={styles.eventDetail}>
                      {fmt({ amountCents: e.data.amountCents, currency: e.data.currency })}
                      {typeof e.data.note === 'string' ? ` · ${e.data.note}` : ''}
                    </p>
                  ) : null}
                  <time className="hint" dateTime={e.createdAt}>
                    {new Date(e.createdAt).toLocaleString()}
                  </time>
                </li>
              ))}
            </ol>
          </section>

          <section aria-labelledby="ledger-heading" className="card">
            <h2 id="ledger-heading">Ledger entries</h2>
            <LedgerEntries entries={d.ledger} />
          </section>
        </div>
      ) : null}
    </>
  );
}
