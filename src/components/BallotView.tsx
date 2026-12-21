import React, { useState, useEffect, useRef } from 'react';
import {
  CheckCircle2,
  Vote,
  ArrowLeft,
  RefreshCw,
  X,
  User,
} from 'lucide-react';
import { Voter, Candidate } from '../types';
import { cyberSound } from '../services/soundEffects';
import { renderSymbolIcon } from '../services/electoralSymbols';
import {
  getLocalizedCandidateName,
} from '../services/urduCandidateHelper';
import { useTheme } from '../context/ThemeContext';
import { useLanguage } from '../context/LanguageContext';
import { offlineStorage } from '../services/offlineStorage';
import { isDeviceMode } from '../services/deviceMode';
import { saveReceipt, shareReceipt, type ReceiptData } from '../services/receipt';

interface BallotViewProps {
  voter: Voter;
  ballotToken?: string | null;
  /** DEMO MODE rehearsal: clearly labelled, casts NO real ballot. */
  demoMode?: boolean;
  /** Officer override check-in: officer-verified, NOT face-verified. */
  officerVerified?: boolean;
  onVoteComplete: (message: string) => void;
  onCancel: () => void;
}

export const BallotView: React.FC<BallotViewProps> = ({
  voter,
  ballotToken,
  demoMode = false,
  officerVerified = false,
  onVoteComplete,
  onCancel,
}) => {
  const { isLight } = useTheme();
  const { isUrdu } = useLanguage();
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [selectedChoice, setSelectedChoice] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [showConfirm, setShowConfirm] = useState<boolean>(false);
  const finishedRef = useRef(false);
  const submitGuardRef = useRef(false);
  const confirmAtRef = useRef(0);
  const lastActivityRef = useRef(Date.now());
  const finishVote = (message: string) => { if (!finishedRef.current) { finishedRef.current = true; onVoteComplete(message); } };
  const [voteSuccess, setVoteSuccess] = useState<boolean>(false);
  const [submissionMode, setSubmissionMode] = useState<'online' | 'offline'>('online');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [receiptCode, setReceiptCode] = useState<string | null>(null);
  const [chainCode, setChainCode] = useState<string | null>(null);
  const [castAt, setCastAt] = useState<string>(new Date().toISOString());
  const [receiptMsg, setReceiptMsg] = useState<string | null>(null);

  // Load candidates from backend or local cache
  useEffect(() => {
    let isMounted = true;
    const loadData = async () => {
      // First populate from local cache for instant zero-latency display
      const cached = offlineStorage.getLocalCandidates();
      if (cached.length > 0 && isMounted) {
        setCandidates(cached);
        setIsLoading(false);
      }

      try {
        const candRes = await fetch('/api/candidates');
        if (candRes.ok) {
          const candData = await candRes.json();
          if (isMounted) {
            const candList = Array.isArray(candData)
              ? candData
              : Array.isArray(candData?.candidates)
              ? candData.candidates
              : [];
            if (candList.length > 0) {
              setCandidates(candList);
              offlineStorage.saveCandidatesLocally(candList);
            }
            setIsLoading(false);
          }
        } else if (isMounted) {
          // Non-OK response (e.g. 401/500) is not a throw: clear the
          // spinner instead of leaving the ballot stuck loading forever.
          setIsLoading(false);
        }
      } catch (err) {
        console.warn('Network offline or failed, using cached candidates:', err);
        if (isMounted) {
          const localCands = offlineStorage.getLocalCandidates();
          if (localCands.length > 0) {
            setCandidates(localCands);
          }
          setIsLoading(false);
        }
      }
    };

    loadData();
    return () => {
      isMounted = false;
    };
  }, []);

  // Ballot timeout: abandoned ballot auto-returns home (120s idle).
  useEffect(() => {
    const t = setInterval(() => {
      if (!voteSuccess && !submitGuardRef.current && Date.now() - lastActivityRef.current > 120000) onCancel();
    }, 5000);
    return () => clearInterval(t);
  }, [voteSuccess, onCancel]);

  // Handle choice selection with audio stamp
  const handleSelectChoice = (choiceName: string) => {
    if (isSubmitting || voteSuccess) return;
    setShowConfirm(false);
    lastActivityRef.current = Date.now();
    cyberSound.playClick();
    cyberSound.playStampSound();
    setSelectedChoice(choiceName);
  };

  // Submit a ballot online, or save it in this device's local offline queue.
  const handleSubmitVote = async () => {
    if (submitGuardRef.current) return; // double-tap guard
    if (Date.now() - confirmAtRef.current < 600) return; // confirm must be a deliberate second tap
    submitGuardRef.current = true;
    if (!selectedChoice) { submitGuardRef.current = false;
      cyberSound.playSecurityAlarm();
      return;
    }

    setIsSubmitting(true);
    setSubmitError(null);

    // DEMO MODE rehearsal: simulate only — no API cast, no offline
    // queue, voter is NOT marked voted. Banner/watermark stay visible.
    if (demoMode) {
      setSubmissionMode('online');
      setReceiptCode('DEMO'); setCastAt(new Date().toISOString());
      cyberSound.playVoteSuccess();
      setVoteSuccess(true);
      setTimeout(() => finishVote('DEMO MODE practice — no real ballot was cast'), 20000);
      return;
    }

    // Submit via the API — in Device Mode the API is on this device,
    // so casting works with no internet at all.
    if (navigator.onLine || isDeviceMode()) {
      try {
        const response = await fetch('/api/ballots/cast', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            voterId: voter.id,
            candidateName: selectedChoice,
            ballotToken: ballotToken || undefined,
          }),
        });

        if (response.ok) {
          const data = await response.json();
          if (data.success) {
            // Mark voted locally as well
            setSubmissionMode('online');
            offlineStorage.markVoterAsVotedLocally(voter.id);
            cyberSound.playVoteSuccess();
            // Show the voter their verifiable receipt code (the cast
            // response carries a real SHA-256 receipt hash).
            const shortReceipt =
              typeof data.receiptHash === 'string' && data.receiptHash.length >= 16
                ? data.receiptHash.slice(0, 16).toUpperCase()
                : null;
            setReceiptCode(shortReceipt);
            setChainCode(typeof data.chainHash === 'string' ? data.chainHash.slice(0, 16).toUpperCase() : null);
            setCastAt(data.ballot?.cast_at || new Date().toISOString());
            setVoteSuccess(true);
            setTimeout(() => {
              finishVote(isUrdu ? 'ووٹ درج ہو گیا' : 'Vote recorded');
            }, 20000);
            return;
          }
        }

        // The server answered and REJECTED this ballot (already voted, not
        // approved, missing/expired check-in token, invalid choice). That is
        // final: show the real error. Never record it offline and never show
        // a fake success — the previous code did exactly that.
        const errData = await response.json().catch(() => ({}));
        setSubmitError(
          errData.error ||
            (isUrdu
              ? 'ووٹ مسترد کر دیا گیا۔'
              : isDeviceMode()
              ? 'This device rejected this ballot.'
              : 'The server rejected this ballot.')
        );
        cyberSound.playSecurityAlarm();
        setIsSubmitting(false);
        submitGuardRef.current = false;
        return;
      } catch (netErr) {
        console.warn('Network unreachable, recording in offline audit ledger:', netErr);
      }
    }

    // Offline mode: store the ballot in this device's local queue and mark
    // the voter as voted on THIS device. It is not a server-counted vote
    // yet — an officer must review the saved queue when a connection returns,
    // because final casting requires the live check-in token.
    try {
      setSubmissionMode('offline');
      offlineStorage.recordOfflineVote(voter.id, selectedChoice, ballotToken || undefined);
      cyberSound.playVoteSuccess();
      setVoteSuccess(true);
      setTimeout(() => {
        finishVote(isUrdu ? 'آف لائن محفوظ' : 'Offline saved');
      }, 20000);
    } catch {
      submitGuardRef.current = false;
      setIsSubmitting(false);
      cyberSound.playSecurityAlarm();
    }
  };

  const constituencyLabel = voter.constituency || 'Specimen Constituency (Demo)';
  const pollingStationLabel =
    voter.polling_station || 'Demo Polling Station';

  const receiptData: ReceiptData = { receiptCode: receiptCode || 'DEMO', chainCode: chainCode || undefined, constituency: constituencyLabel, pollingStation: pollingStationLabel, castAt, demo: demoMode };
  return (
    <div className="w-full max-w-5xl mx-auto px-2 sm:px-4 py-3 sm:py-6">
      {demoMode && (
        <div className="mb-4 rounded-2xl bg-amber-400 text-amber-950 border-4 border-amber-600 px-4 py-3 text-center text-xl sm:text-2xl font-black" role="status">
          DEMO MODE — practice only. No real ballot will be cast.
        </div>
      )}
      {officerVerified && !demoMode && (
        <div className="mb-4 rounded-2xl bg-amber-50 text-amber-900 border-4 border-amber-500 px-4 py-3 text-center text-lg sm:text-xl font-black" role="status">
          Officer Verified — NOT face verified (officer override, audit-logged)
        </div>
      )}
      {voteSuccess ? (
        /* VOTE CAST SUCCESS CARD */
        <div
          id="vote-success-celebration"
          className={`p-8 sm:p-12 rounded-3xl border-4 text-center max-w-lg mx-auto shadow-2xl transition-all ${
            isLight
              ? 'bg-white border-emerald-500 shadow-emerald-200/80'
              : 'bg-slate-900 border-emerald-400 shadow-[0_0_50px_rgba(52,211,153,0.3)]'
          }`}
        >
          <div className="w-20 h-20 sm:w-24 sm:h-24 mx-auto mb-5 rounded-3xl bg-emerald-100 dark:bg-emerald-950 border-2 border-emerald-500 flex items-center justify-center text-emerald-600 dark:text-emerald-400 shadow-xl">
            <CheckCircle2 className="w-12 h-12 sm:w-14 sm:h-14 animate-bounce" />
          </div>
          <h2
            className={`text-2xl sm:text-3xl md:text-4xl font-black font-display ${
              isLight ? 'text-blue-950' : 'text-white'
            }`}
          >
            {submissionMode === 'offline'
              ? (isUrdu ? 'ووٹ اس ڈیوائس میں محفوظ ہو گیا' : 'Vote saved on this device')
              : isUrdu
              ? 'ووٹ درج ہو گیا'
              : 'Vote recorded'}
          </h2>
          {/* Receipt screen deliberately names neither the chosen
              candidate nor the voter — ballot secrecy. The confirm step
              before casting is where the candidate is named. */}
          <p className={`text-sm sm:text-base font-semibold mt-3 ${isLight ? 'text-slate-600' : 'text-slate-300'}`}>
            {submissionMode === 'offline'
              ? (isUrdu
                  ? 'انٹرنیٹ واپس آنے پر افسر اس محفوظ ووٹ کا جائزہ لے گا۔'
                  : 'When the internet returns, an officer must review this saved vote before it can be counted.')
              : isUrdu
              ? isDeviceMode()
                ? 'آپ کا ووٹ اسی ڈیوائس میں درج ہو چکا ہے۔'
                : 'آپ کا ووٹ سرور میں درج ہو چکا ہے۔'
              : isDeviceMode()
              ? 'Your vote has been recorded on this device.'
              : 'Your vote has been recorded by the server.'}
          </p>
          {receiptCode ? (
            <div className={`mt-5 inline-block px-4 py-2.5 rounded-xl border ${isLight ? 'bg-slate-50 border-slate-300' : 'bg-slate-950 border-slate-700'}`}>
              <div className={`text-[10px] font-black uppercase tracking-widest ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
                {isUrdu ? 'ووٹ کی رسید کوڈ' : 'Vote Receipt Code'}
              </div>
              <div className="font-mono font-black text-base sm:text-lg tracking-wider text-emerald-600 dark:text-emerald-400">
                {receiptCode}
              </div>
            </div>
          ) : (
            <p className={`mt-5 text-xs font-bold ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
              {isUrdu ? 'آف لائن موڈ میں رسید کوڈ دستیاب نہیں' : 'No receipt code in offline mode — an officer will review this saved vote.'}
            </p>
          )}
          {receiptCode && (
            <div className="mt-6 grid grid-cols-2 gap-3">
              <button onClick={async () => { await saveReceipt(receiptData); setReceiptMsg(isUrdu ? 'رسید محفوظ ہو گئی ✓' : 'Receipt saved ✓'); }} className="min-h-[72px] px-4 rounded-2xl bg-blue-600 hover:bg-blue-500 text-white font-black text-xl shadow-lg cursor-pointer">⬇ {isUrdu ? 'رسید محفوظ کریں' : 'Save Receipt'}</button>
              <button onClick={async () => { const r = await shareReceipt(receiptData); setReceiptMsg(r === 'copied' ? 'Receipt copied — paste anywhere ✓' : r === 'downloaded' ? 'Receipt saved ✓' : 'Receipt shared ✓'); }} className="min-h-[72px] px-4 rounded-2xl bg-violet-600 hover:bg-violet-500 text-white font-black text-xl shadow-lg cursor-pointer">↗ {isUrdu ? 'رسید شیئر کریں' : 'Share Receipt'}</button>
            </div>
          )}
          {receiptMsg && <p className="mt-3 text-base font-black text-emerald-600 dark:text-emerald-400">{receiptMsg}</p>}
          <p className={`mt-3 text-xs font-semibold ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>Receipt shows no candidate name.</p>
          <button
            onClick={() => finishVote(receiptCode ? (isUrdu ? `${voter.name} — رسید: ${receiptCode}` : `${voter.name} — Receipt: ${receiptCode}`) : voter.name)}
            className="mt-6 w-full min-h-[64px] px-6 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xl shadow-lg cursor-pointer"
          >
            {isUrdu ? 'ٹھیک ہے — مکمل' : 'Done'}
          </button>
          <p className={`mt-3 text-xs font-semibold ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
            {isUrdu ? 'یہ اسکرین خود واپس چلی جائے گی…' : 'This screen goes back by itself in a few seconds…'}
          </p>
        </div>
      ) : (
        <div className="space-y-4 sm:space-y-6">
          {/* TOP BAR: VOTER NAME & RETURN BUTTON */}
          <div
            className={`p-4 sm:p-5 rounded-3xl border-2 transition-all shadow-md flex items-center justify-between ${
              isLight
                ? 'bg-white border-blue-200'
                : 'bg-slate-900/90 border-slate-800'
            }`}
          >
            {/* Voter Identification */}
            <div className="flex items-center space-x-3">
              <div
                className={`w-11 h-11 sm:w-12 sm:h-12 rounded-2xl border-2 flex items-center justify-center shrink-0 ${
                  isLight
                    ? 'bg-blue-50 border-blue-600 text-blue-700'
                    : 'bg-blue-950 border-blue-400 text-blue-300'
                }`}
              >
                <User className="w-6 h-6" />
              </div>
              <div>
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  {isUrdu ? 'ووٹر' : 'Voter'}
                </div>
                <h1
                  className={`text-lg sm:text-xl font-black tracking-tight font-display ${
                    isLight ? 'text-blue-950' : 'text-white'
                  }`}
                >
                  {voter.name}
                </h1>
              </div>
            </div>

            {/* Return / Cancel Button */}
            <button
              id="ballot-exit-btn"
              disabled={isSubmitting}
              onClick={() => {
                if (isSubmitting) return;
                cyberSound.playClick();
                onCancel();
              }}
              className={`px-4 min-h-[44px] py-2 rounded-2xl flex items-center space-x-2 cursor-pointer font-bold text-xs sm:text-sm transition border shadow-sm ${
                isLight
                  ? 'bg-slate-100 hover:bg-slate-200 text-slate-800 border-slate-300'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
              }`}
            >
              <ArrowLeft className="w-4 h-4" />
              <span>{isUrdu ? 'واپس جائیں' : 'Back'}</span>
            </button>
          </div>

          {/* REALISTIC ECP NATIONAL ASSEMBLY BALLOT PAPER (green paper) */}
          {isLoading ? (
            <div className="p-16 text-center text-emerald-900 flex flex-col items-center justify-center space-y-4 bg-[#dcefd9] rounded-md border-2 border-emerald-900/60">
              <RefreshCw className="w-10 h-10 animate-spin" />
              <p className="font-bold text-sm">{isUrdu ? 'بیلٹ پیپر لوڈ ہو رہا ہے...' : 'Loading Ballot Paper...'}</p>
            </div>
          ) : (
            <div className="relative overflow-hidden rounded-[4px] border-[3px] border-emerald-950/80 bg-[#dcefd9] text-slate-950 shadow-2xl">
              {/* faint printed-dot texture + watermark */}
              <div
                className="absolute inset-0 pointer-events-none opacity-[0.35]"
                style={{
                  backgroundImage:
                    'radial-gradient(circle at 1px 1px, rgba(20,83,45,0.13) 1px, transparent 0)',
                  backgroundSize: '22px 22px',
                }}
              />
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none overflow-hidden">
                <span className="rotate-[-28deg] text-[5.5rem] sm:text-[10rem] font-black tracking-[0.18em] text-black/[0.07] select-none whitespace-nowrap">
                  SPECIMEN
                </span>
              </div>

              <div className="relative flex">
                {/* COUNTERFOIL (perforated stub, as on a real ballot book) */}
                <div className="flex w-11 sm:w-16 shrink-0 flex-col items-center justify-between border-r-2 border-dashed border-black/70 py-4" aria-hidden="true">
                  <span
                    className="text-[10px] font-black tracking-[0.3em] text-emerald-950/80"
                    style={{ writingMode: 'vertical-rl' }}
                  >
                    COUNTERFOIL — قومی اسمبلی
                  </span>
                  <div className="w-8 sm:w-10 space-y-3">
                    <div>
                      <div className="h-8 border border-emerald-950/60 bg-white/40" />
                      <p className="mt-1 text-[7px] font-bold text-center leading-tight">Elector No.</p>
                    </div>
                    <div>
                      <div className="h-10 border border-emerald-950/60 bg-white/40" />
                      <p className="mt-1 text-[7px] font-bold text-center leading-tight">Thumb Impression</p>
                    </div>
                  </div>
                  <span
                    className="text-[9px] font-bold text-emerald-950/70"
                    style={{ writingMode: 'vertical-rl' }}
                  >
                    Specimen
                  </span>
                </div>

                {/* MAIN PAPER */}
                <div className="flex-1 min-w-0 p-4 sm:p-6">
                  {/* HEADER */}
                  <div className="text-center border-b-2 border-emerald-950/80 pb-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="w-20 text-left">
                        <p className="inline-block border-2 border-black px-1.5 py-0.5 text-[10px] sm:text-xs font-black uppercase tracking-widest">
                          Specimen
                        </p>
                        <p className="mt-1 text-[9px] sm:text-[10px] font-bold leading-tight">نمونہ — اصل بیلٹ نہیں</p>
                      </div>
                      <div className="flex-1">
                        <div className="mx-auto w-12 h-12 rounded-full border-2 border-emerald-950 flex items-center justify-center font-black text-sm tracking-widest">
                          ECP
                        </div>
                        <h2 className="mt-1.5 text-sm sm:text-lg font-black tracking-wide uppercase">
                          Election Commission of Pakistan
                        </h2>
                        <p className="text-base sm:text-xl font-black leading-tight">الیکشن کمیشن آف پاکستان</p>
                      </div>
                      <div className="w-20 text-right">
                        <p className="text-[8px] sm:text-[9px] font-black uppercase tracking-wide">Official Code Mark</p>
                        <div className="inline-grid grid-cols-3 gap-1 border border-emerald-950/70 bg-white/50 p-1.5">
                          {Array.from({ length: 9 }).map((_, i) => (
                            <span key={i} className="w-1.5 h-1.5 rounded-full bg-emerald-950" />
                          ))}
                        </div>
                      </div>
                    </div>
                    <div className="mt-3 bg-black text-[#dcefd9] py-1.5 px-3">
                      <p className="text-lg sm:text-2xl font-black tracking-[0.2em]">BALLOT PAPER</p>
                      <p className="text-sm sm:text-lg font-black leading-tight">بیلٹ پیپر — قومی اسمبلی</p>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-[11px] sm:text-xs font-black uppercase">
                      <span>Constituency: {constituencyLabel}</span>
                      <span>{pollingStationLabel}</span>
                    </div>
                    <p className="mt-1 text-[10px] sm:text-[11px] font-bold">
                      Tap ONE candidate only — صرف ایک امیدوار کو چھوئیں
                    </p>
                  </div>

                  {/* TAP ONE CANDIDATE — huge symbol + name, one clear tap */}
                  <p className="mt-4 text-center text-xl sm:text-2xl font-black">
                    👆 {isUrdu ? 'ایک امیدوار کو چھوئیں' : 'Tap ONE candidate'}
                  </p>
                  <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-0 border-2 border-black" role="radiogroup" aria-label="Candidates">
                    {(Array.isArray(candidates) ? candidates : []).map((candidate, index) => {
                      const isSelected = selectedChoice === candidate.name;
                      const urduName = candidate.name_urdu || getLocalizedCandidateName(candidate.name, true);
                      return (
                        <div
                          key={candidate.id}
                          id={`ballot-candidate-${candidate.id}`}
                          role="radio"
                          aria-checked={isSelected}
                          aria-label={`${candidate.name}, ${urduName}, symbol ${candidate.sign_name}`}
                          tabIndex={0}
                          onKeyDown={(e)=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();handleSelectChoice(candidate.name);}}}
                          onClick={() => handleSelectChoice(candidate.name)}
                          className={`relative overflow-hidden flex items-center gap-3 min-h-[148px] p-3 sm:p-4 cursor-pointer border-black active:bg-black/5 ${index % 2 === 0 ? 'sm:border-r-2' : ''} border-b-2 last:border-b-0 sm:[&:nth-last-child(-n+2)]:border-b-0 ${isSelected ? 'bg-white/60' : 'bg-transparent hover:bg-white/40'}`}
                        >
                          <span className="absolute top-2 left-2 w-8 h-8 rounded-full border-2 border-black text-black font-black flex items-center justify-center">
                            {index + 1}
                          </span>
                          {/* BIG black line symbol — picture first */}
                          <div className="w-28 h-28 sm:w-32 sm:h-32 shrink-0 flex items-center justify-center">
                            {renderSymbolIcon(
                              candidate.sign_icon || candidate.sign_name,
                              'w-28 h-28 sm:w-32 sm:h-32',
                              candidate.sign_image_url,
                              true
                            )}
                          </div>
                          <div className="flex-1 min-w-0 text-black">
                            {/* Urdu name prominent, English small */}
                            <h3 className="text-3xl sm:text-4xl font-black leading-snug break-words" dir="rtl" lang="ur">
                              {urduName}
                            </h3>
                            <p className="text-sm sm:text-base font-bold leading-tight break-words mt-1">
                              {candidate.name}
                            </p>
                            <p className="text-xs sm:text-sm font-bold break-words">
                              {candidate.sign_name}
                            </p>
                          </div>
                          {/* Stamp box */}
                          <div className="relative shrink-0 w-20 h-20 sm:w-24 sm:h-24 border-2 border-black flex items-center justify-center bg-white/30">
                            {!isSelected && (
                              <span className="text-[10px] font-black uppercase text-black/50 text-center px-1">
                                {isUrdu ? 'یہاں مہر لگائیں' : 'Stamp here'}
                              </span>
                            )}
                            {isSelected && (
                              <span
                                aria-hidden="true"
                                className="absolute inset-0 flex items-center justify-center mix-blend-multiply"
                                style={{ transform: 'rotate(-11deg)' }}
                              >
                                <span
                                  className="w-16 h-16 sm:w-20 sm:h-20 rounded-full border-[5px] border-blue-900/85 text-blue-900/90 flex items-center justify-center text-5xl sm:text-6xl font-black"
                                  style={{
                                    backgroundImage: 'radial-gradient(circle at 30% 30%, rgba(30,58,138,0.20) 1.5px, transparent 2px), radial-gradient(circle at 70% 65%, rgba(30,58,138,0.16) 1.5px, transparent 2px)',
                                    backgroundSize: '9px 9px, 13px 13px',
                                    textShadow: '1px 1px 0 rgba(30,58,138,0.35)',
                                  }}
                                >
                                  ✓
                                </span>
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {candidates.length === 0 && (
                      <p className="py-8 text-center text-base font-black">
                        No candidates yet. Please ask the officer for help.
                      </p>
                    )}
                  </div>

                  {/* FOOTER */}
                  <div className="mt-3 border-t-2 border-black pt-2 text-center text-black">
                    <p className="text-sm sm:text-base font-black uppercase tracking-wide">
                      National Assembly — Constituency: {constituencyLabel}
                    </p>
                    <p className="text-xs font-bold">قومی اسمبلی — {pollingStationLabel}</p>
                    <p className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] sm:text-xs font-black">
                      <span>Tap one box, then tap the big green button below.</span>
                      <span className="uppercase tracking-widest border border-black px-1.5 py-0.5">Specimen — نمونہ</span>
                    </p>
                  </div>
                </div>
              </div>
            </div>
          )}

          {submitError && (
            <div role="alert" className="p-4 rounded-2xl bg-rose-500/10 border-2 border-rose-500 text-rose-600 dark:text-rose-300 text-base font-bold text-center">
              {submitError}
              <span className="block mt-1">
                {isUrdu ? 'سبز بٹن دوبارہ دبائیں۔' : 'Tap the big green button to try again.'}
              </span>
            </div>
          )}

          {showConfirm && selectedChoice && !isSubmitting && (
            <div role="alert" className="p-4 rounded-2xl bg-amber-500/15 border-2 border-amber-500 text-center">
              <p className="font-black text-xl sm:text-2xl">
                {isUrdu ? 'آپ کا ووٹ: ' : 'Your vote: '}
                {getLocalizedCandidateName(selectedChoice, isUrdu)}
              </p>
              <p className="text-base font-semibold mt-1">{isUrdu ? 'مکمل کرنے کے لیے بڑا سبز بٹن دبائیں۔ بدلنے کے لیے دوسرا امیدوار چھوئیں۔' : 'Tap the big green button to finish. To change, tap another candidate.'}</p>
            </div>
          )}

          {/* BOTTOM ACTION BAR: SELECTED CANDIDATE & CAST VOTE BUTTON */}
          <div
            className={`sticky bottom-2 z-10 p-4 sm:p-5 rounded-3xl border-2 shadow-xl flex flex-col sm:flex-row items-center justify-between gap-3 transition-all ${
              isLight ? 'bg-white border-blue-200' : 'bg-slate-900/95 border-slate-800'
            }`}
          >
            {/* Selected Choice Notice */}
            <div className="flex items-center space-x-2 w-full sm:w-auto">
              <span className="text-sm sm:text-base font-bold text-slate-500 dark:text-slate-400">
                {selectedChoice ? (isUrdu ? 'آپ نے چنا:' : 'You picked:') : '👆'}
              </span>
              <div className="text-lg sm:text-xl font-black truncate">
                {selectedChoice ? (
                  <span className="text-emerald-600 dark:text-emerald-400">
                    {getLocalizedCandidateName(selectedChoice, isUrdu)}
                  </span>
                ) : (
                  <span className="text-slate-500 dark:text-slate-400">
                    {isUrdu ? 'پہلے اوپر ایک امیدوار چھوئیں' : 'First tap a candidate above'}
                  </span>
                )}
              </div>
            </div>

            {/* Action Buttons: Clear & Cast Vote */}
            <div className="flex items-center space-x-3 w-full sm:w-auto justify-end">
              {selectedChoice && (
                <button
                  onClick={() => {
                    cyberSound.playClick();
                    setSelectedChoice(null);
                    setShowConfirm(false);
                  }}
                  disabled={isSubmitting}
                  className={`px-4 min-h-[48px] py-3 rounded-2xl border flex items-center space-x-1.5 font-bold text-xs sm:text-sm cursor-pointer transition ${
                    isLight
                      ? 'bg-rose-50 hover:bg-rose-100 border-rose-300 text-rose-800'
                      : 'bg-rose-950/60 hover:bg-rose-900/80 border-rose-800 text-rose-300'
                  }`}
                >
                  <X className="w-4 h-4" />
                  <span>{isUrdu ? 'منسوخ' : 'Clear'}</span>
                </button>
              )}

              <button
                id="submit-ballot-btn"
                onClick={() => { lastActivityRef.current = Date.now(); if (!showConfirm) { cyberSound.playClick(); confirmAtRef.current = Date.now(); setShowConfirm(true); } else { handleSubmitVote(); } }}
                disabled={!selectedChoice || isSubmitting}
                className={`flex-1 sm:flex-none justify-center min-h-[72px] px-8 py-4 rounded-2xl font-black text-xl sm:text-2xl flex items-center space-x-2.5 shadow-xl transition-all cursor-pointer ${
                  !selectedChoice || isSubmitting
                    ? isLight
                      ? 'bg-slate-100 text-slate-400 cursor-not-allowed border border-slate-300'
                      : 'bg-slate-800 text-slate-500 cursor-not-allowed border border-slate-700'
                    : 'bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white shadow-emerald-500/40 hover:scale-105 active:scale-95'
                }`}
              >
                <Vote className="w-5 h-5 sm:w-6 sm:h-6 shrink-0" />
                <span>
                  {isSubmitting
                    ? isUrdu
                      ? 'ووٹ درج ہو رہا ہے...'
                      : 'Casting Vote...'
                    : showConfirm
                    ? isUrdu ? '✓ تصدیق — ووٹ ڈالیں' : '✓ Confirm — Cast Vote'
                    : isUrdu
                    ? 'ووٹ ڈالیں'
                    : 'Cast Vote'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
