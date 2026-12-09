import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createCfAccessVerifier, parsePanelHosts } from '../cf-access.mjs';
import { createAdminPanel } from '../admin-panel.mjs';

const TEAM = 'tim-uji.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const NOW = 1_800_000_000_000;

function sign(payload, { key = privateKey, kid = 'k1', alg = 'RS256' } = {}) {
  const data = `${b64({ alg, kid, typ: 'JWT' })}.${b64(payload)}`;
  return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), key).toString('base64url')}`;
}
const good = (over = {}) => sign({ aud: [AUD], iss: `https://${TEAM}`, email: 'mas@contoh.id', exp: NOW / 1000 + 3600, nbf: NOW / 1000 - 10, ...over });

function verifier() {
  let fetches = 0;
  const v = createCfAccessVerifier({
    team: TEAM, aud: AUD, now: () => NOW,
    fetchImpl: async (url) => { fetches++; assert.equal(url, `https://${TEAM}/cdn-cgi/access/certs`); return { ok: true, json: async () => ({ keys: [jwk] }) }; }
  });
  return { v, fetches: () => fetches };
}

test('parsePanelHosts: daftar host bersih', () => {
  assert.deepEqual(parsePanelHosts(' Panel.Contoh.id , ,bad host,x.id:8443'), ['panel.contoh.id', 'x.id:8443']);
  assert.deepEqual(parsePanelHosts(undefined), []);
});

test('verifikasi JWT Cloudflare Access: sah diterima, sisanya ditolak', async () => {
  const { v, fetches } = verifier();
  assert.equal(v.configured, true);
  const p = await v.verify({ headers: { 'cf-access-jwt-assertion': good() } });
  assert.equal(p.email, 'mas@contoh.id');
  await v.verifyToken(good());
  assert.equal(fetches(), 1, 'kunci publik di-cache');
  const bad = [
    [{ headers: {} }, /tidak melewati Cloudflare Access/],
    [{ headers: { 'cf-access-jwt-assertion': 'abc.def' } }, /tidak valid/],
    [{ headers: { 'cf-access-jwt-assertion': good({ aud: ['b'.repeat(64)] }) } }, /aplikasi lain/],
    [{ headers: { 'cf-access-jwt-assertion': good({ iss: 'https://lain.cloudflareaccess.com' }) } }, /penerbit/],
    [{ headers: { 'cf-access-jwt-assertion': good({ exp: NOW / 1000 - 120 }) } }, /kedaluwarsa/],
    [{ headers: { 'cf-access-jwt-assertion': sign({ aud: [AUD], iss: `https://${TEAM}`, exp: NOW / 1000 + 60 }, { key: other.privateKey }) } }, /tanda tangan/],
    [{ headers: { 'cf-access-jwt-assertion': sign({ aud: [AUD] }, { kid: 'tak-dikenal' }) } }, /tidak dikenal/],
    [{ headers: { 'cf-access-jwt-assertion': sign({ aud: [AUD] }, { alg: 'none' }) } }, /algoritma/]
  ];
  for (const [req, re] of bad) await assert.rejects(v.verify(req), re);
});

test('tanpa konfigurasi team/aud: gagal-tertutup', async () => {
  const v = createCfAccessVerifier({ team: '', aud: '' });
  assert.equal(v.configured, false);
  await assert.rejects(v.verify({ headers: { 'cf-access-jwt-assertion': good() } }), /belum dikonfigurasi/);
});

test('panel: host publik wajib JWT Access sah, host lain tetap ditolak', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'joko-cfa-'));
  const server = http.createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const { v } = verifier();
  const handler = createAdminPanel({
    port, tokenFile: path.join(dir, 'token'), logDir: dir,
    getStatus: () => ({ ok: 1 }), getModelInfo: () => ({}), saveModelSettings: () => {}, testRoute: () => ({}),
    getPairing: () => ({}), actions: {}, getUsage: () => ({}), getConversations: () => [], getConversation: () => ({}),
    chat: { start: () => ({}), get: () => ({}), reset: () => {} }, openFile: () => { throw new Error('x'); },
    gate: { hosts: () => ['panel.contoh.id'], verify: (req) => v.verify(req) }
  });
  const token = fs.readFileSync(path.join(dir, 'token'), 'utf8');
  server.on('request', async (req, res) => { if (!(await handler(req, res))) { res.writeHead(404); res.end(); } });
  const call = (p, { host, jwt, method = 'GET', body, origin } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ port, path: p, method, headers: {
      host, ...(jwt ? { 'cf-access-jwt-assertion': jwt } : {}),
      ...(method === 'POST' ? { origin, 'content-type': 'application/json', 'x-joko-admin': '1' } : {})
    } }, (res) => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d })); });
    r.on('error', reject); if (body) r.write(JSON.stringify(body)); r.end();
  });
  try {
    assert.equal((await call('/admin', { host: 'panel.contoh.id' })).status, 403, 'tanpa JWT ditolak');
    assert.equal((await call('/admin', { host: 'panel.contoh.id', jwt: good({ aud: ['c'.repeat(64)] }) })).status, 403);
    assert.equal((await call('/admin', { host: 'jahat.contoh.id', jwt: good() })).status, 403, 'host lain tetap ditolak');
    assert.equal((await call('/admin', { host: 'panel.contoh.id', jwt: good() })).status, 200);
    const login = await call('/admin/api/login', { host: 'panel.contoh.id', jwt: good(), method: 'POST', origin: 'https://panel.contoh.id', body: { token } });
    assert.equal(login.status, 200);
    assert.match(String(login.headers['set-cookie']), /; Secure/);
    const evil = await call('/admin/api/login', { host: 'panel.contoh.id', jwt: good(), method: 'POST', origin: 'https://jahat.id', body: { token } });
    assert.equal(evil.status, 403, 'Origin asing ditolak (CSRF)');
    assert.equal((await call('/admin', { host: `127.0.0.1:${port}` })).status, 200, 'akses lokal tidak berubah');
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
