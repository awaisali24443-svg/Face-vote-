import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  RefreshCw,
  Vote,
  UserX,
  ShieldCheck,
  ArrowLeft,
  ArrowRight,
  Eye,
  Volume2,
  CheckCircle2,
  Lock,
  UserPlus,
  Camera,
} from 'lucide-react';
import {
  detectFastLandmarks,
  extractAveragedFaceDescriptor,
  FullFaceValidation,
  extractMotionSnapshot,
  evaluateMicroMotion,
  detectHeadTurn,
  FacialMotionSnapshot,
  MicroMotionResult,
} from '../services/faceApi';
import { CheckInStatus, Voter, MatchResult } from '../types';
import { BiometricMeshCanvas } from './BiometricMeshCanvas';
import { CastVoteKiosk } from './CastVoteKiosk';
import { cyberSound } from '../services/soundEffects';
import { useTheme } from '../context/ThemeContext';
import { useLanguage } from '../context/LanguageContext';
import { offlineStorage } from '../services/offlineStorage';
import { speakKioskPrompt, type KioskLanguage } from './Header';
import { isDeviceMode } from '../services/deviceMode';

interface CheckInViewProps {
  /** 'ps' = Pashto (partial): key strings only; rest falls back to Urdu. */
  kioskLanguage?: KioskLanguage;
  onProceedToBallot: (voter: Voter, ballotToken?: string | null) => void;
  onGoToEnroll: () => void;
  onViewResults?: () => void;
  lastVoteRecordedMessage?: string | null;
  onClearVoteMessage?: () => void;
}

type LivenessSensitivity = 'balanced' | 'sensitive' | 'strict';

function checkBlinkInHistory(
  history: number[],
  sensitivity: LivenessSensitivity
): { isBlink: boolean; drop: number; minVal: number } {
  if (history.length < 2) return { isBlink: false, drop: 0, minVal: 1 };

  const current = history[history.length - 1];
  const prev = history[history.length - 2];
  const instantDelta = Math.abs(current - prev);

  const window = history.slice(-8);
  const minVal = Math.min(...window);
  const maxVal = Math.max(...window);
  const windowRange = maxVal - minVal;

  let isBlink = false;

  if (sensitivity === 'sensitive') {
    isBlink =
      instantDelta >= 0.003 ||
      windowRange >= 0.005 ||
      current < 0.285 ||
      (maxVal > 0.18 && (maxVal - current) / maxVal >= 0.025);
  } else if (sensitivity === 'strict') {
    isBlink =
      instantDelta >= 0.015 ||
      windowRange >= 0.022 ||
      current < 0.220 ||
      (maxVal > 0.18 && (maxVal - current) / maxVal >= 0.08);
  } else {
    isBlink =
      instantDelta >= 0.006 ||
      windowRange >= 0.008 ||
      current < 0.270 ||
      (maxVal > 0.18 && (maxVal - current) / maxVal >= 0.035);
  }

  return { isBlink, drop: windowRange, minVal };
}

