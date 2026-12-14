import { useEffect } from 'react';
import { useTrialBalance } from '../api/hooks';
import { Empty, ErrorState, Loading } from '../components/States';
import { ACCOUNT_LABEL } from '../lib/labels';
import { fmt } from '../lib/money';
import styles from './LedgerPage.module.css';

export function LedgerPage() {
  const tb = useTrialBalance();
  useEffect(() => {
    document.title = 'Ledger · Dispute Desk';
  }, []);

  if (tb.isPending || tb.error) {
    return (
      <>
        <h1>Ledger</h1>
        {tb.error ? (
          <ErrorState error={tb.error} onRetry={() => void tb.refetch()} />
        ) : (
          <Loading label="Loading trial balance…" />
        )}
      </>
    );
  }
  const { rows, totals, balanced } = tb.data;

  return (
    <>
      <h1>Ledger</h1>
      <section
        aria-labelledby="balance-heading"
        className={`${styles.verdict} ${balanced ? styles.ok : styles.bad}`}
      >
        <h2 id="balance-heading">
          {balanced ? 'Trial balance: balanced' : 'Trial balance: NOT balanced'}
        </h2>
        <p>
          {balanced
            ? 'For every currency, total debits equal total credits, so the net is exactly zero. The database refuses any entry that would break this.'
            : 'Debits and credits differ. This should be impossible; investigate immediately.'}
        </p>
        {totals.length > 0 ? (
          <ul className={styles.totals}>
            {totals.map((t) => (
              <li key={t.currency}>
                <span className={styles.currency}>{t.currency}</span> net{' '}
                <strong className={styles.net}>
                  {fmt({ amountCents: t.netCents, currency: t.currency })}
                </strong>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      {rows.length === 0 ? (
        <Empty>No ledger entries yet.</Empty>
      ) : (
        <div className={styles.tables}>
          {totals.map((t) => (
            <section key={t.currency} aria-labelledby={`tb-${t.currency}`} className="card">
              <table className={styles.table}>
                <caption id={`tb-${t.currency}`}>Trial balance in {t.currency}</caption>
                <thead>
                  <tr>
                    <th scope="col">Account</th>
                    <th scope="col" className="num">
                      Debits
                    </th>
                    <th scope="col" className="num">
                      Credits
                    </th>
                    <th scope="col" className="num">
                      Net (debit − credit)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows
                    .filter((r) => r.currency === t.currency)
                    .map((r) => (
                      <tr key={r.accountCode}>
                        <th scope="row">{ACCOUNT_LABEL[r.accountCode] ?? r.accountCode}</th>
                        <td className="num">
                          {fmt({ amountCents: r.debitCents, currency: r.currency })}
                        </td>
                        <td className="num">
                          {fmt({ amountCents: r.creditCents, currency: r.currency })}
                        </td>
                        <td className="num">
                          {fmt({ amountCents: r.netCents, currency: r.currency })}
                        </td>
                      </tr>
                    ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th scope="row">Total</th>
                    <td className="num">
                      {fmt({ amountCents: t.debitCents, currency: t.currency })}
                    </td>
                    <td className="num">
                      {fmt({ amountCents: t.creditCents, currency: t.currency })}
                    </td>
                    <td className="num">
                      <strong>{fmt({ amountCents: t.netCents, currency: t.currency })}</strong>
                    </td>
                  </tr>
                </tfoot>
              </table>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
