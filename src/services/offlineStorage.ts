// Client-side Offline Storage and Biometric Matching Engine
import { Voter, Candidate, PublicElectionResults } from '../types';
import { adminHeaders } from './adminAuth';

const VOTERS_STORAGE_KEY = 'facevote_local_voters_v2';
const CANDIDATES_STORAGE_KEY = 'facevote_local_candidates_v2';
const OFFLINE_VOTES_KEY = 'facevote_pending_offline_votes_v2';
const RESULTS_STORAGE_KEY = 'facevote_local_results_v1';
const LAST_SYNC_KEY = 'facevote_last_sync_timestamp';
const THRESHOLD_STORAGE_KEY = 'facevote_match_threshold';
let syncInProgress=false;

export interface OfflinePreparationResult {
  candidates: number;
  voters: number;
  registryAuthorized: boolean;
}

export interface OfflineVoteRecord {
  id: string;
  voterId: number;
  candidateName: string;
  timestamp: string;
  synced: boolean;
  // Set only when the vote cannot be cast on the server and is waiting
  // for an officer to review it (see syncPendingVotesToServer).
  status?: 'pending' | 'needs_officer_review';
  reviewReason?: string;
  // A single-use ballot token, if the check-in that produced this vote
  // supplied one. Tokens are never invented here: without one the vote
  // cannot be cast on the server and stays pending for officer review.
  ballotToken?: string;
}

// Every cached JSON array is parsed through this guard: a stored value
// that is not an array ("null", 123, {}, a truncated string) returns []
// instead of throwing or handing a non-array to callers that .find/.map
// over it.
function parseStoredArray<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/**
 * Calculates Cosine Similarity between two 128-D biometric float vectors.
 */
