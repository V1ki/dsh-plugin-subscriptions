import { proxiedFetch } from '../http.js'
import { OAuthEndpointError, withAbortSignal, type FetchFn, type ProviderUsage } from './common.js'
import { retryAfterInstant } from './rate-limit.js'

const endpoint = 'https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota'

export async function fetchGoogleAiUltraUsage(
  session: (force: boolean) => Promise<{ accessToken: string }>,
  signal: AbortSignal,
  fetchFn: FetchFn = proxiedFetch,
): Promise<ProviderUsage> {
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
  const remaining = body?.remainingPercentage
  if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) {
    throw new Error('Google AI Ultra returned no valid remaining quota')
  }
  const usedPercent = 100 - remaining
  const resetsAt = typeof body?.resetTime === 'string' ? Date.parse(body.resetTime) : NaN
  const googleModelUsages: NonNullable<ProviderUsage['googleModelUsages']> = []
  for (const row of Array.isArray(body?.modelUsages) ? body.modelUsages : []) {
    const modelId = typeof row?.modelId === 'string' ? row.modelId.trim() : ''
    const shareOfUsed = row?.usedPercentage
    if (!modelId || !Number.isFinite(shareOfUsed) || shareOfUsed < 0 || shareOfUsed > 100) continue
    googleModelUsages.push({ modelId, shareOfUsed, poolPercent: usedPercent * shareOfUsed / 100 })
  }
  googleModelUsages.sort((a, b) => b.shareOfUsed - a.shareOfUsed)
  return {
    supported: true,
    windows: [{ kind: 'monthly', usedPercent, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) }],
    ...(googleModelUsages.length ? { googleModelUsages } : {}),
  }
}
