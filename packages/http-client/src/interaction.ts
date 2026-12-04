export const REQUEST_INTERACTION: unique symbol = Symbol('dev.mokei/request-interaction')

export type RequestInteraction = 'never' | 'allowed'

export type InteractiveRequestInit = RequestInit & { [REQUEST_INTERACTION]?: RequestInteraction }

export function interactionOf(init?: RequestInit): RequestInteraction {
  return (init as InteractiveRequestInit | undefined)?.[REQUEST_INTERACTION] ?? 'allowed'
}
