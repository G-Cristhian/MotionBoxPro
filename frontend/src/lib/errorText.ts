// The readable sentences in a Django REST error body. Field errors look like { email: ["..."] }, other errors like
// { detail: "..." }, and a nested serializer's errors one level deeper, as { settings: { clap_times: ["..."] } }
// (fix plan item 14). No browser APIs; tested in test/errorText.test.ts.

export function errorSentences(body: unknown): string[] {
  if (typeof body === 'string') return [body]
  if (Array.isArray(body)) return body.flatMap(errorSentences)
  if (body && typeof body === 'object') {
    const data = body as Record<string, unknown>
    if (typeof data.detail === 'string') return [data.detail]
    return Object.values(data).flatMap(errorSentences)
  }
  return []
}
