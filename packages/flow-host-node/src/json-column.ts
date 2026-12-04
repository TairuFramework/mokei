export function decodeJSONColumn<TValue>(value: TValue | string): TValue {
  return typeof value === 'string' ? (JSON.parse(value) as TValue) : value
}
