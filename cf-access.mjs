/**
 * Gerbang panel lewat domain publik (Cloudflare Tunnel + Cloudflare Access).
 * ------------------------------------------------------------
 * Cloudflare Access sudah meminta OTP email sebelum permintaan sampai ke VPS. Sebagai lapis kedua,
 * panel ikut memverifikasi JWT `Cf-Access-Jwt-Assertion` (RS256, kunci publik tim, aud & exp), sehingga
 * panel tetap tertutup bila policy Access terhapus/salah atur. Gagal-tertutup: tanpa konfigurasi lengkap
 * semua permintaan lewat domain publik ditolak.
 *
 * Konfigurasi (env):
 *   JOKO_PANEL_HOSTS       = panel.contoh.com[,nama-lain]   nama host publik panel
 *   JOKO_CF_ACCESS_TEAM    = tim.cloudflareaccess.com        domain tim Zero Trust
 *   JOKO_CF_ACCESS_AUD     = <Application Audience (AUD) tag aplikasi Access>
 */
import crypto from 'node:crypto';

export class AccessError extends Error {}

export function parsePanelHosts(value = '') {
  return String(value).split(',').map(s => s.trim().toLowerCase()).filter(h => /^[a-z0-9.-]+(:\d+)?$/.test(h));
}

const b64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export function decodeJwt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts.some(p => !p)) throw new AccessError('token Access tidak valid');
  try {
    return { header: JSON.parse(b64url(parts[0])), payload: JSON.parse(b64url(parts[1])), signed: `${parts[0]}.${parts[1]}`, signature: b64url(parts[2]) };
  } catch { throw new AccessError('token Access tidak valid'); }
}

/**
 * @param {object} o
 * @param {string} o.team  domain tim, mis. "tim.cloudflareaccess.com"
 * @param {string} o.aud   AUD tag aplikasi Access
 * @param {Function} [o.fetchImpl]  untuk tes
 * @param {() => number} [o.now]    ms
 */
export function createCfAccessVerifier({ team, aud, fetchImpl = globalThis.fetch, now = Date.now, cacheMs = 60 * 60 * 1000 } = {}) {
  team = String(team || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  aud = String(aud || '').trim();
  const configured = /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team) && /^[a-f0-9]{32,128}$/i.test(aud);
  const issuer = `https://${team}`;
  let keys = null, keysAt = 0;

  async function loadKeys(force = false) {
    if (keys && !force && now() - keysAt < cacheMs) return keys;
    const res = await fetchImpl(`${issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new AccessError(`kunci Access tidak bisa diambil (HTTP ${res.status})`);
    const body = await res.json();
    keys = new Map((body.keys || []).filter(k => k.kid && k.kty === 'RSA').map(k => [k.kid, crypto.createPublicKey({ key: k, format: 'jwk' })]));
    keysAt = now();
    return keys;
  }

  async function verifyToken(token) {
    if (!configured) throw new AccessError('gerbang Cloudflare Access belum dikonfigurasi (JOKO_CF_ACCESS_TEAM/AUD)');
    const { header, payload, signed, signature } = decodeJwt(token);
    if (header.alg !== 'RS256') throw new AccessError('algoritma token Access tidak diizinkan');
    let key = (await loadKeys()).get(header.kid);
    if (!key) key = (await loadKeys(true)).get(header.kid); // kunci baru saja dirotasi
    if (!key) throw new AccessError('kunci token Access tidak dikenal');
    if (!crypto.verify('RSA-SHA256', Buffer.from(signed), key, signature)) throw new AccessError('tanda tangan token Access tidak sah');
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) throw new AccessError('token Access untuk aplikasi lain');
    if (payload.iss !== issuer) throw new AccessError('penerbit token Access tidak cocok');
    const t = Math.floor(now() / 1000);
    if (!(payload.exp > t - 30)) throw new AccessError('sesi Access kedaluwarsa, muat ulang halaman');
    if (payload.nbf && payload.nbf > t + 30) throw new AccessError('token Access belum berlaku');
    return payload;
  }

  return {
    configured,
    /** Verifikasi permintaan HTTP; melempar AccessError bila tidak sah. */
    async verify(req) {
      const h = req.headers || {};
      const token = h['cf-access-jwt-assertion'] || h['Cf-Access-Jwt-Assertion'];
      if (!token) throw new AccessError('permintaan tidak melewati Cloudflare Access');
      return verifyToken(token);
    },
    verifyToken
  };
}
