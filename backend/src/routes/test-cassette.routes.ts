/**
 * Test-only control for Google API cassette replay (testing/google-cassette.ts).
 *
 * Mounted ONLY when HELIOS_GOOGLE_CASSETTE_DIR is set, which happens only in
 * the disposable browser-test stack. A normal install never has the route.
 * It switches which recorded conversation the backend answers Google calls
 * from, and reports calls that had no recording so a test can fail on them.
 */
import express, { Request, Response } from 'express';
import { cassetteStatus, loadCassette, resetCassette } from '../testing/google-cassette.js';

const router = express.Router();

router.post('/cassette', (req: Request, res: Response) => {
  const name = typeof req.body?.name === 'string' ? req.body.name : '';
  try {
    const loaded = loadCassette(name);
    res.json({ success: true, data: { name, ...loaded } });
  } catch (err) {
    res.status(400).json({ success: false, error: (err as Error).message });
  }
});

router.get('/cassette', (_req: Request, res: Response) => {
  res.json({ success: true, data: cassetteStatus() });
});

router.delete('/cassette', (_req: Request, res: Response) => {
  resetCassette();
  res.json({ success: true });
});

export default router;
