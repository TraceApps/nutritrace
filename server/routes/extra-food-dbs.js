/**
 * routes/extra-food-dbs.js — read-only search/barcode endpoints for extra
 * folder-based Parquet food databases (#193).
 *
 *   GET /sources       — list active/errored sources in EXTRA_FOOD_DBS_DIR
 *   GET /search        — parameterized search within a source
 *   GET /barcode/:code — barcode match across all active extra sources
 */
import { Router } from 'express';
import { wrap } from '../logger.js';
import { requireAuth, userMgmtActive } from '../middleware/auth.js';
import { listSources, searchSource, lookupBarcodeInExtras } from '../lib/extra-food-dbs.js';

const router = Router();

router.get('/sources', requireAuth, wrap(async (req, res) => {
  const includePath = !userMgmtActive() || req.user?.role === 'admin';
  const status = await listSources({ includePath });
  res.json(status);
}));

router.get('/search', requireAuth, wrap(async (req, res) => {
  const source = String(req.query.source || '').trim();
  if (!source) {
    return res.status(400).json({ error: 'source is required' });
  }
  const q = String(req.query.q || '');
  const page = req.query.page != null ? Number(req.query.page) : 1;
  const pageSize = req.query.page_size != null ? Number(req.query.page_size) : 20;

  const result = await searchSource(source, q, { page, pageSize });
  if (result === undefined) {
    return res.status(404).json({ error: `Unknown food database source: ${source}` });
  }
  if (result === null) {
    return res.status(503).json({ error: `Food database source "${source}" is unavailable` });
  }
  res.json(result);
}));

router.get('/barcode/:code', requireAuth, wrap(async (req, res) => {
  const result = await lookupBarcodeInExtras(req.params.code);
  res.json(result);
}));

export default router;
