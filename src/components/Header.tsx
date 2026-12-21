import React from 'react';
import { ScanFace, Sun, Moon, Languages } from 'lucide-react';
import { cyberSound } from '../services/soundEffects';
import { useTheme } from '../context/ThemeContext';
import { useLanguage } from '../context/LanguageContext';

export type KioskLanguage = 'en' | 'ur';

/** Voice prompts are optional, default OFF (clean silent demo). */
export const VOICE_SETTING_KEY = 'facevote_voice_enabled';
export function isVoiceEnabled(): boolean {
  try { return localStorage.getItem(VOICE_SETTING_KEY) === '1'; } catch { return false; }
}
export function setVoiceEnabled(on: boolean): void {
  try { localStorage.setItem(VOICE_SETTING_KEY, on ? '1' : '0'); } catch { /* private mode */ }
  try { window.dispatchEvent(new Event('facevote-voice-changed')); } catch { /* no-op */ }
  if (!on) { try { window.speechSynthesis?.cancel(); } catch { /* no-op */ } }
}

/**
 * Speak a prompt in the selected language, only when a matching voice
 * exists. No autoplay anywhere — callers invoke this from a tap.
 * Fails silently (no voice / no speechSynthesis / any error).
 */
export function speakKioskPrompt(text: string, lang: KioskLanguage): void {
  try {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const synth = window.speechSynthesis;
    if (!isVoiceEnabled()) return;
    const prefix = lang === 'ur' ? 'ur' : 'en';
    const voices = synth.getVoices();
    const voice = voices.find((v) => v.lang.toLowerCase().startsWith(prefix));
    // Voices known but none for this language: stay silent rather than
    // garble Urdu through an English voice. An empty voice list
    // just means the browser has not loaded voices yet — let it pick.
    if (!voice && voices.length > 0 && lang !== 'en') return;
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = lang === 'ur' ? 'ur-PK' : 'en-US';
    if (voice) utterance.voice = voice;
    utterance.rate = 0.95;
    synth.speak(utterance);
  } catch {
    // Audio prompts are an aid, never a blocker.
  }
}

interface HeaderProps {
  onBrandClick: () => void;
  /** Effective kiosk language (owned by App). */
  kioskLanguage?: KioskLanguage;
  /** Toggle English / Urdu. */
  onCycleLanguage?: () => void;
}

/**
 * Slim top app bar (Android pattern): brand on the left, language and
 * theme controls on the right. Section navigation lives in the bottom
 * navigation bar — see BottomNav.
 */
export const Header: React.FC<HeaderProps> = ({ onBrandClick, kioskLanguage, onCycleLanguage }) => {
  const { isLight, toggleTheme } = useTheme();
  const { isUrdu, toggleLanguage } = useLanguage();
  const lang: KioskLanguage = kioskLanguage ?? (isUrdu ? 'ur' : 'en');

  return (
    <header
      id="main-app-header"
      className={`sticky top-0 z-40 border-b shadow-sm transition-colors duration-300 ${
        isLight
          ? 'border-slate-200/80 bg-white/80 backdrop-blur-xl'
          : 'border-slate-800/80 bg-slate-950/75 backdrop-blur-xl'
      }`}
    >
      <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between h-14 gap-2">
          {/* Brand */}
          <button
            id="header-brand-icon-btn"
            onClick={() => {
              cyberSound.playClick();
              onBrandClick();
            }}
            className="flex items-center gap-2.5 text-left cursor-pointer min-h-[48px]"
          >
            <div
              className="h-10 w-10 rounded-xl flex items-center justify-center shrink-0 bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-lg shadow-emerald-600/25"
            >
              <ScanFace className="w-5 h-5" />
            </div>
            <div>
              <div
                className={`text-base font-black tracking-tight leading-tight ${
                  isLight ? 'text-slate-900' : 'text-white'
                }`}
              >
                FaceVote
              </div>
              <div className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 flex items-center gap-1 leading-tight">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                <span>{isUrdu ? 'محفوظ و شفاف ووٹنگ' : 'Secure & Transparent'}</span>
              </div>
            </div>
          </button>

          {/* Language & theme */}
          <div className="flex items-center gap-1.5">
            <button
              id="lang-toggle-btn"
              onClick={() => {
                cyberSound.playClick();
                if (onCycleLanguage) onCycleLanguage();
                else toggleLanguage();
              }}
              aria-label={lang === 'en' ? 'Language: English. Tap for Urdu' : 'Language: Urdu. Tap for English'}
              className={`min-h-[48px] px-4 rounded-full border-2 font-black text-sm transition cursor-pointer flex items-center gap-1.5 ${
                lang !== 'en'
                  ? 'bg-emerald-600 text-white border-emerald-500'
                  : isLight
                  ? 'bg-slate-100 border-slate-300 text-slate-900 hover:bg-slate-200'
                  : 'bg-slate-900 border-slate-700 text-slate-100 hover:bg-slate-800'
              }`}
            >
              <Languages className="w-5 h-5" />
              <span>{isUrdu ? 'اردو' : 'EN'}</span>
            </button>

            <button
              id="theme-toggle-btn"
              onClick={() => {
                cyberSound.playClick();
                toggleTheme();
              }}
              aria-label="Theme Toggle"
              className={`w-11 h-11 rounded-full border transition cursor-pointer flex items-center justify-center ${
                isLight
                  ? 'bg-slate-100 border-slate-300 text-slate-800 hover:bg-slate-200'
                  : 'bg-slate-900 border-slate-700 text-amber-400 hover:bg-slate-800'
              }`}
            >
              {isLight ? <Moon className="w-5 h-5" /> : <Sun className="w-5 h-5" />}
            </button>
          </div>
        </div>
      </div>
    </header>
  );
};
