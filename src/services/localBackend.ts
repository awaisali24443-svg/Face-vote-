// ============================================================
// Local backend for Device Mode — the whole election runs on
// this device. Implements the same /api/* contract as the
// Express server (same routes, same response shapes, same
// safety rules), backed by IndexedDB instead of SQLite:
//
//  - officer PIN checked against a salted SHA-256 hash stored
//    on the device; the PIN itself is never stored or returned
//  - duplicate CNIC and duplicate face blocked at enrollment
//  - a vote can only be cast with the single-use token issued
//    by a successful face match (5-minute validity, voter-bound)
//  - casting checks approval status + exact candidate name
//  - receipts are real SHA-256 hashes of the ballot record
//
// Honest limit: this is a single-device demo/kiosk store. It is
// not a distributed election system — whoever controls the
// device controls the data.
// ============================================================

import {
  localAdd,
  localClear,
  localDelete,
  localFindByCnic,
  localGetAll,
  localMetaGet,
  localMetaSet,
  localPut,
  localTransaction,
} from './localDb';
// Candidate portraits are loaded lazily at seed time only, so ~264 KB of
// base64 photos stay out of the initial kiosk bundle.

export interface LocalApiResult {
  status: number;
  data: any;
}

const ok = (data: any, status = 200): LocalApiResult => ({ status, data });
const fail = (status: number, error: string, extra: any = {}): LocalApiResult => ({
  status,
  data: { error, ...extra },
});

// ---------- defaults (mirroring the server seeds) ----------
const DEFAULT_CONFIG = {
  title: 'ELECTION COMMISSION OF PAKISTAN // GENERAL ELECTION 2026',
  subtitle: 'Constituency NA-127 (Lahore-XI) // Biometric Polling Station #42',
  isBallotLocked: false,
  autoApprove: true,
};
const DEFAULT_PIN = '2026';
const DEFAULT_THRESHOLD = 0.82;

const DEFAULT_CANDIDATES = [
  { id: 'cand-1', name: 'Barrister Muhammad Ali Khan', party: 'Pakistan Tehreek-e-Insaf (PTI)', tagline: 'Empowering youth, judicial transparency, anti-corruption reforms, and citizen digital governance.', sign_name: 'Cricket Bat (بلہ)', sign_icon: 'bat', photo_url: '', display_order: 1, base_votes: 0, education: 'LLB (Hons), University of the Punjab', profession: 'Advocate — Barrister-at-Law', age: 47, hometown: 'Lahore, Punjab', experience: 'Former MNA (2018–2023); chaired the Standing Committee on Law & Justice' },
  { id: 'cand-2', name: 'Mian Tariq Mehmood Sharif', party: 'Pakistan Muslim League - Nawaz (PML-N)', tagline: 'Economic growth corridors, national motorways, power infrastructure, and industrial revitalization.', sign_name: 'Tiger (شیر)', sign_icon: 'tiger', photo_url: '', display_order: 2, base_votes: 0, education: 'MBA, Lahore University of Management Sciences', profession: 'Industrialist / Businessman', age: 55, hometown: 'Lahore, Punjab', experience: 'Two-time MPA; former Provincial Minister for Industries & Trade' },
  { id: 'cand-3', name: 'Syeda Fatima Zahra Gilani', party: 'Pakistan Peoples Party Parliamentarians (PPPP)', tagline: 'Social security nets, Benazir Income Support, healthcare access for rural communities, and labor rights.', sign_name: 'Arrow (تیر)', sign_icon: 'arrow', photo_url: '', display_order: 3, base_votes: 0, education: 'MBBS, King Edward Medical University', profession: 'Medical Doctor & Social Worker', age: 44, hometown: 'Multan, Punjab', experience: 'Director, Fatima Zahra Welfare Hospital; former Senator' },
  { id: 'cand-4', name: 'Hafiz Asad Qureshi', party: 'Jamaat-e-Islami (JI)', tagline: 'Honest municipal leadership, clean drinking water filtration, and youth IT training programs.', sign_name: 'Scale of Justice (ترازو)', sign_icon: 'scale', photo_url: '', display_order: 4, base_votes: 0, education: 'MA Islamic Studies, University of Karachi', profession: 'Religious Scholar & Educationist', age: 52, hometown: 'Lahore, Punjab', experience: 'Runs a network of schools and free IT training centres' },
  { id: 'cand-5', name: 'Mr. Awais Ali', party: 'Independent Candidate (آزاد امیدوار)', tagline: 'Grassroots constituency representation, IT innovation hubs, and community welfare in NA-127.', sign_name: 'Eagle of Iqbal (شاہین)', sign_icon: 'eagle', photo_url: '', display_order: 5, base_votes: 0, education: 'BS Computer Science, GCMS Shabqadar', profession: 'Student & Software Developer', hometown: 'Shabqadar, Khyber Pakhtunkhwa', experience: 'Built the FuelRun expo demo and the WAIS Player app' },
];

// ---------- crypto helpers ----------
// Fail closed: if WebCrypto is unavailable (non-secure context, old
// WebView), PIN hashing, receipt hashing and token generation THROW
// instead of falling back to a weak hand-rolled hash or
// Date.now()+Math.random(). A weak fallback would silently mint
// forgeable receipts and guessable ballot tokens. Callers surface the
// throw as an honest 500 via handleLocalApi's catch — enrolment,
// PIN verify and casting never silently proceed without real crypto.
async function sha256Hex(text: string): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('SHA-256 unavailable: this device/browser does not provide WebCrypto (crypto.subtle). Refusing to use a weak hash fallback.');
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomHex(bytes: number): string {
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
    throw new Error('Secure random unavailable: this device/browser does not provide crypto.getRandomValues. Refusing to use Date.now()+Math.random() tokens.');
  }
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- ballot immutability: hash chain ----------
// Every cast ballot is hash-chained to the ballot before it. Editing,
// deleting, inserting or reordering a cast ballot breaks the chain and
// verifyBallotChain() reports it. Ballots stay anonymous (no voter id).
export const BALLOT_GENESIS_HASH = '0'.repeat(64);
async function ballotChainHash(prevHash: string, ballotId: number, choice: string, castAt: string, receiptHash: string): Promise<string> {
  return sha256Hex(`${prevHash}:${ballotId}:${choice}:${castAt}:${receiptHash}`);
}
export interface BallotIntegrity { valid: boolean; ballotsChecked: number; brokenAtId?: number; reason?: string; }
export async function verifyBallotRows(ballotsIn: any[]): Promise<BallotIntegrity> {
  const ballots = [...ballotsIn].sort((a,b)=>a.id-b.id);
  let prev = BALLOT_GENESIS_HASH;
  for (const b of ballots) {
    const receipt = await sha256Hex(`${b.id}:${b.choice}:${b.cast_at}`);
    if (!b.receipt_hash || b.receipt_hash !== receipt) return { valid:false, ballotsChecked:ballots.length, brokenAtId:b.id, reason:'receipt_hash mismatch — ballot record was changed after casting' };
    if (!b.prev_hash || b.prev_hash !== prev) return { valid:false, ballotsChecked:ballots.length, brokenAtId:b.id, reason:'prev_hash mismatch — a ballot was inserted, removed or reordered' };
    if (!b.chain_hash || b.chain_hash !== await ballotChainHash(prev,b.id,b.choice,b.cast_at,receipt)) return { valid:false, ballotsChecked:ballots.length, brokenAtId:b.id, reason:'chain_hash mismatch — ballot record was changed after casting' };
    prev = b.chain_hash;
  }
  return { valid:true, ballotsChecked:ballots.length };
}
// Backfill chain for ballots cast before immutability existed (cast order).
// Rows that already have hashes are never rewritten.
async function ensureBallotChain(): Promise<any[]> {
  const ballots = (await localGetAll<any>('ballots')).sort((a,b)=>a.id-b.id);
  // Backfill is a ONE-TIME migration for pre-chain ballots. Running it on
  // every read would legitimise tampering (edit choice, strip hashes,
  // reload -> re-hashed as genuine), so after the flag is set rows are
  // returned exactly as stored and verify reports any missing hash.
  if (await localMetaGet('chainBackfilledV1')) return ballots;
  let prev = BALLOT_GENESIS_HASH;
  for (const b of ballots) {
    if (!b.receipt_hash) { b.receipt_hash = await sha256Hex(`${b.id}:${b.choice}:${b.cast_at}`); }
    if (!b.prev_hash || !b.chain_hash) {
      b.prev_hash = prev;
      b.chain_hash = await ballotChainHash(prev,b.id,b.choice,b.cast_at,b.receipt_hash);
      await localPut('ballots', b);
    }
    prev = b.chain_hash;
  }
  await localMetaSet('chainBackfilledV1', true);
  return ballots;
}

