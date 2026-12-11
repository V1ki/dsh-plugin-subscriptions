import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { test } from 'node:test'
import { OAuthFlowManager } from '../src/auth/oauth-flow.js'
import { generateDpopKey, GOOGLE_TOKEN_URL } from '../src/providers/google-ai-ultra-dpop.js'
import {
  exchangeGoogleAiUltraCode, GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET, GOOGLE_AI_ULTRA_SCOPE, googleAiUltraFlow, googleIdentity,
  isGoogleAiUltraPermanentRefreshError, redactGoogleAiUltraOAuthError, refreshGoogleAiUltra, resolveGoogleAiUltraCredentials,
  revokeGoogleAiUltraToken,
} from '../src/providers/google-ai-ultra-oauth.js'
import type { GoogleAiUltraSession } from '../src/auth/store.js'
import { mockOAuthLoopback } from './google-oauth-loopback.js'

const credentials = { clientId: 'fixture-client', clientSecret: 'fixture-secret', source: 'settings' } as const
const fakeCode = 'fixture-code'
const nonce = 'fixture-oidc-nonce'
const grantedScopes = 'openid email profile ' + GOOGLE_AI_ULTRA_SCOPE
const claims = {
  iss: 'https://accounts.google.com', aud: credentials.clientId, exp: 2_000_000_000, nonce,
  sub: 'fixture-subject', email: 'user@example.invalid', name: 'Test Name',
}
const token = (value: Record<string, unknown>) => 'header.' + Buffer.from(JSON.stringify(value)).toString('base64url') + '.signature'
const attempt = { nonce, redirectUri: 'http://127.0.0.1:12345/oauth2callback', pkce: { verifier: 'fixture-verifier', challenge: 'fixture-challenge' } }

