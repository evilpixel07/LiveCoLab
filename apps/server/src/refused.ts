/**
 * Thrown inside a transaction to roll it back and answer with `status` and `body` instead, for a
 * check that can only be made under the transaction's locks.
 */
export class Refused extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.error));
  }
}
