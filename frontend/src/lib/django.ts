import { errorSentences } from './errorText'

// Shared by the Django API clients (auth, recordings, performers). Django runs on port 8000 by default;
// set VITE_DJANGO_URL to point somewhere else.

export const DJANGO_URL = (import.meta.env.VITE_DJANGO_URL ?? 'http://localhost:8000').replace(/\/+$/, '')

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS']

function csrfCookie(): string | null {
  const match = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/)

  return match ? decodeURIComponent(match[1]) : null
}

/** Django sets the csrftoken cookie on a GET. Fetch one if the browser doesn't have it yet. */
async function csrfToken(): Promise<string | null> {
  if (!csrfCookie()) {
    await fetch(`${DJANGO_URL}/api/v1/auth/csrf/`, { credentials: 'include' })
  }

  return csrfCookie()
}

/** The CSRF header Django needs for a request with this method. Empty for safe methods. */
export async function csrfHeaderFor(method: string): Promise<Record<string, string>> {
  if (SAFE_METHODS.includes(method.toUpperCase())) return {}

  const token = await csrfToken()

  return token ? { 'X-CSRFToken': token } : {}
}

/** Field errors look like { email: ["..."] }, other errors like { detail: "..." }, nested ones deeper (errorText.ts). */
export function errorMessage(body: unknown, status: number): string {
  if (body && typeof body === 'object') {
    const messages = errorSentences(body)
    if (messages.length > 0) return messages.join(' ')
  }

  return `The server answered with HTTP ${status}`
}

/** The one message shown when a call fails without an answer. Nothing says whether the server is up. */
export const SOMETHING_WENT_WRONG = 'Something went wrong. Try again.'

/** A failed API call. status is undefined when the call failed without an answer from the server. */
export class ApiError extends Error {
  status: number | undefined

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

/** True when the server says this thing does not exist (or is not yours, which the API reports the same way). */
export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404
}

/**
 * A DELETE that gives up after 30 seconds instead of waiting for ever (fix plan item 19), saying what to do then:
 * the server may or may not have done it.
 */
export async function djangoDelete(url: string): Promise<void> {
  const signal = AbortSignal.timeout(30_000)
  try {
    await djangoJson(url, { method: 'DELETE', signal })
  } catch (err) {
    if (signal.aborted) {
      throw new ApiError('The server did not answer within 30 seconds. Reload the page to see whether it was deleted.')
    }
    throw err
  }
}

let sessionLostHandler: (() => void) | null = null

/** AuthProvider registers this. It runs when the API answers 401 or 403, which can mean the login has ended. */
export function onSessionLost(handler: (() => void) | null): void {
  sessionLostHandler = handler
}

/** Tells AuthProvider the login may have ended, for calls made outside djangoJson (file downloads). */
export function reportSessionLost(): void {
  sessionLostHandler?.()
}

/**
 * Calls a Django JSON endpoint with the login cookie and, for unsafe methods, the CSRF token.
 * A JSON body is sent as JSON; a FormData body is sent as is. Throws an ApiError with a readable message,
 * also when `signal` aborts (before the answer arrives or while its body is still being read).
 */
export async function djangoJson<T>(
  url: string,
  init: { method?: string; body?: BodyInit; signal?: AbortSignal } = {},
): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase()
  const headers: Record<string, string> = { ...(await csrfHeaderFor(method)) }
  if (typeof init.body === 'string') headers['Content-Type'] = 'application/json'
  const timedOut = () => new ApiError(SOMETHING_WENT_WRONG)

  let response: Response
  try {
    response = await fetch(url, { method, body: init.body, headers, credentials: 'include', signal: init.signal })
  } catch {
    if (init.signal?.aborted) throw timedOut()
    throw new ApiError(SOMETHING_WENT_WRONG)
  }

  if (response.status === 204) return undefined as T

  const body: unknown = await response.json().catch(() => null)
  // an abort mid-body reads as a null body, which must not pass for a real answer
  if (init.signal?.aborted) throw timedOut()
  if (!response.ok) {
    if ((response.status === 401 || response.status === 403) && sessionLostHandler) sessionLostHandler()
    throw new ApiError(errorMessage(body, response.status), response.status)
  }

  return body as T
}
