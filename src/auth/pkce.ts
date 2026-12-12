/** PKCE (RFC 7636) and random-token helpers for the OAuth login flows. */

import { createHash, randomBytes } from 'node:crypto'

/** One PKCE verifier/challenge pair; the verifier stays local until the token exchange. */
export interface PkcePair {
  /** High-entropy secret sent as `code_verifier` at the token endpoint. */
  verifier: string
  /** S256 digest of the verifier, sent as `code_challenge` at the authorize endpoint. */
  challenge: string
}

/**
 * Base64url-encode without padding.
 * @param buffer - raw bytes.
 * @returns the RFC 4648 §5 encoding.
 */
export function base64url(buffer: Buffer): string {
  return buffer.toString('base64url')
}

/**
 * Mint a fresh PKCE pair (32-byte verifier, S256 challenge).
 * @returns the pair for one authorization attempt.
 */
export function createPkce(): PkcePair {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

/**
 * Mint a URL-safe random token (default 16 bytes) for OAuth `state`.
 * @param bytes - entropy length.
 * @returns base64url-encoded random bytes.
 */
export function randomToken(bytes = 32): string {
  return base64url(randomBytes(bytes))
}

/**
 * Mint lowercase-hex random bytes for an OAuth `nonce`.
 * @param bytes - entropy length; the hex string is twice as long.
 * @returns hex-encoded random bytes.
 */
export function randomHex(bytes = 8): string {
  return randomBytes(bytes).toString('hex')
}
