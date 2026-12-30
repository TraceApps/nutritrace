/**
 * A picture of this server's saved by a full address: its /uploads/ path.
 *
 * Android app versions before December 2026 could save a picture as
 * http://<this server>/uploads/<file>. Once the server's address changed (a
 * new IP, a domain put in front) the picture was gone everywhere, though the
 * file is still here. The server can't know every address it had, but its
 * file names carry the time they were stored and a random part or a hash of
 * the picture, so a file by that name here is that picture. Another server's
 * (CookTrace's /uploads/...) isn't here, and its address stays.
 */
import fs from 'node:fs';
import path from 'node:path';

const FULL = /^https?:\/\/[^/?#]+(?:\/[^?#]*)?\/uploads\/(\d{13}-[0-9a-z]{8,}\.[0-9a-z]{2,5})(?:[?#].*)?$/i;

export function ownUploadPath(url) {
  const name = typeof url === 'string' ? url.match(FULL)?.[1] : null;
  if (!name) return null;
  return fs.existsSync(path.join(process.env.UPLOADS_PATH || './uploads', name)) ? `/uploads/${name}` : null;
}
