export class NotFoundError extends Error {
  override name = 'NotFoundError';
}

/** Optimistic concurrency failure: the caller edited a stale version. Maps to HTTP 409. */
export class VersionConflictError extends Error {
  override name = 'VersionConflictError';
  constructor(
    readonly expectedVersion: number,
    readonly currentVersion: number,
  ) {
    super(`dispute was modified (expected version ${expectedVersion}, current ${currentVersion})`);
  }
}

export class RefundError extends Error {
  override name = 'RefundError';
  constructor(
    readonly code: 'refund_exceeds_remaining' | 'refund_not_allowed',
    message: string,
  ) {
    super(message);
  }
}

export class InvalidCursorError extends Error {
  override name = 'InvalidCursorError';
}
