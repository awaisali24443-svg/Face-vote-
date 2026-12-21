import React, { useState, useEffect, Suspense, lazy } from 'react';
import { Vote } from 'lucide-react';
import { Header, type KioskLanguage } from './components/Header';
import { BottomNav } from './components/BottomNav';
import { CheckInView } from './components/CheckInView';
import { OfficerOverrideModal } from './components/OfficerOverrideModal';
import { loadFaceApiModels } from './services/faceApi';
import { isDeviceMode, removeCachedDummyVoters } from './services/deviceMode';
import { Voter } from './types';
import { useTheme } from './context/ThemeContext';
import { useLanguage } from './context/LanguageContext';
import type { AdminTab } from './components/AdminView';

// Heavy screens load on demand (separate chunks) so the home screen —
// the first thing a voter/officer sees — starts as fast as possible.
// Ballot loads while the face check runs; Admin/Results load on tap.
const BallotView = lazy(() =>
  import('./components/BallotView').then((m) => ({ default: m.BallotView }))
);
const PublicResultsBallotView = lazy(() =>
  import('./components/PublicResultsBallotView').then((m) => ({ default: m.PublicResultsBallotView }))
);
const AdminView = lazy(() =>
  import('./components/AdminView').then((m) => ({ default: m.AdminView }))
);

const ViewLoader: React.FC<{ lang?: KioskLanguage }> = ({ lang = 'en' }) => (
  <div className="w-full flex flex-col items-center justify-center py-24" role="status" aria-label="Loading">
    <div className="w-16 h-16 rounded-3xl bg-gradient-to-br from-emerald-500 to-teal-600 shadow-xl shadow-emerald-600/25 flex items-center justify-center animate-pulse">
      <Vote className="w-8 h-8 text-white" />
    </div>
    <p className="mt-4 text-sm font-semibold opacity-80">
      {lang === 'ps' ? 'بارېږي…' : lang === 'ur' ? 'لوڈ ہو رہا ہے…' : 'Loading…'}
    </p>
  </div>
);

