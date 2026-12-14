/**
 * The dispute state machine, in TypeScript.
 *
 *   opened -> evidence_due -> submitted -> won | lost
 *   opened | evidence_due  -> expired
 *
 * The database (`dispute_transition_allowed()` plus a trigger) is what actually enforces this;
 * `test/integration/state-machine-parity.test.ts` proves the two agree on all 36 pairs. This
 * module exists so the API and UI can say *which* actions are possible before trying them.
 */

export const DISPUTE_STATUSES = [
  'opened',
  'evidence_due',
  'submitted',
  'won',
  'lost',
  'expired',
] as const;

export type DisputeStatus = (typeof DISPUTE_STATUSES)[number];

export const TRANSITIONS: Readonly<Record<DisputeStatus, readonly DisputeStatus[]>> = {
  opened: ['evidence_due', 'expired'],
  evidence_due: ['submitted', 'expired'],
  submitted: ['won', 'lost'],
  won: [],
  lost: [],
  expired: [],
};

export function isDisputeStatus(value: unknown): value is DisputeStatus {
  return typeof value === 'string' && (DISPUTE_STATUSES as readonly string[]).includes(value);
}

export function canTransition(from: DisputeStatus, to: DisputeStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(status: DisputeStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

export class IllegalTransitionError extends Error {
  /** Same code the database raises, so callers can handle both identically. */
  readonly code = 'DD001';
  constructor(
    readonly from: DisputeStatus,
    readonly to: DisputeStatus,
  ) {
    super(`illegal dispute transition ${from} -> ${to}`);
    this.name = 'IllegalTransitionError';
  }
}

export function assertTransition(from: DisputeStatus, to: DisputeStatus): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}

/**
 * The shortest sequence of legal steps from `from` to `to`, excluding `from` itself (breadth-first
 * search). Returns `[]` when they are equal and `null` when `to` is not reachable; the graph is
 * acyclic, so "not reachable" means "that would be moving backwards".
 */
export function pathBetween(from: DisputeStatus, to: DisputeStatus): DisputeStatus[] | null {
  if (from === to) return [];
  const queue: DisputeStatus[][] = [[from]];
  while (queue.length > 0) {
    const path = queue.shift() ?? [];
    const last = path.at(-1) ?? from;
    for (const next of TRANSITIONS[last]) {
      const extended = [...path, next];
      if (next === to) return extended.slice(1);
      queue.push(extended);
    }
  }
  return null;
}
