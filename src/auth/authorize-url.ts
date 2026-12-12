/** Only open HTTPS URLs supplied by external authorization flows. */
export function requireHttpsAuthorizeUrl(value: string): string {
  if (URL.parse(value)?.protocol !== 'https:') {
    throw new Error('The authorization URL must be a valid HTTPS URL')
  }
  return value
}
