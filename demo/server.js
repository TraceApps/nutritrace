/**
 * Answers what the web app still asks its server directly (the rest goes
 * through api-local.js). There is no
 * server: this is one with no accounts, whose settings stay in the browser.
 * Nothing under /api or /uploads ever leaves the page.
 */
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const ANSWERS = {
  'GET /api/auth/status': { active: false, setup_required: false },
  'GET /api/auth/me': { user: null },
  'GET /api/settings': {},
  'PUT /api/settings': { ok: true },
  'PUT /api/settings/bulk': { ok: true },
  'POST /api/settings/bulk': { ok: true },
  'DELETE /api/settings': { ok: true },
  'GET /api/app-config/env-locks': {},
  'GET /api/app-config/defaults': {},
  'GET /api/health': { ok: true },
};

export function installDemoServer(basePath) {
  const real = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
    const path = url.pathname.startsWith(`${basePath}/`) ? url.pathname.slice(basePath.length) : url.pathname;
    const method = (init.method || input.method || 'GET').toUpperCase();
    // Another site may be read (a product search on Open Food Facts), never written to.
    if (/^https?:$/.test(url.protocol) && url.origin !== location.origin && method !== 'GET') return json({ error: 'Not available in the demo' }, 403);
    if (url.origin !== location.origin || !/^\/(api|uploads)\//.test(path)) return real(input, init);
    const answer = ANSWERS[`${method} ${path}`];
    return answer ? json(answer) : json({ error: 'Not available in the demo' }, 403);
  };
}
