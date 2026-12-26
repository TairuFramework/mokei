import { type Check, checkInput, type ReadJSONResult, readJSON } from '@sozai/json'

export function readJSONColumn<T>(value: unknown, check: Check<T>): ReadJSONResult<T> {
  return typeof value === 'string' ? readJSON({ text: value, check }) : checkInput(value, check)
}
