import React, { useState } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import { setAdminPin } from '../services/adminAuth';
import type { Voter } from '../types';

/**
 * Officer Override — legitimate stage safety (Ctrl+Shift+O).
 * The shortcut only opens this PIN prompt; it never bypasses anything.
 * After the officer PIN, the officer picks the voter from the roll and
 * a reason (camera failure / face not matching / accessibility). The
 * backend issues a normal single-use ballot token and audit-logs
 * 'officer_override'. Screen says OFFICER VERIFIED — never face verified.
 */
const REASONS = [
  { code: 'camera_failure', label: 'Camera failure' },
  { code: 'face_not_matching', label: 'Face not matching' },
  { code: 'accessibility', label: 'Accessibility' },
] as const;

export const OfficerOverrideModal: React.FC<{
  onClose: () => void;
  onSuccess: (voter: Voter, ballotToken: string) => void;
}> = ({ onClose, onSuccess }) => {
  const [pin, setPin] = useState('');
  const [pinOk, setPinOk] = useState(false);
  const [voters, setVoters] = useState<any[]>([]);
  const [voterId, setVoterId] = useState<number | null>(null);
  const [reason, setReason] = useState<string>('camera_failure');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const unlock = async () => {
    setBusy(true); setError(null);
    try {
      const res = await fetch('/api/admin/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: pin.trim() }),
      });
      if (!res.ok) throw new Error('Wrong officer PIN.');
      setAdminPin(pin.trim());
      const roll = await fetch('/api/voters', { headers: { 'x-admin-pin': pin.trim() } });
      const data = await roll.json().catch(() => ({}));
      if (!roll.ok) throw new Error(data.error || 'Could not load the voter roll.');
      setVoters(data.voters || []);
      setPinOk(true);
    } catch (e: any) { setError(e.message || 'PIN check failed.'); }
    finally { setBusy(false); }
  };

  const confirm = async () => {
    if (!voterId) { setError('Select the voter from the roll first.'); return; }
    setBusy(true); setError(null);
    try {
      const res = await fetch('/api/admin/officer-override', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-pin': pin.trim() },
        body: JSON.stringify({ voterId, reason }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Officer override refused.');
      onSuccess(data.voter as Voter, data.ballotToken);
    } catch (e: any) { setError(e.message || 'Officer override failed.'); }
    finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-[90] bg-black/70 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Officer override">
      <div className="w-full max-w-lg rounded-3xl bg-white text-slate-900 shadow-2xl p-6 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="w-12 h-12 rounded-2xl bg-amber-500 text-white flex items-center justify-center"><ShieldAlert className="w-7 h-7" /></span>
            <div>
              <h2 className="text-2xl font-black leading-tight">Officer Override</h2>
              <p className="text-sm font-bold text-amber-700">Officer Verified — NOT face verified. This is recorded in the audit log.</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="min-h-[44px] min-w-[44px] rounded-xl bg-slate-100 hover:bg-slate-200 flex items-center justify-center cursor-pointer"><X className="w-6 h-6" /></button>
        </div>

        {error && <p className="mt-4 rounded-xl bg-rose-50 border border-rose-300 text-rose-800 font-bold px-4 py-3" role="alert">{error}</p>}

        {!pinOk ? (
          <div className="mt-5">
            <label className="block text-sm font-black mb-2" htmlFor="override-pin">Officer PIN</label>
            <input id="override-pin" type="password" inputMode="numeric" autoFocus value={pin}
              onChange={(e) => setPin(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') unlock(); }}
              className="w-full min-h-[56px] rounded-2xl border-2 border-slate-300 px-4 text-2xl font-black tracking-widest" />
            <button type="button" disabled={busy || !pin.trim()} onClick={unlock}
              className="mt-4 w-full min-h-[60px] rounded-2xl bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white text-xl font-black cursor-pointer">
              {busy ? 'Checking…' : 'Unlock with officer PIN'}
            </button>
          </div>
        ) : (
          <div className="mt-5">
            <p className="text-sm font-black mb-2">1. Select voter from the roll</p>
            <div className="space-y-2 max-h-56 overflow-y-auto">
              {voters.length === 0 && <p className="font-bold text-slate-500">No voters enrolled yet.</p>}
              {voters.map((v) => {
                const blocked = v.has_voted || v.approval_status !== 'approved';
                return (
                  <button key={v.id} type="button" disabled={blocked} onClick={() => setVoterId(v.id)}
                    className={`w-full min-h-[52px] text-left px-4 rounded-2xl border-2 font-bold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${voterId === v.id ? 'border-amber-600 bg-amber-50' : 'border-slate-200 bg-white'}`}>
                    {v.name}
                    <span className="block text-xs font-bold text-slate-500">
                      {v.has_voted ? 'Already voted — cannot override' : v.approval_status !== 'approved' ? 'Suspended — cannot override' : (v.cnic || '')}
                    </span>
                  </button>
                );
              })}
            </div>
            <p className="text-sm font-black mt-5 mb-2">2. Reason</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {REASONS.map((r) => (
                <button key={r.code} type="button" onClick={() => setReason(r.code)}
                  className={`min-h-[52px] px-3 rounded-2xl border-2 font-black cursor-pointer ${reason === r.code ? 'border-amber-600 bg-amber-50' : 'border-slate-200'}`}>
                  {r.label}
                </button>
              ))}
            </div>
            <button type="button" disabled={busy || !voterId} onClick={confirm}
              className="mt-5 w-full min-h-[64px] rounded-2xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xl font-black cursor-pointer">
              {busy ? 'Issuing ballot…' : 'Officer Verified — open ballot'}
            </button>
            <p className="mt-3 text-xs font-bold text-slate-500">The voter then votes normally. The audit log records who was overridden and why.</p>
          </div>
        )}
      </div>
    </div>
  );
};
