import type { FunctionToolCall } from '@mokei/model-provider'
import type { ToolApprovalContext, ToolApprovalFn } from '@mokei/session'
import { useCallback, useRef, useState } from 'react'

export type PendingApproval = {
  call: FunctionToolCall<unknown>
  context: ToolApprovalContext
  resolve: (ok: boolean) => void
}

export type ToolApprovalAPI = {
  pending: PendingApproval | null
  approve: () => void
  deny: () => void
  toolApprovalFn: ToolApprovalFn
}

export function useToolApproval(): ToolApprovalAPI {
  const [pending, setPending] = useState<PendingApproval | null>(null)

  const pendingRef = useRef<PendingApproval | null>(null)

  const toolApprovalFn = useCallback<ToolApprovalFn>(({ toolCall, ...context }) => {
    return new Promise<boolean>((resolve) => {
      if (context.signal.aborted) {
        resolve(false)
        return
      }
      const abort = () => request.resolve(false)
      const request: PendingApproval = {
        call: toolCall,
        context,
        resolve: (ok) => {
          context.signal.removeEventListener('abort', abort)
          if (pendingRef.current === request) {
            pendingRef.current = null
            setPending(null)
          }
          resolve(ok)
        },
      }
      pendingRef.current = request
      context.signal.addEventListener('abort', abort, { once: true })
      setPending(request)
    })
  }, [])

  const approve = useCallback(() => {
    pendingRef.current?.resolve(true)
  }, [])

  const deny = useCallback(() => {
    pendingRef.current?.resolve(false)
  }, [])

  return { pending, approve, deny, toolApprovalFn }
}