async function hashPin(pin: string, salt: string): Promise<string> {
  return sha256Hex(`${salt}:${pin}`);
}

async function isPinValid(pin: string): Promise<boolean> {
  if (!pin) return false;
  const salt = (await localMetaGet('pinSalt')) as string | undefined;
  const expected = (await localMetaGet('pinHash')) as string | undefined;
  if (!salt || !expected) return false;
  const given = await hashPin(pin, salt);
  if (given.length !== expected.length) return false;
  // constant-time-ish comparison
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// PIN brute-force lockout, persisted in meta so reload does not reset it.
async function pinBlocked(): Promise<boolean> {
  const rec = await localMetaGet('pinFailures');
  return !!rec && Date.now() < (rec.lockedUntil||0);
}
async function recordPinFailure(): Promise<void> {
  const now=Date.now(); const rec=await localMetaGet('pinFailures');
  if(!rec||now-rec.firstAt>10*60*1000) await localMetaSet('pinFailures',{count:1,firstAt:now,lockedUntil:0});
  else { rec.count+=1; if(rec.count>=5) rec.lockedUntil=now+5*60*1000; await localMetaSet('pinFailures',rec); }
}
async function clearPinFailures(): Promise<void> { await localMetaSet('pinFailures',{count:0,firstAt:0,lockedUntil:0}); }
async function checkPin(pin:string): Promise<'ok'|'blocked'|'bad'> {
  if(await pinBlocked()) return 'blocked';
  if(await isPinValid(pin)){await clearPinFailures();return 'ok';}
  if(pin) await recordPinFailure();
  return 'bad';
}

// ---------- face math (mirrors server/db.ts) ----------
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

// ---------- one-time removal of the previously seeded dummy voters ----------
// Awais decided voters must only be people the officer enrolls manually.
// Early demo builds seeded six records with CNIC serials 0000001–0000006 and
// names ending in "(Test)". Remove exactly those records, plus the single
// anonymous ballot that belonged to the pre-voted dummy voter.
const DUMMY_VOTER_CNICS = new Set([
  '3520200000011',
  '3520200000022',
  '3520200000033',
  '3520200000044',
  '3520200000055',
  '3520200000066',
]);

async function removeDummyVotersOnce(): Promise<void> {
  if (await localMetaGet('dummyVotersRemoved')) return;
  const voters = await localGetAll<any>('voters');
  const ballots = await localGetAll<any>('ballots');
  for (const voter of voters) {
    const cnicDigits = String(voter.cnic || '').replace(/\D/g, '');
    const isDummy =
      DUMMY_VOTER_CNICS.has(cnicDigits) &&
      typeof voter.name === 'string' &&
      voter.name.trim().endsWith('(Test)');
    if (!isDummy) continue;

    if (voter.has_voted) {
      const enrolledMs = Date.parse(voter.enrolled_at || '');
      const seededBallot = ballots.find((ballot) => {
        const castMs = Date.parse(ballot.cast_at || '');
        return (
          ballot.choice === 'Mian Tariq Mehmood Sharif' &&
          Number.isFinite(enrolledMs) &&
          Number.isFinite(castMs) &&
          Math.abs(castMs - enrolledMs) <= 120000
        );
      });
      if (seededBallot) await localDelete('ballots', seededBallot.id);
    }
    await localDelete('voters', voter.id);
  }
  await localMetaSet('dummyVotersRemoved', true);
}

// ---------- seeding ----------
let seedPromise: Promise<void> | null = null;

export function ensureLocalSeeded(): Promise<void> {
  if (!seedPromise) {
    seedPromise = (async () => {
      const seeded = await localMetaGet('seeded');
      if (!seeded) {
        await localMetaSet('config', { ...DEFAULT_CONFIG });
        await localMetaSet('threshold', DEFAULT_THRESHOLD);
        const salt = randomHex(16);
        await localMetaSet('pinSalt', salt);
        await localMetaSet('pinHash', await hashPin(DEFAULT_PIN, salt));
        const existingCandidates = await localGetAll('candidates');
        if (existingCandidates.length === 0) {
          const { CANDIDATE_PHOTOS } = await import('./candidatePhotos');
          for (const cand of DEFAULT_CANDIDATES) await localPut('candidates', { ...cand, photo_url: CANDIDATE_PHOTOS[cand.id] || '' });
        }
        await localMetaSet('seeded', true);
      }
      await removeDummyVotersOnce();
      await localizeSeedCandidatePhotosOnce();
      await approveExistingPendingVotersOnce();
    })();
    // A failed seed (e.g. crypto unavailable on first try) must not poison
    // every later call forever: drop the rejected promise so the next
    // call can retry instead of re-throwing the stale failure.
    seedPromise.catch(() => {
      seedPromise = null;
    });
  }
  return seedPromise;
}

// The approval step was removed (registration by the officer IS the
// approval — and the app never had an approve button, so pending voters
// were stuck). Approve every voter left 'pending' by older builds, once.
async function approveExistingPendingVotersOnce(): Promise<void> {
  if (await localMetaGet('pendingAutoApprovedV1')) return;
  const voters = await localGetAll<any>('voters');
  const now = new Date().toISOString();
  for (const voter of voters) {
    if (voter.approval_status === 'pending') {
      voter.approval_status = 'approved';
      voter.approved_at = voter.approved_at || now;
      await localPut('voters', voter);
    }
  }
  const config = (await localMetaGet('config')) || { ...DEFAULT_CONFIG };
  config.autoApprove = true;
  await localMetaSet('config', config);
  await localMetaSet('pendingAutoApprovedV1', true);
}

// Older installs seeded candidate photos as remote CDN links, which break
// with no internet. Swap the 5 prebuilt candidates' photos for the bundled
// portraits exactly once; officer-edited photos are never touched.
async function localizeSeedCandidatePhotosOnce(): Promise<void> {
  if (await localMetaGet('candidatePhotosLocalized')) return;
  const candidates = await localGetAll<any>('candidates');
  if (!candidates.some((c:any)=>typeof c.photo_url==='string' && c.photo_url.startsWith('https://images.unsplash.com'))) { await localMetaSet('candidatePhotosLocalized', true); return; }
  const { CANDIDATE_PHOTOS } = await import('./candidatePhotos');
  for (const cand of candidates) {
    const bundled = CANDIDATE_PHOTOS[cand.id];
    if (bundled && typeof cand.photo_url === 'string' && cand.photo_url.startsWith('https://images.unsplash.com')) {
      cand.photo_url = bundled;
      await localPut('candidates', cand);
    }
  }
  await localMetaSet('candidatePhotosLocalized', true);
}

async function getConfig(): Promise<any> {
  await ensureLocalSeeded();
  return (await localMetaGet('config')) || { ...DEFAULT_CONFIG };
}

async function getThreshold(): Promise<number> {
  await ensureLocalSeeded();
  const t = await localMetaGet('threshold');
  return typeof t === 'number' && Number.isFinite(t) && t >= 0.6 && t <= 0.99 ? t : DEFAULT_THRESHOLD;
}

// Strip PIN material from any config object before it leaves the device
// in a response. The stored config never holds adminPin (it lives only
// as pinSalt/pinHash in meta), but an imported backup used to be able to
// smuggle one in — defence in depth at every public/config response.
function publicConfig(config: any): any {
  if (!config || typeof config !== 'object') return { ...DEFAULT_CONFIG };
  const { adminPin: _adminPin, ...rest } = config;
  return rest;
}

// Simple in-process promise-chain mutex. Serialises check-then-insert
// enrolment (and cast) so two concurrent calls cannot both pass the
// duplicate / has_voted check and then both write. This closes the race
// for calls through this app on this device; it is not a substitute for
// a DB-level unique constraint (see the by_cnic index note in localDb).
function createMutex() {
  let tail: Promise<void> = Promise.resolve();
  return async function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn);
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };
}
const enrollMutex = createMutex();
const castMutex = createMutex();

