/**
 * Money formatting is shared with the API so both use one explicit minor-unit table
 * (apps/api/src/money.ts, ADR-010) and exact string-based formatting. No floats.
 */
export { formatMoney, minorUnitDigits, money, toDecimalString } from '../../../api/src/money';

import { formatMoney, money } from '../../../api/src/money';

export function fmt(m: { amountCents: number; currency: string }): string {
  return formatMoney(money(m.amountCents, m.currency));
}
