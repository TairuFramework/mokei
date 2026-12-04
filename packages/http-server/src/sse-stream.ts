export const SSE_RESPONSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
})

export const SSE_STREAM_HIGH_WATER_MARK = 16

export function createSSEStream(highWaterMark: number = SSE_STREAM_HIGH_WATER_MARK): {
  readable: ReadableStream<Uint8Array>
  writable: WritableStream<string>
  release: () => void
} {
  const encoder = new TextEncoder()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let closed = false
  let releaseDemand: (() => void) | null = null

  const wake = (): void => {
    releaseDemand?.()
    releaseDemand = null
  }

  const readable = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c
      },
      pull() {
        wake()
      },
      cancel() {
        closed = true
        wake()
      },
    },
    new CountQueuingStrategy({ highWaterMark }),
  )

  const writable = new WritableStream<string>({
    async write(chunk) {
      while (!closed && controller.desiredSize != null && controller.desiredSize <= 0) {
        await new Promise<void>((resolve) => {
          releaseDemand = resolve
        })
      }
      if (closed) return
      controller.enqueue(encoder.encode(chunk))
    },
    close() {
      closed = true
      try {
        controller.close()
      } catch {}
    },
    abort(reason) {
      if (!closed) {
        closed = true
        controller.error(reason)
      }
    },
  })

  const release = (): void => {
    closed = true
    wake()
  }

  return { readable, writable, release }
}
