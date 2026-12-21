import initSqlJs, { type Database } from 'sql.js';
import fs from 'fs';
import path from 'path';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { PORTRAIT_1, PORTRAIT_2, PORTRAIT_3, PORTRAIT_4, PORTRAIT_5 } from '../src/services/candidatePhotos';

const DB_DIR = process.env.FACEVOTE_DATA_DIR ? path.resolve(process.env.FACEVOTE_DATA_DIR) : path.resolve(process.cwd(), 'data');
const DB_FILE = path.join(DB_DIR, 'facevote.sqlite');

let dbInstance: Database | null = null;
let sqlCtor: any = null;
let lastPersisted: Buffer | null = null;
let initPromise: Promise<Database> | null = null;
let corruptRefusal: string | null = null;

export interface VoterRecord {
  id: number;
  name: string;
  cnic?: string;
  father_name?: string;
  gender?: 'Male' | 'Female' | 'Transgender';
  dob?: string;
  province?: string;
  district?: string;
  constituency?: string;
  polling_station?: string;
  electoral_block_code?: string;
  family_tree_no?: string;
  nadra_verified?: boolean;
  embedding: number[];
  photo?: string;
  approval_status: 'pending' | 'approved' | 'rejected';
  has_voted: boolean;
  enrolled_at: string;
  approved_at?: string | null;
}

export interface CandidateRecord {
  id: string;
  name: string;
  party: string;
  tagline: string;
  sign_name: string;
  sign_icon: string;
  sign_image_url?: string;
  photo_url: string;
  display_order: number;
  base_votes?: number;
  // Optional candidate details (results/profile cards only, never the ballot paper)
  education?: string;
  profession?: string;
  age?: number;
  hometown?: string;
  experience?: string;
}

export interface PublicCandidateResult {
  id: string;
  name: string;
  party: string;
  tagline: string;
  sign_name: string;
  sign_icon: string;
  sign_image_url?: string;
  photo_url: string;
  display_order: number;
  votes: number;
  percentage: number;
  isLeading: boolean;
  education?: string;
  profession?: string;
  age?: number;
  hometown?: string;
  experience?: string;
}

export interface PublicElectionResults {
  title: string;
  subtitle: string;
  constituency: string;
  pollingStation: string;
  totalVotesCast: number;
  totalVotes: number;
  embargoed: boolean;
  totalRegistered: number;
  turnoutPercentage: number;
  /** Ballots whose choice matches no candidate on the ballot paper (orphans). */
  unmatchedVotes: number;
  candidates: PublicCandidateResult[];
  lastUpdated: string;
  integrity: BallotIntegrity;
}

export interface BallotIntegrity {
  valid: boolean;
  ballotsChecked: number;
  brokenAtId?: number;
  reason?: string;
}

export interface ElectionConfig {
  title: string;
  subtitle: string;
  isBallotLocked: boolean;
  autoApprove: boolean;
  adminPin: string;
  resultsEmbargo: boolean;
  stationId: string;
}

export interface AuditLogEntry {
  id: number;
  ts: string;
  action: string;
  detail: string;
}

export interface SyncVoteRecord {
  clientVoteId: string;
  stationId: string;
  cnicHash: string;
  candidateId: string;
  castAt: string;
  status: 'accepted' | 'conflict';
  reason?: string;
  ballotId?: number;
  receivedAt: string;
}

export interface BallotRecord {
  id: number;
  choice: string;
  cast_at: string;
  receipt_hash?: string;
  /** Internal receipt salt. NEVER exposed via receipt/results APIs. */
  receipt_nonce?: string;
  prev_hash?: string;
  chain_hash?: string;
}

export const BALLOT_GENESIS_HASH = '0'.repeat(64);
export function ballotChainHash(prevHash: string, ballotId: number, choice: string, castAt: string, receiptHash: string): string {
  return createHash('sha256').update(`${prevHash}:${ballotId}:${choice}:${castAt}:${receiptHash}`).digest('hex');
}
function verifyBallotRows(rows: {id:number;choice:string;cast_at:string;receipt_hash?:string|null;receipt_nonce?:string|null;prev_hash?:string|null;chain_hash?:string|null}[]): BallotIntegrity {
  let prev = BALLOT_GENESIS_HASH;
  for (const b of rows) {
    // Salted receipt for ballots cast since v1.6; ballots cast before it
    // have no nonce and keep verifying against the legacy formula.
    const receipt = b.receipt_nonce
      ? createHash('sha256').update(`${b.id}:${b.choice}:${b.cast_at}:${b.receipt_nonce}`).digest('hex')
      : createHash('sha256').update(`${b.id}:${b.choice}:${b.cast_at}`).digest('hex');
    if (!b.receipt_hash || b.receipt_hash !== receipt) return { valid:false, ballotsChecked:rows.length, brokenAtId:b.id, reason:'receipt_hash mismatch — ballot record was changed after casting' };
    if (!b.prev_hash || b.prev_hash !== prev) return { valid:false, ballotsChecked:rows.length, brokenAtId:b.id, reason:'prev_hash mismatch — a ballot was inserted, removed or reordered' };
    if (!b.chain_hash || b.chain_hash !== ballotChainHash(prev,b.id,b.choice,b.cast_at,receipt)) return { valid:false, ballotsChecked:rows.length, brokenAtId:b.id, reason:'chain_hash mismatch — ballot record was changed after casting' };
    prev = b.chain_hash;
  }
  return { valid:true, ballotsChecked:rows.length };
}

const DEFAULT_CANDIDATES: CandidateRecord[] = [
  {
    id: 'cand-1',
    name: 'Barrister Muhammad Ali Khan',
    party: 'Pakistan Tehreek-e-Insaf (PTI)',
    tagline: 'Empowering youth, judicial transparency, anti-corruption reforms, and citizen digital governance.',
    sign_name: 'Cricket Bat (بلہ)',
    sign_icon: 'bat',
    photo_url: PORTRAIT_1,
    display_order: 1,
    base_votes: 0,
    education: 'LLB (Hons), University of the Punjab',
    profession: 'Advocate — Barrister-at-Law',
    age: 47,
    hometown: 'Lahore, Punjab',
    experience: 'Former MNA (2018–2023); chaired the Standing Committee on Law & Justice',
  },
  {
    id: 'cand-2',
    name: 'Mian Tariq Mehmood Sharif',
    party: 'Pakistan Muslim League - Nawaz (PML-N)',
    tagline: 'Economic growth corridors, national motorways, power infrastructure, and industrial revitalization.',
    sign_name: 'Tiger (شیر)',
    sign_icon: 'tiger',
    photo_url: PORTRAIT_2,
    display_order: 2,
    base_votes: 0,
    education: 'MBA, Lahore University of Management Sciences',
    profession: 'Industrialist / Businessman',
    age: 55,
    hometown: 'Lahore, Punjab',
    experience: 'Two-time MPA; former Provincial Minister for Industries & Trade',
  },
  {
    id: 'cand-3',
    name: 'Syeda Fatima Zahra Gilani',
    party: 'Pakistan Peoples Party Parliamentarians (PPPP)',
    tagline: 'Social security nets, Benazir Income Support, healthcare access for rural communities, and labor rights.',
    sign_name: 'Arrow (تیر)',
    sign_icon: 'arrow',
    photo_url: PORTRAIT_3,
    display_order: 3,
    base_votes: 0,
    education: 'MBBS, King Edward Medical University',
    profession: 'Medical Doctor & Social Worker',
    age: 44,
    hometown: 'Multan, Punjab',
    experience: 'Director, Fatima Zahra Welfare Hospital; former Senator',
  },
  {
    id: 'cand-4',
    name: 'Hafiz Asad Qureshi',
    party: 'Jamaat-e-Islami (JI)',
    tagline: 'Honest municipal leadership, clean drinking water filtration, and youth IT training programs.',
    sign_name: 'Scale of Justice (ترازو)',
    sign_icon: 'scale',
    photo_url: PORTRAIT_4,
    display_order: 4,
    base_votes: 0,
    education: 'MA Islamic Studies, University of Karachi',
    profession: 'Religious Scholar & Educationist',
    age: 52,
    hometown: 'Lahore, Punjab',
    experience: 'Runs a network of schools and free IT training centres',
  },
  {
    id: 'cand-5',
    name: 'Mr. Awais Ali',
    party: 'Independent Candidate (آزاد امیدوار)',
    tagline: 'Grassroots constituency representation, IT innovation hubs, and community welfare in NA-127.',
    sign_name: 'Eagle of Iqbal (شاہین)',
    sign_icon: 'eagle',
    photo_url: PORTRAIT_5,
    display_order: 5,
    base_votes: 0,
    education: 'BS Computer Science, GCMS Shabqadar',
    profession: 'Student & Software Developer',
    hometown: 'Shabqadar, Khyber Pakhtunkhwa',
    experience: 'Built the FuelRun expo demo and the WAIS Player app',
  },
];