export function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (!vecA || !vecB || vecA.length === 0 || vecB.length === 0 || vecA.length !== vecB.length) {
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

/**
 * Calculates Euclidean Distance between two 128-D biometric vectors.
 */
export function euclideanDistance(vecA: number[], vecB: number[]): number {
  if (!vecA || !vecB || vecA.length === 0 || vecB.length === 0 || vecA.length !== vecB.length) {
    return 999;
  }
  let sum = 0;
  for (let i = 0; i < vecA.length; i++) {
    const d = vecA[i] - vecB[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

class OfflineStorageService {
  /**
   * Caches voters locally in browser storage.
   */
  public saveVotersLocally(voters: Voter[]): void {
    try {
      localStorage.setItem(VOTERS_STORAGE_KEY, JSON.stringify(voters));
      localStorage.setItem(LAST_SYNC_KEY, new Date().toISOString());
    } catch (err) {
      console.warn('Could not save voters to localStorage:', err);
    }
  }

  /**
   * Retrieves all cached voters.
   */
  public getLocalVoters(): Voter[] {
    try {
      return parseStoredArray<Voter>(localStorage.getItem(VOTERS_STORAGE_KEY));
    } catch (err) {
      console.warn('Error reading local voters:', err);
    }
    return [];
  }

  /**
   * Adds or updates a single voter in local storage (e.g. upon new enrollment).
   */
  public saveEnrolledVoterLocally(voter: Voter): void {
    try {
      const voters = this.getLocalVoters();
      const idx = voters.findIndex((v) => v.id === voter.id || (voter.cnic && v.cnic === voter.cnic));
      if (idx >= 0) {
        voters[idx] = { ...voters[idx], ...voter };
      } else {
        voters.unshift(voter);
      }
      this.saveVotersLocally(voters);
    } catch (err) {
      console.warn('Error saving enrolled voter locally:', err);
    }
  }

  /**
   * The officer-configured match threshold, as last fetched from
   * /api/config and stored locally (see saveThresholdLocally). Offline
   * matching uses this stored value — never a hardcoded 0.82 — so the
   * officer's threshold is what the offline check enforces.
   */
  public saveThresholdLocally(threshold: number): void {
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0.6 || threshold > 0.99) {
      return;
    }
    try {
      localStorage.setItem(THRESHOLD_STORAGE_KEY, String(threshold));
    } catch {}
  }

  public getStoredThreshold(): number | null {
    try {
      const raw = localStorage.getItem(THRESHOLD_STORAGE_KEY);
      if (raw === null) return null;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0.1 && n <= 0.99 ? n : null;
    } catch {
      return null;
    }
  }

  /**
   * Performs strictly mathematical 128-D Biometric Matching against locally cached voters.
   * NEVER falls back to a random person or first voter.
   * If similarity is below threshold, returns match: false.
   * The threshold is the officer-configured one: the value passed by the
   * caller (fetched from /api/config), else the stored threshold from a
   * previous online sync. There is no hardcoded 0.82 fallback — if no
   * officer threshold is known at all, matching refuses with
   * 'no_threshold_configured' rather than silently judging faces
   * against a guessed number.
   * Voters who are pending/rejected, or who have already voted, are
   * refused (match: false) even when the face matches — the offline
   * check enforces the same eligibility rules as the backends.
   */
  public matchLocalVoter(
    probeEmbedding: number[],
    threshold?: number
  ): { match: boolean; voter: Voter | null; similarity: number; distance: number; reason?: string } {
    const effectiveThreshold =
      typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0.6 && threshold <= 0.99
        ? threshold
        : this.getStoredThreshold();
    if (effectiveThreshold === null) {
      return { match: false, voter: null, similarity: 0, distance: 999, reason: 'no_threshold_configured' };
    }
    const voters = this.getLocalVoters();

    if (!Array.isArray(probeEmbedding) || probeEmbedding.length !== 128) {
      return { match: false, voter: null, similarity: 0, distance: 999, reason: 'invalid_embedding' };
    }

    if (voters.length === 0) {
      return { match: false, voter: null, similarity: 0, distance: 999, reason: 'no_voters_cached' };
    }

    let bestVoter: Voter | null = null;
    let maxSimilarity = -1;
    let secondSimilarity = -1;
    let minDistance = 999;

    for (const voter of voters) {
      if (!voter.embedding || !Array.isArray(voter.embedding) || voter.embedding.length !== 128) {
        continue;
      }

      const sim = cosineSimilarity(probeEmbedding, voter.embedding);
      const dist = euclideanDistance(probeEmbedding, voter.embedding);

      if (sim > maxSimilarity) {
        secondSimilarity = maxSimilarity;
        maxSimilarity = sim;
        minDistance = dist;
        bestVoter = voter;
      } else if (sim > secondSimilarity) {
        secondSimilarity = sim;
      }
    }

    // Ambiguity guard: another enrolled voter is almost as similar — the
    // identification is not trustworthy enough to hand out a ballot.
    if (
      bestVoter !== null &&
      maxSimilarity >= effectiveThreshold &&
      secondSimilarity >= effectiveThreshold &&
      maxSimilarity - secondSimilarity < 0.03
    ) {
      return {
        match: false,
        voter: null,
        similarity: Number(maxSimilarity.toFixed(4)),
        distance: Number(minDistance.toFixed(4)),
        reason: 'ambiguous_match',
      };
    }

    // Strict biometric verification: must meet the officer threshold.
    const isStrictMatch = bestVoter !== null && maxSimilarity >= effectiveThreshold;

    if (isStrictMatch && bestVoter) {
      if (bestVoter.has_voted) {
        return {
          match: false,
          voter: null,
          similarity: Number(maxSimilarity.toFixed(4)),
          distance: Number(minDistance.toFixed(4)),
          reason: 'already_voted',
        };
      }
      if (bestVoter.approval_status === 'pending') {
        return {
          match: false,
          voter: null,
          similarity: Number(maxSimilarity.toFixed(4)),
          distance: Number(minDistance.toFixed(4)),
          reason: 'pending_approval',
        };
      }
      if (bestVoter.approval_status === 'rejected') {
        return {
          match: false,
          voter: null,
          similarity: Number(maxSimilarity.toFixed(4)),
          distance: Number(minDistance.toFixed(4)),
          reason: 'registration_rejected',
        };
      }
      if (bestVoter.approval_status !== 'approved') {
        return {
          match: false,
          voter: null,
          similarity: Number(maxSimilarity.toFixed(4)),
          distance: Number(minDistance.toFixed(4)),
          reason: 'not_approved',
        };
      }
      return {
        match: true,
        voter: bestVoter,
        similarity: Number(maxSimilarity.toFixed(4)),
        distance: Number(minDistance.toFixed(4)),
      };
    }

    return {
      match: false,
      voter: null,
      similarity: Number(Math.max(0, maxSimilarity).toFixed(4)),
      distance: Number(minDistance.toFixed(4)),
      reason: 'not_registered',
    };
  }

  /**
   * Caches candidates locally.
   */
  public saveCandidatesLocally(candidates: Candidate[]): void {
    try {
      localStorage.setItem(CANDIDATES_STORAGE_KEY, JSON.stringify(candidates));
    } catch (err) {
      console.warn('Could not save candidates to localStorage:', err);
    }
  }

  /**
   * Retrieves cached candidates.
   */
  public getLocalCandidates(): Candidate[] {
    try {
      return parseStoredArray<Candidate>(localStorage.getItem(CANDIDATES_STORAGE_KEY));
    } catch (err) {
      console.warn('Error reading local candidates:', err);
    }
    return [];
  }

  /**
   * Saves the last public results response so the Results screen can still
   * open offline. The UI labels this as a saved copy, never as a live feed.
   */
  public saveResultsLocally(results: PublicElectionResults): void {
    try {
      localStorage.setItem(RESULTS_STORAGE_KEY, JSON.stringify(results));
    } catch (err) {
      console.warn('Could not save results to localStorage:', err);
    }
  }

  public getLocalResults(): PublicElectionResults | null {
    try {
      const data = localStorage.getItem(RESULTS_STORAGE_KEY);
      if (!data) return null;
      const parsed = JSON.parse(data);
      // Must be a results object, not a bare value or an array.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed as PublicElectionResults;
    } catch (err) {
      console.warn('Error reading local results:', err);
      return null;
    }
  }

  public getLastSyncTime(): string | null {
    try {
      return localStorage.getItem(LAST_SYNC_KEY);
    } catch {
      return null;
    }
  }

  /**
   * One-tap device preparation while online:
   * - downloads and saves the ballot/candidate list for every user;
   * - downloads the voter registry ONLY when this browser already has an
   *   officer PIN session, because biometric records must not become public
   *   just to make the app work offline.
   * Face models and app files are handled by the service worker / model
   * loader, not localStorage.
   */
  public async prepareOfflineData(): Promise<OfflinePreparationResult> {
    let candidates = this.getLocalCandidates().length;
    let voters = this.getLocalVoters().length;
    let registryAuthorized = false;

    const [candidatesResult, votersResult, configResult] = await Promise.allSettled([
      fetch('/api/candidates'),
      fetch('/api/voters', { headers: { ...adminHeaders() } }),
      fetch('/api/config'),
    ]);

    if (configResult.status === 'fulfilled' && configResult.value.ok) {
      const data = await configResult.value.json().catch(() => null);
      if (data && typeof data.threshold === 'number') this.saveThresholdLocally(data.threshold);
    }

    if (candidatesResult.status === 'fulfilled' && candidatesResult.value.ok) {
      const data = await candidatesResult.value.json().catch(() => null);
      const list = Array.isArray(data) ? data : data?.candidates;
      if (Array.isArray(list)) {
        this.saveCandidatesLocally(list);
        candidates = list.length;
      }
    }

    if (votersResult.status === 'fulfilled') {
      registryAuthorized = votersResult.value.ok;
      if (votersResult.value.ok) {
        const data = await votersResult.value.json().catch(() => null);
        const list = Array.isArray(data) ? data : data?.voters;
        if (Array.isArray(list)) {
          this.saveVotersLocally(list);
          voters = list.length;
        }
      }
    }

    if (candidates > 0 || voters > 0) {
      try {
        localStorage.setItem(LAST_SYNC_KEY, new Date().toISOString());
      } catch {}
    }

    return { candidates, voters, registryAuthorized };
  }

  /**
   * Marks a voter as has_voted = true in local storage immediately.
   */
  public markVoterAsVotedLocally(voterId: number): void {
    try {
      const voters = this.getLocalVoters();
      const voter = voters.find((v) => v.id === voterId);
      if (voter) {
        voter.has_voted = true;
        this.saveVotersLocally(voters);
      }
    } catch (err) {
      console.warn('Error marking voter as voted locally:', err);
    }
  }

  /**
   * Records an offline ballot in the local pending queue. This vote is
   * NOT counted anywhere yet: it is not in the local backend results
   * and it is not on the server. So the voter is deliberately NOT
   * marked has_voted here — marking them voted would pretend the ballot
   * was counted when it may never be, and would block the voter from
   * voting again while the queued ballot still awaits officer review.
   * (The online path in BallotView marks the voter voted only after a
   * successful cast, i.e. once the vote IS counted — that behaviour is
   * untouched: a vote already counted in local results stays counted.)
   * One pending offline vote per voter — a second attempt returns the
   * existing queued record instead of queueing a duplicate.
   */
  public recordOfflineVote(voterId: number, candidateName: string, ballotToken?: string): OfflineVoteRecord {
    const newVote: OfflineVoteRecord = {
      id: 'offline-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7),
      voterId,
      candidateName,
      timestamp: new Date().toISOString(),
      synced: false,
      status: 'pending',
      ...(typeof ballotToken === 'string' && ballotToken.length > 0 ? { ballotToken } : {}),
    };

    try {
      const votes = this.getPendingOfflineVotes();
      const existing = votes.find((v) => v.voterId === voterId);
      if (existing) {
        return existing; // one pending offline vote per voter — no duplicates
      }
      votes.push(newVote);
      localStorage.setItem(OFFLINE_VOTES_KEY, JSON.stringify(votes));
    } catch (err) {
      throw new Error('Could not save offline vote on this device — storage may be full. Vote was NOT recorded.');
    }
    return newVote;
  }

  /**
   * Gets pending unsynced offline votes.
   */
  public getPendingOfflineVotes(): OfflineVoteRecord[] {
    try {
      const parsed = parseStoredArray<OfflineVoteRecord>(localStorage.getItem(OFFLINE_VOTES_KEY));
      // Drop malformed queue entries (nulls, non-objects) rather than
      // letting them crash callers that read .voterId/.candidateName.
      return parsed.filter(
        (v) => v !== null && typeof v === 'object' && typeof v.voterId === 'number' && typeof v.candidateName === 'string'
      );
    } catch (err) {
      console.warn('Error reading offline votes:', err);
    }
    return [];
  }

  /**
   * Synchronizes pending offline votes to the backend server.
   *
   * Honest limit: a server cast requires a valid single-use ballot
   * token from a live biometric check-in, and the offline queue does
   * not (and must not) invent one. So this method attempts a server
   * cast ONLY for a queued vote that actually carries a ballot token.
   * A vote with no token is NEVER posted — posting it would fail with
   * 401 every time and loop forever as an error. Instead it is left
   * pending with status 'needs_officer_review' and a clear reason, so
   * an officer can review and re-cast it properly. It is not counted
   * as an error and not dropped.
   */
  public async syncPendingVotesToServer(): Promise<{ syncedCount: number; errors: number; pendingReview: number }> {
    if(syncInProgress) return {syncedCount:0,errors:0,pendingReview:this.getPendingOfflineVotes().length};
    syncInProgress=true;
    try { return await this.syncPendingVotesInner(); } finally { syncInProgress=false; }
  }
  private async syncPendingVotesInner(): Promise<{ syncedCount: number; errors: number; pendingReview: number }> {
    const pending = this.getPendingOfflineVotes();
    if (pending.length === 0) {
      return { syncedCount: 0, errors: 0, pendingReview: 0 };
    }

    let syncedCount = 0;
    let errors = 0;
    let pendingReview = 0;
    const remainingVotes: OfflineVoteRecord[] = [];

    for (const vote of pending) {
      if (!vote.ballotToken) {
        // No token to present: cannot cast, do not POST, do not count
        // as a failure. Keep for officer review.
        pendingReview++;
        remainingVotes.push({
          ...vote,
          status: 'needs_officer_review',
          reviewReason: 'needs_officer_review',
        });
        continue;
      }

      const token = vote.ballotToken;
      // Single-use: never retry a token, and never store it after the
      // attempt — the server burns it whether the cast succeeds or not.
      const attempt = { ...vote };
      delete attempt.ballotToken;
      try {
        const res = await fetch('/api/ballots/cast', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            voterId: vote.voterId,
            candidateName: vote.candidateName,
            ballotToken: token,
          }),
        });

        if (res.ok) {
          syncedCount++;
        } else {
          // Server rejected this ballot (bad/expired token, already
          // voted, not approved). The token is spent; do not loop it
          // as a failure — keep it for officer review.
          errors++;
          pendingReview++;
          remainingVotes.push({
            ...attempt,
            status: 'needs_officer_review',
            reviewReason: 'server_rejected',
          });
        }
      } catch {
        // Network unreachable: the token was never presented, so keep
        // the vote (with its token) to try again when online. This is
        // a transport failure, not a review case.
        errors++;
        remainingVotes.push(vote);
      }
    }

    // Merge votes recorded during sync instead of overwriting them.
    const nowQueued=this.getPendingOfflineVotes().filter(v=>!pending.some(p=>p.id===v.id));
    localStorage.setItem(OFFLINE_VOTES_KEY, JSON.stringify([...remainingVotes,...nowQueued]));

    return { syncedCount, errors, pendingReview };
  }

  /**
   * Syncs latest voters & candidates from server to local storage cache.
   */
  public async syncRegistryFromServer(): Promise<boolean> {
    try {
      const [votersRes, candidatesRes, configRes] = await Promise.all([
        fetch('/api/voters', { headers: { ...adminHeaders() } }),
        fetch('/api/candidates'),
        fetch('/api/config'),
      ]);

      if (configRes.ok) {
        const cfg = await configRes.json().catch(() => null);
        if (cfg && typeof cfg.threshold === 'number') this.saveThresholdLocally(cfg.threshold);
      }

      if (votersRes.ok) {
        const vData = await votersRes.json();
        const votersList = vData.voters || (Array.isArray(vData) ? vData : []);
        if (Array.isArray(votersList) && votersList.length > 0) {
          this.saveVotersLocally(votersList);
        }
      }

      if (candidatesRes.ok) {
        const cData = await candidatesRes.json();
        const candList = cData.candidates || (Array.isArray(cData) ? cData : []);
        if (Array.isArray(candList) && candList.length > 0) {
          this.saveCandidatesLocally(candList);
        }
      }

      // Also sync any pending offline votes
      await this.syncPendingVotesToServer();
      return votersRes.ok; // honest status: false when the registry could not be fetched
    } catch {
      return false;
    }
  }
}

export const offlineStorage = new OfflineStorageService();
