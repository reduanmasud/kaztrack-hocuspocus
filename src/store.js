import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { encrypt, decrypt, deriveKey, generateSecret } from './crypto.js';

export function normalizeUrl(url) {
  const u = new URL(url); // throws on invalid
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('URL must use http or https');
  }
  if (u.username || u.password) {
    throw new Error('URL must not contain credentials');
  }
  return u.href.replace(/\/+$/, '');
}

export class BackendStore {
  constructor({ dataDir, adminSecret }) {
    this.dir = dataDir;
    this.file = path.join(dataDir, 'backends.json');
    this.key = deriveKey(adminSecret);
    this.records = [];
    this._load();
  }

  _load() {
    if (!fs.existsSync(this.file)) {
      this.records = [];
      return;
    }
    const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); // throws on corrupt JSON
    if (!Array.isArray(raw)) throw new Error('Store file is corrupt: expected a JSON array');
    // Fail fast if anything can't be decrypted (wrong key / tampered).
    for (const r of raw) {
      decrypt(r.jwtSecretEnc, this.key);
      decrypt(r.webhookSecretEnc, this.key);
    }
    this.records = raw;
  }

  _persist() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.records, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  list() {
    return this.records.map(({ jwtSecretEnc, webhookSecretEnc, ...pub }) => pub);
  }

  all() {
    return this.records.map((r) => ({
      id: r.id,
      name: r.name,
      url: r.url,
      jwtSecret: decrypt(r.jwtSecretEnc, this.key),
      webhookSecret: decrypt(r.webhookSecretEnc, this.key),
    }));
  }

  create({ name, url }) {
    if (typeof name !== 'string' || !name.trim()) throw new Error('name is required');
    if (typeof url !== 'string' || !url.trim()) throw new Error('url is required');
    const cleanUrl = normalizeUrl(url);
    const jwtSecret = generateSecret();
    const webhookSecret = generateSecret();
    const rec = {
      id: crypto.randomUUID(),
      name: String(name).trim(),
      url: cleanUrl,
      createdAt: new Date().toISOString(),
      jwtSecretEnc: encrypt(jwtSecret, this.key),
      webhookSecretEnc: encrypt(webhookSecret, this.key),
    };
    this.records.push(rec);
    this._persist();
    return { id: rec.id, name: rec.name, url: rec.url, jwtSecret, webhookSecret };
  }

  update(id, patch) {
    const idx = this.records.findIndex((r) => r.id === id);
    if (idx === -1) throw new Error('Backend not found');
    const updated = { ...this.records[idx] };
    if (patch.name != null) {
      if (typeof patch.name !== 'string' || !patch.name.trim()) throw new Error('name is required');
      updated.name = patch.name.trim();
    }
    if (patch.url != null) updated.url = normalizeUrl(patch.url);
    this.records[idx] = updated;
    this._persist();
    return this.list().find((r) => r.id === id);
  }

  regenerate(id) {
    const idx = this.records.findIndex((r) => r.id === id);
    if (idx === -1) throw new Error('Backend not found');
    const jwtSecret = generateSecret();
    const webhookSecret = generateSecret();
    const updated = {
      ...this.records[idx],
      jwtSecretEnc: encrypt(jwtSecret, this.key),
      webhookSecretEnc: encrypt(webhookSecret, this.key),
    };
    this.records[idx] = updated;
    this._persist();
    return { id, name: updated.name, url: updated.url, jwtSecret, webhookSecret };
  }

  remove(id) {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    if (this.records.length === before) throw new Error('Backend not found');
    this._persist();
  }
}