// ---------- ballot tokens (single-use, voter-bound, 5 minutes) ----------
// Tokens stay in-memory only. The map is capped and swept so a long
// kiosk session cannot grow it without bound: expired tokens are purged
// lazily on issue and by a periodic sweep, and at the cap the oldest
// live token is evicted first (same ~1000 cap as the server).
const ballotTokens = new Map<string, { voterId: number; expires: number }>();
const MAX_BALLOT_TOKENS = 1000;
const TOKEN_SWEEP_INTERVAL_MS = 60 * 1000;
let lastTokenSweepMs = 0;

function purgeExpiredBallotTokens(now: number = Date.now()): void {
  for (const [token, entry] of ballotTokens) {
    if (entry.expires <= now) ballotTokens.delete(token);
  }
}

function sweepBallotTokensIfDue(now: number): void {
  if (now - lastTokenSweepMs >= TOKEN_SWEEP_INTERVAL_MS) {
    lastTokenSweepMs = now;
    purgeExpiredBallotTokens(now);
  }
}

// Best-effort periodic sweep for long-lived kiosk sessions. The timer is
// unref'd in Node so it never keeps a test process alive; the lazy sweep
// on issue is what correctness depends on.
if (typeof setInterval !== 'undefined') {
  const sweepTimer: any = setInterval(() => {
    lastTokenSweepMs = Date.now();
    purgeExpiredBallotTokens();
  }, TOKEN_SWEEP_INTERVAL_MS);
  if (sweepTimer && typeof sweepTimer.unref === 'function') sweepTimer.unref();
}

function issueBallotToken(voterId: number): string {
  for (const [old,entry] of ballotTokens) if(entry.voterId===voterId) ballotTokens.delete(old);
  const now = Date.now();
  sweepBallotTokensIfDue(now);
  if (ballotTokens.size >= MAX_BALLOT_TOKENS) {
    purgeExpiredBallotTokens(now);
    if (ballotTokens.size >= MAX_BALLOT_TOKENS) {
      // Still full: evict the oldest live token (Map preserves insertion
      // order) rather than growing without bound or refusing check-in.
      const oldest = ballotTokens.keys().next().value;
      if (oldest !== undefined) ballotTokens.delete(oldest);
    }
  }
  const token = randomHex(32);
  ballotTokens.set(token, { voterId, expires: now + 5 * 60 * 1000 });
  return token;
}

// Consume only AFTER the caller has validated the voter and the choice
// (see cast()). A token is deleted only when it is valid for this voter
// and unexpired; an invalid/expired token, or a cast rejected for any
// other reason, leaves the token untouched so a legitimate retry with
// the same token is still possible.
function consumeBallotToken(token: string, voterId: number): boolean {
  const entry = ballotTokens.get(token);
  if (!entry) return false;
  if (entry.voterId !== voterId) return false;
  if (Date.now() > entry.expires) return false;
  ballotTokens.delete(token); // single-use
  return true;
}

// Non-consuming validity check (see server/api.ts peekBallotToken):
// lets cast return 401 for a missing/unknown/expired/wrong-voter token
// BEFORE validation, so validation failures keep their own status while
// a still-valid token survives them for a retry.
function peekBallotToken(token: string, voterId: number): boolean {
  const entry = ballotTokens.get(token);
  if (!entry) return false;
  if (entry.voterId !== voterId) return false;
  if (Date.now() > entry.expires) return false;
  return true;
}

async function getVoters(): Promise<any[]> {
  const voters = await localGetAll<any>('voters');
  return voters.sort((a, b) => (a.id || 0) - (b.id || 0));
}

async function getCandidatesSorted(): Promise<any[]> {
  const candidates = await localGetAll<any>('candidates');
  return candidates.sort((a, b) => (a.display_order || 0) - (b.display_order || 0) || String(a.id).localeCompare(String(b.id)));
}

function publicVoter(v: any): any {
  const { embedding: _embedding, ...rest } = v;
  return rest;
}