export async function getDb(): Promise<Database> {
  // Once a corrupt DB is preserved, refuse for the life of the process:
  // the corrupt file has been renamed away, so a retry would otherwise
  // silently start a fresh election with the default PIN.
  if (corruptRefusal) throw new Error(corruptRefusal);
  if (dbInstance) return dbInstance;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const SQL = await initSqlJs(); sqlCtor = SQL;

    if (!fs.existsSync(DB_DIR)) {
      fs.mkdirSync(DB_DIR, { recursive: true });
    }

    if (fs.existsSync(DB_FILE)) {
      try {
        const fileBuffer = fs.readFileSync(DB_FILE);
        // Probe into a LOCAL handle first: assigning dbInstance before the
        // probe meant a corrupt DB was served from the next request on.
        const probe = new SQL.Database(fileBuffer);
        probe.exec(`SELECT name FROM sqlite_master LIMIT 1`);
        const ic=probe.exec(`PRAGMA integrity_check`); const icv=ic[0]?.values[0]?.[0]; if (icv && icv!=='ok') throw new Error(`SQLite integrity_check failed: ${icv}`);
        dbInstance = probe;
        lastPersisted = fileBuffer;
      } catch (err) {
        // Never silently wipe a corrupt database: preserve it for forensic
        // recovery and only then start fresh.
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const corruptPath = `${DB_FILE}.corrupt-${stamp}`;
        try {
          fs.renameSync(DB_FILE, corruptPath);
          console.error(
            `Failed to load existing SQLite database file; preserved corrupt file at ${corruptPath} and starting fresh:`,
            err
          );
        } catch (renameErr) {
          console.error(
            'Failed to load existing SQLite database file and could not preserve it; starting fresh (data may be lost):',
            err,
            renameErr
          );
        }
        corruptRefusal = `FaceVote database is corrupt and was preserved at ${corruptPath}. Restore a backup before starting — refusing to start a fresh election with the default PIN.`;
        throw new Error(corruptRefusal);
      }
    } else {
      dbInstance = new SQL.Database();
    }

    // Initialize core schema
    dbInstance.run(`
      CREATE TABLE IF NOT EXISTS voters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        embedding TEXT NOT NULL,
        photo TEXT,
        approval_status TEXT DEFAULT 'pending',
        has_voted INTEGER DEFAULT 0,
        enrolled_at TEXT NOT NULL,
        approved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS ballots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        choice TEXT NOT NULL,
        cast_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS candidates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        party TEXT NOT NULL,
        tagline TEXT NOT NULL,
        sign_name TEXT NOT NULL,
        sign_icon TEXT NOT NULL,
        photo_url TEXT,
        display_order INTEGER DEFAULT 0,
        base_votes INTEGER DEFAULT 0,
        education TEXT,
        profession TEXT,
        age INTEGER,
        hometown TEXT,
        experience TEXT
      );

      CREATE TABLE IF NOT EXISTS election_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // Safely apply schema upgrades if columns missing from earlier schema
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN photo TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN approval_status TEXT DEFAULT 'pending';`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN approved_at TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN cnic TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN father_name TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN gender TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN dob TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN province TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN district TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN constituency TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN polling_station TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN electoral_block_code TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN family_tree_no TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE voters ADD COLUMN nadra_verified INTEGER DEFAULT 0;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE candidates ADD COLUMN base_votes INTEGER DEFAULT 0;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE candidates ADD COLUMN education TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE candidates ADD COLUMN profession TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE candidates ADD COLUMN age INTEGER;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE candidates ADD COLUMN hometown TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE candidates ADD COLUMN experience TEXT;`);
    } catch {}
    try {
      dbInstance.run(`ALTER TABLE ballots ADD COLUMN receipt_hash TEXT;`);
    } catch {}
    try { dbInstance.run(`ALTER TABLE ballots ADD COLUMN prev_hash TEXT;`); } catch {}
    try { dbInstance.run(`ALTER TABLE ballots ADD COLUMN chain_hash TEXT;`); } catch {}
    try { dbInstance.run(`ALTER TABLE ballots ADD COLUMN receipt_nonce TEXT;`); } catch {}
    // Officer audit log (persisted, capped at 500) + central-sync ledger.
    dbInstance.run(`CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT ''
    );`);
    dbInstance.run(`CREATE TABLE IF NOT EXISTS sync_votes (
      client_vote_id TEXT PRIMARY KEY,
      station_id TEXT NOT NULL,
      cnic_hash TEXT NOT NULL,
      candidate_id TEXT NOT NULL,
      cast_at TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      ballot_id INTEGER,
      received_at TEXT NOT NULL
    );`);
    // Backfill hash chain for ballots cast before immutability existed,
    // in cast (id) order. Only rows missing chain data are filled; a row
    // that already has hashes is never rewritten here.
    try {
      // One-time backfill only (local-backend parity): re-hashing on every
      // boot would legitimise a tampered ballot whose hashes were stripped.
      dbInstance.run(`CREATE TABLE IF NOT EXISTS election_config (key TEXT PRIMARY KEY, value TEXT)`);
      const marker = dbInstance.exec(`SELECT value FROM election_config WHERE key='chainBackfilledV1'`);
      const alreadyBackfilled = !!(marker.length && marker[0].values.length);
      const rowsRes = alreadyBackfilled ? [] : dbInstance.exec(`SELECT id, choice, cast_at, receipt_hash, prev_hash, chain_hash FROM ballots ORDER BY id ASC`);
      const rows = rowsRes.length && rowsRes[0].values ? rowsRes[0].values : [];
      let prev = BALLOT_GENESIS_HASH;
      for (const r of rows) {
        const id = r[0] as number, choice = r[1] as string, castAt = r[2] as string;
        let receipt = r[3] as string | null;
        if (!receipt) { receipt = createHash('sha256').update(`${id}:${choice}:${castAt}`).digest('hex'); dbInstance.run(`UPDATE ballots SET receipt_hash=? WHERE id=?`,[receipt,id]); }
        if (!r[4] || !r[5]) {
          const chain = ballotChainHash(prev,id,choice,castAt,receipt);
          dbInstance.run(`UPDATE ballots SET prev_hash=?, chain_hash=? WHERE id=?`,[prev,chain,id]);
          prev = chain;
        } else { prev = r[5] as string; }
      }
      dbInstance.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('chainBackfilledV1','1')`);
    } catch (e) { console.error('Ballot chain backfill failed:', e); }
    try {
      dbInstance.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_voters_cnic_unique ON voters(cnic) WHERE cnic IS NOT NULL;`);
    } catch {}

    // NOTE: pending voters stay pending until an officer approves them.
    // (Removed: a startup UPDATE that silently approved every pending voter on every boot.)

    // Ensure candidates have their authentic baseline vote counts and real electoral symbols
    try {
      dbInstance.run(`ALTER TABLE candidates ADD COLUMN sign_image_url TEXT;`);
    } catch {}
    try {
                                  } catch {}

    // Update config to Pakistani General Election if old default
    try {
      dbInstance.run(
        `UPDATE election_config SET value = 'ELECTION COMMISSION OF PAKISTAN // GENERAL ELECTION 2026' WHERE key = 'title' AND value LIKE '%TECH EXPO%';`
      );
      dbInstance.run(
        `UPDATE election_config SET value = 'Constituency NA-127 (Lahore-XI) // Biometric Polling Station #42' WHERE key = 'subtitle' AND (value LIKE '%TECH EXPO%' OR value LIKE '%Official Biometric%');`
      );
    } catch {}

    // Seed or update Pakistani candidates
    const candCountRes = dbInstance.exec(`SELECT COUNT(*) FROM candidates`);
    const candCount = (candCountRes[0]?.values[0]?.[0] as number) || 0;
    const shouldReplaceCandidates = candCount === 0; // seed only on fresh install; never delete officer candidates on boot

    if (shouldReplaceCandidates) {
      dbInstance.run(`DELETE FROM candidates;`);
      for (const cand of DEFAULT_CANDIDATES) {
        dbInstance.run(
          `INSERT INTO candidates (id, name, party, tagline, sign_name, sign_icon, photo_url, display_order, base_votes, education, profession, age, hometown, experience)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            cand.id,
            cand.name,
            cand.party,
            cand.tagline,
            cand.sign_name,
            cand.sign_icon,
            cand.photo_url,
            cand.display_order,
            cand.base_votes || 0,
            cand.education || null,
            cand.profession || null,
            cand.age || null,
            cand.hometown || null,
            cand.experience || null,
          ]
        );
      }
    }

    // Seed default election configs ONLY if missing. INSERT OR IGNORE: officer
    // changes (title, ballot lock, PIN) must survive a restart — the previous
    // INSERT OR REPLACE silently reset the admin PIN to 2026 on every boot.
    // autoApprove defaults ON and enrollment always approves immediately:
    // registration by the officer IS the approval (there is no separate
    // approval step). The default PIN must be changed by the officer.
    const configKeys = [
      ['title', 'ELECTION COMMISSION OF PAKISTAN // GENERAL ELECTION 2026'],
      ['subtitle', 'Constituency NA-127 (Lahore-XI) // Biometric Polling Station #42'],
      ['isBallotLocked', '0'],
      ['autoApprove', '1'],
      ['resultsEmbargo', '0'],
      // Generated once; INSERT OR IGNORE keeps the first value forever.
      ['stationId', generateStationId()],
    ];
    for (const [key, val] of configKeys) {
      dbInstance.run(`INSERT OR IGNORE INTO election_config (key, value) VALUES (?, ?)`, [key, val]);
    }

    // PIN storage: the officer PIN is NEVER stored in plaintext. It lives as
    // a salted SHA-256 hash (adminPinHash + adminPinSalt). A legacy database
    // that still has a plaintext 'adminPin' key is migrated here: the
    // existing value — whether the default 2026 or an officer-changed PIN —
    // is hashed with a fresh random salt and the plaintext key is deleted,
    // so an officer-changed PIN survives the migration unchanged.
    // A fresh install with no PIN at all seeds the default PIN 2026 as a hash.
    const legacyPinRes = dbInstance.exec(`SELECT value FROM election_config WHERE key = 'adminPin'`);
    const hashRes = dbInstance.exec(`SELECT value FROM election_config WHERE key = 'adminPinHash'`);
    const hasHash = hashRes.length > 0 && hashRes[0].values.length > 0;
    if (legacyPinRes.length > 0 && legacyPinRes[0].values.length > 0) {
      const legacyPin = legacyPinRes[0].values[0][0] as string;
      const salt = randomBytes(16).toString('hex');
      dbInstance.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('adminPinHash', ?)`, [
        hashAdminPin(legacyPin, salt),
      ]);
      dbInstance.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('adminPinSalt', ?)`, [salt]);
      dbInstance.run(`DELETE FROM election_config WHERE key = 'adminPin'`);
    } else if (!hasHash) {
      const salt = randomBytes(16).toString('hex');
      dbInstance.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('adminPinHash', ?)`, [
        hashAdminPin('2026', salt),
      ]);
      dbInstance.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('adminPinSalt', ?)`, [salt]);
    }

    // One-time migration: the approval step was removed, so approve every
    // voter an older build left stuck in 'pending' (they were enrolled by
    // an officer; the app never had an approve button to free them).
    const migRes = dbInstance.exec(
      `SELECT value FROM election_config WHERE key = 'pendingAutoApprovedV1'`
    );
    const migrated = migRes.length > 0 && migRes[0].values.length > 0;
    if (!migrated) {
      dbInstance.run(
        `UPDATE voters SET approval_status = 'approved', approved_at = COALESCE(approved_at, enrolled_at) WHERE approval_status = 'pending'`
      );
      dbInstance.run(
        `INSERT OR REPLACE INTO election_config (key, value) VALUES ('pendingAutoApprovedV1', '1')`
      );
      dbInstance.run(
        `INSERT OR REPLACE INTO election_config (key, value) VALUES ('autoApprove', '1')`
      );
    }

    // No sample voters are seeded. The electoral roll must contain only
    // citizens enrolled by an officer — a fresh install starts empty.

    persistDb();
    return dbInstance;
  })();

  // A failed init must not poison later calls: clear the rejected promise
  // so the next request retries (and re-refuses a corrupt DB) honestly.
  initPromise.catch(() => { initPromise = null; dbInstance = null; });
  return initPromise;
}

