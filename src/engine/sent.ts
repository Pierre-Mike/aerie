// The phantom key that marks the datetime columns of a row type, and what may be
// sent for a column. Apart from types.ts so that it is not one of its exports.

/** Never present at run time. */
export declare const dated: unique symbol;

export type Dated<R> = typeof dated extends keyof R ? Extract<R[typeof dated], keyof R> : never;

/** What may be sent for a column of a row: a `Date` too, for a datetime. */
export type Sent<R, K extends keyof R> = K extends Dated<R> ? R[K] | Date : R[K];
