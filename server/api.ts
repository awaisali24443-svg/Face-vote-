import express, { type Request, type Response } from 'express';
import crypto from 'crypto';
import {
  enrollVoter,
  findClosestVoter,
  matchVoterByImageOrEmbedding,
  castBallot,
  prevalidateBallot,
  getAdminStats,
  resetDemo,
  getAllVoters,
  approveVoter,
  deleteVoter,
  bulkApprovePending,
  getCandidates,
  saveCandidate,
  deleteCandidate,
  reorderCandidates,
  getElectionConfig,
  updateElectionConfig,
  getPublicResults,
  getConfigValue,
  setConfigValue,
  verifyAdminPin,
  verifyBallotChain,
  addAuditLog,
  getAuditLog,
  changeAdminPin,
  getSecurityStatus,
  setResultsEmbargo,
  syncVotes,
  getSyncRecords,
  exportBackup,
  importBackup,
  clampThreshold,
} from './db.ts';
import { extractCandidateFromImage, extractCNICFromImage } from './geminiService.ts';

const router = express.Router();

// Expose matching threshold as an easy-to-tune parameter calibrated for face-api 128-D normalized vectors.
// Persisted in election_config so an officer's tuning survives server restarts
// (previously it silently reset to 0.82 on every restart).
let matchingThreshold = 0.82;
let thresholdLoaded = false;
// Shared load promise: the flag is set only AFTER a successful load, and
// concurrent first requests all await the same load instead of each
// racing through with the default. A failed load clears the promise so
// the next request retries instead of never retrying.
let thresholdLoadPromise: Promise<void> | null = null;
async function ensureThresholdLoaded(): Promise<void> {
  if (thresholdLoaded) return;
  if (!thresholdLoadPromise) {
    thresholdLoadPromise = (async () => {
      const stored = await getConfigValue('matchThreshold');
      const parsed = stored ? Number(stored) : NaN;
      if (Number.isFinite(parsed)) matchingThreshold = clampThreshold(parsed);
      thresholdLoaded = true;
    })().catch(() => {
      // Keep the default; a later request retries the load.
      thresholdLoadPromise = null;
    });
  }
  await thresholdLoadPromise;
}

router.use(express.json({ limit: '15mb' }));

// ============================================================
// ADMIN AUTHORIZATION — the officer PIN is verified on the SERVER
// against the election config. The PIN is never sent back in any
// API response. Clients send it as the `x-admin-pin` header.
// ============================================================
// The PIN is checked server-side against the salted SHA-256 hash in
// election_config (see verifyAdminPin in db.ts) — never against plaintext,
// and the PIN is never sent back in any API response.
async function isAdminPinValid(pin: string): Promise<boolean> {
  try {
    if (!pin) return false;
    return await verifyAdminPin(pin);
  } catch {
    return false;
  }
}

async function requireAdmin(req: Request, res: Response, next: () => void) {
  const ip = req.ip || 'unknown';
  if (pinVerifyBlocked(ip)) {
    res.status(429).json({ error: 'Too many wrong PIN attempts. Try again in a few minutes.' });
    return;
  }
  if (await isAdminPinValid(req.header('x-admin-pin') || '')) {
    clearPinFailures(ip);
    next();
    return;
  }
  if (req.header('x-admin-pin')) recordPinFailure(ip);
  res.status(401).json({
    error: 'Admin authorization required: officer PIN missing or invalid',
  });
}

// PIN brute-force guard (in-memory, per client IP): the officer PIN is
// only 4 digits, and /admin/verify used to accept unlimited guesses.
// After 5 failed guesses inside 10 minutes the IP is locked out for
// 5 minutes (429). A correct PIN clears the record. The guard covers
// BOTH /admin/verify and requireAdmin: the /admin/* routes take the PIN
// in the x-admin-pin header, so limiting only /admin/verify left an
// unlimited-guess bypass through any admin route. A mistyped PIN in
// normal admin use still counts toward the 5 — the officer gets the
// same budget a brute-forcer does, and a correct PIN clears it.
const PIN_MAX_FAILURES = 5;
const PIN_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const PIN_LOCKOUT_MS = 5 * 60 * 1000;
const pinFailures = new Map<string, { count: number; firstAt: number; lockedUntil: number }>();
function pinVerifyBlocked(ip: string): boolean {
  for (const [k,v] of pinFailures) if (Date.now()-v.firstAt>PIN_FAILURE_WINDOW_MS && Date.now()>=v.lockedUntil) pinFailures.delete(k);
  const rec = pinFailures.get(ip);
  return !!rec && Date.now() < rec.lockedUntil;
}
function recordPinFailure(ip: string): void {
  const now = Date.now();
  const rec = pinFailures.get(ip);
  if (!rec || now - rec.firstAt > PIN_FAILURE_WINDOW_MS) {
    pinFailures.set(ip, { count: 1, firstAt: now, lockedUntil: 0 });
    return;
  }
  rec.count += 1;
  if (rec.count >= PIN_MAX_FAILURES) rec.lockedUntil = now + PIN_LOCKOUT_MS;
}
function clearPinFailures(ip: string): void {
  pinFailures.delete(ip);
}

