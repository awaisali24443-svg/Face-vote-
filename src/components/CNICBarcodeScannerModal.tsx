import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Camera,
  CheckCircle2,
  AlertTriangle,
  X,
  RefreshCw,
  CreditCard,
  Upload,
  Image as ImageIcon,
  ShieldCheck,
} from 'lucide-react';
import { parseCNICBarcodeData, ParsedCNIC } from '../services/cnicScanner';
import { cyberSound } from '../services/soundEffects';
import { useTheme } from '../context/ThemeContext';

interface CNICBarcodeScannerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAutoFill: (result: ParsedCNIC, photoUrl?: string) => void;
}

export const CNICBarcodeScannerModal: React.FC<CNICBarcodeScannerModalProps> = ({
  isOpen,
  onClose,
  onAutoFill,
}) => {
  const { isLight } = useTheme();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const readerRef = useRef<any>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [, setIsScanning] = useState<boolean>(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [detectedData, setDetectedData] = useState<ParsedCNIC | null>(null);
  const [flashSuccess, setFlashSuccess] = useState<boolean>(false);
  const [isFileProcessing, setIsFileProcessing] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<'camera' | 'upload'>('camera');

  // Stop camera & decoder
  const stopScanning = useCallback(() => {
    if (readerRef.current) {
      try {
        readerRef.current.reset();
      } catch (e) {
        console.warn('Reader reset notice:', e);
      }
      readerRef.current = null;
    }
    setIsScanning(false);
  }, []);

  // Start in-browser optical barcode scanning on webcam feed
  // onAutoFill/onClose arrive as fresh inline arrows from the parent on
  // every render — they must NOT be effect deps, or the camera decode
  // restarts on every parent re-render. Hold them in refs instead.
  const onAutoFillRef = useRef(onAutoFill);
  onAutoFillRef.current = onAutoFill;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const startScanning = useCallback(async () => {
    setScanError(null);
    setDetectedData(null);
    setFlashSuccess(false);

    try {
      stopScanning();
      const { BrowserMultiFormatReader } = await import('@zxing/library');
      const codeReader = new BrowserMultiFormatReader();
      readerRef.current = codeReader;

      setIsScanning(true);

      // Continuously decode from video stream
      const decodePromise = codeReader.decodeFromVideoDevice(
        undefined,
        videoRef.current!,
        (result, _err) => {
          if (result) {
            const text = result.getText();
            cyberSound.playScanSweep();
            const parsed = parseCNICBarcodeData(text);
            setDetectedData(parsed);
            setFlashSuccess(true);
            cyberSound.playAccessGranted();
            // Automatically close and apply after short preview
            setTimeout(() => {
              onAutoFillRef.current(parsed);
              stopScanning();
              onCloseRef.current();
            }, 700);
          }
        }
      );

      if (decodePromise && typeof decodePromise.catch === 'function') {
        decodePromise.catch((err: any) => {
          console.warn('CNIC camera stream decode promise rejection:', err);
          setScanError(
            err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError' || String(err).includes('Permission')
              ? 'Camera permission denied. You can upload a CNIC photo or select a preset below.'
              : 'Camera access unavailable. You can upload a CNIC photo or select a preset.'
          );
          setIsScanning(false);
        });
      }
    } catch (err: any) {
      console.warn('CNIC optical barcode scan error:', err);
      setScanError(
        err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError' || String(err).includes('Permission')
          ? 'Camera permission denied. You can upload a CNIC photo or select a preset below.'
          : 'Camera access unavailable. You can upload a CNIC photo or select a preset.'
      );
      setIsScanning(false);
    }
  }, [stopScanning]);

  // Image file optical barcode decoder
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsFileProcessing(true);
    setScanError(null);

    try {
      const reader = new FileReader();
      reader.onload = async (event) => {
        const dataUrl = event.target?.result as string;
        const img = new Image();
        img.onload = async () => {
          try {
            const { BrowserMultiFormatReader } = await import('@zxing/library');
      const codeReader = new BrowserMultiFormatReader();
            const result = await codeReader.decodeFromImageElement(img);
            if (result) {
              cyberSound.playScanSweep();
              const parsed = parseCNICBarcodeData(result.getText());
              setDetectedData(parsed);
              setFlashSuccess(true);
              cyberSound.playAccessGranted();
              setTimeout(() => {
                onAutoFillRef.current(parsed, dataUrl);
                stopScanning();
                onCloseRef.current();
              }, 700);
            }
          } catch (decodeErr) {
            // No barcode could be read from this image. Be honest about it:
            // never invent a citizen or auto-fill fake details. The officer
            // can retry with a clearer photo or type the details manually.
            console.warn('ZXing could not decode a barcode from the uploaded image:', decodeErr);
            cyberSound.playSecurityAlarm();
            setScanError('No barcode could be read from this image. Try a clearer, straight photo of the card barcode — or close this and type the details manually.');
          } finally {
            setIsFileProcessing(false);
          }
        };
        img.src = dataUrl;
      };
      reader.readAsDataURL(file);
    } catch (err: any) {
      setScanError('Failed to process image file: ' + err.message);
      setIsFileProcessing(false);
    }
  };

  useEffect(() => {
    if (isOpen && activeTab === 'camera') {
      startScanning();
    } else {
      stopScanning();
    }
    return () => {
      stopScanning();
    };
  }, [isOpen, activeTab, startScanning, stopScanning]);

  if (!isOpen) return null;

  return (
    <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/85 backdrop-blur-md animate-fade-in font-mono">
      <div
        className={`w-full max-w-2xl border-2 rounded-3xl overflow-hidden shadow-2xl relative flex flex-col ${
          isLight
            ? 'bg-white border-cyan-600 text-slate-900 shadow-2xl'
            : 'bg-slate-900 border-cyan-400 text-white shadow-[0_0_50px_rgba(34,211,238,0.3)]'
        }`}
      >
        {/* Tech Corner Markers */}
        <span className="absolute top-2 left-2 w-4 h-4 border-t-2 border-l-2 border-cyan-400 z-20 pointer-events-none" />
        <span className="absolute top-2 right-2 w-4 h-4 border-t-2 border-r-2 border-cyan-400 z-20 pointer-events-none" />
        <span className="absolute bottom-2 left-2 w-4 h-4 border-b-2 border-l-2 border-cyan-400 z-20 pointer-events-none" />
        <span className="absolute bottom-2 right-2 w-4 h-4 border-b-2 border-r-2 border-cyan-400 z-20 pointer-events-none" />

        {/* Modal Header */}
        <div
          className={`p-4 sm:p-5 border-b flex items-center justify-between z-10 ${
            isLight ? 'bg-slate-100 border-slate-300' : 'bg-slate-950/80 border-cyan-950'
          }`}
        >
          <div className="flex items-center space-x-3">
            <div
              className={`w-10 h-10 rounded-xl border flex items-center justify-center ${
                isLight
                  ? 'bg-cyan-50 border-cyan-500 text-cyan-800'
                  : 'bg-cyan-950 border-cyan-400 text-cyan-300 shadow-[0_0_15px_rgba(34,211,238,0.3)]'
              }`}
            >
              <CreditCard className="w-5 h-5" />
            </div>
            <div>
              <span className="text-[10px] uppercase font-bold tracking-widest text-cyan-500">
                CNIC BARCODE SCANNER
              </span>
              <h2 className="text-lg sm:text-xl font-black uppercase tracking-wider font-display">
                SCAN CNIC BARCODE / QR / CARD
              </h2>
            </div>
          </div>

          <button
            onClick={() => {
              cyberSound.playClick();
              stopScanning();
              onClose();
            }}
            className={`p-2 rounded-xl border transition cursor-pointer ${
              isLight
                ? 'border-slate-300 hover:bg-slate-200 text-slate-700'
                : 'border-slate-800 hover:bg-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div className={`px-4 pt-3 flex border-b gap-2 text-xs font-bold ${
          isLight ? 'bg-slate-50 border-slate-200' : 'bg-slate-950/40 border-slate-800'
        }`}>
          <button
            type="button"
            onClick={() => setActiveTab('camera')}
            className={`pb-2.5 px-3 border-b-2 transition flex items-center space-x-1.5 cursor-pointer ${
              activeTab === 'camera'
                ? isLight ? 'border-cyan-600 text-cyan-800 font-black' : 'border-cyan-400 text-cyan-300 font-black'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Camera className="w-3.5 h-3.5" />
            <span>LIVE CAMERA SCAN</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('upload')}
            className={`pb-2.5 px-3 border-b-2 transition flex items-center space-x-1.5 cursor-pointer ${
              activeTab === 'upload'
                ? isLight ? 'border-cyan-600 text-cyan-800 font-black' : 'border-cyan-400 text-cyan-300 font-black'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Upload className="w-3.5 h-3.5" />
            <span>UPLOAD CARD IMAGE</span>
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-4 sm:p-6 flex flex-col items-center">
          {activeTab === 'camera' && (
            <div className="w-full flex flex-col items-center">
              <div className="relative w-full aspect-[16/9] max-h-[340px] bg-slate-950 rounded-2xl overflow-hidden border-2 border-cyan-700 shadow-inner flex items-center justify-center">
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  className="w-full h-full object-cover"
                />

                {/* Scanning Laser Animation & Frame */}
                <div className="absolute inset-0 pointer-events-none flex flex-col items-center justify-center p-6">
                  <div
                    className={`relative w-[85%] sm:w-[75%] h-[60%] border-2 rounded-xl transition-all duration-300 flex items-center justify-center ${
                      flashSuccess
                        ? 'border-emerald-400 shadow-[0_0_30px_rgba(52,211,153,0.8)] bg-emerald-500/10'
                        : 'border-cyan-400 shadow-[0_0_20px_rgba(34,211,238,0.4)]'
                    }`}
                  >
                    {!flashSuccess && (
                      <div className="absolute left-0 right-0 h-0.5 bg-gradient-to-r from-transparent via-cyan-400 to-transparent shadow-[0_0_15px_#22d3ee] animate-pulse top-1/2 -translate-y-1/2" />
                    )}

                    <div className="text-[11px] font-bold tracking-widest text-cyan-300/80 uppercase bg-slate-950/80 px-3 py-1 rounded-full border border-cyan-500/40">
                      {flashSuccess ? '✓ BARCODE DECODED' : 'ALIGN CNIC BARCODE HERE'}
                    </div>
                  </div>
                </div>

                {/* Success Overlay */}
                {detectedData && (
                  <div className="absolute inset-0 bg-slate-950/90 flex flex-col items-center justify-center p-4 text-center space-y-2 animate-fade-in z-20">
                    <div className="w-12 h-12 rounded-full bg-emerald-500 text-slate-950 flex items-center justify-center shadow-[0_0_20px_rgba(52,211,153,0.8)]">
                      <CheckCircle2 className="w-8 h-8" />
                    </div>
                    <div className="text-xs font-bold text-emerald-400 uppercase tracking-widest">
                      IDENTITY CARD EXTRACTED
                    </div>
                    <div className="text-lg font-black text-white">{detectedData.name || 'Citizen'}</div>
                    <div className="text-sm font-mono font-bold text-cyan-300">{detectedData.cnic}</div>
                    <div className="text-[11px] text-slate-400">Auto-filling registration form...</div>
                  </div>
                )}
              </div>

              {scanError && (
                <div className="w-full mt-3 p-3 rounded-xl bg-amber-950/80 border border-amber-500 text-amber-200 text-xs flex items-center justify-between">
                  <div className="flex items-center space-x-2">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                    <span>{scanError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('upload')}
                    className="px-2 py-1 rounded bg-amber-700 text-slate-950 font-bold text-[10px] shrink-0 cursor-pointer"
                  >
                    Upload Card Image
                  </button>
                </div>
              )}
            </div>
          )}

          {activeTab === 'upload' && (
            <div className="w-full flex flex-col items-center py-4">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={handleFileUpload}
              />

              <div
                onClick={() => fileInputRef.current?.click()}
                className={`w-full p-8 border-2 border-dashed rounded-2xl flex flex-col items-center justify-center text-center cursor-pointer transition hover:scale-[1.01] ${
                  isLight
                    ? 'border-cyan-400 bg-cyan-50/50 hover:bg-cyan-50'
                    : 'border-cyan-600 bg-slate-950/60 hover:bg-cyan-950/20'
                }`}
              >
                <div className={`w-16 h-16 rounded-2xl border flex items-center justify-center mb-3 ${
                  isLight ? 'bg-cyan-100 border-cyan-400 text-cyan-800' : 'bg-cyan-950 border-cyan-400 text-cyan-300'
                }`}>
                  {isFileProcessing ? (
                    <RefreshCw className="w-8 h-8 animate-spin" />
                  ) : (
                    <ImageIcon className="w-8 h-8" />
                  )}
                </div>

                <div className="text-sm font-bold uppercase tracking-wider mb-1">
                  {isFileProcessing ? 'DECODING CARD OPTICAL BARCODE...' : 'UPLOAD CNIC PHOTO OR BARCODE IMAGE'}
                </div>
                <div className="text-xs text-slate-400 max-w-sm mb-4">
                  Drag and drop or browse front/back photo of Pakistani Smart NIC. Barcode and details will be extracted automatically.
                </div>

                <button
                  type="button"
                  className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-cyan-500 to-indigo-600 hover:from-cyan-400 hover:to-indigo-500 text-white text-xs font-bold uppercase tracking-wider flex items-center space-x-2 shadow-lg"
                >
                  <Upload className="w-4 h-4" />
                  <span>CHOOSE IMAGE FILE</span>
                </button>
              </div>
            </div>
          )}

          {/* Bottom helper info */}
          <div className="w-full mt-4 flex items-center justify-between text-[11px] text-slate-400 border-t pt-3 border-slate-800">
            <span className="flex items-center space-x-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              <span>Reads the barcode printed on the CNIC card</span>
            </span>
            <button
              type="button"
              onClick={onClose}
              className="hover:underline text-slate-300 cursor-pointer font-bold"
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