export const CheckInView: React.FC<CheckInViewProps> = ({
  kioskLanguage,
  onProceedToBallot,
  onGoToEnroll,
  onViewResults,
  lastVoteRecordedMessage,
  onClearVoteMessage,
}) => {
  const { isLight } = useTheme();
  const { isUrdu } = useLanguage();
  const lang: KioskLanguage = kioskLanguage ?? (isUrdu ? 'ur' : 'en');
  const isPashto = lang === 'ps';
  /** Key-string picker: English / Urdu / Pashto (partial). */
  const L = (en: string, ur: string, ps: string) => (isPashto ? ps : isUrdu ? ur : en);
  const [isKioskMode, setIsKioskMode] = useState<boolean>(true);
  // Public roll counts from /api/config — used to stop the camera opening
  // when nobody can possibly match (empty voter roll).
  const [rollCounts, setRollCounts] = useState<{ registered: number; approved: number } | null>(null);
  // The officer-configured match threshold, so the offline-cache fallback
  // matcher judges faces by the same strictness as the real backend.
  const configuredThresholdRef = useRef<number>(0.82);
  const [showNoVoters, setShowNoVoters] = useState<boolean>(false);

  useEffect(() => {
    if (!isKioskMode) return;
    let cancelled = false;
    fetch('/api/config')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data && typeof data.approved_voters === 'number') {
          setRollCounts({ registered: data.registered_voters ?? 0, approved: data.approved_voters });
        }
        if (!cancelled && data && typeof data.threshold === 'number') {
          configuredThresholdRef.current = data.threshold;
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isKioskMode]);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [status, setStatus] = useState<CheckInStatus>('position_face');
  const [matchedVoter, setMatchedVoter] = useState<Voter | null>(null);
  const [ballotToken, setBallotToken] = useState<string | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');

  // Live face tracking states
  const [facePresent, setFacePresent] = useState<boolean>(false);
  const [currentLandmarks, setCurrentLandmarks] = useState<any | null>(null);
  const [currentBox, setCurrentBox] = useState<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);

  // Eye Aspect Ratio & Liveness
  const [currentEAR, setCurrentEAR] = useState<number>(0.28);
  const [leftEarVal, setLeftEarVal] = useState<number | null>(null);
  const [rightEarVal, setRightEarVal] = useState<number | null>(null);
  const [headTilt, setHeadTilt] = useState<number>(0);
  const [blinkFlash, setBlinkFlash] = useState<boolean>(false);
  const [isLivenessActive, setIsLivenessActive] = useState<boolean>(false);
  const [fullFaceValidation, setFullFaceValidation] = useState<FullFaceValidation | null>(null);

  const earHistoryRef = useRef<number[]>([]);
  const isLivenessActiveRef = useRef<boolean>(false);
  const statusRef = useRef<CheckInStatus>('position_face');
  const sensitivityRef = useRef<LivenessSensitivity>('balanced');
  const consecutiveFaceFramesRef = useRef<number>(0);
  const autoScanTriggeredRef = useRef<boolean>(false);

  // Vitality & Micro-Motion — the working, easy liveness check:
  // a natural blink OR small face movement is enough. Easy + working
  // beats security here (Awais, expo): nothing below may fail a real
  // person standing in front of the camera.
  const motionHistoryRef = useRef<FacialMotionSnapshot[]>([]);
  const [microMotion, setMicroMotion] = useState<MicroMotionResult | null>(null);
  const [spoofWarning, setSpoofWarning] = useState<boolean>(false);
  const [livenessReady, setLivenessReady] = useState<boolean>(false);

  // OPTIONAL bonus only — never a gate, never a timeout, never a fail.
  // If the voter happens to turn their head the shown way, a green
  // tick appears. Ignoring it changes nothing.
  const [bonusDirection, setBonusDirection] = useState<'left' | 'right'>(() =>
    Math.random() < 0.5 ? 'left' : 'right'
  );
  const bonusDirectionRef = useRef(bonusDirection);
  const [bonusDone, setBonusDone] = useState<boolean>(false);

  const resetBonus = useCallback(() => {
    const dir = Math.random() < 0.5 ? 'left' : 'right';
    bonusDirectionRef.current = dir;
    setBonusDirection(dir);
    setBonusDone(false);
    setLivenessReady(false);
  }, []);

  // Stop any spoken prompt when leaving check-in.
  useEffect(() => () => { try { window.speechSynthesis?.cancel(); } catch { /* no-op */ } }, []);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  useEffect(() => {
    isLivenessActiveRef.current = isLivenessActive;
  }, [isLivenessActive]);

  // Start Camera
  const startCamera = useCallback(async () => {
    setCameraError(null);
    try {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCameraError(
          L(
            'Camera not found. Ask the officer for help.',
            'کیمرہ نہیں ملا۔ افسر سے مدد مانگیں۔',
            'کامره ونه موندل شوه۔ له افسر څخه مرسته وغواړئ۔'
          )
        );
        return;
      }

      if (streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop());
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          facingMode,
        },
      });

      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        try {
          await videoRef.current.play();
        } catch (playErr: any) {
          if (playErr.name !== 'AbortError' && !playErr.message?.includes('interrupted')) {
            console.warn('Video play notice:', playErr);
          }
        }
      }
    } catch (err: any) {
      console.warn('Camera access notice:', err);
      const isPermDenied =
        err?.name === 'NotAllowedError' ||
        err?.name === 'PermissionDeniedError' ||
        String(err).includes('Permission denied') ||
        String(err).includes('NotAllowedError');

      setCameraError(
        isPermDenied
          ? L(
              'Camera is off. Tap "Allow" when the phone asks.',
              'کیمرہ بند ہے۔ فون پوچھے تو "اجازت دیں" دبائیں۔',
              'کامره بنده ده۔ کله چې تلیفون وپوښتي، "اجازه ورکړئ" ووهئ۔'
            )
          : L(
              'Camera did not start. Tap Retry.',
              'کیمرہ شروع نہیں ہوا۔ دوبارہ کوشش دبائیں۔',
              'کامره پیل نه شوه۔ بیا هڅه ووهئ۔'
            )
      );
    }
  }, [lang, facingMode]); // eslint-disable-line react-hooks/exhaustive-deps -- L follows lang

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  // When leaving kiosk mode, start camera
  useEffect(() => {
    if (!isKioskMode) {
      resetBonus();
      startCamera();
    } else {
      stopCamera();
    }
    return () => {
      stopCamera();
    };
  }, [isKioskMode, startCamera, stopCamera, resetBonus]);

  // Execute Match against Voter Registry (Online & Offline)
  const executeMatch = useCallback(async () => {
    if (!videoRef.current || videoRef.current.readyState < 2) return;

    setStatus('matching');

    try {
      // Multi-frame averaged descriptor: ~0.5s of samples averaged together
      // is far more accurate than any single frame. Strict full-face is
      // required here (same as enrolment) — a cropped face must not match.
      const descriptorResult = await extractAveragedFaceDescriptor(videoRef.current, 3, true);
      if (!descriptorResult || !descriptorResult.embedding) {
        setStatus('liveness_failed');
        return;
      }

      const probeEmbedding = descriptorResult.embedding;

      // Match via the API first — in Device Mode the API is on this
      // device, so this also works with no internet and issues the token.
      if (navigator.onLine || isDeviceMode()) {
        try {
          const response = await fetch('/api/voters/match', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ embedding: probeEmbedding }),
            signal: AbortSignal.timeout(20000),
          });

          if (response.ok) {
            const data: MatchResult = await response.json();
            if (data.match && data.voter) {
              setMatchedVoter(data.voter);
              if (data.voter.has_voted) {
                cyberSound.playSecurityAlarm();
                setStatus('already_voted');
              } else if (data.voter.approval_status === 'pending') {
                cyberSound.playSecurityAlarm();
                setStatus('pending_approval');
              } else if (data.voter.approval_status === 'rejected') {
                cyberSound.playSecurityAlarm();
                setStatus('registration_rejected');
              } else {
                setBallotToken(data.ballotToken || null);
                cyberSound.playAccessGranted();
                setStatus('match_found');
              }
              return;
            }
            // Server verdict is authoritative: a no-match/ambiguous answer
            // must NOT fall through to the stale offline cache.
            cyberSound.playSecurityAlarm();
            setStatus('not_registered');
            return;
          }
          // Non-OK (500/429/etc) is a system error, NOT proof the voter
          // is unregistered — never tell a registered voter to re-enroll.
          cyberSound.playSecurityAlarm();
          setStatus('match_error');
          return;
        } catch (netErr) {
          console.warn('Network matching unreachable, using offline biometric database:', netErr);
        }
      }

      // Offline client-side biometric matching
      const localResult = offlineStorage.matchLocalVoter(probeEmbedding, configuredThresholdRef.current);
      if (localResult.match && localResult.voter) {
        setMatchedVoter(localResult.voter);
        if (localResult.voter.has_voted) {
          cyberSound.playSecurityAlarm();
          setStatus('already_voted');
        } else if (localResult.voter.approval_status === 'pending') {
          cyberSound.playSecurityAlarm();
          setStatus('pending_approval');
        } else if (localResult.voter.approval_status === 'rejected') {
          cyberSound.playSecurityAlarm();
          setStatus('registration_rejected');
        } else {
          setBallotToken(null);
          cyberSound.playAccessGranted();
          setStatus('match_found');
        }
      } else {
        cyberSound.playSecurityAlarm();
        setStatus('not_registered');
      }
    } catch (err) {
      console.warn('Matching error:', err);
      setStatus('match_error');
    } finally {
      setIsLivenessActive(false);
    }
  }, []);

  // Liveness Check & Auto-Verification
  const handleVerify = useCallback(async () => {
    if (isLivenessActiveRef.current || !facePresent) return;

    // Easy liveness: a blink OR natural micro-motion is enough, and
    // only a clearly static image is turned away. The optional
    // head-turn bonus plays no part in this decision.
    const blinkSeen =
      earHistoryRef.current.length >= 8 &&
      checkBlinkInHistory(earHistoryRef.current, sensitivityRef.current).isBlink;
    const motionOk = !!microMotion && microMotion.hasMotion && !microMotion.isStaticSpoof;
    if (spoofWarning || (!blinkSeen && !motionOk)) {
      cyberSound.playSecurityAlarm();
      setStatus('liveness_failed');
      return;
    }

    setIsLivenessActive(true);
    setStatus('checking_liveness');

    setTimeout(() => {
      executeMatch();
    }, 400);
  }, [facePresent, executeMatch, microMotion, spoofWarning]);

  // The tracking loop below must NOT depend on handleVerify: it changes
  // whenever facePresent/microMotion/spoofWarning change (~12x/sec),
  // which used to tear down and restart the rAF loop constantly.
  // The ref always calls the latest handleVerify without re-running
  // the effect.
  const handleVerifyRef = useRef(handleVerify);
  handleVerifyRef.current = handleVerify;

  // Reset State to Scan Again
  const handleReset = useCallback(() => {
    setStatus('position_face');
    setMatchedVoter(null);
    setBallotToken(null);
    setIsLivenessActive(false);
    autoScanTriggeredRef.current = false;
    consecutiveFaceFramesRef.current = 0;
    resetBonus();
  }, [resetBonus]);

  // Back to Kiosk
  const handleBackToKiosk = useCallback(() => {
    handleReset();
    setIsKioskMode(true);
  }, [handleReset]);

  // Continuous Face & Landmark Tracking Loop
  useEffect(() => {
    if (isKioskMode) return;

    let isSubscribed = true;
    let animId: number;
    let lastDetectMs = 0;

    const trackLoop = async () => {
      if (!isSubscribed) return;

      // Cap detection at ~12 fps: the neural detector is the hottest loop
      // in the app; more frames than this only drain battery and heat
      // low-end phones without improving matching. (Auto-verify then needs
      // ~1.5s of steady face presence — steadier, fewer false triggers.)
      const nowMs = performance.now();
      if (nowMs - lastDetectMs < 80) {
        animId = requestAnimationFrame(trackLoop);
        return;
      }
      lastDetectMs = nowMs;

      if (
        videoRef.current &&
        videoRef.current.readyState >= 2 &&
        statusRef.current !== 'matching' &&
        statusRef.current !== 'match_found' &&
        statusRef.current !== 'already_voted'
      ) {
        try {
          const res = await detectFastLandmarks(videoRef.current);

          if (isSubscribed && res && res.faceCount > 0) {
            setFacePresent(true);
            setCurrentLandmarks(res.landmarks);
            setCurrentBox(res.box || null);
            setCurrentEAR(res.ear);
            setLeftEarVal(res.leftEar || null);
            setRightEarVal(res.rightEar || null);
            setHeadTilt(res.headTilt || 0);
            setFullFaceValidation(res.fullFaceValidation || null);

            // Micro-motion vitality tracking
            let motionRes: MicroMotionResult | null = null;
            const motionSnap = extractMotionSnapshot(res.landmarks, res.ear, res.headTilt || 0);
            if (motionSnap) {
              motionHistoryRef.current.push(motionSnap);
              if (motionHistoryRef.current.length > 30) {
                motionHistoryRef.current.shift();
              }
              motionRes = evaluateMicroMotion(motionHistoryRef.current);
              setMicroMotion(motionRes);
              setSpoofWarning(motionRes.isStaticSpoof);
            }

            // EAR Blink history
            earHistoryRef.current.push(res.ear);
            if (earHistoryRef.current.length > 25) {
              earHistoryRef.current.shift();
            }

            const blinkRes = checkBlinkInHistory(
              earHistoryRef.current,
              sensitivityRef.current
            );
            if (blinkRes.isBlink) {
              setBlinkFlash(true);
              setTimeout(() => setBlinkFlash(false), 250);
            }

            consecutiveFaceFramesRef.current += 1;

            // Easy evidence: blink OR micro-motion (same rule as
            // handleVerify). Green "Good!" feedback as soon as seen.
            const blinkSeen =
              earHistoryRef.current.length >= 8 && blinkRes.isBlink;
            const motionOk =
              !!motionRes && motionRes.hasMotion && !motionRes.isStaticSpoof;
            const evidence = (blinkSeen || motionOk) && !motionRes?.isStaticSpoof;
            setLivenessReady((prev) => (prev === evidence ? prev : evidence));

            // Optional bonus tick — purely decorative, never blocking.
            if (detectHeadTurn(res.landmarks) === bonusDirectionRef.current) {
              setBonusDone((prev) => (prev ? prev : true));
            }

            // Auto-verify fast: ~18 steady frames (about 1.5-2.5 s)
            // with blink/motion evidence. No evidence yet = keep
            // waiting with a friendly hint, never an auto-failure.
            if (
              evidence &&
              consecutiveFaceFramesRef.current > 18 &&
              !autoScanTriggeredRef.current &&
              !isLivenessActiveRef.current &&
              statusRef.current === 'position_face'
            ) {
              autoScanTriggeredRef.current = true;
              handleVerifyRef.current();
            }
          } else if (isSubscribed) {
            setFacePresent(false);
            setCurrentLandmarks(null);
            setCurrentBox(null);
            consecutiveFaceFramesRef.current = 0;
            autoScanTriggeredRef.current = false;
            setLivenessReady(false);
          }
        } catch {
          // ignore detection frame drops
        }
      }

      if (isSubscribed) {
        animId = requestAnimationFrame(trackLoop);
      }
    };

    animId = requestAnimationFrame(trackLoop);

    return () => {
      isSubscribed = false;
      cancelAnimationFrame(animId);
    };
  }, [isKioskMode]);

  // If in Kiosk Mode, show main kiosk landing card
  if (isKioskMode) {
    // Empty-roll guard: no registered voters = nobody can cast a vote yet.
    // Explain it plainly instead of opening a camera that can never match.
    if (showNoVoters) {
      return (
        <div className="w-full max-w-xl mx-auto px-3 sm:px-6 py-6">
          <div
            className={`rounded-[28px] border shadow-xl p-6 sm:p-8 text-center ${
              isLight ? 'bg-white border-slate-200' : 'bg-slate-900 border-slate-800'
            }`}
          >
            <div className="mx-auto w-16 h-16 rounded-full bg-amber-700/15 text-amber-500 flex items-center justify-center mb-4">
              <UserX className="w-8 h-8" />
            </div>
            <h2 className={`text-xl sm:text-2xl font-black ${isLight ? 'text-slate-900' : 'text-white'}`}>
              {rollCounts && rollCounts.registered > 0 ? L('Voters registered, none approved yet', 'ووٹر رجسٹرڈ ہیں، ابھی کوئی منظور نہیں', 'رایه ورکوونکي ثبت دي، لا هیڅ منظور نه دی') : L('No voters registered yet', 'ابھی کوئی ووٹر رجسٹرڈ نہیں ہے', 'لا هیڅ رایه ورکوونکی ثبت نه دی')}
            </h2>
            <p className={`mt-3 text-sm sm:text-base leading-relaxed ${isLight ? 'text-slate-600' : 'text-slate-300'}`}>
              {isUrdu
                ? 'ووٹنگ تب ہی شروع ہو سکتی ہے جب افسر پہلے ووٹرز کو رجسٹر کرے۔ ایڈمن کھولیں اور ووٹر شامل کریں — وہ فوراً ووٹ ڈال سکتا ہے۔'
                : 'Voting can only start after the election officer registers voters. Open Admin and enroll a voter — they can cast their vote straight away.'}
            </p>
            <button
              onClick={() => {
                cyberSound.playClick();
                setShowNoVoters(false);
                onGoToEnroll();
              }}
              className="mt-6 w-full min-h-[56px] px-6 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-base sm:text-lg shadow-lg flex items-center justify-center gap-2 transition cursor-pointer"
            >
              <UserPlus className="w-6 h-6" />
              <span>{L('Open Admin — Register Voters', 'ایڈمن — ووٹر رجسٹر کریں', 'اډمین — رایه ورکوونکي ثبت کړئ')}</span>
            </button>
            <button
              onClick={() => {
                cyberSound.playClick();
                setShowNoVoters(false);
              }}
              className={`mt-3 w-full min-h-[52px] px-6 rounded-2xl border font-bold text-sm sm:text-base flex items-center justify-center gap-2 transition cursor-pointer ${
                isLight
                  ? 'border-slate-300 text-slate-700 hover:bg-slate-100'
                  : 'border-slate-700 text-slate-200 hover:bg-slate-800'
              }`}
            >
              <ArrowLeft className="w-5 h-5" />
              <span>{L('Back', 'واپس', 'بیرته')}</span>
            </button>
          </div>
        </div>
      );
    }
    return (
      <CastVoteKiosk
        kioskLanguage={lang}
        onStartCastVote={() => {
          if (!rollCounts) {
            cyberSound.playClick();
            fetch('/api/config').then((r) => (r.ok ? r.json() : null)).then((data) => {
              if (data && typeof data.approved_voters === 'number') {
                const counts = { registered: data.registered_voters ?? 0, approved: data.approved_voters };
                setRollCounts(counts);
                if (counts.approved === 0) setShowNoVoters(true); else setIsKioskMode(false);
              } else setShowNoVoters(true);
            }).catch(() => setShowNoVoters(true));
            return;
          }
          if (rollCounts.approved === 0) {
            cyberSound.playClick();
            setShowNoVoters(true);
            return;
          }
          setIsKioskMode(false);
        }}
        onGoToEnroll={onGoToEnroll}
        onViewResults={onViewResults}
        lastVoteRecordedMessage={lastVoteRecordedMessage}
        onClearVoteMessage={onClearVoteMessage}
      />
    );
  }

  // Live Biometric Scanning Screen
  return (
    <div className="w-full max-w-4xl mx-auto px-2 sm:px-4 py-3 sm:py-6 flex flex-col items-center space-y-4 sm:space-y-6">
      {/* Top Header / Navigation */}
      <div
        className={`w-full p-4 sm:p-5 rounded-3xl border-2 transition-all shadow-md flex items-center justify-between ${
          isLight
            ? 'bg-white border-blue-200'
            : 'bg-slate-900/90 border-slate-800'
        }`}
      >
        <button
          id="back-to-kiosk-btn"
          type="button"
          onClick={handleBackToKiosk}
          className={`flex items-center space-x-2 px-4 py-2 sm:py-2.5 rounded-2xl border font-bold text-xs sm:text-sm transition cursor-pointer shadow-sm ${
            isLight
              ? 'bg-slate-100 hover:bg-slate-200 border-slate-300 text-slate-800'
              : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
          }`}
        >
          <ArrowLeft className="w-4 h-4" />
          <span>{L('Back', 'واپس جائیں', 'بیرته')}</span>
        </button>

        {/* Simple Status Pill */}
        <div
          className={`px-4 py-2 rounded-2xl border font-bold text-xs sm:text-sm flex items-center space-x-2 shadow-sm ${
            isLivenessActive || status === 'matching'
              ? 'bg-blue-600 text-white border-blue-500'
              : facePresent
              ? 'bg-emerald-600 text-white border-emerald-500'
              : isLight
              ? 'bg-slate-100 border-slate-300 text-slate-700'
              : 'bg-slate-800 border-slate-700 text-slate-300'
          }`}
        >
          <span
            className={`w-2 h-2 rounded-full ${
              isLivenessActive || status === 'matching'
                ? 'bg-white animate-spin'
                : facePresent
                ? 'bg-white animate-pulse'
                : 'bg-slate-400'
            }`}
          />
          <span>
            {isLivenessActive || status === 'matching'
              ? L('Verifying...', 'تصدیق جاری ہے...', 'تایید روان دی...')
              : facePresent
              ? L('Face Detected', 'چہرہ مل گیا', 'مخ وموندل شو')
              : L('Position Face in Camera', 'کیمرے کے سامنے آئیں', 'مخ کامرې ته ونیسئ')}
          </span>
        </div>
      </div>

      {/* Camera help — simple words, picture steps, big Retry */}
      {cameraError && (
        <div className={`w-full max-w-2xl rounded-3xl border-4 p-5 sm:p-6 text-center shadow-lg ${isLight ? 'bg-rose-50 border-rose-500 text-rose-950' : 'bg-rose-950/70 border-rose-500 text-rose-50'}`} role="alert">
          <Camera className="w-14 h-14 mx-auto text-rose-500" />
          <p className="mt-3 text-xl sm:text-2xl font-black leading-snug">{cameraError}</p>
          <div className="mt-4 grid grid-cols-3 gap-2 text-xs sm:text-sm font-black">
            {[
              { icon: RefreshCw, label: L('Tap Retry', 'دوبارہ کوشش دبائیں', 'بیا هڅه ووهئ') },
              { icon: CheckCircle2, label: L('Tap Allow', '"اجازت دیں" دبائیں', '"اجازه ورکړئ" ووهئ') },
              { icon: Eye, label: L('Look at camera', 'کیمرے کو دیکھیں', 'کامرې ته وګورئ') },
            ].map((step, i) => (
              <div key={step.label} className={`flex flex-col items-center gap-1.5 py-3 px-1 rounded-2xl border ${isLight ? 'bg-white border-rose-200' : 'bg-slate-900 border-rose-800'}`}>
                <span className="w-6 h-6 rounded-full bg-rose-600 text-white flex items-center justify-center text-xs font-black">{i + 1}</span>
                <step.icon className="w-7 h-7" />
                <span>{step.label}</span>
              </div>
            ))}
          </div>
          <button
            onClick={startCamera}
            className="mt-5 w-full min-h-[64px] px-6 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xl shadow-xl flex items-center justify-center gap-2 cursor-pointer active:scale-[0.98]"
          >
            <RefreshCw className="w-7 h-7" />
            <span>{L('Retry', 'دوبارہ کوشش کریں', 'بیا هڅه وکړئ')}</span>
          </button>
        </div>
      )}

      {/* Fast recovery: lighting hint + switch camera */}
      {!cameraError && status === 'position_face' && (
        <div className="w-full max-w-2xl flex items-center justify-between gap-2">
          <p className={`text-sm font-bold ${isLight ? 'text-slate-600' : 'text-slate-300'}`}>
            {L('Face the light — avoid a bright window behind you.', 'روشنی کی طرف رخ کریں — پیچھے تیز کھڑکی نہ ہو۔', 'رڼا ته مخ کړئ — شاته روښانه کړکۍ مه لرئ۔')}
          </p>
          <button type="button" onClick={() => setFacingMode((f) => (f === 'user' ? 'environment' : 'user'))}
            className="shrink-0 min-h-[44px] px-4 rounded-xl bg-slate-700 hover:bg-slate-600 text-white font-black text-sm cursor-pointer active:scale-95">
            {L('Switch camera', 'کیمرہ بدلیں', 'کامره بدله کړئ')}
          </button>
        </div>
      )}

      {/* Simple face instruction — big picture, big words, green/red.
          Head-turn is an OPTIONAL bonus chip only: ignoring it can
          never block or fail the voter. */}
      {status === 'position_face' && !cameraError && (() => {
        const instruction = !facePresent
          ? L('Look at the camera', 'کیمرے کو دیکھیں', 'کامرې ته وګورئ')
          : livenessReady
          ? L('Good! Checking…', 'بہت خوب! تصدیق ہو رہی ہے…', 'ښه! تایید روان دی…')
          : L('Blink your eyes', 'پلک جھپکائیں', 'سترګې وپړکوئ');
        const good = facePresent && livenessReady;
        return (
          <div
            className={`w-full max-w-2xl rounded-3xl border-4 p-4 sm:p-5 shadow-md ${
              good
                ? isLight ? 'bg-emerald-50 border-emerald-500' : 'bg-emerald-950/70 border-emerald-500'
                : facePresent
                ? isLight ? 'bg-amber-50 border-amber-400' : 'bg-amber-950/60 border-amber-500'
                : isLight ? 'bg-rose-50 border-rose-400' : 'bg-rose-950/60 border-rose-500'
            }`}
            role="status"
            aria-live="polite"
          >
            <div className="flex items-center gap-3 sm:gap-4">
              <span className={`shrink-0 w-14 h-14 sm:w-16 sm:h-16 rounded-3xl text-white flex items-center justify-center shadow-lg ${good ? 'bg-emerald-600' : facePresent ? 'bg-amber-500' : 'bg-rose-600'}`}>
                {good ? <CheckCircle2 className="w-9 h-9" /> : facePresent ? <Eye className="w-9 h-9" /> : <Camera className="w-9 h-9" />}
              </span>
              <div className="min-w-0 flex-1">
                <div className={`text-2xl sm:text-3xl font-black leading-tight ${isLight ? 'text-slate-900' : 'text-white'}`}>
                  {instruction}
                </div>
                <div className={`text-sm sm:text-base font-bold ${isLight ? 'text-slate-600' : 'text-slate-300'}`}>
                  {L('Keep your face in the oval', 'چہرہ دائرے کے اندر رکھیں', 'مخ په بیضوي کې ونیسئ')}
                  {isPashto ? ' · پښتو (partial)' : ''}
                </div>
              </div>
              <button
                type="button"
                id="checkin-listen-btn"
                onClick={() =>
                  speakKioskPrompt(
                    `${instruction}. ${L('Keep your face in the oval.', 'چہرہ دائرے کے اندر رکھیں۔', 'مخ په بیضوي کې ونیسئ۔')}`,
                    lang
                  )
                }
                className="shrink-0 flex flex-col items-center gap-0.5 min-h-[56px] min-w-[64px] px-3 py-2 rounded-2xl bg-blue-600 hover:bg-blue-500 text-white font-black text-sm cursor-pointer active:scale-95 shadow-md"
              >
                <Volume2 className="w-7 h-7" />
                <span>{L('Listen', 'سنیں', 'واورئ')}</span>
              </button>
            </div>

            {/* Optional bonus — non-blocking, no fail state */}
            <div
              className={`mt-3 flex items-center justify-center gap-2 py-2 px-3 rounded-xl border text-sm sm:text-base font-black ${
                bonusDone
                  ? 'bg-emerald-600 border-emerald-500 text-white'
                  : isLight ? 'bg-white/70 border-slate-300 text-slate-600' : 'bg-slate-900/70 border-slate-600 text-slate-300'
              }`}
            >
              {bonusDone ? (
                <CheckCircle2 className="w-5 h-5 shrink-0" />
              ) : bonusDirection === 'left' ? (
                <ArrowLeft className="w-5 h-5 shrink-0" />
              ) : (
                <ArrowRight className="w-5 h-5 shrink-0" />
              )}
              <span>
                {bonusDone
                  ? L('Bonus done!', 'بونس مکمل!', 'بونس وشو!')
                  : bonusDirection === 'left'
                  ? L('Bonus (optional): turn head LEFT', 'بونس (اختیاری): سر بائیں گھمائیں', 'بونس (اختیاري): سر کیڼې خوا ته واړوئ')
                  : L('Bonus (optional): turn head RIGHT', 'بونس (اختیاری): سر دائیں گھمائیں', 'بونس (اختیاري): سر ښي خوا ته واړوئ')}
              </span>
            </div>
          </div>
        );
      })()}

      {/* Central Video Viewport */}
      <div className="relative w-full max-w-2xl aspect-[4/3] bg-slate-950 rounded-3xl overflow-hidden border-4 border-blue-600 shadow-2xl flex items-center justify-center">
        {/* Camera Feed */}
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          aria-label="Camera preview" className="w-full h-full object-cover transform -scale-x-100"
        />

        {/* Visual Biometric Mesh Canvas */}
        <BiometricMeshCanvas
          landmarks={currentLandmarks}
          box={currentBox}
          status={status}
          isLivenessActive={isLivenessActive}
          blinkFlash={blinkFlash}
          leftEar={leftEarVal}
          rightEar={rightEarVal}
          ear={currentEAR}
          headTilt={headTilt}
          videoRef={videoRef}
          fullFaceValidation={fullFaceValidation}
        />

        {/* Oval Alignment Guide */}
        <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
          <div
            className={`h-[86%] aspect-[3/4] w-auto max-w-[80%] rounded-[50%] border-2 transition-all duration-300 ${
              blinkFlash
                ? 'border-emerald-400 shadow-[0_0_40px_rgba(52,211,153,0.8)] scale-105'
                : facePresent
                ? 'border-emerald-400/90 shadow-[0_0_25px_rgba(52,211,153,0.4)]'
                : 'border-dashed border-blue-400/60'
            }`}
          />
        </div>

        {/* Matching Overlay */}
        {status === 'matching' && (
          <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-slate-950/85 backdrop-blur-sm p-6 text-center space-y-4">
            <RefreshCw className="w-12 h-12 text-blue-400 animate-spin" />
            <h3 className="text-xl font-bold text-white">
              {isUrdu ? 'تصدیق جاری ہے...' : 'Verifying Voter...'}
            </h3>
          </div>
        )}

      </div>

      {/* Primary Action Button Below Viewport */}
      <div className="w-full max-w-md flex flex-col items-center space-y-3">
        <button
          id="verify-face-btn"
          onClick={handleVerify}
          disabled={isLivenessActive || status === 'matching' || !facePresent}
          className={`w-full min-h-[68px] py-4 px-6 rounded-2xl font-black text-xl sm:text-2xl flex items-center justify-center space-x-3 shadow-xl transition-all cursor-pointer ${
            isLivenessActive || status === 'matching'
              ? 'bg-blue-600 text-white cursor-wait opacity-90'
              : !facePresent
              ? isLight
                ? 'bg-slate-200 text-slate-400 cursor-not-allowed border border-slate-300'
                : 'bg-slate-800 text-slate-500 cursor-not-allowed border border-slate-700'
              : 'bg-gradient-to-r from-emerald-600 via-teal-600 to-blue-600 hover:from-emerald-500 hover:via-teal-500 hover:to-blue-500 text-white shadow-emerald-500/30 hover:scale-105 active:scale-95 border border-emerald-300'
          }`}
        >
          {isLivenessActive || status === 'matching' ? (
            <>
              <RefreshCw className="w-5 h-5 animate-spin" />
              <span>{isUrdu ? 'تصدیق ہو رہی ہے...' : 'Verifying...'}</span>
            </>
          ) : (
            <>
              <ShieldCheck className="w-7 h-7" />
              <span>{L('Verify & Proceed', 'شناخت کی تصدیق کریں', 'تایید کړئ او پرمخ لاړ شئ')}</span>
            </>
          )}
        </button>
      </div>

      {/* RESULT MODALS */}

      {/* 1. MATCH FOUND MODAL */}
      {status === 'match_found' && matchedVoter && (
        <div
          id="match-found-modal-backdrop"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in"
        >
          <div
            className={`w-full max-w-md rounded-3xl p-6 sm:p-8 border-4 text-center shadow-2xl transition-all ${
              isLight
                ? 'bg-white border-emerald-500 text-slate-900 shadow-emerald-200/80'
                : 'bg-slate-900 border-emerald-400 text-white shadow-[0_0_50px_rgba(52,211,153,0.3)]'
            }`}
          >
            <div className="w-16 h-16 sm:w-20 sm:h-20 mx-auto mb-4 rounded-2xl bg-emerald-100 dark:bg-emerald-950 border-2 border-emerald-500 flex items-center justify-center text-emerald-600 dark:text-emerald-400 shadow-lg">
              <CheckCircle2 className="w-10 h-10 sm:w-12 sm:h-12" />
            </div>

            <h2 className="text-xl sm:text-2xl font-black font-display">
              {isUrdu ? 'ووٹر کی تصدیق ہو گئی' : 'Voter Verified'}
            </h2>

            <div className="text-2xl sm:text-3xl font-black text-emerald-600 dark:text-emerald-400 my-4">
              {matchedVoter.name}
            </div>

            <div className="mt-6 flex flex-col space-y-3">
              <button
                id="proceed-to-ballot-btn"
                onClick={() => onProceedToBallot(matchedVoter, ballotToken)}
                className="w-full py-4 px-6 rounded-2xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-black text-base sm:text-lg shadow-xl flex items-center justify-center space-x-2 transition cursor-pointer transform hover:scale-105 active:scale-95"
              >
                <Vote className="w-6 h-6" />
                <span>{isUrdu ? 'بیلٹ پیپر کھولیں' : 'Proceed to Vote'}</span>
              </button>

              <button
                onClick={handleReset}
                className={`py-2.5 rounded-2xl font-bold text-xs sm:text-sm border transition cursor-pointer ${
                  isLight
                    ? 'bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300'
                    : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                }`}
              >
                {isUrdu ? 'منسوخ' : 'Cancel'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 2. ALREADY VOTED MODAL */}
      {status === 'already_voted' && matchedVoter && (
        <div
          id="already-voted-modal-backdrop"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in"
        >
          <div
            className={`w-full max-w-md rounded-3xl p-6 sm:p-8 border-4 text-center shadow-2xl transition-all ${
              isLight
                ? 'bg-white border-rose-500 text-slate-900 shadow-rose-200/80'
                : 'bg-slate-900 border-rose-500 text-white shadow-[0_0_50px_rgba(244,63,94,0.3)]'
            }`}
          >
            <div className="w-16 h-16 sm:w-20 sm:h-20 mx-auto mb-4 rounded-2xl bg-rose-100 dark:bg-rose-950 border-2 border-rose-500 flex items-center justify-center text-rose-600 dark:text-rose-400 shadow-lg">
              <Lock className="w-10 h-10 sm:w-12 sm:h-12" />
            </div>

            <h2 className="text-xl sm:text-2xl font-black font-display text-rose-600 dark:text-rose-400">
              {L('You already voted', 'آپ ووٹ ڈال چکے ہیں', 'تاسو رایه ورکړې ده')}
            </h2>

            <div className="text-xl font-bold my-3">{matchedVoter.name}</div>
            <p className="text-base font-semibold opacity-80">{L('One person, one vote. If this is wrong, please see the officer.', 'ایک شخص، ایک ووٹ۔ اگر یہ غلط ہے تو افسر سے ملیں۔', 'یو کس، یوه رایه۔ که غلط وي، له افسر سره وګورئ۔')}</p>
            <div className="mt-6">
              <button
                onClick={handleBackToKiosk}
                className="w-full py-3.5 px-6 rounded-2xl bg-rose-600 hover:bg-rose-500 text-white font-black text-sm sm:text-base shadow-lg transition cursor-pointer"
              >
                {isUrdu ? 'واپس جائیں' : 'Back to Kiosk'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 3. NOT REGISTERED MODAL */}
      {(status === 'not_registered' || status === 'match_error') && (
        <div
          id="not-registered-modal-backdrop"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in"
        >
          <div
            className={`w-full max-w-md rounded-3xl p-6 sm:p-8 border-4 text-center shadow-2xl transition-all ${
              isLight
                ? 'bg-white border-amber-500 text-slate-900 shadow-amber-200/80'
                : 'bg-slate-900 border-amber-500 text-white shadow-[0_0_50px_rgba(245,158,11,0.3)]'
            }`}
          >
            <div className="w-16 h-16 sm:w-20 sm:h-20 mx-auto mb-4 rounded-2xl bg-amber-100 dark:bg-amber-950 border-2 border-amber-500 flex items-center justify-center text-amber-600 dark:text-amber-400 shadow-lg">
              <UserX className="w-10 h-10 sm:w-12 sm:h-12" />
            </div>

            <h2 className="text-xl sm:text-2xl font-black font-display text-amber-600 dark:text-amber-400">
              {status === 'match_error' ? L('We could not check the list', 'فہرست چیک نہیں ہو سکی', 'لیست ونه کتل شو') : L('Your name is not in the list', 'آپ کا نام فہرست میں نہیں ہے', 'ستاسو نوم په لیست کې نشته')}
            </h2>

            <p className="text-base sm:text-lg font-bold opacity-80 mt-2">
              {status === 'match_error' ? L('Please tap Retry, or ask the officer for help. Do not register again.', 'دوبارہ کوشش کریں یا افسر سے مدد لیں۔ دوبارہ رجسٹر نہ کریں۔', 'بیا هڅه وکړئ یا له افسر څخه مرسته وغواړئ۔') : L('Register first. Then vote.', 'پہلے رجسٹر کریں۔ پھر ووٹ ڈالیں۔', 'لومړی ثبت کړئ۔ بیا رایه ورکړئ۔')}
            </p>
            <div className="mt-6 flex flex-col space-y-3">
              <button
                onClick={onGoToEnroll}
                className="w-full min-h-[64px] py-4 px-6 rounded-2xl bg-gradient-to-r from-amber-600 to-orange-600 hover:from-amber-500 hover:to-orange-500 text-white font-black text-lg sm:text-xl shadow-lg flex items-center justify-center space-x-2 transition cursor-pointer"
              >
                <UserPlus className="w-7 h-7" />
                <span>{L('Register New Voter', 'نیا ووٹر رجسٹر کریں', 'نوی رایه ورکوونکی ثبت کړئ')}</span>
              </button>

              <button
                onClick={handleReset}
                className="w-full min-h-[60px] py-3.5 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-lg shadow-lg flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <RefreshCw className="w-6 h-6" />
                <span>{L('Retry', 'دوبارہ کوشش کریں', 'بیا هڅه وکړئ')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 4. PENDING APPROVAL MODAL */}
      {status === 'pending_approval' && matchedVoter && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in">
          <div className={`w-full max-w-md rounded-3xl p-6 sm:p-8 border-4 text-center shadow-2xl ${isLight ? 'bg-white border-amber-500 text-slate-900' : 'bg-slate-900 border-amber-500 text-white'}`}>
            <h2 className="text-xl sm:text-2xl font-black font-display text-amber-600 dark:text-amber-400">
              {isUrdu ? 'رجسٹریشن منظوری کے منتظر ہے' : 'Registration Pending Approval'}
            </h2>
            <div className="text-xl font-bold my-3">{matchedVoter.name}</div>
            <p className="text-sm opacity-80">
              {isUrdu
                ? 'آپ کی رجسٹریشن ابھی افسر کی منظوری کے منتظر ہے۔ منظوری کے بعد ہی ووٹ ڈالا جا سکتا ہے۔'
                : 'Your registration is still awaiting officer approval. Voting opens after approval.'}
            </p>
            <div className="mt-6">
              <button onClick={handleBackToKiosk} className="w-full py-3.5 px-6 rounded-2xl bg-amber-600 hover:bg-amber-700 text-white font-black text-sm sm:text-base shadow-lg transition cursor-pointer">
                {isUrdu ? 'واپس جائیں' : 'Back to Kiosk'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 5. REGISTRATION REJECTED MODAL */}
      {status === 'registration_rejected' && matchedVoter && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in">
          <div className={`w-full max-w-md rounded-3xl p-6 sm:p-8 border-4 text-center shadow-2xl ${isLight ? 'bg-white border-rose-500 text-slate-900' : 'bg-slate-900 border-rose-500 text-white'}`}>
            <h2 className="text-xl sm:text-2xl font-black font-display text-rose-600 dark:text-rose-400">
              {isUrdu ? 'رجسٹریشن مسترد کر دی گئی' : 'Registration Rejected'}
            </h2>
            <div className="text-xl font-bold my-3">{matchedVoter.name}</div>
            <p className="text-sm opacity-80">
              {isUrdu
                ? 'یہ رجسٹریشن مسترد کر دی گئی ہے، اس لیے ووٹ نہیں ڈالا جا سکتا۔ افسر سے رابطہ کریں۔'
                : 'This registration was rejected, so voting is not allowed. Please contact the presiding officer.'}
            </p>
            <div className="mt-6">
              <button onClick={handleBackToKiosk} className="w-full py-3.5 px-6 rounded-2xl bg-rose-600 hover:bg-rose-500 text-white font-black text-sm sm:text-base shadow-lg transition cursor-pointer">
                {isUrdu ? 'واپس جائیں' : 'Back to Kiosk'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 6. FACE NOT CLEAR — simple words, big Retry */}
      {status === 'liveness_failed' && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in">
          <div className={`w-full max-w-md rounded-3xl p-6 sm:p-8 border-4 text-center shadow-2xl ${isLight ? 'bg-white border-rose-500 text-slate-900' : 'bg-slate-900 border-rose-500 text-white'}`}>
            <div className="w-20 h-20 mx-auto mb-4 rounded-full bg-rose-100 dark:bg-rose-950 border-2 border-rose-500 flex items-center justify-center text-rose-600 dark:text-rose-400">
              <Eye className="w-11 h-11" />
            </div>
            <h2 className="text-2xl sm:text-3xl font-black font-display text-rose-600 dark:text-rose-400">
              {L('Face not clear', 'چہرہ واضح نہیں ہے', 'مخ روښانه نه دی')}
            </h2>
            <p className="text-lg sm:text-xl font-bold mt-3 leading-relaxed">
              {L(
                'Blink your eyes. Move your head a little.',
                'پلک جھپکائیں۔ سر تھوڑا ہلائیں۔',
                'سترګې وپړکوئ۔ سر لږ وخوځوئ۔'
              )}
            </p>
            <div className="mt-6">
              <button onClick={handleReset} className="w-full min-h-[68px] py-4 px-6 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xl sm:text-2xl shadow-xl flex items-center justify-center gap-2 transition cursor-pointer active:scale-[0.98]">
                <RefreshCw className="w-7 h-7" />
                <span>{L('Retry', 'دوبارہ کوشش کریں', 'بیا هڅه وکړئ')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