// Verify an officer PIN (used by the Admin lock screen). Returns no config data.
router.post('/admin/verify', async (req: Request, res: Response) => {
  const ip = req.ip || 'unknown';
  if (pinVerifyBlocked(ip)) {
    res.status(429).json({ error: 'Too many wrong PIN attempts. Try again in a few minutes.' });
    return;
  }
  const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
  if (!(await isAdminPinValid(pin))) {
    recordPinFailure(ip);
    res.status(401).json({ error: 'Invalid officer PIN' });
    return;
  }
  clearPinFailures(ip);
  res.json({ success: true });
});

// Change officer PIN. Registered BEFORE the admin gate because the
// current PIN may arrive in the body ({currentPin, newPin}) instead of
// the x-admin-pin header; either way it is verified here, with the same
// brute-force guard. New PIN must be 4-8 digits; old PIN stops working.
router.post('/admin/change-pin', async (req: Request, res: Response) => {
  const ip = req.ip || 'unknown';
  if (pinVerifyBlocked(ip)) {
    res.status(429).json({ error: 'Too many wrong PIN attempts. Try again in a few minutes.' });
    return;
  }
  const currentPin =
    typeof req.body?.currentPin === 'string' && req.body.currentPin.trim()
      ? req.body.currentPin.trim()
      : (req.header('x-admin-pin') || '').trim();
  const newPin = typeof req.body?.newPin === 'string' ? req.body.newPin.trim() : '';
  try {
    await changeAdminPin(currentPin, newPin);
    clearPinFailures(ip);
    res.json({ success: true });
  } catch (err: any) {
    if (err?.status === 401) recordPinFailure(ip);
    res.status(err?.status || 400).json({ error: err?.message || 'Failed to change PIN' });
  }
});

// Every /admin/* route registered after this line requires the officer PIN.
router.use('/admin', requireAdmin);

// Officer audit log (newest first, capped at 500).
router.get('/admin/audit-log', async (_req: Request, res: Response) => {
  try {
    res.json({ entries: await getAuditLog() });
  } catch {
    res.status(500).json({ error: 'Failed to fetch audit log' });
  }
});

// Record a client-side officer action (backup export happens in the
// browser). Only allowlisted actions can be noted this way.
router.post('/admin/audit-note', async (req: Request, res: Response) => {
  const action = req.body?.action;
  if (!['backup_export', 'demo_mode', 'mode_switch'].includes(action)) {
    res.status(400).json({ error: 'action not allowed' });
    return;
  }
  try {
    // GET /admin/export already logs backup_export; if the client also
    // notes it right after, don't double-log the same export.
    const entries = await getAuditLog();
    const last = entries[0];
    const justLogged =
      last && last.action === 'backup_export' && Date.now() - Date.parse(last.ts) < 15000;
    if (action !== 'backup_export') await addAuditLog(action, action === 'demo_mode' ? 'Demo mode toggled by officer' : 'App mode switched by officer');
    else if (!justLogged) await addAuditLog('backup_export', 'Backup exported by officer (client-side)');
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Failed to record audit note' });
  }
});

router.get('/admin/security-status', async (_req: Request, res: Response) => {
  try {
    res.json(await getSecurityStatus());
  } catch {
    res.status(500).json({ error: 'Failed to fetch security status' });
  }
});

router.post('/admin/results-embargo', async (req: Request, res: Response) => {
  const embargo = req.body?.embargo;
  if (typeof embargo !== 'boolean') {
    res.status(400).json({ error: 'embargo must be a boolean' });
    return;
  }
  try {
    await setResultsEmbargo(embargo);
    res.json({ success: true, resultsEmbargo: embargo, embargoed: embargo });
  } catch {
    res.status(500).json({ error: 'Failed to update results embargo' });
  }
});

router.get('/admin/sync-conflicts', async (_req: Request, res: Response) => {
  try {
    res.json(await getSyncRecords());
  } catch {
    res.status(500).json({ error: 'Failed to fetch sync records' });
  }
});