// ============================================================
// Route handler — mirrors server/api.ts
// path: pathname without the /api prefix is NOT assumed; pass
// the full pathname starting with /api.
// ============================================================
async function handleLocalApiInner(
  pathname: string,
  method: string,
  body: any,
  headers: Record<string, string>,
  query: Record<string, string> = {}
): Promise<LocalApiResult> {
  await ensureLocalSeeded();
  const path = pathname.replace(/^\/api/, '') || '/';
  const pin = headers['x-admin-pin'] || '';

  try {
    // ---- public health/config/candidates/results ----
    if (method === 'GET' && path === '/health') {
      return ok({ status: 'ok', time: new Date().toISOString(), mode: 'device' });
    }
    if (method === 'GET' && path === '/config') {
      const config = await getConfig();
      // Public roll counts (numbers only) — same contract as the server,
      // so the kiosk can warn before opening a camera that cannot match.
      const voters = await getVoters();
      return ok({
        threshold: await getThreshold(),
        ...publicConfig(config),
        registered_voters: voters.length,
        approved_voters: voters.filter((v) => v.approval_status === 'approved').length,
      });
    }
    if (method === 'GET' && path === '/candidates') {
      return ok({ candidates: await getCandidatesSorted() });
    }
    if (method === 'GET' && path === '/public/results') {
      return ok(await computePublicResults());
    }

    // ---- PIN verify (before the admin gate) ----
    if (method === 'POST' && path === '/admin/verify') {
      const candidate = typeof body?.pin === 'string' ? body.pin.trim() : '';
      const pinCheck = await checkPin(candidate);
      if (pinCheck==='blocked') return fail(429, 'Too many wrong PIN attempts. Try again in a few minutes.');
      if (pinCheck!=='ok') return fail(401, 'Invalid officer PIN');
      return ok({ success: true });
    }

    // ---- AI extraction needs the server (Gemini). Honest refusal. ----
    if (path === '/cnic/extract' || path === '/admin/candidates/extract-from-image') {
      return fail(
        501,
        'AI photo scanning needs the online server. In Device Mode, please type the details manually.'
      );
    }

    // ---- admin gate: everything under /admin + voter registry writes ----
    const needsAdmin =
      path.startsWith('/admin') ||
      (method === 'GET' && path === '/voters') ||
      (method === 'POST' && path === '/voters/enroll') ||
      (method === 'DELETE' && path.startsWith('/voters/'));
    if (needsAdmin) {
      const pinCheck = await checkPin(pin);
      if (pinCheck==='blocked') return fail(429, 'Too many wrong PIN attempts. Try again in a few minutes.');
      if (pinCheck!=='ok') return fail(401, 'Admin authorization required: officer PIN missing or invalid');
    }

    // ---- admin config / threshold ----
    if (method === 'POST' && path === '/admin/threshold') {
      const threshold = body?.threshold;
      if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0.6 || threshold > 0.99) {
        return fail(400, 'Threshold must be a number between 0.6 and 0.99');
      }
      const rounded = Number(threshold.toFixed(2));
      await localMetaSet('threshold', rounded);
      return ok({ success: true, threshold: rounded });
    }
    if (method === 'POST' && path === '/admin/config') {
      const config = await getConfig();
      const b = body || {};
      if (typeof b.title === 'string') config.title = b.title;
      if (typeof b.subtitle === 'string') config.subtitle = b.subtitle;
      if (typeof b.isBallotLocked === 'boolean' && b.isBallotLocked !== config.isBallotLocked) { config.isBallotLocked = b.isBallotLocked; ballotTokens.clear(); }
      if (typeof b.autoApprove === 'boolean') config.autoApprove = b.autoApprove;
      if (typeof b.adminPin === 'string' && b.adminPin.trim().length >= 4) {
        const salt = randomHex(16);
        await localMetaSet('pinSalt', salt);
        await localMetaSet('pinHash', await hashPin(b.adminPin.trim(), salt));
      }
      await localMetaSet('config', config);
      return ok({ success: true, config: publicConfig(config) });
    }

    // ---- candidates admin ----
    if (method === 'POST' && path === '/admin/candidates') {
      const { id, name, party, tagline, sign_name, sign_icon, photo_url, display_order, education, profession, age, hometown, experience } = body || {};
      if (!name || typeof name !== 'string' || !name.trim()) return fail(400, 'Candidate name is required');
      if (!sign_name || typeof sign_name !== 'string' || !sign_name.trim())
        return fail(400, 'Electoral symbol/sign name is required');
      if ((await getConfig()).isBallotLocked) return fail(403, 'Electoral ballot paper is locked. Unlock to modify candidates.');
      for (const v of [party,tagline,sign_icon,photo_url]) if (v!==undefined && typeof v!=='string') return fail(400,'Candidate fields must be strings');
      if (name.trim().length>120) return fail(400,'Candidate name is too long');
      const existingCands = await getCandidatesSorted();
      const dupName = existingCands.find((c:any)=>c.name.toLowerCase()===name.trim().toLowerCase() && c.id !== (id||''));
      if (dupName) return fail(409, `Candidate name already exists: ${dupName.name}`);
      // Ballots store the candidate NAME: renaming an existing candidate
      // would orphan every vote already cast for them (server parity).
      const sameId = id ? existingCands.find((c:any)=>c.id===id) : null;
      if (sameId && sameId.name !== name.trim()) return fail(409, 'Candidate name cannot be changed after creation — cast votes are recorded under this name. Add a new candidate instead.');
      const candidate = {
        id: id || `cand-${Date.now()}`,
        name: name.trim(),
        party: (party || 'Independent').trim(),
        tagline: (tagline || '').trim(),
        sign_name: sign_name.trim(),
        sign_icon: sign_icon || 'scale',
        photo_url: photo_url || '',
        display_order: Number(display_order || 0),
        base_votes: 0,
        education: typeof education === 'string' && education.trim() ? education.trim() : undefined,
        profession: typeof profession === 'string' && profession.trim() ? profession.trim() : undefined,
        age: typeof age === 'number' && age >= 18 && age <= 120 ? age : undefined,
        hometown: typeof hometown === 'string' && hometown.trim() ? hometown.trim() : undefined,
        experience: typeof experience === 'string' && experience.trim() ? experience.trim() : undefined,
      };
      await localPut('candidates', candidate);
      return ok({ success: true, candidate });
    }
    const candDelete = path.match(/^\/admin\/candidates\/(.+)$/);
    if (method === 'DELETE' && candDelete) {
      if ((await getConfig()).isBallotLocked) return fail(403, 'Electoral ballot paper is locked. Unlock to modify candidates.');
      const cid=decodeURIComponent(candDelete[1]);
      if (!(await getCandidatesSorted()).some((c:any)=>c.id===cid)) return fail(404, `Candidate not found: ${cid}`);
      await localDelete('candidates', cid);
      return ok({ success: true, deletedId: decodeURIComponent(candDelete[1]) });
    }
    if (method === 'POST' && path === '/admin/candidates/reorder') {
      const ids = body?.candidateIds;
      if (!Array.isArray(ids)) return fail(400, 'candidateIds array required');
      if ((await getConfig()).isBallotLocked) return fail(403, 'Electoral ballot paper is locked. Unlock to modify candidates.');
      const candidates = await getCandidatesSorted();
      if (ids.length!==candidates.length || new Set(ids).size!==ids.length || ids.some((id:any)=>!candidates.some((c:any)=>c.id===id))) return fail(400,'candidateIds must list every candidate exactly once');
      for (let i = 0; i < ids.length; i++) {
        const cand = candidates.find((c) => c.id === ids[i]);
        if (cand) await localPut('candidates', { ...cand, display_order: i + 1 });
      }
      return ok({ success: true });
    }

    // ---- voter registry ----
    if (method === 'GET' && (path === '/voters' || path === '/admin/voters')) {
      // Embeddings are biometric data: never leak them in a list response
      // (they stay in the store for matching and in backup export only).
      let voters = await getVoters();
      const status = query.status;
      if (status && status !== 'all') {
        voters = voters.filter((v) => v.approval_status === status);
      }
      return ok({ voters: voters.map((v) => publicVoter(v)) });
    }
    if (method === 'POST' && path === '/voters/enroll') {
      return await enrollMutex(() => enroll(body || {}));
    }
    const voterDelete = path.match(/^\/(?:admin\/)?voters\/(\d+)$/);
    if (method === 'DELETE' && voterDelete) {
      if ((await getConfig()).isBallotLocked) return fail(403, 'Electoral ballot paper is locked — unlock before deleting voters');
      const id = Number(voterDelete[1]);
      const voters = await getVoters();
      const voter = voters.find((v) => v.id === id);
      if (!voter) return fail(400, `Voter with ID #${id} not found in registry`);
      if (voter.has_voted) {
        return fail(
          400,
          `Cannot delete voter #${id} ("${voter.name}"): this voter has already voted. Deleting them would orphan their ballot and break the turnout count.`
        );
      }
      await localDelete('voters', id);
      return ok({ success: true, deletedId: id });
    }
    const approveMatch = path.match(/^\/admin\/voters\/(\d+)\/approve$/);
    if (method === 'POST' && approveMatch) {
      const status = body?.status;
      if (!['approved', 'rejected', 'pending'].includes(status)) {
        return fail(400, "status must be 'approved', 'rejected', or 'pending'");
      }
      const voters = await getVoters();
      const voter = voters.find((v) => v.id === Number(approveMatch[1]));
      if (!voter) return fail(400, 'Voter not found');
      voter.approval_status = status;
      voter.approved_at = status === 'approved' ? new Date().toISOString() : null;
      await localPut('voters', voter);
      return ok({ success: true, voter: publicVoter(voter) });
    }
    if (method === 'POST' && path === '/admin/voters/bulk-approve') {
      const voters = await getVoters();
      for (const voter of voters) {
        if (voter.approval_status === 'pending') {
          voter.approval_status = 'approved';
          voter.approved_at = new Date().toISOString();
          await localPut('voters', voter);
        }
      }
      return ok({ success: true, message: 'All pending voters have been approved' });
    }

    // ---- biometric match ----
    if (method === 'POST' && (path === '/voters/match' || path === '/match')) {
      return await match(body || {});
    }

    // Cast votes are IMMUTABLE: no edit/delete route exists, even for officer.
    if ((method === 'PUT' || method === 'PATCH' || method === 'DELETE') && /^\/(admin\/)?ballots\//.test(path)) {
      return fail(405, 'Cast votes are immutable and cannot be edited or deleted. Results are derived from hash-chained ballot records.');
    }
    if (method === 'GET' && path === '/ballots/verify') {
      const ballots = await ensureBallotChain();
      return ok({ integrity: await verifyBallotRows(ballots) });
    }

    // ---- cast ballot ----
    if (method === 'POST' && (path === '/ballots/vote' || path === '/ballots/cast')) {
      // Serialised: two concurrent casts for the same voter must not both
      // pass the has_voted check and both write a ballot.
      return await castMutex(() => cast(body || {}));
    }

    // ---- admin stats ----
    if (method === 'GET' && path === '/admin/stats') {
      return ok(await computeAdminStats());
    }

    // ---- admin reset ----
    if (method === 'POST' && path === '/admin/reset') {
      if ((await getConfig()).isBallotLocked) return fail(403, 'Electoral ballot paper is locked — unlock before resetting');
      const clearAll = body?.clearAll === true;
      // A reset invalidates every outstanding ballot token: tokens issued
      // before the reset must not be usable to vote in the fresh election.
      ballotTokens.clear();
      await localClear('ballots');
      if (clearAll) {
        await localClear('voters');
      } else {
        const voters = await getVoters();
        for (const voter of voters) {
          if (voter.has_voted) await localPut('voters', { ...voter, has_voted: false });
        }
      }
      return ok({
        success: true,
        message: clearAll
          ? 'All voter and ballot data wiped clean.'
          : 'Ballots cleared and voter statuses reset to not-voted.',
      });
    }

    // ---- data export / import (Device Mode only) ----
    if (method === 'GET' && path === '/admin/export') {
      return ok({
        success: true,
        backup: {
          exportedAt: new Date().toISOString(),
          // Voter embeddings stay in backup export (needed to restore
          // matching), but PIN material never does: the export carries
          // no adminPin / pinHash / pinSalt.
          config: publicConfig(await getConfig()),
          threshold: await getThreshold(),
          candidates: await getCandidatesSorted(),
          voters: await getVoters(),
          ballots: await localGetAll('ballots'),
        },
      });
    }
    if (method === 'POST' && path === '/admin/import') {
      const backup = body?.backup;
      let validated: ValidatedBackup;
      try {
        validated = validateBackup(backup);
      } catch (err: any) {
        // Validation failed: abort WITHOUT clearing any existing data.
        return fail(400, err?.message || 'Invalid backup file');
      }
      if ((await getConfig()).isBallotLocked) return fail(403, 'Electoral ballot paper is locked — unlock before importing a backup');
      if (validated.ballots.length > 0 && validated.ballots.some((b:any)=>!b.chain_hash || !b.prev_hash || !b.receipt_hash)) {
        return fail(400, 'Invalid backup file: cast ballots are missing integrity hashes and cannot be verified');
      }
      if (validated.ballots.length > 0) {
        const integrity = await verifyBallotRows(validated.ballots);
        if (!integrity.valid) return fail(400, `Invalid backup file: ballot integrity check failed at ballot #${integrity.brokenAtId} — ${integrity.reason}`);
      }
      // Validation passed for the WHOLE backup, so only now clear + restore.
      ballotTokens.clear();
      await localTransaction(['voters','candidates','ballots'], async (tx)=>{
        await tx.voters.clear(); await tx.candidates.clear(); await tx.ballots.clear();
        for (const c of validated.candidates) await tx.candidates.put(c);
        for (const v of validated.voters) await tx.voters.put(v);
        for (const b of validated.ballots) await tx.ballots.put(b);
      });
      // PIN material is deliberately NOT part of backup export/import:
      // no PIN (or PIN hash/salt) is ever read from a backup, and the
      // device keeps its existing PIN. An adminPin smuggled into the
      // imported config is stripped by validateBackup and never stored.
      if (Object.keys(validated.config).length > 0) {
        const current = await getConfig();
        await localMetaSet('config', { ...current, ...validated.config });
      }
      if (validated.threshold !== undefined) await localMetaSet('threshold', validated.threshold);
      return ok({ success: true, message: 'Backup restored on this device.' });
    }

    return fail(404, `No local route for ${method} ${pathname}`);
  } catch (err: any) {
    return fail(500, err?.message || 'Local device error');
  }
}

