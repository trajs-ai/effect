/** @internal */
export const quoteIdentifierSegment = (value: string): string => `"${value.replaceAll("\"", "\"\"")}"`

/** @internal */
export const quoteString = (value: string): string => `'${value.replaceAll("'", "''")}'`
