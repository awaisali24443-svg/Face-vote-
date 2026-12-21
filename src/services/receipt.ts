// Digital vote receipt — like a VVPAT slip the voter keeps.
// Deliberately contains NO candidate name/choice: a receipt that proves
// how someone voted enables vote-selling and coercion. It proves only
// that a vote was recorded, with codes the officer can verify.
export interface ReceiptData {
  receiptCode: string;
  chainCode?: string;
  constituency: string;
  pollingStation: string;
  castAt: string; // ISO
  demo?: boolean;
}

export function buildReceiptText(r: ReceiptData): string {
  const when = new Date(r.castAt);
  const dateStr = isNaN(when.getTime()) ? r.castAt : when.toLocaleString();
  return [
    'FaceVote — Vote Receipt',
    'SPECIMEN — demonstration system, not an official election',
    '----------------------------------------',
    'Vote recorded successfully ✓',
    `Constituency: ${r.constituency}`,
    `Polling station: ${r.pollingStation}`,
    `Date/time: ${dateStr}`,
    `Receipt code: ${r.receiptCode}`,
    r.chainCode ? `Hash-chain verification code: ${r.chainCode}` : '',
    '----------------------------------------',
    'This receipt does not show your candidate.',
    'That protects ballot secrecy — nobody can',
    'force you to prove how you voted.',
    r.demo ? 'DEMO MODE — practice only, no real ballot cast.' : '',
  ].filter(Boolean).join('\n');
}

export async function buildReceiptPng(r: ReceiptData): Promise<Blob> {
  const lines = buildReceiptText(r).split('\n');
  const canvas = document.createElement('canvas');
  canvas.width = 720;
  canvas.height = 120 + lines.length * 44;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas not available');
  ctx.fillStyle = '#dcefd9';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#14532d';
  ctx.lineWidth = 6;
  ctx.strokeRect(10, 10, canvas.width - 20, canvas.height - 20);
  ctx.fillStyle = '#052e16';
  ctx.textAlign = 'center';
  lines.forEach((line, i) => {
    ctx.font = i === 0 ? 'black 40px sans-serif' : i === 3 ? 'bold 34px sans-serif' : '600 25px monospace';
    ctx.fillText(line, canvas.width / 2, 80 + i * 44, canvas.width - 60);
  });
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG failed'))), 'image/png')
  );
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function saveReceipt(r: ReceiptData): Promise<void> {
  try {
    const png = await buildReceiptPng(r);
    downloadBlob(png, `facevote-receipt-${r.receiptCode}.png`);
  } catch {
    downloadBlob(new Blob([buildReceiptText(r)], { type: 'text/plain' }), `facevote-receipt-${r.receiptCode}.txt`);
  }
}

export async function shareReceipt(r: ReceiptData): Promise<'shared' | 'copied' | 'downloaded'> {
  const text = buildReceiptText(r);
  try {
    const png = await buildReceiptPng(r);
    const file = new File([png], `facevote-receipt-${r.receiptCode}.png`, { type: 'image/png' });
    const nav = navigator as any;
    if (nav.canShare && nav.canShare({ files: [file] })) {
      await nav.share({ files: [file], title: 'FaceVote Vote Receipt', text });
      return 'shared';
    }
    if (nav.share) {
      await nav.share({ title: 'FaceVote Vote Receipt', text });
      return 'shared';
    }
    throw new Error('no share');
  } catch (e: any) {
    if (e && e.name === 'AbortError') return 'shared';
    try {
      await navigator.clipboard.writeText(text);
      return 'copied';
    } catch {
      await saveReceipt(r);
      return 'downloaded';
    }
  }
}
