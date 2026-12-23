/** A transaction that cannot be run or was used wrongly. */
export class TransactionError extends Error {
  override name = "TransactionError";
}