export default function App() {
  const { isLight } = useTheme();
  const { language, setLanguage } = useLanguage();
  // Pashto (partial) overlay: key kiosk strings only; the shared
  // LanguageContext stays 'ur' underneath, giving RTL layout and an
  // Urdu fallback for untranslated screens (Admin, Ballot, Results).
  const [isPashto, setIsPashto] = useState<boolean>(() => {
    try { return localStorage.getItem('facevote_kiosk_lang') === 'ps'; } catch { return false; }
  });
  const kioskLanguage: KioskLanguage = isPashto ? 'ps' : language;

  useEffect(() => {
    try { localStorage.setItem('facevote_kiosk_lang', isPashto ? 'ps' : language); } catch { /* private mode */ }
    if (isPashto) {
      if (language !== 'ur') setLanguage('ur');
      // LanguageContext sets lang='ur'/dir='rtl'; relabel as Pashto for
      // screen readers after its effect has run. RTL already correct.
      const raf = requestAnimationFrame(() => {
        document.documentElement.lang = 'ps';
        document.documentElement.dir = 'rtl';
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [isPashto, language, setLanguage]);

  // EN -> Urdu -> Pashto (partial) -> EN
  const cycleLanguage = () => {
    if (isPashto) {
      setIsPashto(false);
      setLanguage('en');
    } else if (language === 'en') {
      setLanguage('ur');
    } else {
      setIsPashto(true); // context already 'ur': RTL + Urdu fallback
    }
  };
  const [currentTab, setCurrentTab] = useState<'checkin' | 'results' | 'admin'>('checkin');
  const [adminSubTab, setAdminSubTab] = useState<AdminTab>('enrollment');
  const [activeBallotVoter, setActiveBallotVoter] = useState<Voter | null>(null);
  const [ballotToken, setBallotToken] = useState<string | null>(null);
  const [voteRecordedMessage, setVoteRecordedMessage] = useState<string | null>(null);
  // Stage safety (legitimate, labelled — no secret fake-result shortcut):
  // Ctrl+Shift+O = Officer Override PIN prompt; Ctrl+Shift+D = DEMO MODE.
  const [demoMode, setDemoMode] = useState<boolean>(false);
  const [overrideOpen, setOverrideOpen] = useState<boolean>(false);
  const [officerVerified, setOfficerVerified] = useState<boolean>(false);

  // Pre-load face models when the browser is idle, so first paint of the
  // kiosk is not competing with a ~7 MB model download.
  useEffect(() => {
    const load = () => loadFaceApiModels().catch((err) => console.warn('Model initialization notice:', err));
    const ric = (window as any).requestIdleCallback as undefined | ((cb: () => void, o?: object) => number);
    if (ric) { const id = ric(load, { timeout: 4000 }); return () => (window as any).cancelIdleCallback?.(id); }
    const t = setTimeout(load, 1500); return () => clearTimeout(t);
  }, []);
  useEffect(() => { window.scrollTo(0, 0); }, [currentTab, activeBallotVoter]);

  // Preload Admin/Results lazy chunks on idle AFTER home first paint, so
  // tapping Admin opens instantly without slowing the kiosk home screen.
  useEffect(() => {
    const preload = () => {
      import('./components/AdminView').catch(() => {});
      import('./components/PublicResultsBallotView').catch(() => {});
    };
    const ric = (window as any).requestIdleCallback as undefined | ((cb: () => void, o?: object) => number);
    if (ric) { const id = ric(preload, { timeout: 6000 }); return () => (window as any).cancelIdleCallback?.(id); }
    const t = setTimeout(preload, 3000); return () => clearTimeout(t);
  }, []);

  // Auto-return home after a vote: handleVoteComplete already lands on
  // the kiosk; clear the success banner after 8 s so the next voter
  // gets a clean home screen with nobody needing to tap anything.
  useEffect(() => {
    if (!voteRecordedMessage) return;
    const t = setTimeout(() => setVoteRecordedMessage(null), 8000);
    return () => clearTimeout(t);
  }, [voteRecordedMessage]);

  // No dummy voters: the roll starts empty and the officer enrolls real
  // voters manually. Remove any dummy records left by the earlier demo build.
  useEffect(() => {
    if (isDeviceMode()) removeCachedDummyVoters();
  }, []);

  // Handler to enter the secret ballot screen after successful check-in
  const handleProceedToBallot = (voter: Voter, token?: string | null) => {
    setOfficerVerified(false);
    setActiveBallotVoter(voter);
    setBallotToken(token || null);
  };

  // Officer Override success: normal ballot flow, clearly officer-verified.
  const handleOfficerOverride = (voter: Voter, token: string) => {
    setOverrideOpen(false);
    setOfficerVerified(true);
    setActiveBallotVoter(voter);
    setBallotToken(token);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || !e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === 'o') { e.preventDefault(); setOverrideOpen(true); }
      if (key === 'd') {
        e.preventDefault();
        // DEMO MODE cannot be toggled while a ballot is open: the
        // banner/watermark can never be hidden mid-vote, and a real
        // ballot can never be quietly turned into a simulation.
        if (!activeBallotVoter) setDemoMode((d) => !d);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeBallotVoter]);

  // Handler when ballot is officially submitted
  const handleVoteComplete = (message: string) => {
    setActiveBallotVoter(null);
    setBallotToken(null);
    setOfficerVerified(false);
    setCurrentTab('checkin');
    setVoteRecordedMessage(message);
  };

  // Cancel ballot
  const handleCancelBallot = () => {
    setActiveBallotVoter(null);
    setBallotToken(null);
    setOfficerVerified(false);
  };

  const handleOpenEnrollmentDesk = () => {
    setAdminSubTab('enrollment');
    setCurrentTab('admin');
  };

  return (
    <div
      className={`fv-shell min-h-screen flex flex-col font-sans relative overflow-x-hidden transition-colors duration-300 ${
        isLight
          ? 'text-blue-950 selection:bg-blue-600 selection:text-white'
          : 'text-slate-100 selection:bg-blue-500 selection:text-white'
      }`}
    >
      {/* Top app bar */}
      <Header
        kioskLanguage={kioskLanguage}
        onCycleLanguage={cycleLanguage}
        onBrandClick={() => {
          setActiveBallotVoter(null);
          setBallotToken(null);
          setCurrentTab('checkin');
        }}
      />

      {/* Main Content Area — bottom padding clears the floating bottom nav */}
      <main className={`flex-1 flex flex-col items-center justify-start p-2 sm:p-4 md:p-6 w-full relative z-10 ${activeBallotVoter ? '' : 'pb-28'}`}>
        {/* If an eligible voter has checked in and is on the ballot screen */}
        {activeBallotVoter ? (
          <div key="ballot" className="fv-view w-full flex flex-col items-center">
            <Suspense fallback={<ViewLoader lang={kioskLanguage} />}>
              <BallotView
                voter={activeBallotVoter}
                ballotToken={ballotToken}
                demoMode={demoMode}
                officerVerified={officerVerified}
                onVoteComplete={handleVoteComplete}
                onCancel={handleCancelBallot}
              />
            </Suspense>
          </div>
        ) : (
          <div key={currentTab} className="fv-view w-full flex flex-col items-center">
            {currentTab === 'checkin' && (
              <CheckInView
                kioskLanguage={kioskLanguage}
                onProceedToBallot={handleProceedToBallot}
                onGoToEnroll={handleOpenEnrollmentDesk}
                onViewResults={() => setCurrentTab('results')}
                lastVoteRecordedMessage={voteRecordedMessage}
                onClearVoteMessage={() => setVoteRecordedMessage(null)}
              />
            )}

            {currentTab === 'results' && (
              <Suspense fallback={<ViewLoader lang={kioskLanguage} />}>
                <PublicResultsBallotView
                  onGoToKiosk={() => setCurrentTab('checkin')}
                />
              </Suspense>
            )}

            {currentTab === 'admin' && (
              <Suspense fallback={<ViewLoader lang={kioskLanguage} />}>
                <AdminView
                  initialSubTab={adminSubTab}
                  onGoToKiosk={() => setCurrentTab('checkin')}
                />
              </Suspense>
            )}
          </div>
        )}
      </main>

      {/* Bottom navigation (Android pattern) — hidden while a ballot is open */}
      {demoMode && (
        <>
          <div className="fixed top-0 inset-x-0 z-[80] bg-amber-400 text-amber-950 text-center font-black text-base sm:text-lg py-2 px-4 border-b-4 border-amber-600" role="status">
            DEMO MODE — practice rehearsal only. No real ballot is cast. (Ctrl+Shift+D to exit when no ballot is open)
          </div>
          <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-[70] flex items-center justify-center overflow-hidden">
            <span className="rotate-[-24deg] text-[18vw] font-black tracking-widest text-amber-500/15 select-none whitespace-nowrap">DEMO MODE</span>
          </div>
        </>
      )}
      {overrideOpen && (
        <OfficerOverrideModal onClose={() => setOverrideOpen(false)} onSuccess={handleOfficerOverride} />
      )}
      {!activeBallotVoter && (
        <BottomNav
          currentTab={currentTab}
          adminSubTab={adminSubTab}
          onSelectTab={(tab, subTab) => {
            setActiveBallotVoter(null);
            setBallotToken(null);
            if (subTab) setAdminSubTab(subTab);
            setCurrentTab(tab);
          }}
        />
      )}
    </div>
  );
}
