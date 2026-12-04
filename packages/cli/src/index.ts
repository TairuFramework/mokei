import { buildProgram } from './program.js'

export { buildProgram }

export async function run(argv: Array<string>): Promise<void> {
  const program = buildProgram()
  if (argv.slice(2).length === 0) {
    program.outputHelp()
    return
  }
  try {
    await program.parseAsync(argv)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`✘ ${message}\n`)
    if (process.env.MOKEI_DEBUG === '1' && error instanceof Error && error.stack != null) {
      process.stderr.write(`${error.stack}\n`)
    }
    process.exitCode = 1
  }
}
