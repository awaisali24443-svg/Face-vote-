export interface Voter {
  id: number;
  name: string;
  name_urdu?: string;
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
  photo?: string;
  embedding?: number[];
  precinct?: string;
  approval_status: 'pending' | 'approved' | 'rejected';
  has_voted: boolean;
  enrolled_at: string;
  approved_at?: string | null;
}

export interface Candidate {
  id: string;
  name: string;
  name_urdu?: string;
  party: string;
  tagline: string;
  sign_name: string;
  sign_icon: string;
  sign_image_url?: string;
  photo_url: string;
  display_order: number;
  avatarColor?: string;
  base_votes?: number;
  // Optional candidate details (shown on results/profile cards, never on the ballot paper)
  education?: string;
  profession?: string;
  age?: number;
  hometown?: string;
  experience?: string;
}

export interface PublicCandidateResult {
  id: string;
  name: string;
  name_urdu?: string;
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
  /** Alias of totalVotesCast (0 while results are embargoed). */
  totalVotes?: number;
  /** True while the officer has embargoed public results: counts hidden. */
  embargoed?: boolean;
  totalRegistered: number;
  turnoutPercentage: number;
  /** Ballots whose choice matches no candidate on the ballot paper. */
  unmatchedVotes?: number;
  candidates: PublicCandidateResult[];
  lastUpdated: string;
  integrity?: BallotIntegrity;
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
  adminPin?: string; // never sent by the server anymore; kept optional for legacy shapes
  threshold?: number;
  /** Officer embargo: public results hide all vote counts while true. */
  resultsEmbargo?: boolean;
  /** Persisted station identity, generated once (e.g. FV-XXXXXX). */
  stationId?: string;
}

export interface AuditLogEntry {
  id: number;
  ts: string;
  action: string;
  detail: string;
}

export interface SecurityStatus {
  defaultPinInUse: boolean;
  resultsEmbargo: boolean;
  stationId: string;
}

export interface SyncVoteInput {
  clientVoteId: string;
  /** SHA-256 hex of the voter's CNIC digits only. */
  cnicHash: string;
  candidateId: string;
  castAt: string;
}

export interface SyncVoteRecord extends SyncVoteInput {
  stationId: string;
  status: 'accepted' | 'conflict';
  reason?: string;
  ballotId?: number;
  receivedAt: string;
}

export interface BallotStats {
  totalEnrolled: number;
  totalPending: number;
  totalApproved: number;
  totalRejected: number;
  totalVoted: number;
  turnoutPercentage: number;
  ballotsByChoice: { choice: string; count: number }[];
  integrity?: BallotIntegrity;
  votersList: Voter[];
  threshold: number;
  config: ElectionConfig;
  candidates: Candidate[];
}

export type CheckInStatus =
  | 'idle'
  | 'position_face'
  | 'checking_liveness'
  | 'matching'
  | 'match_found'
  | 'pending_approval'
  | 'registration_rejected'
  | 'already_voted'
  | 'not_registered'
  | 'match_error'
  | 'vote_recorded'
  | 'liveness_failed';

export interface MatchResult {
  match: boolean;
  voter?: Voter;
  similarity?: number;
  threshold?: number;
  reason?: string;
  ballotToken?: string;
}