// Officer override (stage safety, NOT a face bypass). PIN-gated by
// requireAdmin above. Camera failure / face not matching / accessibility:
// officer physically verifies the voter, picks them from the roll with a
// reason, normal single-use ballot token issued. Officer-verified, never
// face-verified, always audit-logged.
router.post('/admin/officer-override', async (req: Request, res: Response) => {
  const reasons = ['camera_failure', 'face_not_matching', 'accessibility'];
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reasons.includes(reason)) {
    res.status(400).json({ error: `reason must be one of: ${reasons.join(', ')}` });
    return;
  }
  const voterId = Number(req.body?.voterId);
  if (!Number.isInteger(voterId) || voterId <= 0) {
    res.status(400).json({ error: 'voterId is required' });
    return;
  }
  try {
    if ((await getElectionConfig()).isBallotLocked) {
      res.status(403).json({ error: 'Electoral ballot paper is locked' });
      return;
    }
    const voter = (await getAllVoters()).find((v) => v.id === voterId);
    if (!voter) {
      res.status(404).json({ error: 'Voter not found on the roll' });
      return;
    }
    if (voter.approval_status !== 'approved') {
      res.status(403).json({ error: 'Voter is suspended/not approved — officer override refused' });
      return;
    }
    if (voter.has_voted) {
      res.status(403).json({ error: 'Voter has already voted — officer override refused' });
      return;
    }
    const ballotToken = issueBallotToken(voter.id);
    await addAuditLog('officer_override', `Officer override for voter #${voter.id} (${voter.name}): ${reason} — officer-verified, NOT face-verified`);
    res.json({
      success: true,
      officerVerified: true,
      faceVerified: false,
      reason,
      voter: { id: voter.id, name: voter.name, photo: voter.photo, approval_status: voter.approval_status, has_voted: voter.has_voted },
      ballotToken,
    });
  } catch {
    res.status(500).json({ error: 'Officer override failed' });
  }
});

// Backup export/import (officer PIN). Export includes auditLog; import
// restores it. PIN material is never in a backup.
router.get('/admin/export', async (_req: Request, res: Response) => {
  try {
    res.json({ success: true, backup: await exportBackup() });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to export backup' });
  }
});

router.post('/admin/import', async (req: Request, res: Response) => {
  try {
    if ((await getElectionConfig()).isBallotLocked) {
      res.status(403).json({ error: 'Electoral ballot paper is locked — unlock before importing a backup' });
      return;
    }
    await importBackup(req.body?.backup);
    ballotTokens.clear();
    // Imported threshold takes effect immediately.
    const stored = await getConfigValue('matchThreshold');
    const parsed = stored ? Number(stored) : NaN;
    if (Number.isFinite(parsed)) {
      matchingThreshold = clampThreshold(parsed);
      thresholdLoaded = true;
    }
    res.json({ success: true, message: 'Backup restored.' });
  } catch (err: any) {
    res.status(err?.status || 400).json({ error: err?.message || 'Failed to import backup' });
  }
});

// Central sync: a station pushes votes cast offline. Officer PIN required.
router.post('/sync/votes', requireAdmin, async (req: Request, res: Response) => {
  try {
    const stationId = req.body?.stationId;
    const votes = req.body?.votes;
    if (typeof stationId !== 'string' || !stationId.trim()) {
      res.status(400).json({ error: 'stationId is required' });
      return;
    }
    if (!Array.isArray(votes) || votes.length > 1000) {
      res.status(400).json({ error: 'votes must be an array of at most 1000 votes' });
      return;
    }
    for (const v of votes) {
      if (
        !v ||
        typeof v.clientVoteId !== 'string' ||
        !v.clientVoteId.trim() ||
        typeof v.cnicHash !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(v.cnicHash) ||
        typeof v.candidateId !== 'string' ||
        !v.candidateId.trim() ||
        typeof v.castAt !== 'string' ||
        Number.isNaN(Date.parse(v.castAt))
      ) {
        res.status(400).json({
          error: 'each vote needs clientVoteId, cnicHash (SHA-256 hex of CNIC digits), candidateId and castAt',
        });
        return;
      }
    }
    const result = await syncVotes(stationId.trim(), votes);
    res.json({ success: true, stationId: stationId.trim(), ...result });
  } catch (err: any) {
    console.error('Sync error:', err);
    res.status(500).json({ error: 'Failed to sync votes' });
  }
});

// ============================================================
// ONE-TIME BALLOT TOKENS — a successful biometric match issues a
// single-use token bound to that voter (5-minute validity).
// Casting a ballot requires presenting it: a bare voterId is no
// longer enough to vote as someone else.
// ============================================================
const ballotTokens = new Map<string, { voterId: number; expires: number }>();
const BALLOT_TOKEN_TTL_MS = 5 * 60 * 1000;
const BALLOT_TOKEN_MAX = 1000;

// Tokens stay in-memory by design: a server restart invalidates every
// outstanding token (the voter simply checks in again). Expired tokens
// are swept every minute so the map cannot grow without bound, and the
// map is capped — issuing past the cap drops expired tokens first, then
// the oldest live ones.
const ballotTokenSweep = setInterval(() => {
  const now = Date.now();
  for (const [token, entry] of ballotTokens) {
    if (entry.expires <= now) ballotTokens.delete(token);
  }
}, 60 * 1000);
ballotTokenSweep.unref();

function issueBallotToken(voterId: number): string {
  for (const [old,entry] of ballotTokens) if (entry.voterId===voterId) ballotTokens.delete(old); // revoke prior tokens
  const token = crypto.randomBytes(32).toString('hex');
  if (ballotTokens.size >= BALLOT_TOKEN_MAX) {
    const now = Date.now();
    for (const [oldToken, entry] of ballotTokens) {
      if (entry.expires <= now) ballotTokens.delete(oldToken);
    }
    // Still at the cap: drop the oldest live tokens (Map iterates in
    // insertion order) until there is room for one more.
    while (ballotTokens.size >= BALLOT_TOKEN_MAX) {
      const oldest = ballotTokens.keys().next().value;
      if (oldest === undefined) break;
      ballotTokens.delete(oldest);
    }
  }
  ballotTokens.set(token, { voterId, expires: Date.now() + BALLOT_TOKEN_TTL_MS });
  return token;
}