export function persistDb(): void {
  if (!dbInstance) return;
  // Atomic persist: write to a temp file then rename, so a crash mid-write
  // can never leave a half-written database in place of the good one.
  const tmpFile = `${DB_FILE}.tmp-${process.pid}`;
  try {
    const data = dbInstance.export();
    const buffer = Buffer.from(data);
    const fd=fs.openSync(tmpFile,'w'); try{fs.writeFileSync(fd,buffer); fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    fs.renameSync(tmpFile, DB_FILE);
    lastPersisted = buffer;
    try{const dfd=fs.openSync(DB_DIR,'r'); try{fs.fsyncSync(dfd);}finally{fs.closeSync(dfd);}}catch{}
  } catch (err) {
    try { fs.unlinkSync(tmpFile); } catch {}
    // Roll memory back to the last state that reached disk, so a failed
    // persist does not leave a counted-but-unsaved vote/enrolment behind.
    if (lastPersisted && sqlCtor) { try { dbInstance = new sqlCtor.Database(lastPersisted); } catch {} }
    throw err; // never report success for data that did not reach disk
  }
}

// Salted SHA-256 hash of the officer PIN. The salt is stored alongside the
// hash in election_config (adminPinSalt); the plaintext PIN is never stored.
export function hashAdminPin(pin: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${pin}`).digest('hex');
}

/**
 * Verify an officer PIN against the stored salted hash, using a
 * timing-safe comparison. If the database still holds a legacy plaintext
 * PIN (an install that predates hashing and was never booted through the
 * startup migration), a successful verify migrates it to a salted hash
 * on the spot and deletes the plaintext.
 */
export async function verifyAdminPin(pin: string): Promise<boolean> {
  if (!pin) return false;
  const db = await getDb();
  const hash = await getConfigValue('adminPinHash');
  const salt = await getConfigValue('adminPinSalt');
  if (hash && salt) {
    const given = Buffer.from(hashAdminPin(pin, salt));
    const expected = Buffer.from(hash);
    if (expected.length !== given.length) return false;
    return timingSafeEqual(given, expected);
  }
  // Legacy plaintext fallback (startup migration normally handles this).
  const legacy = await getConfigValue('adminPin');
  if (!legacy) return false;
  const given = Buffer.from(pin);
  const expected = Buffer.from(legacy);
  if (expected.length !== given.length) return false;
  const ok = timingSafeEqual(given, expected);
  if (ok) {
    const newSalt = randomBytes(16).toString('hex');
    db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('adminPinHash', ?)`, [
      hashAdminPin(pin, newSalt),
    ]);
    db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('adminPinSalt', ?)`, [newSalt]);
    db.run(`DELETE FROM election_config WHERE key = 'adminPin'`);
    persistDb();
  }
  return ok;
}


// Persisted station identity: FV-XXXXXX, generated once at first boot.
export function generateStationId(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(6);
  let suffix = '';
  for (const b of bytes) suffix += alphabet[b % alphabet.length];
  return `FV-${suffix}`;
}

// ============================================================
// OFFICER AUDIT LOG — persisted, newest first, capped at 500.
// Actions: enroll, voter_suspend, voter_approve, voter_delete,
// candidate_save, candidate_delete, candidate_reorder,
// threshold_change, reset, backup_import, backup_export,
// pin_change, ballot_lock, embargo_toggle, sync_accepted,
// sync_conflict.
// ============================================================
export const AUDIT_LOG_CAP = 500;

export async function addAuditLog(action: string, detail = ''): Promise<void> {
  // Best-effort: an audit write must never fail the officer action itself
  // (enroll/reset/export keep working for the demo even if logging fails).
  try {
  const db = await getDb();
  db.run(`INSERT INTO audit_log (ts, action, detail) VALUES (?, ?, ?)`, [
    new Date().toISOString(),
    action,
    String(detail || '').slice(0, 500),
  ]);
  db.run(
    `DELETE FROM audit_log WHERE id NOT IN (SELECT id FROM audit_log ORDER BY id DESC LIMIT ?)`,
    [AUDIT_LOG_CAP]
  );
  persistDb();
  } catch (err) {
    console.error('Audit log write failed (action itself unaffected):', err);
  }
}

export async function getAuditLog(): Promise<AuditLogEntry[]> {
  const db = await getDb();
  const res = db.exec(`SELECT id, ts, action, detail FROM audit_log ORDER BY id DESC LIMIT ?`, [AUDIT_LOG_CAP]);
  if (!res.length || !res[0].values) return [];
  return res[0].values.map((r: any[]) => ({
    id: r[0] as number,
    ts: r[1] as string,
    action: r[2] as string,
    detail: (r[3] as string) || '',
  }));
}

/**
 * Change the officer PIN. Verifies the current PIN, requires the new PIN
 * to be 4-8 digits, stores only a fresh salted SHA-256 hash (the old PIN
 * stops working immediately) and audit-logs the change.
 */
export async function changeAdminPin(currentPin: string, newPin: string): Promise<void> {
  if (!(await verifyAdminPin(currentPin))) {
    const err: any = new Error('Current officer PIN is incorrect');
    err.status = 401;
    throw err;
  }
  if (!/^\d{4,8}$/.test(newPin)) {
    const err: any = new Error('New PIN must be 4 to 8 digits');
    err.status = 400;
    throw err;
  }
  const db = await getDb();
  const salt = randomBytes(16).toString('hex');
  db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('adminPinHash', ?)`, [
    hashAdminPin(newPin, salt),
  ]);
  db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('adminPinSalt', ?)`, [salt]);
  db.run(`DELETE FROM election_config WHERE key = 'adminPin'`);
  persistDb();
  await addAuditLog('pin_change', 'Officer PIN changed');
}

export async function getSecurityStatus(): Promise<{
  defaultPinInUse: boolean;
  resultsEmbargo: boolean;
  stationId: string;
}> {
  const config = await getElectionConfig();
  return {
    defaultPinInUse: await verifyAdminPin('2026'),
    resultsEmbargo: config.resultsEmbargo,
    stationId: config.stationId,
  };
}

export async function setResultsEmbargo(embargo: boolean): Promise<void> {
  const db = await getDb();
  db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('resultsEmbargo', ?)`, [
    embargo ? '1' : '0',
  ]);
  persistDb();
  await addAuditLog('embargo_toggle', embargo ? 'Public results embargoed' : 'Public results embargo lifted');
}

// Cosine similarity between two float vectors
export function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (!vecA || !vecB || vecA.length !== vecB.length || vecA.length === 0) {
    return 0;
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < vecA.length; i++) {
    const a = vecA[i];
    const b = vecB[i];
    dotProduct += a * b;
    normA += a * a;
    normB += b * b;
  }

  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

// Euclidean distance between two float vectors (standard metric used in face-api.js)
export function euclideanDistance(vecA: number[], vecB: number[]): number {
  if (!vecA || !vecB || vecA.length !== vecB.length || vecA.length === 0) {
    return 999;
  }
  let sum = 0;
  for (let i = 0; i < vecA.length; i++) {
    const diff = vecA[i] - vecB[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

// ==========================================
// ELECTION CONFIG OPERATIONS
// ==========================================
export async function getElectionConfig(): Promise<ElectionConfig> {
  const db = await getDb();
  const res = db.exec(`SELECT key, value FROM election_config`);
  const configMap: Record<string, string> = {};
  if (res.length && res[0].values) {
    for (const row of res[0].values) {
      configMap[row[0] as string] = row[1] as string;
    }
  }

  // The PIN is never returned — not the plaintext (legacy key, if one
  // somehow still exists) and not the hash/salt either. Callers that need
  // to check a PIN use verifyAdminPin(). The field stays in the type as
  // an empty string so legacy callers that destructure it keep working.
  // stationId is generated once and persisted; a database that predates
  // it gets one here on first read and keeps it from then on.
  let stationId = configMap['stationId'];
  if (!stationId) {
    stationId = generateStationId();
    db.run(`INSERT OR IGNORE INTO election_config (key, value) VALUES ('stationId', ?)`, [stationId]);
    const stored = db.exec(`SELECT value FROM election_config WHERE key = 'stationId'`);
    if (stored.length && stored[0].values.length) stationId = stored[0].values[0][0] as string;
    persistDb();
  }
  return {
    title: configMap['title'] || 'TECH EXPO 2026 GENERAL ELECTION',
    subtitle: configMap['subtitle'] || 'Official Biometric Polling Station #01',
    isBallotLocked: configMap['isBallotLocked'] === '1',
    autoApprove: configMap['autoApprove'] === '1',
    adminPin: '',
    resultsEmbargo: configMap['resultsEmbargo'] === '1',
    stationId,
  };
}

/** Generic single-value access to the election_config table (e.g. the
 *  face-match threshold, which must survive server restarts). */
export async function getConfigValue(key: string): Promise<string | null> {
  const db = await getDb();
  const res = db.exec(`SELECT value FROM election_config WHERE key = ?`, [key]);
  if (res.length && res[0].values.length) return res[0].values[0][0] as string;
  return null;
}

export async function setConfigValue(key: string, value: string): Promise<void> {
  const db = await getDb();
  db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES (?, ?)`, [key, value]);
  persistDb();
}

export async function updateElectionConfig(updates: Partial<ElectionConfig>): Promise<ElectionConfig> {
  const db = await getDb();
  if (updates.title !== undefined) {
    db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('title', ?)`, [updates.title.trim()]);
  }
  if (updates.subtitle !== undefined) {
    db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('subtitle', ?)`, [updates.subtitle.trim()]);
  }
  if (updates.isBallotLocked !== undefined) {
    db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('isBallotLocked', ?)`, [updates.isBallotLocked ? '1' : '0']);
  }
  if (updates.autoApprove !== undefined) {
    db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('autoApprove', ?)`, [updates.autoApprove ? '1' : '0']);
  }
  if (updates.resultsEmbargo !== undefined) {
    db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('resultsEmbargo', ?)`, [updates.resultsEmbargo ? '1' : '0']);
  }
  if (updates.adminPin !== undefined) {
    // Never store the PIN in plaintext: salted SHA-256 hash only, and drop
    // any legacy plaintext key so it cannot linger beside the hash.
    const salt = randomBytes(16).toString('hex');
    db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('adminPinHash', ?)`, [
      hashAdminPin(updates.adminPin.trim(), salt),
    ]);
    db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('adminPinSalt', ?)`, [salt]);
    db.run(`DELETE FROM election_config WHERE key = 'adminPin'`);
  }

  persistDb();
  return getElectionConfig();
}

// ==========================================
// VOTER DB OPERATIONS
// ==========================================
// In-memory cache for ultra-fast sub-millisecond vector comparisons
let cachedVoters: VoterRecord[] | null = null;

export function invalidateVotersCache(): void {
  cachedVoters = null;
}

