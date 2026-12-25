import { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'

export class MokeiEventEmitter<
  Events extends Record<string, unknown>,
> extends EventEmitter<Events> {
  #logger: Logger

  constructor(logger: Logger) {
    super()
    this.#logger = logger
  }

  override fire<Name extends keyof Events>(name: Name, data?: Events[Name]): void {
    void this.emit(name, data as Events[Name]).catch((cause: unknown) => {
      const errorName: unknown = cause instanceof Error ? cause.name : undefined
      this.#logger.warn('Listener for {event} failed: {name}', {
        event: name,
        name: typeof errorName === 'string' ? errorName : undefined,
      })
    })
  }
}
