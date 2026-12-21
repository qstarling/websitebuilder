import { LockError } from './errors.js';

const encoder = new TextEncoder();

export const utf8 = (text: string): Uint8Array<ArrayBuffer> => encoder.encode(text);

export function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Each field as a big-endian u16 byte length, then its UTF-8 bytes, so no two field lists encode alike. */
export function lengthPrefixed(fields: readonly string[]): Uint8Array<ArrayBuffer> {
  return concat(
    ...fields.flatMap((field) => {
      const bytes = utf8(field);
      if (bytes.length > 0xffff) throw new LockError('invalid-input', 'A field of the key input is longer than 65535 bytes.');
      return [new Uint8Array([bytes.length >> 8, bytes.length & 0xff]), bytes];
    }),
  );
}

/** Unpadded base64url. */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new LockError('invalid-input', 'Not base64url.');
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
