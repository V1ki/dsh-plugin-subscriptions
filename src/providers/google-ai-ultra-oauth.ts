import { timingSafeEqual } from 'node:crypto'
import type { FlowSpec, OAuthAttempt } from '../auth/oauth-flow.js'
import type { GoogleAiUltraSession } from '../auth/store.js'
import { decodeJwtPayload } from '../auth/jwt.js'
import { proxiedFetch } from '../http.js'
import { OAuthEndpointError, parseRetryAfterMs } from './common.js'
import type { FetchFn } from './common.js'
import { generateDpopKey, GOOGLE_TOKEN_URL, importDpopKey, signDpopProof } from './google-ai-ultra-dpop.js'

export const GOOGLE_AI_ULTRA_SCOPE = 'https://www.googleapis.com/auth/generative-language.peruserquota'
export const GOOGLE_AI_ULTRA_PREEMPT_MS = 5 * 60_000
export const GOOGLE_AI_ULTRA_DEFAULT_CLIENT_ID = '1023131902207-qip7ip8p3hl0hi4cptjkv2dkigkt03om.apps.googleusercontent.com'
export const GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET = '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'
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
export const GOOGLE_SIGN_IN_AGAIN = 'Your Google AI Ultra sign-in expired or was revoked. Sign in again in Settings → Subscriptions. Google AI Ultra grants have a 7-day sign-in window.'

export interface GoogleAiUltraConfig {
  clientId?: string
  clientSecret?: string
  baseURL?: string
}

interface SettingsCredentials {
  oauthClientId?: string
  oauthClientSecret?: string
}

export interface GoogleAiUltraCredentials {
  clientId: string
  clientSecret: string
  source: 'settings' | 'config' | 'env' | 'default'
}

export function resolveGoogleAiUltraCredentials(
  settings?: SettingsCredentials, config?: GoogleAiUltraConfig, env = process.env,
): GoogleAiUltraCredentials {
  const layers = [
    ['settings', settings?.oauthClientId, settings?.oauthClientSecret, 'OAuth Client ID', 'OAuth Client Secret'],
    ['config', config?.clientId, config?.clientSecret, 'googleAiUltra.clientId', 'googleAiUltra.clientSecret'],
    ['env', env.GOOGLE_AI_ULTRA_CLIENT_ID, env.GOOGLE_AI_ULTRA_CLIENT_SECRET, 'GOOGLE_AI_ULTRA_CLIENT_ID', 'GOOGLE_AI_ULTRA_CLIENT_SECRET'],
  ] as const
  let selected: GoogleAiUltraCredentials | undefined
  // Validate every explicit layer, even if a higher-priority pair is selected.
  for (const [source, id, secret, idName, secretName] of layers) {
    const clientId = id?.trim()
    const clientSecret = secret?.trim()
    if (!clientId && !clientSecret) continue
    if (!clientId || !clientSecret) {
      throw new Error(`Google AI Ultra OAuth ${source} override is missing ${clientId ? secretName : idName}. Supply both fields in this layer or clear the override.`)
    }
    selected ??= { clientId, clientSecret, source }
  }
  return selected ?? {
    clientId: GOOGLE_AI_ULTRA_DEFAULT_CLIENT_ID,
    clientSecret: GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET,
    source: 'default',
  }
}

export function redactGoogleAiUltraOAuthError(message: string, ...overrideSecrets: (string | undefined)[]): string {
  for (const value of [GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET, ...overrideSecrets]) {
    const secret = value?.trim()
    if (!secret) continue
    const formEncoded = new URLSearchParams({ s: secret }).toString().slice(2)
    const jsonEncoded = JSON.stringify(secret).slice(1, -1)
    for (const variant of new Set([formEncoded, jsonEncoded, secret])) {
      message = message.replaceAll(variant, '[redacted]')
    }
  }
  return message
}