// ---------- backup validation (validate the WHOLE backup first) ----------
// Runs entirely before any clear/restore: on any error the caller aborts
// WITHOUT touching existing data. Null / non-object records are rejected
// outright, never coerced into `{id: N}` empty records.
interface ValidatedBackup {
  voters: any[];
  candidates: any[];
  ballots: any[];
  config: Record<string, any>;
  threshold?: number;
}

const DUPLICATE_FACE_THRESHOLD = 0.94;

function isRecord(value: any): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normaliseCnic(value: any): string {
  return typeof value === 'string' ? value.replace(/\D/g, '') : '';
}

function validateBackup(backup: any): ValidatedBackup {
  if (!isRecord(backup)) throw new Error('Invalid backup file: backup must be an object');
  if (!Array.isArray(backup.voters)) throw new Error('Invalid backup file: voters must be an array');
  if (!Array.isArray(backup.candidates)) throw new Error('Invalid backup file: candidates must be an array');
  if (backup.ballots !== undefined && !Array.isArray(backup.ballots)) {
    throw new Error('Invalid backup file: ballots must be an array when present');
  }
  const ballots: any[] = backup.ballots || [];

  // ---- voters: shape, duplicate ids, duplicate CNIC, duplicate face ----
  const voterIds = new Set<number>();
  const seenCnics = new Map<string, number>();
  const faceVoters: { id: number; name: string; embedding: number[] }[] = [];
  for (const v of backup.voters) {
    if (!isRecord(v)) throw new Error('Invalid backup file: every voter must be an object');
    if (typeof v.id !== 'number' || !Number.isInteger(v.id) || v.id <= 0) {
      throw new Error('Invalid backup file: every voter must have a numeric id');
    }
    if (typeof v.name !== 'string' || v.name.trim().length === 0) {
      throw new Error(`Invalid backup file: voter #${v.id} must have a name`);
    }
    if (voterIds.has(v.id)) throw new Error(`Invalid backup file: duplicate voter id ${v.id}`);
    voterIds.add(v.id);
    if (v.embedding !== undefined) {
      if (
        !Array.isArray(v.embedding) ||
        (v.embedding.length > 0 &&
          (v.embedding.length !== 128 || !v.embedding.every((n: any) => typeof n === 'number' && Number.isFinite(n))))
      ) {
        throw new Error(`Invalid backup file: voter #${v.id} has an invalid embedding`);
      }
      if (v.embedding.length === 128) faceVoters.push({ id: v.id, name: v.name, embedding: v.embedding });
    }
    const digits = normaliseCnic(v.cnic);
    if (digits.length > 0) {
      if (seenCnics.has(digits)) {
        throw new Error(
          `Invalid backup file: duplicate CNIC ${v.cnic} on voters #${seenCnics.get(digits)} and #${v.id}`
        );
      }
      seenCnics.set(digits, v.id);
    }
  }
  // Duplicate face within the backup: two voters whose embeddings are
  // >=94% similar cannot both be distinct people.
  for (let i = 0; i < faceVoters.length; i++) {
    for (let j = i + 1; j < faceVoters.length; j++) {
      if (cosineSimilarity(faceVoters[i].embedding, faceVoters[j].embedding) >= DUPLICATE_FACE_THRESHOLD) {
        throw new Error(
          `Invalid backup file: voters #${faceVoters[i].id} ("${faceVoters[i].name}") and #${faceVoters[j].id} ("${faceVoters[j].name}") have duplicate facial signatures`
        );
      }
    }
  }

  // ---- candidates: shape + duplicate ids ----
  const candidateIds = new Set<string>();
  const candidateNames = new Set<string>();
  for (const c of backup.candidates) {
    if (!isRecord(c)) throw new Error('Invalid backup file: every candidate must be an object');
    if (typeof c.id !== 'string' || c.id.length === 0) {
      throw new Error('Invalid backup file: every candidate must have a string id');
    }
    if (typeof c.name !== 'string' || c.name.trim().length === 0) {
      throw new Error(`Invalid backup file: candidate "${c.id}" must have a name`);
    }
    if (candidateIds.has(c.id)) throw new Error(`Invalid backup file: duplicate candidate id "${c.id}"`);
    candidateIds.add(c.id);
    const lname = c.name.trim().toLowerCase();
    if (candidateNames.has(lname)) throw new Error(`Invalid backup file: duplicate candidate name "${c.name}"`);
    candidateNames.add(lname);
  }

  // ---- ballots: shape, duplicate ids, choice must be a candidate ----
  // (Checked against the candidates in THIS backup, since the import
  // replaces the candidate list. A ballot for a name on no ballot paper
  // is an orphan and the import is rejected rather than restored.)
  const ballotIds = new Set<number>();
  for (const b of ballots) {
    if (!isRecord(b)) throw new Error('Invalid backup file: every ballot must be an object');
    if (typeof b.choice !== 'string' || b.choice.trim().length === 0) {
      throw new Error('Invalid backup file: every ballot must have a choice string');
    }
    if (!candidateNames.has(b.choice.trim().toLowerCase())) {
      throw new Error(`Invalid backup file: ballot choice "${b.choice}" is not a candidate in this backup`);
    }
    if (b.id !== undefined) {
      if (typeof b.id !== 'number' || !Number.isInteger(b.id)) {
        throw new Error('Invalid backup file: ballot ids must be numeric');
      }
      if (ballotIds.has(b.id)) throw new Error(`Invalid backup file: duplicate ballot id ${b.id}`);
      ballotIds.add(b.id);
    }
  }

  // ---- threshold: 0.6–0.99 only (NaN and anything outside is rejected) ----
  let threshold: number | undefined;
  if (backup.threshold !== undefined) {
    if (typeof backup.threshold !== 'number' || !Number.isFinite(backup.threshold) || backup.threshold < 0.6 || backup.threshold > 0.99) {
      throw new Error('Invalid backup file: threshold must be a number between 0.6 and 0.99');
    }
    threshold = Number(backup.threshold.toFixed(2));
  }

  // ---- config: allowlist only. adminPin and every unknown key are
  // stripped here and never reach storage, so GET /config can never
  // spread an imported adminPin publicly. ----
  const config: Record<string, any> = {};
  if (backup.config !== undefined) {
    if (!isRecord(backup.config)) throw new Error('Invalid backup file: config must be an object');
    if (typeof backup.config.title === 'string') config.title = backup.config.title;
    if (typeof backup.config.subtitle === 'string') config.subtitle = backup.config.subtitle;
    if (typeof backup.config.isBallotLocked === 'boolean') config.isBallotLocked = backup.config.isBallotLocked;
    if (typeof backup.config.autoApprove === 'boolean') config.autoApprove = backup.config.autoApprove;
  }

  // Tamper check: a backup whose ballots carry chain hashes must verify.
  // (validateBackup is sync, so full SHA verification happens in import
  // handler before clearing — see below. Here reject malformed hashes.)
  for (const b of ballots) {
    for (const k of ['receipt_hash','prev_hash','chain_hash']) {
      if (b[k] !== undefined && !/^[0-9a-f]{64}$/.test(b[k])) throw new Error(`Invalid backup file: ballot ${k} is malformed`);
    }
  }
  return { voters: backup.voters, candidates: backup.candidates, ballots, config, threshold };
}

