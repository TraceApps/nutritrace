/**
 * server/lib/oidc-alg.js
 *
 * Which algorithm an SSO provider's ID tokens are signed with
 * (TraceApps/notetrace#47).
 *
 * openid-client refuses any ID token signed with something other than the
 * algorithm it is given, and every provider row defaults to RS256 (the
 * column default, providers set up from the environment, the admin screen,
 * restored backups). Some issuers never use RS256: Kanidm signs with ES256
 * by default, others with EdDSA. So a stored RS256 is read as "RS256 when
 * the issuer offers it": when the issuer's discovery document lists its
 * algorithms and RS256 isn't one of them, the first one it lists is used,
 * passing over HS256/384/512 (signed with the client secret) unless the issuer
 * offers nothing else, and never 'none'.
 * That only changes sign-in where it could never have worked, and needs no
 * change to stored rows or backups.
 *
 * Any other stored value was chosen on purpose (OIDC_ID_TOKEN_SIGNED_RESPONSE_ALG
 * or the admin API) and is always used as is, for issuers that list several
 * algorithms but sign with one that isn't RS256.
 */

export const DEFAULT_ID_TOKEN_ALG = 'RS256';

// Signing algorithms openid-client can check an ID token with. 'none' is left
// out on purpose: an unsigned ID token is never accepted.
export const ID_TOKEN_ALGS = [
  'RS256', 'RS384', 'RS512',
  'PS256', 'PS384', 'PS512',
  'ES256', 'ES384', 'ES512', 'ES256K',
  'EdDSA',
  'HS256', 'HS384', 'HS512',
];

const BY_UPPER = new Map(ID_TOKEN_ALGS.map((a) => [a.toUpperCase(), a]));

/** The known algorithm `value` names (any letter case), or null. */
export function normalizeIdTokenAlg(value) {
  if (value == null) return null;
  return BY_UPPER.get(String(value).trim().toUpperCase()) || null;
}

/**
 * The algorithm to check this provider's ID tokens with.
 *
 * @param {string|null|undefined} stored  the provider row's id_token_signed_response_alg
 * @param {string[]|undefined} supported  the issuer's id_token_signing_alg_values_supported
 */
export function resolveIdTokenAlg(stored, supported) {
  const chosen = normalizeIdTokenAlg(stored);
  if (chosen && chosen !== DEFAULT_ID_TOKEN_ALG) return chosen;
  const offered = Array.isArray(supported)
    ? supported.map(normalizeIdTokenAlg).filter(Boolean)
    : [];
  if (!offered.length || offered.includes(DEFAULT_ID_TOKEN_ALG)) return DEFAULT_ID_TOKEN_ALG;
  return offered.find((a) => !a.startsWith('HS')) || offered[0];
}

/**
 * Reads an algorithm someone set (environment variable, admin API). Empty
 * means the default; anything else must be a known one.
 *
 * @returns {{ alg: string } | { error: string }}
 */
export function parseIdTokenAlg(value) {
  if (value == null || String(value).trim() === '') return { alg: DEFAULT_ID_TOKEN_ALG };
  const alg = normalizeIdTokenAlg(value);
  if (alg) return { alg };
  return {
    error: `"${String(value).trim().slice(0, 40)}" is not an ID token signing algorithm this server knows. Use one of ${ID_TOKEN_ALGS.join(', ')}, or leave it unset to use the issuer's.`,
  };
}
