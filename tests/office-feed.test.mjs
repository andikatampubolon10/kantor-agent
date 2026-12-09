import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOfficeFeed, transcriptsRoot, safeLabel } from '../office-feed.mjs';
import { loadConfig } from '../skills/kantor-agent/runtime/lib/node/config.mjs';
import { buildState } from '../skills/kantor-agent/runtime/lib/node/office.mjs';

const RUNTIME = path.resolve('skills/kantor-agent/runtime');
const quiet = { warn() {} };

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'joko-office-'));
  const projectDir = path.join(home, 'kantor-agent');
  fs.mkdirSync(projectDir);
  let t = Date.UTC(2026, 11, 9, 3, 0, 0);
  const clock = { now: () => t, add: (ms) => { t += ms; } };
  const feed = createOfficeFeed({ projectDir, home, now: clock.now, log: quiet, heartbeatMs: 3600 * 1000 });
  // Kantor membaca transkrip dari HOME proses; arahkan ke folder uji.
  const state = () => {
    const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home; process.env.USERPROFILE = home;
    try { return buildState({ projectDir, storageDir: null, cfg: loadConfig(RUNTIME, projectDir), now: clock.now() }); }
    finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  };
  return { home, projectDir, feed, clock, state, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

test('label aman: satu baris, tanpa karakter kontrol, dipotong', () => {
  assert.equal(safeLabel('a\nb\t\x07c'), 'a b c');
  assert.equal(safeLabel('x'.repeat(200), 10).length, 10);
  assert.equal(transcriptsRoot('/home/joko/kantor-agent', '/home/joko'), path.join('/home/joko', '.claude', 'projects', path.resolve('/home/joko/kantor-agent').replace(/[^a-zA-Z0-9]/g, '-')));
});

test('pekerjaan Joko tampil di kantor 3D: berjalan lalu selesai, tanpa isi pesan', () => {
  const s = setup();
  try {
    const a = s.feed.start({ kind: 'trading' });
    a.step('Berpikir dengan claude-opus-4-6-thinking');
    const b = s.feed.start({ kind: 'coding', title: 'test-aja' });
    s.clock.add(5000);
    let st = s.state();
    assert.equal(st.transcripts, true);
    const running = st.runs.filter(r => r.status === 'bekerja');
    assert.equal(running.length, 2, JSON.stringify(st.runs.map(r => [r.task, r.status])));
    assert.ok(st.runs.some(r => r.task === 'Analisis paper trading'));
    assert.ok(st.runs.some(r => r.task === 'Mode coding: test-aja'));
    assert.equal(s.feed.activeCount(), 2);

    a.end({ ok: true, note: '42 dtk' });
    b.end({ ok: false, note: 'waktu habis' });
    a.end(); // dobel aman
    s.clock.add(5000);
    st = s.state();
    assert.equal(st.runs.filter(r => r.status === 'bekerja').length, 0);
    assert.equal(s.feed.activeCount(), 0);

    const all = fs.readdirSync(s.feed.root, { recursive: true }).map(String);
    assert.ok(all.some(f => /^joko-2026-12-09\.jsonl$/.test(f)), all.join(','));
    const text = all.filter(f => f.endsWith('.jsonl') || f.endsWith('.json')).map(f => fs.readFileSync(path.join(s.feed.root, f), 'utf8')).join('\n');
    assert.doesNotMatch(text, /628\d{6,}|@s\.whatsapp\.net/, 'tidak ada nomor/kontak');
  } finally { s.cleanup(); }
});

test('transkrip lama (> 8 hari) dibersihkan saat Joko mulai', () => {
  const s = setup();
  try {
    fs.mkdirSync(s.feed.root, { recursive: true });
    const old = path.join(s.feed.root, 'joko-2026-11-01.jsonl');
    fs.writeFileSync(old, '{}\n');
    const past = new Date(Date.UTC(2026, 10, 1)); fs.utimesSync(old, past, past);
    createOfficeFeed({ projectDir: s.projectDir, home: s.home, now: s.clock.now, log: quiet });
    assert.equal(fs.existsSync(old), false);
  } finally { s.cleanup(); }
});