function consumeBallotToken(token: string, voterId: number): boolean {
  const entry = ballotTokens.get(token);
  if (!entry) return false;
  ballotTokens.delete(token); // single-use: a presented token is spent
  if (entry.voterId !== voterId) return false;
  if (Date.now() > entry.expires) return false;
  return true;
}

// Non-consuming validity check: lets the cast handler return 401 for a
// missing/unknown/expired/wrong-voter token BEFORE validation runs, so
// validation failures (bad choice, already voted) keep their own status
// while a still-valid token survives them for a retry.
function peekBallotToken(token: string, voterId: number): boolean {
  const entry = ballotTokens.get(token);
  if (!entry) return false;
  if (entry.voterId !== voterId) return false;
  if (Date.now() > entry.expires) return false;
  return true;
}

// Health check
router.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

/**
 * Real AI OCR CNIC Extraction from scanned photo/card image
 */
router.post('/cnic/extract', requireAdmin, async (req: Request, res: Response) => {
  try {
    const { imageBase64, mimeType } = req.body;
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      res.status(400).json({ error: 'imageBase64 string is required' });
      return;
    }

    const extracted = await extractCNICFromImage(imageBase64, mimeType || 'image/jpeg');
    // A scan NEVER marks a voter NADRA-verified: that flag is set only by
    // an explicit officer field at enrolment.
    if (extracted && typeof extracted === 'object') (extracted as any).nadra_verified = false;
    res.json({
      success: true,
      data: extracted,
    });
  } catch (err: any) {
    console.error('CNIC extraction error:', err);
    res.status(500).json({ error: 'Failed to extract CNIC data' });
  }
});

// Config & Threshold API
router.get('/config', async (_req: Request, res: Response) => {
  try {
    await ensureThresholdLoaded();
    const electionConfig = await getElectionConfig();
    const { adminPin: _adminPin, ...publicConfig } = electionConfig;
    // Public roll counts (numbers only — no voter data) so the kiosk can
    // warn "no voters registered yet" instead of opening a camera that
    // can never match anyone.
    const allVoters = await getAllVoters();
    res.json({
      threshold: matchingThreshold,
      ...publicConfig,
      registered_voters: allVoters.length,
      approved_voters: allVoters.filter((v) => v.approval_status === 'approved').length,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch config' });
  }
});

// Update threshold
router.post('/admin/threshold', async (req: Request, res: Response) => {
  try {
    const threshold = req.body?.threshold;
    if (typeof threshold !== 'number' || !Number.isFinite(threshold)) {
      res.status(400).json({ error: 'Threshold must be a number (clamped to 0.70-0.92)' });
      return;
    }
    await ensureThresholdLoaded();
    const previous = matchingThreshold;
    matchingThreshold = clampThreshold(threshold);
    thresholdLoaded = true;
    try {
      await setConfigValue('matchThreshold', String(matchingThreshold));
    } catch {
      /* in-memory value still applies for this run */
    }
    if (matchingThreshold !== previous) {
      await addAuditLog('threshold_change', `Match threshold ${previous} -> ${matchingThreshold}`);
    }
    res.json({ success: true, threshold: matchingThreshold });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to update threshold' });
  }
});

// Update election settings (title, ballot lock, auto-approve, pin)
router.post('/admin/config', async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const updates: Record<string, unknown> = {};
    const before = await getElectionConfig();
    if (typeof body.title === 'string') updates.title = body.title;
    if (typeof body.subtitle === 'string') updates.subtitle = body.subtitle;
    if (typeof body.isBallotLocked === 'boolean') updates.isBallotLocked = body.isBallotLocked;
    if (typeof body.autoApprove === 'boolean') updates.autoApprove = body.autoApprove;
    if (typeof body.resultsEmbargo === 'boolean') updates.resultsEmbargo = body.resultsEmbargo;
    if (typeof body.adminPin === 'string' && body.adminPin.trim()) {
      // Legacy PIN-via-config path keeps working but under change-pin
      // rules: 4-8 digits, salted hash, audit-logged.
      if (!/^\d{4,8}$/.test(body.adminPin.trim())) {
        res.status(400).json({ error: 'New PIN must be 4 to 8 digits' });
        return;
      }
      updates.adminPin = body.adminPin.trim();
    }
    const updated = await updateElectionConfig(updates as any);
    if (typeof body.isBallotLocked === 'boolean' && body.isBallotLocked !== before.isBallotLocked) {
      await addAuditLog('ballot_lock', body.isBallotLocked ? 'Ballot paper locked' : 'Ballot paper unlocked');
      if (body.isBallotLocked) ballotTokens.clear();
    }
    if (typeof body.resultsEmbargo === 'boolean' && body.resultsEmbargo !== before.resultsEmbargo) {
      await addAuditLog('embargo_toggle', body.resultsEmbargo ? 'Public results embargoed' : 'Public results embargo lifted');
    }
    if (updates.adminPin) await addAuditLog('pin_change', 'Officer PIN changed');
    const { adminPin: _pin, ...safeConfig } = updated;
    res.json({ success: true, config: safeConfig });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update election config' });
  }
});

