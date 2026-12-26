'use client'

import { useCallback } from 'react'
import {
  useApi,
  useMutation,
  usePageApi,
  withQuery
} from '@/lib/client/hooks/use-api'
import type {
  WithdrawLinkDetailDto,
  WithdrawLinkOwnerDto
} from '@/lib/withdraw-links/status'
import type { CreateWithdrawLinkRequest } from '@/lib/validation/schemas'

export type WithdrawLinkData = WithdrawLinkOwnerDto
export type WithdrawLinkDetail = WithdrawLinkDetailDto

const LIST = '/api/withdraw-links'

/** One page of the signed-in user's withdraw links (live via SSE). */
export function useWithdrawLinksPage(params: {
  limit: number
  cursor: string | null
}) {
  return usePageApi<{ items: WithdrawLinkData[]; nextCursor: string | null }>(
    withQuery(LIST, { limit: params.limit, cursor: params.cursor ?? undefined })
  )
}

/** One link with its bearer share URLs. Pass `null` to skip. */
export function useWithdrawLink(id: string | null) {
  return useApi<WithdrawLinkDetail>(id ? `${LIST}/${id}` : null)
}

export function useWithdrawLinkMutations() {
  const { mutate, loading } = useMutation<unknown, unknown>([LIST])
  const create = useCallback(
    (input: CreateWithdrawLinkRequest) =>
      mutate('post', LIST, input) as Promise<WithdrawLinkDetail>,
    [mutate]
  )
  const reclaim = useCallback(
    (id: string) =>
      mutate('post', `${LIST}/${id}/reclaim`) as Promise<WithdrawLinkData>,
    [mutate]
  )
  return { create, reclaim, loading }
}