function proofOf(init: RequestInit | undefined) {
  const value = new Headers(init?.headers).get('dpop')
  assert.ok(value)
  const [head, payload, raw] = value.split('.')
  const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'))
  const proof = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  assert.equal(header.typ, 'dpop+jwt')
  assert.equal(header.alg, 'ES256')
  assert.deepEqual(Object.keys(header.jwk), ['kty', 'crv', 'x', 'y'])
  const signature = Buffer.from(raw, 'base64url')
  assert.equal(signature.length, 64)
  assert.ok(verify('sha256', Buffer.from(head + '.' + payload), {
    key: createPublicKey({ key: header.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363',
  }, signature))
  assert.equal(proof.htm, 'POST')
  assert.equal(proof.htu, GOOGLE_TOKEN_URL)
  assert.ok(Number.isInteger(proof.iat))
  return { header, proof }
}

test('Google authorization binds an ephemeral loopback and validates callback state and a 32-byte OIDC nonce', async t => {
  const sendCallback = mockOAuthLoopback(t)
  const manager = new OAuthFlowManager()
  const spec = googleAiUltraFlow(credentials)
  assert.deepEqual(spec.listen, { host: '127.0.0.1', ports: [0] })
  assert.equal(spec.timeoutMs, 600_000)
  const flow = await manager.start('google-ai-ultra', spec)
  try {
    const url = new URL(flow.authorizeUrl)
    assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
    const callback = new URL(flow.redirectUri)
    assert.equal(callback.hostname, '127.0.0.1')
    assert.ok(Number(callback.port) > 0)
    assert.equal(callback.pathname, '/oauth2callback')
    assert.equal(Buffer.from(flow.nonce, 'hex').length, 32)
    for (const [key, value] of Object.entries({
      client_id: credentials.clientId, redirect_uri: flow.redirectUri, response_type: 'code',
      scope: grantedScopes, state: flow.state, nonce: flow.nonce, code_challenge: flow.pkce.challenge,
      code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent',
    })) assert.equal(url.searchParams.get(key), value)
    assert.throws(() => flow.manual(fakeCode), /state mismatch/)
    callback.search = '?state=wrong&error=access_denied'
    assert.equal(sendCallback(callback), 400)
    assert.ok(manager.isBusy('google-ai-ultra'))
    callback.search = new URLSearchParams({ state: flow.state, code: fakeCode }).toString()
    assert.equal(sendCallback(callback), 200)
    assert.equal(await flow.waitCode(), fakeCode)
  } finally { flow.cancel() }
})

test('Google validates OIDC issuer, expiry, audience and azp, nonce, and subject', () => {
  const now = 1_999_999_999_000
  const identity = { sub: claims.sub, account: claims.email, name: claims.name }
  assert.deepEqual(googleIdentity(token(claims), nonce, credentials.clientId, now), identity)
  for (const update of [
    { iss: 'accounts.google.com', aud: [credentials.clientId] },
    { aud: ['second-client', credentials.clientId], azp: credentials.clientId },
    { exp: now / 1000 - 59 },
  ]) assert.deepEqual(googleIdentity(token({ ...claims, ...update }), nonce, credentials.clientId, now), identity)
  for (const update of [
    { iss: 'https://example.invalid' }, { aud: 'wrong-client' }, { aud: ['wrong-client'] },
    { aud: [credentials.clientId, 'second-client'] }, { aud: [credentials.clientId, 'second-client'], azp: 'wrong-client' },
    { exp: now / 1000 - 60 }, { exp: String(claims.exp) }, { exp: null }, { nonce: 'wrong-nonce' }, { sub: '' },
  ]) {
    const raw = token({ ...claims, ...update })
    assert.throws(() => googleIdentity(raw, nonce, credentials.clientId, now), (error: Error) =>
      /invalid ID token/.test(error.message) && !error.message.includes(raw))
  }
  assert.throws(() => googleIdentity('invalid', nonce, credentials.clientId), /invalid ID token/)
})

test('Google code exchange binds proof to SHA-256(code), validates scopes, and ignores the exchange nonce', async () => {
  let publicKey: Record<string, string> | undefined
  const before = Date.now()
  const session = await exchangeGoogleAiUltraCode(fakeCode, attempt, credentials, async (url, init) => {
    assert.equal(url, GOOGLE_TOKEN_URL)
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    const { header, proof } = proofOf(init)
    publicKey = header.jwk
    assert.equal(proof.jti, createHash('sha256').update(fakeCode).digest('base64url'))
    assert.equal(proof.nonce, undefined)
    const form = init?.body as URLSearchParams
    assert.equal(form.get('client_secret'), credentials.clientSecret)
    assert.equal(form.get('code_verifier'), attempt.pkce.verifier)
    assert.equal(form.get('redirect_uri'), attempt.redirectUri)
    return Response.json({ access_token: 'access', refresh_token: 'refresh', scope: grantedScopes, id_token: token(claims), expires_in: 3600 }, {
      headers: { 'DPoP-Nonce': 'exchange-only' },
    })
  })
  assert.equal(session.account, claims.email)
  assert.equal(session.sub, claims.sub)
  assert.equal(session.scopes, grantedScopes)
  assert.equal(session.dpopNonce, undefined)
  const { d, ...storedPublic } = session.dpopKey
  assert.equal(Buffer.from(d, 'base64url').length, 32)
  assert.deepEqual(storedPublic, publicKey)
  assert.ok(session.expiresAt >= before + 3_600_000)
  assert.equal(Object.hasOwn(session, 'refreshTokenExpiresAt'), false)

  const timed = await exchangeGoogleAiUltraCode(fakeCode, attempt, credentials, async () => Response.json({
    access_token: 'access', refresh_token: 'refresh', scope: grantedScopes, id_token: token(claims), refresh_token_expires_in: 600,
  }))
  assert.ok(timed.refreshTokenExpiresAt! >= before + 600_000)
  assert.ok(timed.refreshTokenExpiresAt! <= Date.now() + 600_000)

  await assert.rejects(exchangeGoogleAiUltraCode(fakeCode, attempt, credentials, async () =>
    Response.json({ access_token: 'access', refresh_token: 'refresh', scope: 'openid', id_token: token(claims) })), /quota scope/)
  for (const error of ['use_dpop_nonce', 'invalid_dpop_proof']) {
    let requests = 0
    await assert.rejects(exchangeGoogleAiUltraCode(fakeCode, attempt, credentials, async () => {
      requests++
      return Response.json({ error, error_description: credentials.clientSecret }, { status: 400, headers: { 'DPoP-Nonce': 'exchange-only' } })
    }), (failure: Error) => /sign-in failed/.test(failure.message) && !failure.message.includes(credentials.clientSecret))
    assert.equal(requests, 1, 'authorization code is single-use')
  }
})

test('Google refresh fixes nonce and clock skew once each in either order and rotates a grant', async () => {
  const session: GoogleAiUltraSession = {
    accessToken: 'access', refreshToken: 'refresh', dpopKey: await generateDpopKey(), dpopNonce: 'stored',
    sub: 'subject', expiresAt: Date.now(), refreshTokenExpiresAt: Date.now() + 1_000_000,
  }
  const date = 'Thu, 01 Jan 2026 00:00:00 GMT'
  for (const errors of [['use_dpop_nonce', 'invalid_dpop_proof'], ['invalid_dpop_proof', 'use_dpop_nonce']]) {
    const seen: { nonce?: string; jti: string; iat: number }[] = []
    const updated = await refreshGoogleAiUltra(session, credentials, async (url, init) => {
      assert.equal(url, GOOGLE_TOKEN_URL)
      assert.equal((init?.body as URLSearchParams).get('refresh_token'), session.refreshToken)
      seen.push(proofOf(init).proof)
      if (seen.length > 2) return Response.json({ access_token: 'new-access', refresh_token: 'rotated-token', refresh_token_expires_in: 100 },
        { headers: { 'DPoP-Nonce': 'newest' } })
      const error = errors[seen.length - 1]
      return Response.json({ error }, { status: 400, headers: error === 'use_dpop_nonce'
        ? { 'DPoP-Nonce': 'challenge' } : { Date: date, 'DPoP-Nonce': 'skew-nonce' } })
    })
    assert.equal(seen.length, 3)
    assert.deepEqual(seen.map(proof => proof.nonce), errors[0] === 'use_dpop_nonce'
      ? ['stored', 'challenge', 'skew-nonce'] : ['stored', 'skew-nonce', 'challenge'])
    assert.equal(seen.at(-1)?.iat, Date.parse(date) / 1000)
    assert.equal(new Set(seen.map(proof => proof.jti)).size, 3)
    assert.ok(seen.every(proof => Buffer.from(proof.jti, 'base64url').length === 24))
    assert.equal(updated.dpopNonce, 'newest')
    assert.equal(updated.refreshToken, 'rotated-token')
    assert.ok(updated.refreshTokenExpiresAt! - Date.now() <= 100_000)
  }
})

test('Google refresh retries DPoP challenges from WWW-Authenticate when the response body has no error', async () => {
  const session: GoogleAiUltraSession = {
    accessToken: 'access', refreshToken: 'refresh', dpopKey: await generateDpopKey(), sub: 'subject', expiresAt: Date.now(),
  }
  const date = 'Thu, 01 Jan 2026 00:00:00 GMT'
  const seen: { nonce?: string; iat: number }[] = []
  const updated = await refreshGoogleAiUltra(session, credentials, async (_url, init) => {
    seen.push(proofOf(init).proof)
    if (seen.length === 1) return new Response(null, { status: 401, headers: {
      'WWW-Authenticate': 'DPoP error="use_dpop_nonce"', 'DPoP-Nonce': 'challenge',
    } })
    if (seen.length === 2) return new Response('not JSON', { status: 400, headers: {
      'WWW-Authenticate': 'DPoP realm="token", error="invalid_dpop_proof"', Date: date, 'DPoP-Nonce': 'rotated',
    } })
    return Response.json({ access_token: 'new-access' })
  })
  assert.deepEqual(seen.map(proof => proof.nonce), [undefined, 'challenge', 'rotated'])
  assert.equal(seen.at(-1)?.iat, Date.parse(date) / 1000)
  assert.equal(updated.dpopNonce, 'rotated')
})

test('Google refresh consults the token endpoint after the advisory grant expiry and updates it without rotation', async () => {
  const session: GoogleAiUltraSession = {
    accessToken: 'access', refreshToken: 'refresh', dpopKey: await generateDpopKey(), dpopNonce: 'stored',
    sub: 'subject', expiresAt: Date.now(), refreshTokenExpiresAt: 1,
  }
  const before = Date.now()
  let requests = 0
  const updated = await refreshGoogleAiUltra(session, credentials, async (url, init) => {
    requests++
    assert.equal(url, GOOGLE_TOKEN_URL)
    assert.equal((init?.body as URLSearchParams).get('refresh_token'), session.refreshToken)
    return Response.json({ access_token: 'new-access', refresh_token_expires_in: 100 })
  })
  assert.equal(requests, 1)
  assert.equal(updated.accessToken, 'new-access')
  assert.equal(updated.dpopNonce, 'stored')
  assert.equal(updated.refreshToken, session.refreshToken)
  assert.ok(updated.refreshTokenExpiresAt! >= before + 100_000)
  assert.ok(updated.refreshTokenExpiresAt! <= Date.now() + 100_000)
  const retained = await refreshGoogleAiUltra(updated, credentials, async () => Response.json({ access_token: 'next-access' }))
  assert.equal(retained.refreshTokenExpiresAt, updated.refreshTokenExpiresAt)

  const terminal = (error: Error) => /7-day/.test(error.message) && isGoogleAiUltraPermanentRefreshError(error)
  for (const error of ['invalid_grant', 'unauthorized_client']) {
    await assert.rejects(refreshGoogleAiUltra(session, credentials, async url => {
      assert.equal(url, GOOGLE_TOKEN_URL)
      requests++
      return Response.json({ error, error_description: session.refreshToken }, { status: 400 })
    }), terminal)
  }
  assert.equal(requests, 3)
  await assert.rejects(refreshGoogleAiUltra(session, credentials, async () => {
    requests++
    return Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
  }), error => !isGoogleAiUltraPermanentRefreshError(error))
  assert.equal(requests, 4)
})

test('Google refresh rejects an invalid signing key and retries a nonce challenge only once', async () => {
  const session: GoogleAiUltraSession = {
    accessToken: 'access', refreshToken: 'refresh', dpopKey: await generateDpopKey(), sub: 'subject', expiresAt: Date.now(),
  }
  let requests = 0
  const invalid = { ...session, dpopKey: { ...session.dpopKey, d: 'invalid-key' } }
  await assert.rejects(refreshGoogleAiUltra(invalid, credentials, async () => {
    requests++
    return Response.json({})
  }), isGoogleAiUltraPermanentRefreshError)
  assert.equal(requests, 0)
  await assert.rejects(refreshGoogleAiUltra(session, credentials, async () => {
    requests++
    return Response.json({ error: 'use_dpop_nonce' }, { status: 400, headers: { 'DPoP-Nonce': 'nonce-' + requests } })
  }), error => !isGoogleAiUltraPermanentRefreshError(error))
  assert.equal(requests, 2)
})

test('Google revocation sends the refresh token only to the revoke endpoint without DPoP', async () => {
  await revokeGoogleAiUltraToken('fixture-refresh', async (url, init) => {
    assert.equal(url, 'https://oauth2.googleapis.com/revoke')
    assert.equal(init?.method, 'POST')
    const headers = new Headers(init?.headers)
    assert.equal(headers.has('dpop'), false)
    assert.equal(headers.has('authorization'), false)
    assert.equal(headers.get('content-type'), 'application/x-www-form-urlencoded')
    assert.equal(String(init?.body), 'token=fixture-refresh')
    return new Response(null, { status: 200 })
  })
  await assert.rejects(revokeGoogleAiUltraToken('fixture-refresh', async () =>
    Response.json({ error_description: 'fixture-refresh' }, { status: 400 })),
    (error: Error) => /could not revoke/.test(error.message) && !error.message.includes('fixture-refresh'))
})

test('Google OAuth credentials resolve in Settings, plugin config, environment, then built-in order', () => {
  const env = { GOOGLE_AI_ULTRA_CLIENT_ID: 'env-id', GOOGLE_AI_ULTRA_CLIENT_SECRET: 'env-secret' }
  const config = { clientId: 'config-id', clientSecret: 'config-secret' }
  const settings = { oauthClientId: '  fixture-client  ', oauthClientSecret: credentials.clientSecret }
  assert.deepEqual(resolveGoogleAiUltraCredentials(settings, config, env), credentials)
  assert.deepEqual(resolveGoogleAiUltraCredentials({}, config, env), { ...config, source: 'config' })
  assert.deepEqual(resolveGoogleAiUltraCredentials({}, {}, env), { clientId: 'env-id', clientSecret: 'env-secret', source: 'env' })
  const fallback = resolveGoogleAiUltraCredentials({ oauthClientId: '  ' }, { baseURL: 'https://example.test' }, {})
  assert.equal(fallback.source, 'default')
  assert.equal(fallback.clientId, '1023131902207-qip7ip8p3hl0hi4cptjkv2dkigkt03om.apps.googleusercontent.com')
  assert.equal(fallback.clientSecret === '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', true, 'the built-in secret matches')
  assert.throws(() => resolveGoogleAiUltraCredentials(settings, { clientId: 'id' }, env), /googleAiUltra\.clientSecret/)
  assert.throws(() => resolveGoogleAiUltraCredentials(settings, config, { GOOGLE_AI_ULTRA_CLIENT_ID: 'id' }), /GOOGLE_AI_ULTRA_CLIENT_SECRET/)
})

test('Google OAuth rejects ID-only and secret-only overrides at every layer', () => {
  const secret = 'override-secret-fixture'
  const cases = [
    [{ oauthClientId: 'id' }, {}, {}, 'OAuth Client Secret'],
    [{ oauthClientSecret: secret }, {}, {}, 'OAuth Client ID'],
    [{}, { clientId: 'id' }, {}, 'googleAiUltra.clientSecret'],
    [{}, { clientSecret: secret }, {}, 'googleAiUltra.clientId'],
    [{}, {}, { GOOGLE_AI_ULTRA_CLIENT_ID: 'id' }, 'GOOGLE_AI_ULTRA_CLIENT_SECRET'],
    [{}, {}, { GOOGLE_AI_ULTRA_CLIENT_SECRET: secret }, 'GOOGLE_AI_ULTRA_CLIENT_ID'],
  ] as const
  for (const [settings, config, env, missingField] of cases) {
    assert.throws(() => resolveGoogleAiUltraCredentials(settings, config, env), (error: Error) =>
      error.message.includes(`missing ${missingField}`) && !error.message.includes(secret)
        && !error.message.includes(GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET))
  }
})

test('Google OAuth error redaction covers the built-in secret and raw or encoded override secrets', () => {
  const secret = 'custom secret&"'
  const form = new URLSearchParams({ secret })
  const detail = `upstream: ${GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET} ${secret} ${form} ${JSON.stringify(secret)}`
  assert.equal(redactGoogleAiUltraOAuthError(detail, secret) === 'upstream: [redacted] [redacted] secret=[redacted] "[redacted]"',
    true, 'redacts every form of the secret')
})
