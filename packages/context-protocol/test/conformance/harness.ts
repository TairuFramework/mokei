import { createValidator, type Schema } from '@sozai/schema'
import { expect, test } from 'vitest'

export type ConformanceCase = {
  name: string
  message: unknown
  valid: boolean
}

export type ConformanceFixture = {
  sep: string
  cases: Array<ConformanceCase>
}

export function runConformance(schema: Schema, fixture: ConformanceFixture): void {
  const validate = createValidator(schema)
  for (const testCase of fixture.cases) {
    test(`${fixture.sep}: ${testCase.name} (${testCase.valid ? 'accept' : 'reject'})`, () => {
      const result = validate(testCase.message)
      if (testCase.valid) {
        expect(result.issues, JSON.stringify(result.issues)).toBeUndefined()
      } else {
        expect(result.issues).toBeDefined()
      }
    })
  }
}