export async function enrollVoter(
  name: string,
  embedding: number[],
  photo?: string,
  cnic?: string,
  options?: {
    father_name?: string;
    gender?: 'Male' | 'Female' | 'Transgender';
    dob?: string;
    province?: string;
    district?: string;
    constituency?: string;
    polling_station?: string;
    electoral_block_code?: string;
    family_tree_no?: string;
    nadra_verified?: boolean;
  }
): Promise<VoterRecord> {
  const db = await getDb();

  // A locked ballot paper takes no new enrolments.
  const lockConfig = await getElectionConfig();
  if (lockConfig.isBallotLocked) {
    const lockErr: any = new Error('Electoral ballot paper is locked — voter enrolment is disabled until an officer unlocks it');
    lockErr.status = 403;
    throw lockErr;
  }

  const enrolledAt = new Date().toISOString();
  const embeddingJson = JSON.stringify(embedding);
  // CNIC is stored digits-only: the unique index is then effective on the
  // normalised value, so '35202-1234567-1' and '3520212345671' cannot both
  // be registered as different voters.
  const normalisedCnic = cnic ? cnic.replace(/\D/g, '') : null;

  // Registration IS the approval: enrollment requires the officer's admin
  // PIN, so a newly registered voter is approved immediately and can vote
  // straight away — there is no separate approval step.
  const initialStatus: 'approved' = 'approved';
  const approvedAt = enrolledAt;

  try {
    db.run(
      `INSERT INTO voters (
      name, cnic, father_name, gender, dob, province, district,
      constituency, polling_station, electoral_block_code, family_tree_no,
      nadra_verified, embedding, photo, approval_status, has_voted, enrolled_at, approved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [
        name.trim(),
        normalisedCnic,
        options?.father_name || null,
        options?.gender || null,
        options?.dob || null,
        options?.province || null,
        options?.district || null,
        options?.constituency || null,
        options?.polling_station || null,
        options?.electoral_block_code || null,
        options?.family_tree_no || null,
        options?.nadra_verified !== undefined ? (options.nadra_verified ? 1 : 0) : 0,
        embeddingJson,
        photo || null,
        initialStatus,
        enrolledAt,
        approvedAt,
      ]
    );
  } catch (err: any) {
    // A concurrent enrolment can pass the API-level duplicate check and
    // still hit the unique index — that is a conflict (409), not a 500.
    if (typeof err?.message === 'string' && err.message.includes('UNIQUE constraint failed')) {
      const dupErr: any = new Error(
        `CNIC ${normalisedCnic || cnic} is already registered. Duplicate registration blocked.`
      );
      dupErr.status = 409;
      throw dupErr;
    }
    throw err;
  }

  const res = db.exec(`SELECT last_insert_rowid() as id`);
  const id = res[0].values[0][0] as number;

  persistDb();
  invalidateVotersCache();
  await addAuditLog('enroll', `Voter #${id} enrolled: ${name.trim()}`);

  return {
    id,
    name: name.trim(),
    cnic: normalisedCnic || undefined,
    father_name: options?.father_name,
    gender: options?.gender,
    dob: options?.dob,
    province: options?.province,
    district: options?.district,
    constituency: options?.constituency,
    polling_station: options?.polling_station,
    electoral_block_code: options?.electoral_block_code,
    family_tree_no: options?.family_tree_no,
    nadra_verified: options?.nadra_verified ?? false,
    embedding,
    photo,
    approval_status: initialStatus,
    has_voted: false,
    enrolled_at: enrolledAt,
    approved_at: approvedAt,
  };
}

export async function approveVoter(
  id: number,
  status: 'approved' | 'rejected' | 'pending'
): Promise<VoterRecord> {
  const db = await getDb();
  const approvedAt = status === 'approved' ? new Date().toISOString() : null;

  db.run(`UPDATE voters SET approval_status = ?, approved_at = ? WHERE id = ?`, [status, approvedAt, id]);
  persistDb();
  invalidateVotersCache();

  const voterRes = db.exec(
    `SELECT id, name, cnic, embedding, photo, approval_status, has_voted, enrolled_at, approved_at FROM voters WHERE id = ?`,
    [id]
  );
  if (!voterRes.length || !voterRes[0].values.length) {
    throw new Error(`Voter #${id} not found`);
  }

  const row = voterRes[0].values[0];
  await addAuditLog(
    status === 'approved' ? 'voter_approve' : 'voter_suspend',
    `Voter #${id} (${row[1] as string}) set to ${status}`
  );

  return {
    id: row[0] as number,
    name: row[1] as string,
    cnic: (row[2] as string) || undefined,
    embedding: [], // never leak biometric embedding in approve response
    photo: (row[4] as string) || undefined,
    approval_status: (row[5] as any) || 'pending',
    has_voted: Boolean(row[6]),
    enrolled_at: row[7] as string,
    approved_at: (row[8] as string) || null,
  };
}

export async function bulkApprovePending(): Promise<{ approvedCount: number }> {
  const db = await getDb();
  const now = new Date().toISOString();
  const countRes = db.exec(`SELECT COUNT(*) FROM voters WHERE approval_status = 'pending'`);
  const pendingCount = (countRes[0]?.values[0]?.[0] as number) || 0;
  db.run(`UPDATE voters SET approval_status = 'approved', approved_at = ? WHERE approval_status = 'pending'`, [now]);
  persistDb();
  invalidateVotersCache();
  if (pendingCount > 0) await addAuditLog('voter_approve', `Bulk-approved ${pendingCount} pending voter(s)`);
  return { approvedCount: pendingCount };
}

export async function deleteVoter(id: number): Promise<void> {
  const db = await getDb();
  const cfg = await getElectionConfig();
  if (cfg.isBallotLocked) throw new Error('Electoral ballot paper is locked — unlock before deleting voters');
  const exists = db.exec(`SELECT id, has_voted, name FROM voters WHERE id = ?`, [id]);
  if (!exists.length || !exists[0].values || !exists[0].values.length) {
    throw new Error(`Voter with ID #${id} not found in database`);
  }
  // Ballots are anonymous, so a voted voter's ballot cannot be removed with
  // them — deleting the voter would leave their ballot counted with no
  // voter behind it. Block the delete instead.
  if (Boolean(exists[0].values[0][1])) {
    throw new Error(
      `Voter #${id} has already voted and cannot be deleted — their anonymous ballot stays counted in the results`
    );
  }
  const deletedName = (exists[0].values[0][2] as string) || '';
  db.run(`DELETE FROM voters WHERE id = ?`, [id]);
  persistDb();
  invalidateVotersCache();
  await addAuditLog('voter_delete', `Voter #${id} deleted: ${deletedName}`);
}

export async function getAllVoters(statusFilter?: string): Promise<VoterRecord[]> {
  if (statusFilter && !['all','approved','pending','rejected'].includes(statusFilter)) throw new Error('Invalid status filter');
  if (!statusFilter && cachedVoters) return cachedVoters.map(v=>({...v,embedding:[...(v.embedding||[])]}));

  const db = await getDb();
  let query = `SELECT id, name, cnic, father_name, gender, dob, province, district, constituency, polling_station, electoral_block_code, family_tree_no, nadra_verified, embedding, photo, approval_status, has_voted, enrolled_at, approved_at FROM voters`;
  const params: any[] = [];

  if (statusFilter && statusFilter !== 'all') {
    query += ` WHERE approval_status = ?`;
    params.push(statusFilter);
  }
  query += ` ORDER BY id DESC`;

  const res = db.exec(query, params);
  if (!res.length || !res[0].values) {
    if (!statusFilter) cachedVoters = [];
    return [];
  }

  const result = res[0].values.map((row) => {
    let emb: number[] = [];
    try {
      emb = JSON.parse(row[13] as string);
    } catch {
      emb = [];
    }
    return {
      id: row[0] as number,
      name: row[1] as string,
      cnic: (row[2] as string) || undefined,
      father_name: (row[3] as string) || undefined,
      gender: (row[4] as any) || undefined,
      dob: (row[5] as string) || undefined,
      province: (row[6] as string) || undefined,
      district: (row[7] as string) || undefined,
      constituency: (row[8] as string) || undefined,
      polling_station: (row[9] as string) || undefined,
      electoral_block_code: (row[10] as string) || undefined,
      family_tree_no: (row[11] as string) || undefined,
      nadra_verified: Boolean(row[12]),
      embedding: emb,
      photo: (row[14] as string) || undefined,
      approval_status: (row[15] as any) || 'pending',
      has_voted: Boolean(row[16]),
      enrolled_at: row[17] as string,
      approved_at: (row[18] as string) || null,
    };
  });

  if (!statusFilter) {
    cachedVoters = result;
  }

  return result;
}

export async function findClosestVoter(
  probeEmbedding: number[],
  threshold = 0.82
): Promise<{ voter: VoterRecord | null; similarity: number; secondSimilarity: number; distance: number; match: boolean }> {
  const voters = await getAllVoters();

  if (voters.length === 0) {
    return { voter: null, similarity: 0, secondSimilarity: 0, distance: 999, match: false };
  }

  let bestVoter: VoterRecord | null = null;
  let maxSimilarity = -1;
  let secondSimilarity = -1;
  let minDistance = 999;

  for (let i = 0; i < voters.length; i++) {
    const voter = voters[i];
    if (!voter.embedding || !Array.isArray(voter.embedding) || voter.embedding.length !== 128) {
      continue;
    }
    const sim = cosineSimilarity(probeEmbedding, voter.embedding);
    if (sim > maxSimilarity) {
      secondSimilarity = maxSimilarity;
      maxSimilarity = sim;
      minDistance = euclideanDistance(probeEmbedding, voter.embedding);
      bestVoter = voter;
    } else if (sim > secondSimilarity) {
      secondSimilarity = sim;
    }
  }

  if (bestVoter && maxSimilarity >= threshold) {
    return {
      voter: bestVoter,
      similarity: maxSimilarity,
      secondSimilarity: Math.max(0, secondSimilarity),
      distance: minDistance,
      match: true,
    };
  }

  return {
    voter: null,
    similarity: Math.max(0, maxSimilarity),
    secondSimilarity: Math.max(0, secondSimilarity),
    distance: minDistance,
    match: false,
  };
}

/**
 * Biometric matcher: Matches 128-D neural face embedding or exact photo against enrolled gallery.
 * Returns match: false when no registered biometric signature meets the threshold.
 */
export async function matchVoterByImageOrEmbedding(
  _image?: string,
  embedding?: number[],
  threshold = 0.82
): Promise<{ voter: VoterRecord | null; similarity: number; distance: number; match: boolean; ambiguous?: boolean }> {
  const voters = await getAllVoters();

  if (voters.length === 0) {
    return { voter: null, similarity: 0, distance: 999, match: false, ambiguous: false };
  }

  // 1. If valid 128-D vector is provided, check vector similarity
  if (Array.isArray(embedding) && embedding.length === 128) {
    const result = await findClosestVoter(embedding, threshold);
    // Ambiguity guard: a DIFFERENT enrolled voter almost as similar as the
    // best match means the identification cannot be trusted — refuse rather
    // than risk issuing a ballot for the wrong person.
    if (
      result.match &&
      result.secondSimilarity >= threshold &&
      result.similarity - result.secondSimilarity < 0.03
    ) {
      return { voter: null, similarity: result.similarity, distance: result.distance, match: false, ambiguous: true };
    }
    return { ...result, ambiguous: false };
  }

  // REMOVED: photo-string matching. Comparing the submitted image string with
  // a stored photo granted a 0.99 "match" to anyone who knew the photo URL —
  // and voter photo URLs were publicly listed. Matching is embedding-only.

  return { voter: null, similarity: 0, distance: 999, match: false, ambiguous: false };
}

// ==========================================
// CANDIDATE OPERATIONS
// ==========================================
export async function getCandidates(): Promise<CandidateRecord[]> {
  const db = await getDb();
  const res = db.exec(
    `SELECT id, name, party, tagline, sign_name, sign_icon, photo_url, display_order, base_votes, education, profession, age, hometown, experience FROM candidates ORDER BY display_order ASC`
  );
  if (!res.length || !res[0].values) return [];

  return res[0].values.map((row) => ({
    id: row[0] as string,
    name: row[1] as string,
    party: row[2] as string,
    tagline: row[3] as string,
    sign_name: row[4] as string,
    sign_icon: row[5] as string,
    photo_url: (row[6] as string) || '',
    display_order: Number(row[7] || 0),
    base_votes: Number(row[8] || 0),
    education: (row[9] as string) || undefined,
    profession: (row[10] as string) || undefined,
    age: row[11] != null ? Number(row[11]) : undefined,
    hometown: (row[12] as string) || undefined,
    experience: (row[13] as string) || undefined,
  }));
}

export async function saveCandidate(candidate: CandidateRecord): Promise<CandidateRecord> {
  const db = await getDb();
  const config = await getElectionConfig();

  if (config.isBallotLocked) {
    throw new Error('Electoral ballot paper is locked for election security. Unlock in Admin Dashboard to modify candidates.');
  }

  const name = candidate.name.trim();
  // A caller-supplied id must not silently overwrite a DIFFERENT candidate,
  // and a name must not be duplicated under a second id. Same id + same
  // name is a legitimate edit of that candidate.
  const byId = db.exec(`SELECT name FROM candidates WHERE id = ?`, [candidate.id]);
  if (byId.length && byId[0].values.length) {
    const existingName = (byId[0].values[0][0] as string).trim();
    if (existingName.toLowerCase() !== name.toLowerCase()) {
      const err: any = new Error(
        `Candidate id "${candidate.id}" already belongs to "${existingName}" — refusing to overwrite a different candidate`
      );
      err.status = 409;
      throw err;
    }
  }
  const byName = db.exec(`SELECT id FROM candidates WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))`, [name]);
  if (byName.length && byName[0].values.length) {
    const otherId = byName[0].values[0][0] as string;
    if (otherId !== candidate.id) {
      const err: any = new Error(`A candidate named "${name}" already exists (id "${otherId}")`);
      err.status = 409;
      throw err;
    }
  }

  // INSERT … ON CONFLICT UPDATE: base_votes is never supplied by the
  // caller, so it is always preserved on update (the old INSERT OR REPLACE
  // silently reset it — and sign_image_url — to the supplied/default value
  // on every edit). sign_image_url is preserved when not supplied.
  db.run(
    `INSERT INTO candidates (id, name, party, tagline, sign_name, sign_icon, sign_image_url, photo_url, display_order, base_votes, education, profession, age, hometown, experience)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       party = excluded.party,
       tagline = excluded.tagline,
       sign_name = excluded.sign_name,
       sign_icon = excluded.sign_icon,
       sign_image_url = COALESCE(excluded.sign_image_url, candidates.sign_image_url),
       photo_url = excluded.photo_url,
       display_order = excluded.display_order,
       base_votes = candidates.base_votes,
       education = excluded.education,
       profession = excluded.profession,
       age = excluded.age,
       hometown = excluded.hometown,
       experience = excluded.experience`,
    [
      candidate.id,
      name,
      candidate.party.trim(),
      candidate.tagline.trim(),
      candidate.sign_name.trim(),
      candidate.sign_icon.trim(),
      candidate.sign_image_url || null,
      candidate.photo_url || '',
      candidate.display_order || 0,
      candidate.base_votes || 0,
      candidate.education?.trim() || null,
      candidate.profession?.trim() || null,
      candidate.age || null,
      candidate.hometown?.trim() || null,
      candidate.experience?.trim() || null,
    ]
  );

  persistDb();
  await addAuditLog('candidate_save', `Candidate saved: ${name} (${candidate.id})`);
  return candidate;
}

export async function deleteCandidate(id: string): Promise<void> {
  const db = await getDb();
  const config = await getElectionConfig();

  if (config.isBallotLocked) {
    throw new Error('Electoral ballot paper is locked. Unlock to modify candidates.');
  }

  const exists = db.exec(`SELECT id, name FROM candidates WHERE id = ?`, [id]);
  if (!exists.length || !exists[0].values || !exists[0].values.length) {
    const err: any = new Error(`Candidate with id "${id}" not found`);
    err.status = 404;
    throw err;
  }

  const deletedCandName = (exists[0].values[0][1] as string) || id;
  db.run(`DELETE FROM candidates WHERE id = ?`, [id]);
  persistDb();
  await addAuditLog('candidate_delete', `Candidate deleted: ${deletedCandName} (${id})`);
}

export async function reorderCandidates(candidateIds: string[]): Promise<void> {
  const db = await getDb();
  const config = await getElectionConfig();

  if (config.isBallotLocked) {
    throw new Error('Ballot paper is locked against alterations.');
  }

  // Validate the whole list before touching any row: no duplicates, and
  // every id must exist — otherwise a typo silently leaves a candidate
  // un-ordered (or a stale id silently does nothing).
  if (new Set(candidateIds).size !== candidateIds.length) {
    throw new Error('candidateIds contains duplicate ids');
  }
  const existingRes = db.exec(`SELECT id FROM candidates`);
  const existingIds = new Set<string>(
    existingRes.length && existingRes[0].values ? existingRes[0].values.map((r) => r[0] as string) : []
  );
  const unknown = candidateIds.filter((id) => !existingIds.has(id));
  if (unknown.length > 0) {
    throw new Error(`Unknown candidate id(s): ${unknown.join(', ')}`);
  }

  // Reassign every order in one transaction so a failure cannot leave
  // the ballot paper half-reordered.
  db.run(`BEGIN TRANSACTION;`);
  try {
    candidateIds.forEach((id, index) => {
      db.run(`UPDATE candidates SET display_order = ? WHERE id = ?`, [index + 1, id]);
    });
    db.run(`COMMIT;`);
  } catch (txErr) {
    try {
      db.run(`ROLLBACK;`);
    } catch {}
    throw txErr;
  }

  persistDb();
  await addAuditLog('candidate_reorder', `Ballot paper reordered: ${candidateIds.join(', ')}`);
}

// ==========================================
// BALLOT & VOTING OPERATIONS
// ==========================================
/**
 * Read-only ballot validation shared by the vote handler and castBallot:
 * ballot unlocked, voter exists / approved / has not voted, and the choice
 * is exactly one candidate on the ballot paper. Returns the matched
 * candidate name. Throws on any failure. Runs no writes, so the vote
 * handler can call it BEFORE consuming the single-use ballot token — a
 * validation failure must not burn the token (the voter can fix the
 * problem and retry with the same token).
 */
export async function prevalidateBallot(voterId: number, choice: string): Promise<string> {
  const db = await getDb();

  const config = await getElectionConfig();
  if (config.isBallotLocked) {
    throw new Error('Electoral ballot paper is locked — voting is disabled until an officer unlocks it');
  }

  // Verify voter exists, is approved, and hasn't voted
  const voterRes = db.exec(`SELECT id, has_voted, approval_status, name FROM voters WHERE id = ?`, [voterId]);
  if (!voterRes.length || !voterRes[0].values.length) {
    throw new Error('Voter not found in official registry');
  }

  const hasVoted = Boolean(voterRes[0].values[0][1]);
  const approvalStatus = (voterRes[0].values[0][2] as string) || 'pending';
  if (hasVoted) {
    throw new Error('This voter has already voted');
  }
  if (approvalStatus === 'pending') {
    throw new Error('Voter approval is pending — an officer must approve this registration before voting');
  }
  if (approvalStatus === 'rejected') {
    throw new Error('Voter registration was rejected — this citizen is not eligible to vote');
  }
  if (approvalStatus !== 'approved') {
    throw new Error('Voter is not approved to vote');
  }

  // The choice must be exactly one of the candidates on the ballot paper
  const trimmedChoice = choice.trim();
  const candRes = db.exec(`SELECT name FROM candidates`);
  const candidateNames =
    candRes.length && candRes[0].values ? candRes[0].values.map((r) => r[0] as string) : [];
  const matchedCandidate = candidateNames.find(
    (n) => n.toLowerCase() === trimmedChoice.toLowerCase()
  );
  if (!matchedCandidate) {
    throw new Error('Invalid ballot choice: not a candidate on the ballot paper');
  }
  return matchedCandidate;
}

let castQueue: Promise<unknown> = Promise.resolve();
export function castBallot(voterId: number, choice: string): Promise<BallotRecord> {
  const run = castQueue.then(()=>castBallotInner(voterId,choice));
  castQueue = run.catch(()=>{});
  return run;
}
async function castBallotInner(voterId: number, choice: string): Promise<BallotRecord> {
  const db = await getDb();

  // Re-validate inside the writer: a pre-check in the handler is not
  // enough, because the voter could have voted between the check and the
  // write. prevalidateBallot is read-only, so calling it again is safe.
  const matchedCandidate = await prevalidateBallot(voterId, choice);

  const castAt = new Date().toISOString();
  let ballotId = 0;
  let receiptHash = '';
  let receiptNonce = '';
  let prevHash = BALLOT_GENESIS_HASH;
  let chainHash = '';

  // Insert ballot + mark voted inside one transaction, so a failure between
  // the two writes cannot desync the ballot box from the participation ledger.
  db.run(`BEGIN TRANSACTION;`);
  try {
    // 1. Insert anonymous ballot (NEVER contains voterId or name)
    db.run(`INSERT INTO ballots (choice, cast_at) VALUES (?, ?)`, [matchedCandidate, castAt]);
    const ballotIdRes = db.exec(`SELECT last_insert_rowid() as id`);
    ballotId = ballotIdRes[0].values[0][0] as number;

    // 2. Receipt = SHA-256 of ballotId:choice:castAt:randomNonce. The
    // nonce salts the receipt so it cannot be brute-forced back to the
    // candidate from the small choice set; it is stored internally and
    // never exposed via any receipt/results API. A failure here must
    // fail the whole transaction — a ballot with no receipt is not a
    // validly recorded vote.
    receiptNonce = randomBytes(16).toString('hex');
    receiptHash = createHash('sha256')
      .update(`${ballotId}:${matchedCandidate}:${castAt}:${receiptNonce}`)
      .digest('hex');
    // 2b. Hash-chain this ballot to every ballot cast before it. Changing,
    // deleting, inserting or reordering any cast ballot breaks the chain
    // and verifyBallotChain() reports it. Ballot stays anonymous.
    const prevRes = db.exec(`SELECT chain_hash FROM ballots WHERE id < ? ORDER BY id DESC LIMIT 1`, [ballotId]);
    prevHash = (prevRes.length && prevRes[0].values.length && prevRes[0].values[0][0]) ? prevRes[0].values[0][0] as string : BALLOT_GENESIS_HASH;
    chainHash = ballotChainHash(prevHash, ballotId, matchedCandidate, castAt, receiptHash);
    db.run(`UPDATE ballots SET receipt_hash = ?, receipt_nonce = ?, prev_hash = ?, chain_hash = ? WHERE id = ?`, [receiptHash, receiptNonce, prevHash, chainHash, ballotId]);

    // 3. Mark voter as voted in the participation ledger
    db.run(`UPDATE voters SET has_voted = 1 WHERE id = ? AND has_voted = 0`, [voterId]);
    const ch=db.exec(`SELECT changes() as c`); if (!ch[0]?.values[0]?.[0]) throw new Error('This voter has already voted');
    db.run(`COMMIT;`);
  } catch (txErr) {
    try {
      db.run(`ROLLBACK;`);
    } catch {}
    throw txErr;
  }

  persistDb();
  invalidateVotersCache();

  return {
    id: ballotId,
    choice: matchedCandidate,
    cast_at: castAt,
    receipt_hash: receiptHash,
    receipt_nonce: receiptNonce,
    prev_hash: prevHash,
    chain_hash: chainHash,
  };
}

export async function verifyBallotChain(): Promise<BallotIntegrity> {
  const db = await getDb();
  const res = db.exec(`SELECT id, choice, cast_at, receipt_hash, receipt_nonce, prev_hash, chain_hash FROM ballots ORDER BY id ASC`);
  const rows = res.length && res[0].values ? res[0].values.map((r:any[])=>({id:r[0],choice:r[1],cast_at:r[2],receipt_hash:r[3],receipt_nonce:r[4],prev_hash:r[5],chain_hash:r[6]})) : [];
  return verifyBallotRows(rows as any);
}

export async function getAdminStats(): Promise<{
  totalEnrolled: number;
  totalPending: number;
  totalApproved: number;
  totalRejected: number;
  totalVoted: number;
  turnoutPercentage: number;
  ballotsByChoice: { choice: string; count: number }[];
  integrity: BallotIntegrity;
  votersList: {
    id: number;
    name: string;
    photo?: string;
    approval_status: 'pending' | 'approved' | 'rejected';
    has_voted: boolean;
    enrolled_at: string;
    approved_at?: string | null;
  }[];
  config: ElectionConfig;
  candidates: CandidateRecord[];
}> {
  const db = await getDb();
  const config = await getElectionConfig();
  const candidates = await getCandidates();

  const totalEnrolledRes = db.exec(`SELECT COUNT(*) FROM voters`);
  const totalEnrolled = (totalEnrolledRes[0]?.values[0]?.[0] as number) || 0;

  const totalPendingRes = db.exec(`SELECT COUNT(*) FROM voters WHERE approval_status = 'pending'`);
  const totalPending = (totalPendingRes[0]?.values[0]?.[0] as number) || 0;

  const totalApprovedRes = db.exec(`SELECT COUNT(*) FROM voters WHERE approval_status = 'approved'`);
  const totalApproved = (totalApprovedRes[0]?.values[0]?.[0] as number) || 0;

  const totalRejectedRes = db.exec(`SELECT COUNT(*) FROM voters WHERE approval_status = 'rejected'`);
  const totalRejected = (totalRejectedRes[0]?.values[0]?.[0] as number) || 0;

  const totalVotedRes = db.exec(`SELECT COUNT(*) FROM voters WHERE has_voted = 1`);
  const totalVoted = (totalVotedRes[0]?.values[0]?.[0] as number) || 0;

  // Turnout denominator (admin stats): totalVoted / totalApproved — voters
  // marked as voted over APPROVED voters only. The public results use a
  // different denominator (ballots cast / all registered voters); both are
  // deliberate, see getPublicResults.
  const turnoutPercentage = totalApproved > 0 ? Number(((totalVoted / totalApproved) * 100).toFixed(1)) : 0;

  const ballotsRes = db.exec(`SELECT choice, COUNT(*) as count FROM ballots GROUP BY choice ORDER BY count DESC`);
  const ballotsByChoice: { choice: string; count: number }[] = [];
  if (ballotsRes.length && ballotsRes[0].values) {
    for (const row of ballotsRes[0].values) {
      ballotsByChoice.push({
        choice: row[0] as string,
        count: row[1] as number,
      });
    }
  }

  // Complete voter roll with approval statuses & photos for Election Officer review
  const votersRes = db.exec(
    `SELECT id, name, photo, approval_status, has_voted, enrolled_at, approved_at FROM voters ORDER BY id DESC`
  );
  const votersList: any[] = [];
  if (votersRes.length && votersRes[0].values) {
    for (const row of votersRes[0].values) {
      votersList.push({
        id: row[0] as number,
        name: row[1] as string,
        photo: (row[2] as string) || undefined,
        approval_status: (row[3] as any) || 'pending',
        has_voted: Boolean(row[4]),
        enrolled_at: row[5] as string,
        approved_at: (row[6] as string) || null,
      });
    }
  }

  return {
    totalEnrolled,
    totalPending,
    totalApproved,
    totalRejected,
    totalVoted,
    turnoutPercentage,
    ballotsByChoice,
    integrity: await verifyBallotChain(),
    votersList,
    config,
    candidates,
  };
}

export async function resetDemo(clearAll = false): Promise<void> {
  const db = await getDb();
  db.run(`BEGIN TRANSACTION;`);
  try {
    db.run(`DELETE FROM ballots;`);
    db.run(`DELETE FROM sync_votes;`);
    if (clearAll) db.run(`DELETE FROM voters;`);
    else db.run(`UPDATE voters SET has_voted = 0;`);
    db.run(`COMMIT;`);
  } catch(e){ try{db.run(`ROLLBACK;`);}catch{} throw e; }
  invalidateVotersCache();
  persistDb();
  await addAuditLog('reset', clearAll ? 'Full reset: all voter and ballot data wiped' : 'Reset: ballots cleared, voters reset to not-voted');
}

/**
 * Generates official public election results for the Pakistani Ballot Paper public screen.
 * Consolidates baseline votes with dynamic casted votes for each candidate in real-time.
 */
export async function getPublicResults(): Promise<PublicElectionResults> {
  const db = await getDb();
  const config = await getElectionConfig();
  const candidates = await getCandidates();

  // Get dynamic casted ballots grouped by choice
  const ballotsRes = db.exec(`SELECT choice, COUNT(*) as count FROM ballots GROUP BY choice`);
  const votesMap: Record<string, number> = {};
  if (ballotsRes.length && ballotsRes[0].values) {
    for (const row of ballotsRes[0].values) {
      const choice = (row[0] as string).trim();
      const count = row[1] as number;
      votesMap[choice] = count;
    }
  }

  // Count EVERY ballot exactly once: totalVotesCast is the row count of the
  // ballots table, not the sum over candidates. The old code summed
  // per-candidate matches, so a ballot whose choice matched no candidate
  // (an orphan — e.g. a candidate deleted after voting) vanished from the
  // total. Orphan ballots are now counted in unmatchedVotes.
  const totalBallotsRes = db.exec(`SELECT COUNT(*) FROM ballots`);
  const totalVotesCast = (totalBallotsRes[0]?.values[0]?.[0] as number) || 0;

  // Calculate votes for each candidate
  let matchedVotes = 0;
  const rawResults = candidates.map((cand) => {
    // Check if ballot choice matches candidate name or sign
    let dynamicVotes = 0;
    for (const [choice, count] of Object.entries(votesMap)) {
      if (choice.toLowerCase() === cand.name.toLowerCase()) {
        dynamicVotes += count;
      }
    }

    const totalVotesForCand = dynamicVotes;
    matchedVotes += totalVotesForCand;

    return {
      cand,
      votes: totalVotesForCand,
    };
  });

  // Ballots matching no candidate on the current ballot paper.
  const unmatchedVotes = totalVotesCast - matchedVotes;

  // Results embargo: while the officer has embargoed results, the public
  // screen keeps the candidate list + integrity but every count is 0.
  // Admin stats are unaffected and keep showing the real numbers.
  const embargoed = config.resultsEmbargo;

  // Calculate percentages and leading candidate
  let maxVotes = -1;
  rawResults.forEach((r) => {
    if (r.votes > maxVotes) maxVotes = r.votes;
  });

  const formattedCandidates: PublicCandidateResult[] = rawResults.map(({ cand, votes }) => {
    const percentage = totalVotesCast > 0 ? Number(((votes / totalVotesCast) * 100).toFixed(1)) : 0;
    return {
      id: cand.id,
      name: cand.name,
      party: cand.party,
      tagline: cand.tagline,
      sign_name: cand.sign_name,
      sign_icon: cand.sign_icon,
      photo_url: cand.photo_url,
      display_order: cand.display_order,
      votes: embargoed ? 0 : votes,
      percentage: embargoed ? 0 : percentage,
      isLeading: !embargoed && votes === maxVotes && votes > 0,
      education: cand.education,
      profession: cand.profession,
      age: cand.age,
      hometown: cand.hometown,
      experience: cand.experience,
    };
  });

  // Total registered voters in polling precinct
  const totalEnrolledRes = db.exec(`SELECT COUNT(*) FROM voters`);
  const totalRegistered = (totalEnrolledRes[0]?.values[0]?.[0] as number) || 0;

  // Turnout denominator (public results): totalVotesCast / totalRegistered
  // — every ballot cast (including unmatched ones) over EVERY registered
  // voter, not just approved ones. The admin stats use a different
  // denominator (voters voted / approved voters); both are deliberate.
  const turnoutPercentage = totalRegistered > 0 ? Number(((totalVotesCast / totalRegistered) * 100).toFixed(1)) : 0;

  return {
    title: config.title || 'ELECTION COMMISSION OF PAKISTAN // GENERAL ELECTION 2026',
    subtitle: config.subtitle || 'Constituency NA-127 (Lahore-XI) // Biometric Polling Station #42',
    constituency: 'NA-127 (Lahore-XI)',
    pollingStation: 'Polling Station #42, Govt. Model High School',
    totalVotesCast: embargoed ? 0 : totalVotesCast,
    totalVotes: embargoed ? 0 : totalVotesCast,
    embargoed,
    totalRegistered,
    turnoutPercentage: embargoed ? 0 : turnoutPercentage,
    unmatchedVotes: embargoed ? 0 : unmatchedVotes,
    candidates: formattedCandidates,
    integrity: await verifyBallotChain(),
    lastUpdated: new Date().toISOString(),
  };
}

// ============================================================
// CENTRAL SYNC — stations push votes cast offline; the centre
// accepts each CNIC once. A vote whose cnicHash (SHA-256 of the
// CNIC digits only) matches a voter who already voted locally,
// or a previously accepted synced vote, is recorded as a
// conflict and NOT counted. Idempotent by clientVoteId: a
// replayed vote returns its original outcome, never a second
// ballot. Accepted votes become normal hash-chained ballots
// with salted receipts, and a matching local voter is marked
// has_voted.
// ============================================================
export interface SyncVoteInput {
  clientVoteId: string;
  cnicHash: string;
  candidateId: string;
  castAt: string;
}

function syncRowToRecord(r: any[]): SyncVoteRecord {
  return {
    clientVoteId: r[0] as string,
    stationId: r[1] as string,
    cnicHash: r[2] as string,
    candidateId: r[3] as string,
    castAt: r[4] as string,
    status: r[5] as 'accepted' | 'conflict',
    reason: (r[6] as string) || undefined,
    ballotId: r[7] != null ? (r[7] as number) : undefined,
    receivedAt: r[8] as string,
  };
}

export async function getSyncRecords(): Promise<{ conflicts: SyncVoteRecord[]; accepted: SyncVoteRecord[] }> {
  const db = await getDb();
  const res = db.exec(
    `SELECT client_vote_id, station_id, cnic_hash, candidate_id, cast_at, status, reason, ballot_id, received_at FROM sync_votes ORDER BY rowid ASC`
  );
  const rows = res.length && res[0].values ? res[0].values.map(syncRowToRecord) : [];
  return {
    conflicts: rows.filter((r) => r.status === 'conflict'),
    accepted: rows.filter((r) => r.status === 'accepted'),
  };
}

export function syncVotes(
  stationId: string,
  votes: SyncVoteInput[]
): Promise<{ accepted: any[]; conflicts: any[]; results: any[] }> {
  // Serialised with local casting so chain prev_hash can never race.
  const run = castQueue.then(() => syncVotesInner(stationId, votes));
  castQueue = run.catch(() => {});
  return run;
}

async function syncVotesInner(
  stationId: string,
  votes: SyncVoteInput[]
): Promise<{ accepted: any[]; conflicts: any[]; results: any[] }> {
  const db = await getDb();
  const candidates = await getCandidates();
  const receivedAt = new Date().toISOString();
  const accepted: any[] = [];
  const conflicts: any[] = [];
  const results: any[] = [];
  const auditEvents: { action: string; detail: string }[] = [];

  // Voters by CNIC hash (SHA-256 of digits only — same formula stations use).
  const voterRes = db.exec(`SELECT id, cnic, has_voted FROM voters`);
  const voterByCnicHash = new Map<string, { id: number; hasVoted: boolean }>();
  if (voterRes.length && voterRes[0].values) {
    for (const r of voterRes[0].values) {
      const digits = String(r[1] || '').replace(/\D/g, '');
      if (!digits) continue;
      const hash = createHash('sha256').update(digits).digest('hex');
      voterByCnicHash.set(hash, { id: r[0] as number, hasVoted: Boolean(r[2]) });
    }
  }
  const existingRes = db.exec(
    `SELECT client_vote_id, station_id, cnic_hash, candidate_id, cast_at, status, reason, ballot_id, received_at FROM sync_votes`
  );
  const existingByClientId = new Map<string, SyncVoteRecord>();
  const acceptedCnicHashes = new Set<string>();
  if (existingRes.length && existingRes[0].values) {
    for (const r of existingRes[0].values) {
      const rec = syncRowToRecord(r);
      existingByClientId.set(rec.clientVoteId, rec);
      if (rec.status === 'accepted') acceptedCnicHashes.add(rec.cnicHash.toLowerCase());
    }
  }

  db.run(`BEGIN TRANSACTION;`);
  try {
    for (const vote of votes) {
      const clientVoteId = String(vote.clientVoteId);
      const cnicHash = String(vote.cnicHash || '').toLowerCase();
      const candidateId = String(vote.candidateId || '');
      const castAtDate = new Date(vote.castAt);
      const castAt = Number.isNaN(castAtDate.getTime()) ? receivedAt : castAtDate.toISOString();

      const prior = existingByClientId.get(clientVoteId);
      if (prior) {
        const entry = { ...prior, duplicate: true };
        results.push(entry);
        (prior.status === 'accepted' ? accepted : conflicts).push(entry);
        continue;
      }

      const candidate =
        candidates.find((c) => c.id === candidateId) ||
        candidates.find((c) => c.name.toLowerCase() === candidateId.trim().toLowerCase());
      const matchedVoter = voterByCnicHash.get(cnicHash);

      let status: 'accepted' | 'conflict' = 'accepted';
      let reason: string | undefined;
      if (!candidate) {
        status = 'conflict';
        reason = 'unknown_candidate';
      } else if ((matchedVoter && matchedVoter.hasVoted) || acceptedCnicHashes.has(cnicHash)) {
        status = 'conflict';
        reason = 'already_voted';
      }

      let ballotId: number | undefined;
      if (status === 'accepted' && candidate) {
        db.run(`INSERT INTO ballots (choice, cast_at) VALUES (?, ?)`, [candidate.name, castAt]);
        const idRes = db.exec(`SELECT last_insert_rowid() as id`);
        ballotId = idRes[0].values[0][0] as number;
        const nonce = randomBytes(16).toString('hex');
        const receiptHash = createHash('sha256')
          .update(`${ballotId}:${candidate.name}:${castAt}:${nonce}`)
          .digest('hex');
        const prevRes = db.exec(
          `SELECT chain_hash FROM ballots WHERE id < ? ORDER BY id DESC LIMIT 1`,
          [ballotId]
        );
        const prevHash =
          prevRes.length && prevRes[0].values.length && prevRes[0].values[0][0]
            ? (prevRes[0].values[0][0] as string)
            : BALLOT_GENESIS_HASH;
        const chainHash = ballotChainHash(prevHash, ballotId, candidate.name, castAt, receiptHash);
        db.run(
          `UPDATE ballots SET receipt_hash = ?, receipt_nonce = ?, prev_hash = ?, chain_hash = ? WHERE id = ?`,
          [receiptHash, nonce, prevHash, chainHash, ballotId]
        );
        if (matchedVoter) {
          db.run(`UPDATE voters SET has_voted = 1 WHERE id = ?`, [matchedVoter.id]);
          matchedVoter.hasVoted = true;
        }
        acceptedCnicHashes.add(cnicHash);
      }

      db.run(
        `INSERT INTO sync_votes (client_vote_id, station_id, cnic_hash, candidate_id, cast_at, status, reason, ballot_id, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [clientVoteId, stationId, cnicHash, candidateId, castAt, status, reason || null, ballotId ?? null, receivedAt]
      );
      const record: SyncVoteRecord = {
        clientVoteId,
        stationId,
        cnicHash,
        candidateId,
        castAt,
        status,
        reason,
        ballotId,
        receivedAt,
      };
      existingByClientId.set(clientVoteId, record);
      results.push(record);
      (status === 'accepted' ? accepted : conflicts).push(record);
      auditEvents.push({
        action: status === 'accepted' ? 'sync_accepted' : 'sync_conflict',
        detail:
          status === 'accepted'
            ? `Sync vote ${clientVoteId} from ${stationId} accepted as ballot #${ballotId}`
            : `Sync vote ${clientVoteId} from ${stationId} conflict: ${reason}`,
      });
    }
    db.run(`COMMIT;`);
  } catch (txErr) {
    try {
      db.run(`ROLLBACK;`);
    } catch {}
    throw txErr;
  }

  persistDb();
  invalidateVotersCache();
  for (const event of auditEvents) await addAuditLog(event.action, event.detail);
  return { accepted, conflicts, results };
}

// ============================================================
// BACKUP EXPORT / IMPORT (server parity with Device Mode).
// Export carries voters (with embeddings), candidates, ballots
// (with internal receipt nonces — required to verify salted
// receipts after a restore; this is an officer-only backup
// file, never a public API), config, threshold, auditLog and
// the sync ledger. PIN material is never exported or imported.
// ============================================================
export function clampThreshold(value: number): number {
  return Number(Math.min(0.92, Math.max(0.7, value)).toFixed(2));
}

export async function exportBackup(): Promise<any> {
  await addAuditLog('backup_export', 'Backup exported by officer');
  const db = await getDb();
  const config = await getElectionConfig();
  const thresholdRaw = await getConfigValue('matchThreshold');
  const thresholdParsed = thresholdRaw ? Number(thresholdRaw) : NaN;
  const ballotRes = db.exec(
    `SELECT id, choice, cast_at, receipt_hash, receipt_nonce, prev_hash, chain_hash FROM ballots ORDER BY id ASC`
  );
  const ballots =
    ballotRes.length && ballotRes[0].values
      ? ballotRes[0].values.map((r: any[]) => ({
          id: r[0],
          choice: r[1],
          cast_at: r[2],
          receipt_hash: r[3] || undefined,
          receipt_nonce: r[4] || undefined,
          prev_hash: r[5] || undefined,
          chain_hash: r[6] || undefined,
        }))
      : [];
  const sync = await getSyncRecords();
  return {
    exportedAt: new Date().toISOString(),
    config: {
      title: config.title,
      subtitle: config.subtitle,
      isBallotLocked: config.isBallotLocked,
      autoApprove: config.autoApprove,
      resultsEmbargo: config.resultsEmbargo,
      stationId: config.stationId,
    },
    threshold: Number.isFinite(thresholdParsed) ? clampThreshold(thresholdParsed) : 0.82,
    candidates: await getCandidates(),
    voters: await getAllVoters(),
    ballots,
    auditLog: await getAuditLog(),
    syncVotes: [...sync.accepted, ...sync.conflicts],
  };
}

export async function importBackup(backup: any): Promise<void> {
  const bad = (msg: string) => {
    const err: any = new Error(`Invalid backup file: ${msg}`);
    err.status = 400;
    return err;
  };
  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) throw bad('backup must be an object');
  if (!Array.isArray(backup.voters)) throw bad('voters must be an array');
  if (!Array.isArray(backup.candidates)) throw bad('candidates must be an array');
  const ballots: any[] = backup.ballots === undefined ? [] : backup.ballots;
  if (!Array.isArray(ballots)) throw bad('ballots must be an array when present');
  const auditLog: any[] = backup.auditLog === undefined ? [] : backup.auditLog;
  if (!Array.isArray(auditLog)) throw bad('auditLog must be an array when present');

  const voterIds = new Set<number>();
  const seenCnics = new Set<string>();
  for (const v of backup.voters) {
    if (!v || typeof v !== 'object') throw bad('every voter must be an object');
    if (typeof v.id !== 'number' || !Number.isInteger(v.id) || v.id <= 0) throw bad('every voter must have a numeric id');
    if (typeof v.name !== 'string' || !v.name.trim()) throw bad(`voter #${v.id} must have a name`);
    if (voterIds.has(v.id)) throw bad(`duplicate voter id ${v.id}`);
    voterIds.add(v.id);
    if (
      v.embedding !== undefined &&
      (!Array.isArray(v.embedding) ||
        (v.embedding.length > 0 &&
          (v.embedding.length !== 128 || !v.embedding.every((n: any) => typeof n === 'number' && Number.isFinite(n)))))
    ) {
      throw bad(`voter #${v.id} has an invalid embedding`);
    }
    const digits = typeof v.cnic === 'string' ? v.cnic.replace(/\D/g, '') : '';
    if (digits) {
      if (seenCnics.has(digits)) throw bad(`duplicate CNIC on voter #${v.id}`);
      seenCnics.add(digits);
    }
  }
  const candidateIds = new Set<string>();
  const candidateNames = new Set<string>();
  for (const c of backup.candidates) {
    if (!c || typeof c !== 'object') throw bad('every candidate must be an object');
    if (typeof c.id !== 'string' || !c.id) throw bad('every candidate must have a string id');
    if (typeof c.name !== 'string' || !c.name.trim()) throw bad(`candidate "${c.id}" must have a name`);
    if (candidateIds.has(c.id)) throw bad(`duplicate candidate id "${c.id}"`);
    candidateIds.add(c.id);
    const lname = c.name.trim().toLowerCase();
    if (candidateNames.has(lname)) throw bad(`duplicate candidate name "${c.name}"`);
    candidateNames.add(lname);
  }
  const ballotIds = new Set<number>();
  for (const b of ballots) {
    if (!b || typeof b !== 'object') throw bad('every ballot must be an object');
    if (typeof b.choice !== 'string' || !b.choice.trim()) throw bad('every ballot must have a choice string');
    if (!candidateNames.has(b.choice.trim().toLowerCase())) {
      throw bad(`ballot choice "${b.choice}" is not a candidate in this backup`);
    }
    if (typeof b.id !== 'number' || !Number.isInteger(b.id)) throw bad('ballot ids must be numeric');
    if (ballotIds.has(b.id)) throw bad(`duplicate ballot id ${b.id}`);
    ballotIds.add(b.id);
    if (!b.receipt_hash || !b.prev_hash || !b.chain_hash) {
      throw bad('cast ballots are missing integrity hashes and cannot be verified');
    }
    for (const k of ['receipt_hash', 'prev_hash', 'chain_hash']) {
      if (!/^[0-9a-f]{64}$/.test(b[k])) throw bad(`ballot ${k} is malformed`);
    }
    if (b.receipt_nonce !== undefined && b.receipt_nonce !== null && !/^[0-9a-f]+$/i.test(String(b.receipt_nonce))) {
      throw bad('ballot receipt_nonce is malformed');
    }
  }
  if (ballots.length > 0) {
    const integrity = verifyBallotRows([...ballots].sort((a, b) => a.id - b.id));
    if (!integrity.valid) {
      throw bad(`ballot integrity check failed at ballot #${integrity.brokenAtId} — ${integrity.reason}`);
    }
  }
  let threshold: number | undefined;
  if (backup.threshold !== undefined) {
    if (typeof backup.threshold !== 'number' || !Number.isFinite(backup.threshold)) {
      throw bad('threshold must be a number');
    }
    threshold = clampThreshold(backup.threshold);
  }
  // Config allowlist only — adminPin / PIN material is never imported.
  const cfg: Record<string, any> = {};
  if (backup.config !== undefined) {
    if (!backup.config || typeof backup.config !== 'object') throw bad('config must be an object');
    if (typeof backup.config.title === 'string') cfg.title = backup.config.title;
    if (typeof backup.config.subtitle === 'string') cfg.subtitle = backup.config.subtitle;
    if (typeof backup.config.isBallotLocked === 'boolean') cfg.isBallotLocked = backup.config.isBallotLocked;
    if (typeof backup.config.autoApprove === 'boolean') cfg.autoApprove = backup.config.autoApprove;
    if (typeof backup.config.resultsEmbargo === 'boolean') cfg.resultsEmbargo = backup.config.resultsEmbargo;
    if (typeof backup.config.stationId === 'string' && /^FV-[A-Z0-9]{6}$/.test(backup.config.stationId)) {
      cfg.stationId = backup.config.stationId;
    }
  }

  const db = await getDb();
  db.run(`BEGIN TRANSACTION;`);
  try {
    db.run(`DELETE FROM ballots;`);
    db.run(`DELETE FROM sync_votes;`);
    db.run(`DELETE FROM voters;`);
    db.run(`DELETE FROM candidates;`);
    db.run(`DELETE FROM audit_log;`);
    for (const c of backup.candidates) {
      db.run(
        `INSERT INTO candidates (id, name, party, tagline, sign_name, sign_icon, sign_image_url, photo_url, display_order, base_votes, education, profession, age, hometown, experience)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          c.id,
          c.name.trim(),
          typeof c.party === 'string' ? c.party : 'Independent',
          typeof c.tagline === 'string' ? c.tagline : '',
          typeof c.sign_name === 'string' ? c.sign_name : '',
          typeof c.sign_icon === 'string' ? c.sign_icon : 'scale',
          typeof c.sign_image_url === 'string' ? c.sign_image_url : null,
          typeof c.photo_url === 'string' ? c.photo_url : '',
          Number(c.display_order || 0),
          Number(c.base_votes || 0),
          typeof c.education === 'string' ? c.education : null,
          typeof c.profession === 'string' ? c.profession : null,
          typeof c.age === 'number' ? c.age : null,
          typeof c.hometown === 'string' ? c.hometown : null,
          typeof c.experience === 'string' ? c.experience : null,
        ]
      );
    }
    for (const v of backup.voters) {
      const digits = typeof v.cnic === 'string' ? v.cnic.replace(/\D/g, '') : '';
      db.run(
        `INSERT INTO voters (id, name, cnic, father_name, gender, dob, province, district, constituency, polling_station, electoral_block_code, family_tree_no, nadra_verified, embedding, photo, approval_status, has_voted, enrolled_at, approved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          v.id,
          v.name.trim(),
          digits || null,
          typeof v.father_name === 'string' ? v.father_name : null,
          typeof v.gender === 'string' ? v.gender : null,
          typeof v.dob === 'string' ? v.dob : null,
          typeof v.province === 'string' ? v.province : null,
          typeof v.district === 'string' ? v.district : null,
          typeof v.constituency === 'string' ? v.constituency : null,
          typeof v.polling_station === 'string' ? v.polling_station : null,
          typeof v.electoral_block_code === 'string' ? v.electoral_block_code : null,
          typeof v.family_tree_no === 'string' ? v.family_tree_no : null,
          v.nadra_verified === true ? 1 : 0,
          JSON.stringify(Array.isArray(v.embedding) ? v.embedding : []),
          typeof v.photo === 'string' ? v.photo : null,
          ['approved', 'pending', 'rejected'].includes(v.approval_status) ? v.approval_status : 'approved',
          v.has_voted ? 1 : 0,
          typeof v.enrolled_at === 'string' ? v.enrolled_at : new Date().toISOString(),
          typeof v.approved_at === 'string' ? v.approved_at : null,
        ]
      );
    }
    for (const b of ballots) {
      db.run(
        `INSERT INTO ballots (id, choice, cast_at, receipt_hash, receipt_nonce, prev_hash, chain_hash) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [b.id, b.choice, b.cast_at, b.receipt_hash, b.receipt_nonce || null, b.prev_hash, b.chain_hash]
      );
    }
    if (Array.isArray(backup.syncVotes)) {
      const seenSync = new Set<string>();
      for (const r of backup.syncVotes) {
        if (!r || typeof r.clientVoteId !== 'string' || seenSync.has(r.clientVoteId)) continue;
        seenSync.add(r.clientVoteId);
        db.run(
          `INSERT INTO sync_votes (client_vote_id, station_id, cnic_hash, candidate_id, cast_at, status, reason, ballot_id, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            r.clientVoteId,
            typeof r.stationId === 'string' ? r.stationId : 'unknown',
            typeof r.cnicHash === 'string' ? r.cnicHash.toLowerCase() : '',
            typeof r.candidateId === 'string' ? r.candidateId : '',
            typeof r.castAt === 'string' ? r.castAt : new Date().toISOString(),
            r.status === 'accepted' ? 'accepted' : 'conflict',
            typeof r.reason === 'string' ? r.reason : null,
            typeof r.ballotId === 'number' ? r.ballotId : null,
            typeof r.receivedAt === 'string' ? r.receivedAt : new Date().toISOString(),
          ]
        );
      }
    }
    // Restore audit log chronologically (export is newest-first), capped.
    const chronological = auditLog
      .filter((e: any) => e && typeof e.action === 'string')
      .slice(0, AUDIT_LOG_CAP)
      .reverse();
    for (const e of chronological) {
      db.run(`INSERT INTO audit_log (ts, action, detail) VALUES (?, ?, ?)`, [
        typeof e.ts === 'string' ? e.ts : new Date().toISOString(),
        String(e.action).slice(0, 100),
        typeof e.detail === 'string' ? e.detail.slice(0, 500) : '',
      ]);
    }
    if (cfg.title !== undefined) db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('title', ?)`, [cfg.title]);
    if (cfg.subtitle !== undefined) db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('subtitle', ?)`, [cfg.subtitle]);
    if (cfg.isBallotLocked !== undefined) db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('isBallotLocked', ?)`, [cfg.isBallotLocked ? '1' : '0']);
    if (cfg.autoApprove !== undefined) db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('autoApprove', ?)`, [cfg.autoApprove ? '1' : '0']);
    if (cfg.resultsEmbargo !== undefined) db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('resultsEmbargo', ?)`, [cfg.resultsEmbargo ? '1' : '0']);
    if (cfg.stationId !== undefined) db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('stationId', ?)`, [cfg.stationId]);
    if (threshold !== undefined) db.run(`INSERT OR REPLACE INTO election_config (key, value) VALUES ('matchThreshold', ?)`, [String(threshold)]);
    db.run(`COMMIT;`);
  } catch (txErr) {
    try {
      db.run(`ROLLBACK;`);
    } catch {}
    throw txErr;
  }
  persistDb();
  invalidateVotersCache();
  await addAuditLog('backup_import', 'Backup restored by officer');
}
