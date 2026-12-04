import { createInterface } from 'node:readline'

const lines = createInterface({ input: process.stdin })

lines.on('line', (line) => {
  if (line.trim() === '') {
    return
  }
  const message = JSON.parse(line) as { id?: string | number; method?: string }
  if (message.id == null) {
    return
  }
  const response = {
    jsonrpc: '2.0',
    id: message.id,
    error: { code: -32601, message: `Unsupported method: ${message.method}` },
  }
  process.stdout.write(`${JSON.stringify(response)}\n`)
})

lines.on('close', () => {
  process.exit(0)
})