// ============================================================
// CANDIDATES & BALLOT PAPER API
// ============================================================
router.get('/candidates', async (_req: Request, res: Response) => {
  try {
    const candidates = await getCandidates();
    res.json({ candidates });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to load candidates' });
  }
});

router.post('/admin/candidates', async (req: Request, res: Response) => {
  try {
    const { id, name, party, tagline, sign_name, sign_icon, photo_url, display_order, education, profession, age, hometown, experience } = req.body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      res.status(400).json({ error: 'Candidate name is required' });
      return;
    }

    if (!sign_name || typeof sign_name !== 'string' || !sign_name.trim()) {
      res.status(400).json({ error: 'Electoral symbol/sign name is required' });
      return;
    }

    const candidateId = id || `cand-${Date.now()}`;
    const saved = await saveCandidate({
      id: candidateId,
      name: name.trim(),
      party: (party || 'Independent').trim(),
      tagline: (tagline || '').trim(),
      sign_name: sign_name.trim(),
      sign_icon: sign_icon || 'scale',
      photo_url: photo_url || '',
      display_order: Number(display_order || 0),
      education: typeof education === 'string' && education.trim() ? education.trim() : undefined,
      profession: typeof profession === 'string' && profession.trim() ? profession.trim() : undefined,
      age: typeof age === 'number' && age >= 18 && age <= 120 ? age : undefined,
      hometown: typeof hometown === 'string' && hometown.trim() ? hometown.trim() : undefined,
      experience: typeof experience === 'string' && experience.trim() ? experience.trim() : undefined,
    });

    res.json({ success: true, candidate: saved });
  } catch (err: any) {
    const status = err?.status === 409 ? 409 : 400;
    res.status(status).json({ error: err.message || 'Failed to save candidate' });
  }
});

router.delete('/admin/candidates/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await deleteCandidate(id);
    res.json({ success: true, deletedId: id });
  } catch (err: any) {
    const status = err?.status === 404 ? 404 : 400;
    res.status(status).json({ error: err.message || 'Failed to delete candidate' });
  }
});

router.post('/admin/candidates/reorder', async (req: Request, res: Response) => {
  try {
    const { candidateIds } = req.body;
    if (!Array.isArray(candidateIds)) {
      res.status(400).json({ error: 'candidateIds array required' });
      return;
    }
    await reorderCandidates(candidateIds);
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to reorder candidates' });
  }
});

/**
 * AI Candidate Extraction from Image / Poster / Campaign Flyer
 */
router.post('/admin/candidates/extract-from-image', async (req: Request, res: Response) => {
  try {
    const { imageBase64, mimeType } = req.body;
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      res.status(400).json({ error: 'imageBase64 string is required' });
      return;
    }

    const extracted = await extractCandidateFromImage(imageBase64, mimeType || 'image/jpeg');
    res.json({
      success: true,
      candidate: extracted,
    });
  } catch (err: any) {
    console.error('Candidate image extraction failed:', err);
    res.status(500).json({ error: 'Failed to extract candidate from image' });
  }
});