// ---------- enrollment (mirrors server duplicate rules) ----------
async function enroll(b: any): Promise<LocalApiResult> {
  const { name, cnic, photo, embedding } = b;
  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    return fail(400, 'Voter name is required');
  }
  // A locked ballot paper takes no new enrolments (same rule as the server).
  if ((await getConfig()).isBallotLocked) {
    return fail(403, 'Electoral ballot paper is locked — voter enrolment is disabled until an officer unlocks it');
  }
  if (
    embedding !== undefined &&
    (!Array.isArray(embedding) ||
      (embedding.length > 0 &&
        (embedding.length !== 128 || !embedding.every((v: any) => typeof v === 'number' && Number.isFinite(v)))))
  ) {
    return fail(400, 'Biometric embedding must be exactly 128 finite numbers');
  }
  if (Array.isArray(embedding) && embedding.length === 128) {
    const norm = Math.sqrt(embedding.reduce((a: number, v: number) => a + v * v, 0));
    if (!(norm >= 0.5 && norm <= 2)) return fail(400, 'Biometric embedding is not a valid face signature');
  }

  if (cnic !== undefined && cnic !== null && cnic !== '' && (typeof cnic !== 'string' || !/^\d{5}-?\d{7}-?\d$/.test(cnic.trim()))) return fail(400,'CNIC must be exactly 13 digits');
  if (b.gender && !['Male','Female','Transgender'].includes(b.gender)) return fail(400,'gender must be Male, Female, or Transgender');
  if (b.dob) { const d=new Date(b.dob); if (isNaN(d.getTime())||d.getTime()>Date.now()) return fail(400,'dob must be a real past date'); const age=(Date.now()-d.getTime())/(365.25*24*3600*1000); if(age<18) return fail(400,'Voter must be at least 18 years old'); }
  for (const k of ['father_name','province','district','constituency','polling_station','electoral_block_code','family_tree_no']) if (b[k]!==undefined && typeof b[k]!=='string') return fail(400,`${k} must be a string`);
  if (photo !== undefined && typeof photo !== 'string') return fail(400,'photo must be a string');
  if (typeof photo==='string' && photo.length>3000000) return fail(400,'photo is too large');
  const voters = await getVoters();

  // CNIC is normalised to digits-only on enrolment (same as the server),
  // so "35202-0000011-1", "35202 0000011 1" and "35202000000111" are the
  // same CNIC. The duplicate check runs against the normalised value via
  // the by_cnic index (localDb), and the stored value is normalised too.
  const cnicDigits = normaliseCnic(cnic);
  if (cnicDigits.length > 0) {
    const existingByIndex = await localFindByCnic(cnicDigits);
    const existing =
      existingByIndex.find((v: any) => v && typeof v.id === 'number') ||
      voters.find((v) => normaliseCnic(v.cnic) === cnicDigits);
    if (existing) {
      return fail(
        409,
        `CNIC ${cnic} is already registered under "${existing.name}" (ID #${existing.id}). Duplicate registration blocked.`,
        {
          existingVoter: { id: existing.id, name: existing.name, photo: existing.photo },
          similarity: 1.0,
          canOverride: false,
        }
      );
    }
  }

  if (Array.isArray(embedding) && embedding.length === 128) {
    const DUPLICATE_THRESHOLD = 0.82;
    let best: any = null;
    let bestSim = -1;
    for (const voter of voters) {
      if (Array.isArray(voter.embedding) && voter.embedding.length === 128) {
        const sim = cosineSimilarity(embedding, voter.embedding);
        if (sim > bestSim) {
          bestSim = sim;
          best = voter;
        }
      }
    }
    if (best && bestSim >= DUPLICATE_THRESHOLD) {
      return fail(
        409,
        `Facial signature is ${(bestSim * 100).toFixed(1)}% similar to an already registered voter: "${best.name}" (ID #${best.id}).`,
        {
          existingVoter: { id: best.id, name: best.name, photo: best.photo },
          similarity: Number(bestSim.toFixed(4)),
          canOverride: false,
        }
      );
    }
  }

  const now = new Date().toISOString();
  const voter: any = {
    name: name.trim(),
    cnic: cnicDigits.length > 0 ? cnicDigits : undefined,
    father_name: b.father_name || undefined,
    gender: b.gender || undefined,
    dob: b.dob || undefined,
    province: b.province || undefined,
    district: b.district || undefined,
    constituency: b.constituency || undefined,
    polling_station: b.polling_station || undefined,
    electoral_block_code: b.electoral_block_code || undefined,
    family_tree_no: b.family_tree_no || undefined,
    nadra_verified: b.nadra_verified === true,
    embedding: Array.isArray(embedding) ? embedding : [],
    photo: photo || undefined,
    // Registration IS the approval: only an officer (admin PIN) can enroll,
    // so a newly registered voter is approved immediately and can vote
    // straight away — there is no separate approval step.
    approval_status: 'approved',
    has_voted: false,
    enrolled_at: now,
    approved_at: now,
  };
  const id = await localAdd('voters', voter);
  voter.id = id;
  return ok({ success: true, voter: publicVoter(voter) }, 201);
}

