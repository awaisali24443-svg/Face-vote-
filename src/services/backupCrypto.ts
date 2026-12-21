/**
 * Password-encrypted FaceVote backups (WebCrypto, no dependencies).
 *
 * Envelope format (JSON):
 *   { facevoteEncryptedBackup: 1, salt, iv, ciphertext }  // base64 fields
 *
 * Key derivation: PBKDF2-HMAC-SHA-256, 210,000 iterations, random 16-byte
 * salt, AES-GCM-256 with a random 12-byte IV. AES-GCM is authenticated, so
 * a wrong password (or a tampered file) fails decryption instead of
 * producing garbage data — callers must treat a decrypt failure as
 * "nothing was imported".
 */

export interface EncryptedBackupEnvelope {
  facevoteEncryptedBackup: 1;
  salt: string;
  iv: string;
  ciphertext: string;
}

const PBKDF2_ITERATIONS = 210_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

function requireSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error(
      'Encrypted backups need a secure context (HTTPS or localhost) with WebCrypto support.'
    );
  }
  return subtle;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new Error('This backup file is damaged (invalid base64 data). Nothing was imported.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const subtle = requireSubtle();
  const keyMaterial = await subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/** True when a parsed JSON value is an encrypted-backup envelope. */
export function isEncryptedBackup(value: unknown): value is EncryptedBackupEnvelope {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.facevoteEncryptedBackup === 1 &&
    typeof v.salt === 'string' &&
    typeof v.iv === 'string' &&
    typeof v.ciphertext === 'string'
  );
}

/** Encrypt any JSON-serializable backup object into an envelope. */
export async function encryptBackup(
  backup: unknown,
  password: string
): Promise<EncryptedBackupEnvelope> {
  if (!password) throw new Error('A backup password is required.');
  const subtle = requireSubtle();
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(password, salt);
  const plaintext = new TextEncoder().encode(JSON.stringify(backup));
  const ciphertext = await subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    plaintext as BufferSource
  );
  return {
    facevoteEncryptedBackup: 1,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  };
}

/**
 * Decrypt an envelope back into the original backup object.
 * Throws a clear error on a wrong password or damaged file; in that case
 * no backup data is returned and callers must not touch existing data.
 */
export async function decryptBackup(
  envelope: EncryptedBackupEnvelope,
  password: string
): Promise<unknown> {
  if (!isEncryptedBackup(envelope)) {
    throw new Error('This is not an encrypted FaceVote backup file. Nothing was imported.');
  }
  if (!password) throw new Error('Enter the backup password to decrypt this file.');
  const subtle = requireSubtle();
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  const key = await deriveKey(password, salt);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      ciphertext as BufferSource
    );
  } catch {
    throw new Error(
      'Wrong backup password (or the file is damaged). Nothing was imported and existing data was not touched.'
    );
  }
  try {
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new Error('Decrypted backup is not valid JSON. Nothing was imported.');
  }
}
