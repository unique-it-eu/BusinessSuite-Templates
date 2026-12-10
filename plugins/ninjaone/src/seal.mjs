// Sealing of what the plugin keeps that is a credential: the installation's secret and token, the NinjaOne client
// secret, the members' tokens. AES-256-GCM with a key derived from PLUGIN_KEY and bound to a purpose, so a value
// sealed for one purpose never opens as another.
import crypto from 'node:crypto';

const PREFIX = 'v1.';

/** The sealing key of PLUGIN_KEY (at least 32 characters; `openssl rand -base64 32` makes one). */
export function sealKey(pluginKey) {
  if (typeof pluginKey !== 'string' || pluginKey.length < 32) throw new Error('PLUGIN_KEY must be at least 32 characters');
  return crypto.createHash('sha256').update(`sxp-ninjaone:${pluginKey}`).digest();
}

/** `v1.` + base64url(iv | tag | ciphertext). */
export function seal(key, purpose, plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

/** The plain text of a sealed value, or null when it does not open (another key, another purpose, tampered). */
export function unseal(key, purpose, sealed) {
  if (typeof sealed !== 'string' || !sealed.startsWith(PREFIX)) return null;
  try {
    const raw = Buffer.from(sealed.slice(PREFIX.length), 'base64url');
    if (raw.length < 28) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
