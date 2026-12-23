import { defineErrors } from '@sozai/error'
export const ForeignErrors = defineErrors('ZZ', {
  RUN_NOT_FOUND: { category: 'notFound', public: true },
})