// ============================================================
// VOTER ENROLLMENT & APPROVAL DESK API
// ============================================================
// Enrolment is serialised through a single in-process queue: the
// duplicate checks (CNIC, face) and the insert are a check-then-insert,
// so two concurrent enrolments of the same person could both pass the
// checks and both insert. Serialising the whole check+insert makes the
// race impossible (the unique CNIC index is the backstop, mapped to 409).
let enrolQueue: Promise<void> = Promise.resolve();
function runEnrolmentSerialized<T>(task: () => Promise<T>): Promise<T> {
  const run = enrolQueue.then(task, task);
  enrolQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

router.post('/voters/enroll', requireAdmin, async (req: Request, res: Response) => {
  try {
    const {
      name,
      cnic,
      father_name,
      gender,
      dob,
      province,
      district,
      constituency,
      polling_station,
      electoral_block_code,
      family_tree_no,
      nadra_verified,
      photo,
      embedding,
    } = req.body;

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      res.status(400).json({ error: 'Voter name is required' });
      return;
    }

    // If a biometric embedding is supplied it must be a real 128-D vector of
    // finite numbers (an empty array is allowed only for CNIC-first records,
    // which then cannot face-match or vote until a face is enrolled).
    if (
      embedding !== undefined &&
      (!Array.isArray(embedding) ||
        (embedding.length > 0 &&
          (embedding.length !== 128 ||
            !embedding.every((v: unknown) => typeof v === 'number' && Number.isFinite(v)))))
    ) {
      res.status(400).json({ error: 'Biometric embedding must be exactly 128 finite numbers' });
      return;
    }
    if (Array.isArray(embedding) && embedding.length === 128) {
      const norm = Math.sqrt(embedding.reduce((a: number, v: number) => a + v * v, 0));
      if (!(norm >= 0.5 && norm <= 2)) { res.status(400).json({ error: 'Biometric embedding is not a valid face signature' }); return; }
    }

    // Field validation. An empty embedding stays allowed by design
    // (CNIC-first enrolment); only the fields below are validated here.
    if (cnic !== undefined && cnic !== null && cnic !== '') {
      if (typeof cnic !== 'string' || !/^\d{5}-?\d{7}-?\d$/.test(cnic.trim())) {
        res.status(400).json({ error: 'CNIC must be 13 digits when supplied' });
        return;
      }
    }
    if (gender !== undefined && gender !== null && gender !== '') {
      if (!['Male', 'Female', 'Transgender'].includes(gender)) {
        res.status(400).json({ error: 'gender must be Male, Female, or Transgender' });
        return;
      }
    }
    if (dob !== undefined && dob !== null && dob !== '') {
      if (typeof dob !== 'string' || Number.isNaN(Date.parse(dob))) {
        res.status(400).json({ error: 'dob must be a real date when supplied' });
        return;
      }
    }

    const voter = await runEnrolmentSerialized(async () => {
      // If CNIC is supplied, check for duplicate CNIC registration to prevent corruption
      if (cnic && typeof cnic === 'string' && cnic.trim().length > 0) {
        const all = await getAllVoters();
        const existingCnic = all.find(
          (v) => v.cnic && v.cnic.replace(/\D/g, '') === cnic.replace(/\D/g, '')
        );
        if (existingCnic) {
          const err: any = new Error(
            `CNIC ${cnic} is already registered under "${existingCnic.name}" (ID #${existingCnic.id}). Duplicate registration blocked.`
          );
          err.status = 409;
          err.existingVoter = {
            id: existingCnic.id,
            name: existingCnic.name,
            photo: existingCnic.photo,
          };
          err.similarity = 1.0;
          throw err;
        }
      }

      // Optional facial vector duplicate check if provided
      if (Array.isArray(embedding) && embedding.length > 0) {
        const DUPLICATE_THRESHOLD = 0.82; // aligned with match threshold: same person cannot enroll twice
        const existingMatch = await findClosestVoter(embedding, DUPLICATE_THRESHOLD);
        if (existingMatch.match && existingMatch.voter) {
          const err: any = new Error(
            `Facial signature is ${(existingMatch.similarity * 100).toFixed(1)}% similar to an already registered voter: "${existingMatch.voter.name}" (ID #${existingMatch.voter.id}).`
          );
          err.status = 409;
          err.existingVoter = {
            id: existingMatch.voter.id,
            name: existingMatch.voter.name,
            photo: existingMatch.voter.photo,
          };
          err.similarity = Number(existingMatch.similarity.toFixed(4));
          err.distance = Number(existingMatch.distance.toFixed(4));
          throw err;
        }
      }

      return enrollVoter(name, embedding || [], photo, cnic, {
        father_name,
        gender,
        dob,
        province,
        district,
        constituency,
        polling_station,
        electoral_block_code,
        family_tree_no,
        nadra_verified: nadra_verified === true,
      });
    });

    res.status(201).json({
      success: true,
      voter: {
        id: voter.id,
        name: voter.name,
        cnic: voter.cnic,
        father_name: voter.father_name,
        gender: voter.gender,
        dob: voter.dob,
        province: voter.province,
        district: voter.district,
        constituency: voter.constituency,
        polling_station: voter.polling_station,
        electoral_block_code: voter.electoral_block_code,
        family_tree_no: voter.family_tree_no,
        nadra_verified: voter.nadra_verified,
        photo: voter.photo,
        approval_status: voter.approval_status,
        has_voted: voter.has_voted,
        enrolled_at: voter.enrolled_at,
        approved_at: voter.approved_at,
      },
    });
  } catch (err: any) {
    console.error('Enrollment error:', err);
    if (err?.status === 403) {
      res.status(403).json({ error: err.message });
      return;
    }
    if (err?.status === 409) {
      res.status(409).json({
        error: err.message,
        existingVoter: err.existingVoter,
        similarity: err.similarity,
        distance: err.distance,
        canOverride: false,
      });
      return;
    }
    res.status(500).json({ error: 'Internal server error during enrollment' });
  }
});

// Direct Voter Deletion & Listing (convenient from Enrollment Station)
router.delete('/voters/:id', requireAdmin, async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    await deleteVoter(id);
    res.json({ success: true, deletedId: id });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to delete voter' });
  }
});

