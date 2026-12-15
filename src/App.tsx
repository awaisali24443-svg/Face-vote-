import React, { useState, useEffect, Suspense, lazy } from 'react';
import { Vote } from 'lucide-react';
import { Header } from './components/Header';
import { BottomNav } from './components/BottomNav';
import { CheckInView } from './components/CheckInView';
import { loadFaceApiModels } from './services/faceApi';
import { isDeviceMode, removeCachedDummyVoters } from './services/deviceMode';
import { Voter } from './types';
import { useTheme } from './context/ThemeContext';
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

const ViewLoader: React.FC = () => (
  <div className="w-full flex flex-col items-center justify-center py-24" role="status" aria-label="Loading">
    <div className="w-16 h-16 rounded-3xl bg-gradient-to-br from-emerald-500 to-teal-600 shadow-xl shadow-emerald-600/25 flex items-center justify-center animate-pulse">
      <Vote className="w-8 h-8 text-white" />
    </div>
    <p className="mt-4 text-sm font-semibold opacity-80">Loading…</p>
  </div>
);

export default function App() {
  const { isLight } = useTheme();
  const [currentTab, setCurrentTab] = useState<'checkin' | 'results' | 'admin'>('checkin');
  const [adminSubTab, setAdminSubTab] = useState<AdminTab>('enrollment');
  const [activeBallotVoter, setActiveBallotVoter] = useState<Voter | null>(null);
  const [ballotToken, setBallotToken] = useState<string | null>(null);
  const [voteRecordedMessage, setVoteRecordedMessage] = useState<string | null>(null);

  // Pre-load face models when the browser is idle, so first paint of the
  // kiosk is not competing with a ~7 MB model download.
  useEffect(() => {
    const load = () => loadFaceApiModels().catch((err) => console.warn('Model initialization notice:', err));
    const ric = (window as any).requestIdleCallback as undefined | ((cb: () => void, o?: object) => number);
    if (ric) { const id = ric(load, { timeout: 4000 }); return () => (window as any).cancelIdleCallback?.(id); }
    const t = setTimeout(load, 1500); return () => clearTimeout(t);
  }, []);
  useEffect(() => { window.scrollTo(0, 0); }, [currentTab, activeBallotVoter]);

  // No dummy voters: the roll starts empty and the officer enrolls real
  // voters manually. Remove any dummy records left by the earlier demo build.
  useEffect(() => {
    if (isDeviceMode()) removeCachedDummyVoters();
  }, []);

  // Handler to enter the secret ballot screen after successful check-in
  const handleProceedToBallot = (voter: Voter, token?: string | null) => {
    setActiveBallotVoter(voter);
    setBallotToken(token || null);
  };

  // Handler when ballot is officially submitted
  const handleVoteComplete = (message: string) => {
    setActiveBallotVoter(null);
    setBallotToken(null);
    setCurrentTab('checkin');
    setVoteRecordedMessage(message);
  };

  // Cancel ballot
  const handleCancelBallot = () => {
    setActiveBallotVoter(null);
    setBallotToken(null);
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
            <Suspense fallback={<ViewLoader />}>
              <BallotView
                voter={activeBallotVoter}
                ballotToken={ballotToken}
                onVoteComplete={handleVoteComplete}
                onCancel={handleCancelBallot}
              />
            </Suspense>
          </div>
        ) : (
          <div key={currentTab} className="fv-view w-full flex flex-col items-center">
            {currentTab === 'checkin' && (
              <CheckInView
                onProceedToBallot={handleProceedToBallot}
                onGoToEnroll={handleOpenEnrollmentDesk}
                onViewResults={() => setCurrentTab('results')}
                lastVoteRecordedMessage={voteRecordedMessage}
                onClearVoteMessage={() => setVoteRecordedMessage(null)}
              />
            )}

            {currentTab === 'results' && (
              <Suspense fallback={<ViewLoader />}>
                <PublicResultsBallotView
                  onGoToKiosk={() => setCurrentTab('checkin')}
                />
              </Suspense>
            )}

            {currentTab === 'admin' && (
              <Suspense fallback={<ViewLoader />}>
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
