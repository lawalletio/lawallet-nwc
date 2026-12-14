'use client'

import { useCallback } from 'react'
import { useApi, useMutation } from '@/lib/client/hooks/use-api'
import type {
  WithdrawLinkDetailDto,
  WithdrawLinkOwnerDto
} from '@/lib/withdraw-links/status'
import type { CreateWithdrawLinkRequest } from '@/lib/validation/schemas'

export type WithdrawLinkData = WithdrawLinkOwnerDto
export type WithdrawLinkDetail = WithdrawLinkDetailDto

const LIST = '/api/withdraw-links'

/** The signed-in user's withdraw links (live via SSE). */
export function useWithdrawLinks() {
  return useApi<WithdrawLinkData[]>(LIST)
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