router.get('/voters', requireAdmin, async (req: Request, res: Response) => {
  try {
    const status = req.query.status as string | undefined;
    const voters = await getAllVoters(status);
    // Full 128-D biometric embeddings must never leave the server in a
    // list response — they are only needed for matching (server-side) and
    // for the officer's explicit backup/export.
    res.json({ voters: voters.map(({ embedding: _embedding, ...voter }) => voter) });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch voters list' });
  }
});

// Admin Voter Approval Actions
router.post('/admin/voters/:id/approve', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { status } = req.body; // 'approved' | 'rejected' | 'pending'
    if (!['approved', 'rejected', 'pending'].includes(status)) {
      res.status(400).json({ error: "status must be 'approved', 'rejected', or 'pending'" });
      return;
    }

    const updated = await approveVoter(id, status);
    res.json({ success: true, voter: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to update voter approval status' });
  }
});

router.post('/admin/voters/bulk-approve', async (_req: Request, res: Response) => {
  try {
    await bulkApprovePending();
    res.json({ success: true, message: 'All pending voters have been approved' });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to bulk approve voters' });
  }
});

router.delete('/admin/voters/:id', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    await deleteVoter(id);
    res.json({ success: true, deletedId: id });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to delete voter' });
  }
});

router.get('/admin/voters', async (req: Request, res: Response) => {
  try {
    const status = req.query.status as string | undefined;
    const voters = await getAllVoters(status);
    // Full 128-D biometric embeddings must never leave the server in a
    // list response — they are only needed for matching (server-side) and
    // for the officer's explicit backup/export.
    res.json({ voters: voters.map(({ embedding: _embedding, ...voter }) => voter) });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch voters list' });
  }
});

// ============================================================
// CHECK-IN BIOMETRIC MATCHING API
// ============================================================
const matchAttempts = new Map<string,{count:number;windowStart:number}>();
const handleBiometricMatch = async (req: Request, res: Response) => {
  const ip=req.ip||'unknown'; const now=Date.now();
  const rec=matchAttempts.get(ip);
  if(!rec||now-rec.windowStart>60000) matchAttempts.set(ip,{count:1,windowStart:now});
  else if(++rec.count>30){res.status(429).json({error:'Too many face-match attempts. Wait a minute and try again.'});return;}
  try {
    const rawEmbedding =
      req.body.embedding ||
      req.body.descriptor?.embedding ||
      (Array.isArray(req.body.descriptor) ? req.body.descriptor : undefined);

    const { image } = req.body;

    // Matching is embedding-only: a photo alone can never match anyone,
    // so accepting it and returning match:false silently misled the kiosk
    // into "not registered" for a check-in that never actually ran.
    const hasValidEmbedding =
      Array.isArray(rawEmbedding) &&
      rawEmbedding.length === 128 &&
      rawEmbedding.every((v: unknown) => typeof v === 'number' && Number.isFinite(v));
    if (!hasValidEmbedding) {
      res.status(400).json({
        error: 'image-only check-in is not supported — a live face descriptor is required',
      });
      return;
    }

    // The threshold is set by the election officer only. A caller-supplied
    // threshold is ignored — otherwise anyone could lower it to ~0 and match any face.
    await ensureThresholdLoaded();
    const threshold = matchingThreshold;
    const result = await matchVoterByImageOrEmbedding(image, rawEmbedding, threshold);

    if (result.ambiguous) {
      res.json({
        match: false,
        reason: 'ambiguous_match',
        similarity: Number((result.similarity || 0).toFixed(4)),
        threshold,
      });
      return;
    }

    if (!result.match || !result.voter) {
      res.json({
        match: false,
        reason: 'not_registered',
        similarity: Number((result.similarity || 0).toFixed(4)),
        threshold,
      });
      return;
    }

    res.json({
      match: true,
      voter: {
        id: result.voter.id,
        name: result.voter.name,
        photo: result.voter.photo,
        approval_status: result.voter.approval_status,
        has_voted: result.voter.has_voted,
        enrolled_at: result.voter.enrolled_at,
        approved_at: result.voter.approved_at,
      },
      similarity: Number(result.similarity.toFixed(4)),
      threshold,
      // Single-use ballot token — only for approved voters who have not voted.
      ballotToken:
        result.voter.approval_status === 'approved' && !result.voter.has_voted
          ? issueBallotToken(result.voter.id)
          : undefined,
    });
  } catch (err: any) {
    console.error('Matching error:', err);
    res.status(500).json({ error: 'Internal server error during face match' });
  }
};

router.post('/voters/match', handleBiometricMatch);
router.post('/match', handleBiometricMatch);

