import crypto from 'node:crypto';

// Fixed salt: the secret entropy comes from ADMIN_SECRET, not the salt.
const SALT = 'kaztrack-hocuspocus.kdf.v1';

export function deriveKey(secret) {
  return crypto.scryptSync(secret, SALT, 32);
}

export function encrypt(plaintext, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new TypeError('key must be a 32-byte Buffer from deriveKey()');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  };
}

export function decrypt(blob, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new TypeError('key must be a 32-byte Buffer from deriveKey()');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(blob.ct, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export function generateSecret() {
  return crypto.randomBytes(32).toString('hex');
}

export function constantTimeEqual(a, b) {
  const ab = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  const maxLen = Math.max(ab.length, bb.length, 1);
  const pa = Buffer.concat([ab, Buffer.alloc(maxLen - ab.length)]);
  const pb = Buffer.concat([bb, Buffer.alloc(maxLen - bb.length)]);
  return crypto.timingSafeEqual(pa, pb) && ab.length === bb.length;
}
