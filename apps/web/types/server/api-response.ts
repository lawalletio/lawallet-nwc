export type ApiErrorPayload = {
  message: string
  code?: string
  details?: unknown
}

export type ApiErrorResponse = {
  success: false
  error: ApiErrorPayload
}

export const buildErrorResponse = (
  message: string,
  code?: string,
  details?: unknown
): ApiErrorResponse => ({
  success: false,
  error: {
    message,
    ...(code ? { code } : {}),
    ...(details !== undefined ? { details } : {})
  }
})