// ---------- biometric match (mirrors server behaviour) ----------
async function match(b: any): Promise<LocalApiResult> {
  const rawEmbedding =
    b.embedding || b.descriptor?.embedding || (Array.isArray(b.descriptor) ? b.descriptor : undefined);
  if (!Array.isArray(rawEmbedding) || rawEmbedding.length !== 128) {
    return fail(400, 'Live facial sensor feed snapshot or biometric signature is required for verification.');
  }
  const threshold = await getThreshold();
  const voters = await getVoters();

  let best: any = null;
  let bestSim = -1;
  let secondSim = -1;
  for (const voter of voters) {
    if (Array.isArray(voter.embedding) && voter.embedding.length === 128) {
      const sim = cosineSimilarity(rawEmbedding, voter.embedding);
      if (sim > bestSim) {
        secondSim = bestSim;
        bestSim = sim;
        best = voter;
      } else if (sim > secondSim) {
        secondSim = sim;
      }
    }
  }

  if (!best || bestSim < threshold) {
    return ok({
      match: false,
      reason: 'not_registered',
      similarity: Number(Math.max(0, bestSim).toFixed(4)),
      threshold,
    });
  }

  // Ambiguity guard: if a DIFFERENT enrolled voter is almost as similar to
  // this face as the best match, the identification is not trustworthy —
  // refuse rather than risk handing a ballot to the wrong person.
  if (secondSim >= threshold && bestSim - secondSim < 0.03) {
    return ok({
      match: false,
      reason: 'ambiguous_match',
      similarity: Number(bestSim.toFixed(4)),
      threshold,
    });
  }

  return ok({
    match: true,
    voter: {
      id: best.id,
      name: best.name,
      photo: best.photo,
      approval_status: best.approval_status,
      has_voted: best.has_voted,
      enrolled_at: best.enrolled_at,
      approved_at: best.approved_at,
    },
    similarity: Number(bestSim.toFixed(4)),
    threshold,
    ballotToken:
      best.approval_status === 'approved' && !best.has_voted ? issueBallotToken(best.id) : undefined,
  });
}

