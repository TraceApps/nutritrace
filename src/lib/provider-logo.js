/**
 * provider-logo.js: a sign-in provider's logo (logo_url), for the server
 * being signed in to, on the Android app's setup screen and Settings,
 * Server Connection.
 *
 * There that server is not the saved one yet, so the shared resolver
 * (platform.js resolveAssetUrl) can't place a logo on it: a path such as
 * /uploads/logo.png resolved against no server at all, or against the one
 * used before, and the logo hid itself. A data: logo had the server's
 * address put in front of it.
 *
 * The same file is in all four Trace apps; keep the copies identical.
 */
import { serverMediaUrl } from './server-media.js';

export function providerLogo(server, logo) {
  if (!logo || typeof logo !== 'string') return '';
  logo = logo.trim();
  if (/^data:/i.test(logo)) return logo;
  // The preset icons (/icons/sso/...) ship inside the app.
  if (logo.startsWith('/icons/')) return logo;
  // A full address; a plain-HTTP one goes through the app (server-media.js).
  if (/^https?:/i.test(logo)) return serverMediaUrl(logo);
  const base = String(server || '').trim().replace(/\/+$/, '');
  if (!base) return logo;
  return serverMediaUrl(base + (logo.startsWith('/') ? logo : '/' + logo));
}
