import { proxiedFetch } from '../http.js'
import { OAuthEndpointError, withAbortSignal, type FetchFn, type ProviderUsage } from './common.js'
import { retryAfterInstant } from './rate-limit.js'

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com'

/** Quota RPC URL from the same baseURL Interactions uses (strip trailing / and API version). */
export function googleUsageQuotaUrl(baseURL = DEFAULT_BASE): string {
  const url = new URL(baseURL.trim())
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password) {
    throw new Error('Invalid Google AI Ultra base URL')
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v\d+(?:(?:alpha|beta)\d*)?$/i, '')
    + '/v1alpha:getUsagePerUserQuota'
  url.search = ''
  url.hash = ''
  return url.href
}

export async function fetchGoogleAiUltraUsage(
  session: (force: boolean) => Promise<{ accessToken: string }>,
  signal: AbortSignal,
  fetchFn: FetchFn = proxiedFetch,
  baseURL?: string,
): Promise<ProviderUsage> {
  const endpoint = googleUsageQuotaUrl(baseURL ?? DEFAULT_BASE)
  const request = async (force: boolean) => {
    const { accessToken } = await withAbortSignal(() => session(force), signal)
    return fetchFn(endpoint, {
      method: 'GET', redirect: 'error', signal,
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    })
  }
  let response = await request(false)
  if (response.status === 401) {
    await response.body?.cancel()
    response = await request(true)
  }
  if (!response.ok) {
    const now = Date.now()
    const retry = retryAfterInstant(response, now)
    await response.body?.cancel()
    throw new OAuthEndpointError(`Google AI Ultra quota query failed (HTTP ${response.status})`, response.status,
      undefined, retry !== undefined && retry > now ? retry - now : undefined)
  }
  const body = await response.json().catch(() => undefined) as {
    remainingPercentage?: unknown; resetTime?: unknown; modelUsages?: unknown
  } | undefined
  const modelRows = Array.isArray(body?.modelUsages) ? body.modelUsages : []
  const sharesByModel = new Map<string, number>()
  for (const row of modelRows) {
    const modelId = typeof row?.modelId === 'string' ? row.modelId.trim() : ''
    const shareOfUsed = row?.usedPercentage
    if (!modelId || !Number.isFinite(shareOfUsed) || shareOfUsed < 0 || shareOfUsed > 100) continue
    sharesByModel.set(modelId, (sharesByModel.get(modelId) ?? 0) + shareOfUsed)
  }
  let remaining = body?.remainingPercentage
  // Proto3 JSON omits default 0: exhausted quota may lack remainingPercentage but still
  // send resetTime / modelUsages. Empty {} stays unknown.
  if (remaining === undefined
    && (typeof body?.resetTime === 'string' || sharesByModel.size > 0)) {
    remaining = 0
  }
  if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) {
    throw new Error('Google AI Ultra returned no valid remaining quota')
  }
  const usedPercent = 100 - remaining
  const resetsAt = typeof body?.resetTime === 'string' ? Date.parse(body.resetTime) : NaN
  const googleModelUsages = [...sharesByModel.entries()]
    .map(([modelId, shareOfUsed]) => ({ modelId, shareOfUsed, poolPercent: usedPercent * shareOfUsed / 100 }))
    .sort((a, b) => b.shareOfUsed - a.shareOfUsed)
  return {
    supported: true,
    windows: [{ kind: 'monthly', usedPercent, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) }],
    ...(googleModelUsages.length ? { googleModelUsages } : {}),
  }
}
