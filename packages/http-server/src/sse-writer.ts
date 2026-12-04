import { getMokeiLogger, type Logger } from '@mokei/logger'

export type SSEEvent = {
  id: string
  data: string
}

export type SSEWriterParams = {
  writable: WritableStream<string>
  streamID: string
  replayBufferSize: number
  onEvent?: (event: SSEEvent) => void
  logger?: Logger
  release?: () => void
}

export class SSEWriter {
  #writer: WritableStreamDefaultWriter<string>
  #streamID: string
  #counter = 0
  #buffer: Array<SSEEvent>
  #bufferSize: number
  #bufferStart = 0
  #bufferCount = 0
  #closed = false
  #onEvent: ((event: SSEEvent) => void) | undefined
  #logger: Logger
  #release: (() => void) | undefined
  #liveGate: Promise<void> | undefined

  constructor(params: SSEWriterParams) {
    this.#writer = params.writable.getWriter()
    this.#streamID = params.streamID
    this.#bufferSize = params.replayBufferSize
    this.#buffer = new Array<SSEEvent>(params.replayBufferSize)
    this.#onEvent = params.onEvent
    this.#logger = params.logger ?? getMokeiLogger('http-server')
    this.#release = params.release
  }

  get streamID(): string {
    return this.#streamID
  }

  deferLiveWritesUntil(gate: Promise<unknown>): void {
    this.#liveGate = gate.then(
      () => {},
      () => {},
    )
  }

  #nextID(): string {
    this.#counter++
    return `${this.#streamID}-${this.#counter}`
  }

  #pushToBuffer(event: SSEEvent): void {
    if (this.#bufferCount < this.#bufferSize) {
      this.#buffer[(this.#bufferStart + this.#bufferCount) % this.#bufferSize] = event
      this.#bufferCount++
    } else {
      this.#buffer[this.#bufferStart] = event
      this.#bufferStart = (this.#bufferStart + 1) % this.#bufferSize
    }
  }

  async writePrimingEvent(): Promise<void> {
    if (this.#closed) return
    const id = this.#nextID()
    const event: SSEEvent = { id, data: '' }
    this.#pushToBuffer(event)
    await this.#writer.write(`id: ${id}\ndata: \n\n`)
  }

  async writeEvent(params: { data: string }): Promise<void> {
    if (this.#closed) return
    const id = this.#nextID()
    const event: SSEEvent = { id, data: params.data }
    this.#pushToBuffer(event)
    this.#onEvent?.(event)
    if (this.#liveGate != null) {
      await this.#liveGate
      if (this.#closed) return
    }
    await this.#writer.write(`id: ${id}\ndata: ${params.data}\n\n`)
  }

  async writeRawEvent(event: SSEEvent): Promise<void> {
    if (this.#closed) return
    await this.#writer.write(`id: ${event.id}\ndata: ${event.data}\n\n`)
  }

  async writeRetry(ms: number): Promise<void> {
    if (this.#closed) return
    await this.#writer.write(`retry: ${ms}\n\n`)
  }

  getEventsAfter(lastEventID: string): Array<SSEEvent> {
    const events = this.#getBufferedEvents()
    const index = events.findIndex((e) => e.id === lastEventID)
    if (index === -1) {
      return events
    }
    return events.slice(index + 1)
  }

  #getBufferedEvents(): Array<SSEEvent> {
    const result: Array<SSEEvent> = []
    for (let i = 0; i < this.#bufferCount; i++) {
      const event = this.#buffer[(this.#bufferStart + i) % this.#bufferSize]
      if (event != null) {
        result.push(event)
      }
    }
    return result
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#release?.()
    void this.#writer.close().catch((error: unknown) => {
      this.#logger.warn('Failed to close SSE stream', {
        streamID: this.#streamID,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }
}