// ============================================================
// CAST BALLOT API (Supports both /ballots/vote and /ballots/cast)
// ============================================================
const handleVoteSubmission = async (req: Request, res: Response) => {
  try {
    const { voterId, choice, candidateName, ballotToken } = req.body;
    const rawChoice = choice || candidateName || '';
    const finalChoice = typeof rawChoice === 'string' ? rawChoice.trim() : '';

    if (!voterId) {
      res.status(400).json({ error: 'voterId is required' });
      return;
    }

    if (!finalChoice || finalChoice.length === 0) {
      res.status(400).json({ error: 'Valid candidate or ballot choice is required' });
      return;
    }

    // Token gate first (peek, no consume): a missing/unknown/expired/
    // wrong-voter token is 401. Only then validate, so a validation
    // failure (bad choice, already voted, locked ballot) keeps its own
    // status AND leaves a still-valid token usable for a retry.
    if (typeof ballotToken !== 'string' || !peekBallotToken(ballotToken, Number(voterId))) {
      res.status(401).json({
        error: 'A valid one-time ballot token from biometric check-in is required to cast a vote',
      });
      return;
    }

    // Validate FIRST, consume the token only after validation passes:
    // a failed vote (voter not found, already voted, bad choice, locked
    // ballot) must not burn the voter's single-use token — they can fix
    // the problem and retry with the same token. castBallot re-validates
    // inside the write, so a vote landing between the check and the
    // write is still caught.
    await prevalidateBallot(Number(voterId), finalChoice);

    // Consume here, after validation passed.
    if (!consumeBallotToken(ballotToken, Number(voterId))) {
      res.status(401).json({
        error: 'A valid one-time ballot token from biometric check-in is required to cast a vote',
      });
      return;
    }

    const ballot = await castBallot(Number(voterId), finalChoice);

    res.json({
      success: true,
      message: 'Ballot recorded anonymously. The receipt hash is a SHA-256 hash of the ballot record.',
      receiptHash: ballot.receipt_hash,
      chainHash: ballot.chain_hash,
      ballot: {
        id: ballot.id,
        cast_at: ballot.cast_at,
      },
    });
  } catch (err: any) {
    console.error('Voting error:', err);
    let status = 400;
    if (err.message?.includes('already voted')) status = 403;
    if (err.message?.includes('pending')) status = 403;
    if (err.message?.includes('rejected')) status = 403;
    res.status(status).json({ error: err.message || 'Failed to record vote' });
  }
};

router.post('/ballots/vote', handleVoteSubmission);
router.post('/ballots/cast', handleVoteSubmission);

// Cast votes are IMMUTABLE: there is deliberately no route to edit or
// delete a single cast ballot. Any attempt is refused 405, even with the
// officer PIN. The only way to clear ballots is the officer full reset.
const ballotImmutable = (_req: Request, res: Response) => {
  res.status(405).json({ error: 'Cast votes are immutable and cannot be edited or deleted. Results are derived from hash-chained ballot records.' });
};
router.put('/ballots/:id', ballotImmutable);
router.patch('/ballots/:id', ballotImmutable);
router.delete('/ballots/:id', ballotImmutable);
router.put('/admin/ballots/:id', ballotImmutable);
router.patch('/admin/ballots/:id', ballotImmutable);
router.delete('/admin/ballots/:id', ballotImmutable);

// Public integrity check: anyone can verify no cast vote was changed.
router.get('/ballots/verify', async (_req: Request, res: Response) => {
  try { res.json({ integrity: await verifyBallotChain() }); }
  catch (err: any) { res.status(500).json({ error: 'Integrity check failed' }); }
});

// ============================================================
// ADMIN TELEMETRY & STATISTICS API
// ============================================================
router.get('/admin/stats', async (_req: Request, res: Response) => {
  try {
    const stats = await getAdminStats();
    const { adminPin: _pin, ...safeStatsConfig } = stats.config;
    res.json({
      ...stats,
      config: safeStatsConfig,
      threshold: matchingThreshold,
    });
  } catch (err: any) {
    console.error('Stats error:', err);
    res.status(500).json({ error: 'Failed to fetch admin stats' });
  }
});

// Admin reset endpoint
router.post('/admin/reset', async (req: Request, res: Response) => {
  try {
    if ((await getElectionConfig()).isBallotLocked) { res.status(403).json({ error: 'Electoral ballot paper is locked — unlock before resetting' }); return; }
    const clearAll = req.body?.clearAll === true;
    await resetDemo(clearAll);
    // A reset wipes ballots / voter voted-flags, so every outstanding
    // ballot token must die with it — otherwise a pre-reset token could
    // still cast a vote into the fresh election.
    ballotTokens.clear();
    res.json({
      success: true,
      message: clearAll
        ? 'All voter and ballot data wiped clean.'
        : 'Ballots cleared and voter statuses reset to not-voted.',
    });
  } catch (err: any) {
    console.error('Reset error:', err);
    res.status(500).json({ error: 'Failed to reset demo data' });
  }
});

// ============================================================
// PUBLIC ELECTION RESULTS (BALLOT PAPER LIVE SCREEN)
// Strictly Read-Only for Public Integrity & Anti-Tampering
// ============================================================
router.get('/public/results', async (_req: Request, res: Response) => {
  try {
    const results = await getPublicResults();
    res.json(results);
  } catch (err: any) {
    console.error('Public results error:', err);
    res.status(500).json({ error: 'Failed to fetch public election results' });
  }
});

export default router;
