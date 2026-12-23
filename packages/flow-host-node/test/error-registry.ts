import { defineErrors } from '@sozai/error'
export const ForeignErrors = defineErrors('ZZ', { HIDDEN: { category: 'denied', public: true } })