export function googleAiUltraFlow(credentials: GoogleAiUltraCredentials): FlowSpec {
  return {
    listen: { host: '127.0.0.1', ports: [0] },
    callbackPath: '/oauth2callback',
    timeoutMs: 10 * 60_000,
    requireCallbackState: true,
    buildAuthorizeUrl({ redirectUri, pkce, state, nonce }) {
      const params = new URLSearchParams({
        client_id: credentials.clientId, redirect_uri: redirectUri, response_type: 'code',
        scope: 'openid email profile ' + GOOGLE_AI_ULTRA_SCOPE, state, nonce,
        code_challenge: pkce.challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent',
      })
      return 'https://accounts.google.com/o/oauth2/v2/auth?' + params
    },
  }
}

function equalClaim(value: unknown, expected: string): boolean {
  if (typeof value !== 'string') return false
  const actual = Buffer.from(value)
  const wanted = Buffer.from(expected)
  return actual.length === wanted.length && timingSafeEqual(actual, wanted)
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function googleIdentity(token: unknown, nonce: string, clientId: string, now = Date.now()) {
  // This token comes directly from the TLS-authenticated token endpoint, as in OIDC Core 3.1.3.7.
  const claims = typeof token === 'string' ? decodeJwtPayload(token) : undefined
  const sub = nonEmpty(claims?.sub)
  const aud = claims?.aud
  const audienceMatches = Array.isArray(aud)
    ? aud.some(value => equalClaim(value, clientId)) && (aud.length === 1 || equalClaim(claims?.azp, clientId))
    : equalClaim(aud, clientId)
  if (!claims || !sub || !audienceMatches || !equalClaim(claims.nonce, nonce)
    || (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com')
    || typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= now / 1000 - 60) {
    throw new Error('Google AI Ultra sign-in returned an invalid ID token. Start sign-in again.')
  }
  const account = nonEmpty(claims.email)
  const name = nonEmpty(claims.name)
  return { sub, ...(account && { account }), ...(name && { name }) }
}

class GoogleReauthError extends Error {
  constructor() { super(GOOGLE_SIGN_IN_AGAIN) }
}

export function isGoogleAiUltraPermanentRefreshError(error: unknown): boolean {
  return error instanceof GoogleReauthError
}

async function postToken(credentials: GoogleAiUltraCredentials, form: Record<string, string>, proof: string, fetchFn: FetchFn) {
  const { clientId, clientSecret } = credentials
  let response: Response
  try {
    response = await fetchFn(GOOGLE_TOKEN_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', DPoP: proof },
      body: new URLSearchParams({ ...form, client_id: clientId, client_secret: clientSecret }),
    })
  } catch (cause) {
    throw new Error('Could not reach the Google AI Ultra OAuth token endpoint', { cause })
  }
  const parsed: unknown = await response.json().catch(() => undefined)
  const body = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  const date = Date.parse(response.headers.get('date') ?? '')
  return { response, body, nonce: response.headers.get('dpop-nonce') || undefined, date }
}

function expiry(now: number, value: unknown, fallback: number): number {
  return now + (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback) * 1000
}

function refreshTokenExpiry(now: number, seconds: unknown) {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? { refreshTokenExpiresAt: now + seconds * 1000 }
    : {}
}

export async function exchangeGoogleAiUltraCode(
  code: string,
  attempt: Pick<OAuthAttempt, 'pkce' | 'redirectUri' | 'nonce'>,
  credentials: GoogleAiUltraCredentials,
  fetchFn: FetchFn = proxiedFetch,
): Promise<GoogleAiUltraSession> {
  const dpopKey = await generateDpopKey()
  const proof = await signDpopProof(dpopKey, await importDpopKey(dpopKey), { code })
  const { response, body } = await postToken(credentials, {
    grant_type: 'authorization_code', code, code_verifier: attempt.pkce.verifier, redirect_uri: attempt.redirectUri,
  }, proof, fetchFn)
  const accessToken = nonEmpty(body.access_token)
  const refreshToken = nonEmpty(body.refresh_token)
  // An authorization code is single-use. Refresh uses a separate DPoP nonce workflow.
  if (!response.ok || !accessToken || !refreshToken) {
    throw new Error(`Google AI Ultra sign-in failed (HTTP ${response.status}). Start sign-in again and check your approved Desktop OAuth client.`)
  }
  const scopes = nonEmpty(body.scope)
  if (!scopes?.split(/\s+/).includes(GOOGLE_AI_ULTRA_SCOPE)) {
    throw new Error('Google did not grant access to the Google AI Ultra quota scope. Sign in again and check your approved Desktop OAuth client.')
  }
  const now = Date.now()
  return {
    accessToken, refreshToken, dpopKey, scopes,
    ...googleIdentity(body.id_token, attempt.nonce, credentials.clientId, now),
    expiresAt: expiry(now, body.expires_in, 3599),
    ...refreshTokenExpiry(now, body.refresh_token_expires_in),
  }
}

export async function refreshGoogleAiUltra(
  session: GoogleAiUltraSession, credentials: GoogleAiUltraCredentials | (() => GoogleAiUltraCredentials), fetchFn: FetchFn = proxiedFetch,
): Promise<GoogleAiUltraSession> {
  const signingKey = await importDpopKey(session.dpopKey).catch(() => { throw new GoogleReauthError() })
  const client = typeof credentials === 'function' ? credentials() : credentials
  let nonce = session.dpopNonce
  let iat: number | undefined
  let retriedNonce = false
  for (;;) {
    const proof = await signDpopProof(session.dpopKey, signingKey, { ...(nonce === undefined ? {} : { nonce }), ...(iat === undefined ? {} : { iat }) })
    const result = await postToken(client, { grant_type: 'refresh_token', refresh_token: session.refreshToken }, proof, fetchFn)
    const { response, body } = result
    const accessToken = nonEmpty(body.access_token)
    if (response.ok && accessToken) {
      const now = Date.now()
      const rotated = nonEmpty(body.refresh_token)
      const dpopNonce = result.nonce ?? nonce
      return {
        ...session, accessToken, expiresAt: expiry(now, body.expires_in, 3599),
        ...(dpopNonce && { dpopNonce }),
        ...(rotated && { refreshToken: rotated }),
        ...refreshTokenExpiry(now, body.refresh_token_expires_in),
      }
    }
    if (body.error === 'invalid_grant' || body.error === 'unauthorized_client') throw new GoogleReauthError()
    const challenge = response.status === 400 || response.status === 401 ? response.headers.get('www-authenticate') : null
    const error = nonEmpty(body.error) ?? /(?:^|[\s,])error\s*=\s*"?(use_dpop_nonce|invalid_dpop_proof)"?(?=[\s,]|$)/i
      .exec(challenge ?? '')?.[1]?.toLowerCase()
    if (error === 'use_dpop_nonce' && !retriedNonce && result.nonce && result.nonce !== nonce) {
      nonce = result.nonce
      retriedNonce = true
      continue
    }
    if (error === 'invalid_dpop_proof' && iat === undefined && Number.isFinite(result.date)) {
      iat = Math.floor(result.date / 1000)
      if (result.nonce) nonce = result.nonce
      continue
    }
    throw new OAuthEndpointError(`Google AI Ultra token endpoint error (HTTP ${response.status})`, response.status, error, parseRetryAfterMs(response))
  }
}

export async function revokeGoogleAiUltraToken(refreshToken: string, fetchFn: FetchFn = proxiedFetch): Promise<void> {
  try {
    const response = await fetchFn(REVOKE_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: refreshToken }),
    })
    await response.body?.cancel()
    if (response.ok) return
  } catch {
    // The caller still clears the local session.
  }
  throw new Error('Google could not revoke the grant. You can remove the connection in your Google Account.')
}
