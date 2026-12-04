import { raceSignal } from '@sozai/async'

export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  return signal == null ? promise : raceSignal(promise, signal)
}