// ---------- cast ballot (mirrors server checks + receipt) ----------
async function cast(b: any): Promise<LocalApiResult> {
  const { voterId, choice, candidateName, ballotToken } = b;
  const finalChoice = typeof (choice || candidateName) === 'string' ? (choice || candidateName).trim() : '';
  if (!voterId) return fail(400, 'voterId is required');
  if (!finalChoice) return fail(400, 'Valid candidate or ballot choice is required');

  // Token gate first (peek, no consume): a missing/unknown/expired/
  // wrong-voter token is 401. Only then validate, so a validation
  // failure keeps its own status AND leaves a valid token usable.
  if (typeof ballotToken !== 'string' || !peekBallotToken(ballotToken, Number(voterId))) {
    return fail(401, 'A valid one-time ballot token from biometric check-in is required to cast a vote');
  }

  // A locked ballot paper takes no votes (same rule as the server).
  if ((await getConfig()).isBallotLocked) {
    return fail(403, 'Electoral ballot paper is locked — voting is disabled until an officer unlocks it');
  }

  // Validate the voter and the choice. The one-time token is consumed
  // only after all of these pass — previously it was burned before
  // validation, so a typo'd choice or an already-voted voter destroyed
  // a valid check-in token and the voter had to re-verify.
  const voters = await getVoters();
  const voter = voters.find((v) => v.id === Number(voterId));
  if (!voter) return fail(400, 'Voter not found in official registry');
  if (voter.has_voted) return fail(403, 'This voter has already voted');
  if (voter.approval_status === 'pending')
    return fail(403, 'Voter approval is pending — an officer must approve this registration before voting');
  if (voter.approval_status === 'rejected')
    return fail(403, 'Voter registration was rejected — this citizen is not eligible to vote');
  if (voter.approval_status !== 'approved') return fail(403, 'Voter is not approved to vote');

  const candidates = await getCandidatesSorted();
  const matched = candidates.find((c) => c.name.toLowerCase() === finalChoice.toLowerCase());
  if (!matched) return fail(400, 'Invalid ballot choice: not a candidate on the ballot paper');

  if (typeof ballotToken !== 'string' || !consumeBallotToken(ballotToken, Number(voterId))) {
    return fail(401, 'A valid one-time ballot token from biometric check-in is required to cast a vote');
  }

  // All async work (receipt hash) happens BEFORE the transaction opens:
  // an IndexedDB transaction auto-commits if the task yields with no
  // pending request, so no await may sit between the writes inside it.
  // The ballot id is reserved up front (max existing id + 1; casts are
  // serialised by the cast mutex, so two casts cannot reserve the same
  // id) so the receipt hash — SHA-256 of `${ballotId}:${choice}:${castAt}`
  // — can be computed before the transaction too.
  const castAt = new Date().toISOString();
  const existingBallots = await localGetAll<any>('ballots');
  const ballotId = existingBallots.reduce(
    (max, ballot) => Math.max(max, typeof ballot.id === 'number' ? ballot.id : 0),
    0
  ) + 1;
  await ensureBallotChain();
  const chained = (await localGetAll<any>('ballots')).sort((a,b)=>a.id-b.id);
  const prevHash = chained.length ? chained[chained.length-1].chain_hash : BALLOT_GENESIS_HASH;
  const receiptHash = await sha256Hex(`${ballotId}:${matched.name}:${castAt}`);
  const chainHash = await ballotChainHash(prevHash, ballotId, matched.name, castAt, receiptHash);

  // ONE transaction for all three writes: ballot insert (with its
  // receipt hash) + voter has_voted update. Either both land or neither
  // does — a crash between them can no longer leave a counted ballot
  // for a voter still marked not-voted, or vice versa.
  await localTransaction(['ballots', 'voters'], async (txStores) => {
    await txStores.ballots.put({ id: ballotId, choice: matched.name, cast_at: castAt, receipt_hash: receiptHash, prev_hash: prevHash, chain_hash: chainHash });
    await txStores.voters.put({ ...voter, has_voted: true });
  });

  return ok({
    success: true,
    message: 'Ballot recorded anonymously. The receipt hash is a SHA-256 hash of the ballot record.',
    receiptHash,
    ballot: { id: ballotId, choice: matched.name, cast_at: castAt },
  });
}

// ---------- stats + public results (mirror server formulas) ----------
async function computeAdminStats(): Promise<any> {
  const voters = await getVoters();
  const ballots = await ensureBallotChain();
  const totalEnrolled = voters.length;
  const totalPending = voters.filter((v) => v.approval_status === 'pending').length;
  const totalApproved = voters.filter((v) => v.approval_status === 'approved').length;
  const totalRejected = voters.filter((v) => v.approval_status === 'rejected').length;
  const totalVoted = voters.filter((v) => v.has_voted).length;
  const turnoutPercentage =
    totalApproved > 0 ? Number(((totalVoted / totalApproved) * 100).toFixed(1)) : 0;

  const counts = new Map<string, number>();
  for (const ballot of ballots) counts.set(ballot.choice, (counts.get(ballot.choice) || 0) + 1);
  const ballotsByChoice = Array.from(counts.entries())
    .map(([choice, count]) => ({ choice, count }))
    .sort((a, b) => b.count - a.count);

  return {
    totalEnrolled,
    totalPending,
    totalApproved,
    totalRejected,
    totalVoted,
    turnoutPercentage,
    ballotsByChoice,
    integrity: await verifyBallotRows(ballots),
    votersList: [...voters].reverse().map((v) => ({
      id: v.id,
      name: v.name,
      photo: v.photo,
      approval_status: v.approval_status || 'pending',
      has_voted: Boolean(v.has_voted),
      enrolled_at: v.enrolled_at,
      approved_at: v.approved_at || null,
    })),
    config: publicConfig(await getConfig()),
    candidates: await getCandidatesSorted(),
    threshold: await getThreshold(),
  };
}

async function computePublicResults(): Promise<any> {
  const config = await getConfig();
  const candidates = await getCandidatesSorted();
  const ballots = await ensureBallotChain();
  const voters = await getVoters();

  const counts = new Map<string, number>();
  for (const ballot of ballots) {
    const choice = String(ballot.choice || '').trim();
    counts.set(choice, (counts.get(choice) || 0) + 1);
  }

  // Every ballot counts exactly once: totalVotesCast is the total number
  // of ballots cast, not the sum of per-candidate matches. Ballots whose
  // choice matches no candidate on the current ballot paper (orphans —
  // e.g. a candidate deleted after the vote) are counted in the total
  // and reported separately as unmatchedVotes instead of silently
  // disappearing from the count.
  const totalVotesCast = ballots.length;
  const candidateNamesLower = new Set(candidates.map((c) => c.name.toLowerCase()));
  let unmatchedVotes = 0;
  for (const ballot of ballots) {
    if (!candidateNamesLower.has(String(ballot.choice || '').trim().toLowerCase())) unmatchedVotes++;
  }

  const raw = candidates.map((cand) => {
    let votes = 0;
    for (const [choice, count] of counts.entries()) {
      if (choice.toLowerCase() === cand.name.toLowerCase()) votes += count;
    }
    return { cand, votes };
  });
  const maxVotes = raw.reduce((m, r) => Math.max(m, r.votes), -1);

  return {
    title: config.title || DEFAULT_CONFIG.title,
    subtitle: config.subtitle || DEFAULT_CONFIG.subtitle,
    constituency: 'NA-127 (Lahore-XI)',
    pollingStation: 'Polling Station #42, Govt. Model High School',
    totalVotesCast,
    unmatchedVotes,
    totalRegistered: voters.length,
    turnoutPercentage:
      voters.length > 0 ? Number(((totalVotesCast / voters.length) * 100).toFixed(1)) : 0,
    candidates: raw.map(({ cand, votes }) => ({
      id: cand.id,
      name: cand.name,
      party: cand.party,
      tagline: cand.tagline,
      sign_name: cand.sign_name,
      sign_icon: cand.sign_icon,
      photo_url: cand.photo_url,
      display_order: cand.display_order,
      votes,
      percentage: totalVotesCast > 0 ? Number(((votes / totalVotesCast) * 100).toFixed(1)) : 0,
      isLeading: votes === maxVotes && votes > 0,
      education: cand.education,
      profession: cand.profession,
      age: cand.age,
      hometown: cand.hometown,
      experience: cand.experience,
    })),
    integrity: await verifyBallotRows(ballots),
    lastUpdated: new Date().toISOString(),
  };
}

// Cross-tab serialisation: in-tab mutexes cannot stop two tabs casting
// the same voter / overwriting the same ballot id. Web Locks are shared
// across tabs of the same origin; fall back to direct call where absent
// (Node tests, older browsers).
export async function handleLocalApi(pathname: string, method: string, body: any, headers: Record<string,string>, query: Record<string,string> = {}): Promise<LocalApiResult> {
  const locks: any = (globalThis as any).navigator?.locks;
  if (method !== 'GET' && locks?.request) {
    return locks.request('facevote-write', () => handleLocalApiInner(pathname, method, body, headers, query));
  }
  return handleLocalApiInner(pathname, method, body, headers, query);
}
