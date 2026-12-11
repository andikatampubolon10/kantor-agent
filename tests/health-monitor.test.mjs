import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHealthMonitor, compareVersions } from '../health-monitor.mjs';
import { sendMail, buildMessage, loadMailConfig } from '../mailer.mjs';

const HOUR = 3600 * 1000;
// 11 Des 2026 10.00 WIB = 03.00 UTC
const T0 = Date.UTC(2026, 11, 11, 3, 0, 0);

function setup({ start = T0, wa = { ready: true }, email = true, config = {}, updates = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'joko-health-'));
  const clock = { t: start };
  const wa_ = [];
  const mail = [];
  const probe = { wa: { ...wa }, system: { diskFreePct: 60, memAvailMb: 2600, uptimeMs: HOUR } };
  const mon = createHealthMonitor({
    file: path.join(dir, 'h.json'),
    sendWhatsApp: async (text) => { wa_.push(text); return probe.wa.ready; },
    sendEmail: email ? async (subject, text) => { mail.push({ subject, text }); } : null,
    probes: {
      wa: () => probe.wa,
      system: () => probe.system,
      trading: () => ({ equity: 10_000_000, returnPct: 0, benchmarkReturnPct: -0.197, trades: 0, lastDecision: 'D772 9 Des 10.56' }),
      models: () => ({ heavy: 'gemini-4-hydrogen-high', light: 'gemini-4-hydrogen-medium', fallback: 'gemini-4-hydrogen-low' })
    },
    checkUpdates: async () => updates,
    config,
    now: () => clock.t,
    log: { warn() {}, log() {} }
  });
  return { dir, clock, wa: wa_, mail, probe, mon };
}

test('tanpa pesan live 3 jam di jam ramai memicu alarm (WA + email), tidak diulang, lalu kabar pulih', async () => {
  const s = setup();
  s.mon.recordInbound({ live: true });
  s.clock.t += 2 * HOUR;
  assert.deepEqual(Object.keys(await s.mon.check()), []);
  s.clock.t += 1.1 * HOUR;
  s.mon.recordInbound({ live: false }); // pesan sinkron (append) tidak dihitung live
  assert.deepEqual(Object.keys(await s.mon.check()), ['tanpa-pesan']);
  assert.equal(s.wa.length, 1);
  assert.match(s.wa[0], /Alarm Kesehatan Joko/);
  assert.equal(s.mail.length, 1);
  assert.match(s.mail[0].subject, /tanpa-pesan/);
  assert.doesNotMatch(s.mail[0].text, /\*/);

  s.clock.t += HOUR; // masih bermasalah, belum 6 jam -> tidak diulang
  await s.mon.check();
  assert.equal(s.wa.length, 1);

  s.mon.recordInbound({ live: true });
  await s.mon.check();
  assert.equal(s.wa.length, 2);
  assert.match(s.wa[1], /pulih/);
  assert.equal(s.mail.length, 2, 'kabar pulih juga lewat email karena alarm dikirim lewat email');
});

test('tanpa pesan live di malam hari tidak dianggap alarm', async () => {
  // 23.30 WIB
  const s = setup({ start: Date.UTC(2026, 11, 11, 16, 30) });
  s.clock.t += 5 * HOUR; // 04.30 WIB
  assert.deepEqual(Object.keys(await s.mon.check()), []);
});

test('AI gagal 3x berturut-turut memicu alarm; berhasil sekali mereset', async () => {
  const s = setup();
  s.mon.recordAgent({ ok: false, error: 'model not recognized' });
  s.mon.recordAgent({ ok: false, error: 'model not recognized' });
  assert.deepEqual(Object.keys(await s.mon.check()), []);
  s.mon.recordAgent({ ok: false, error: 'model not recognized' });
  const found = await s.mon.check();
  assert.match(found['ai-gagal'], /3 panggilan AI .*not recognized/);
  s.mon.recordAgent({ ok: true });
  assert.deepEqual(Object.keys(await s.mon.check()), []);
  assert.match(s.wa.at(-1), /pulih/);
});

test('WhatsApp terputus 15 menit dan putus-sambung beruntun memicu alarm', async () => {
  const s = setup();
  s.mon.recordInbound({ live: true });
  s.probe.wa.ready = false;
  await s.mon.check();
  s.clock.t += 16 * 60 * 1000;
  for (let i = 0; i < 10; i++) s.mon.recordDisconnect(405);
  const found = await s.mon.check();
  assert.ok(found['wa-terputus']);
  assert.match(found['wa-putus-sambung'], /405×10/);
  assert.equal(s.mail.length, 2, 'email tetap terkirim walau WhatsApp mati');
});

test('disk/RAM menipis memicu alarm', async () => {
  const s = setup();
  s.probe.system = { diskFreePct: 4, memAvailMb: 120 };
  const found = await s.mon.check();
  assert.ok(found['disk-penuh'] && found['ram-habis']);
});

test('laporan harian terkirim sekali setelah 07.00 WIB berisi statistik kemarin + pembaruan', async () => {
  // 10 Des 2026 12.00 WIB: catat aktivitas
  const s = setup({ start: Date.UTC(2026, 11, 10, 5), email: false, updates: [{ name: 'Baileys (WhatsApp)', current: '7.0.0-rc14', latest: '7.2.0' }] });
  for (let i = 0; i < 5; i++) s.mon.recordInbound({ live: true });
  s.mon.recordInbound({ live: false });
  s.mon.recordDisconnect(500);
  s.mon.recordAgent({ ok: true });
  s.mon.recordAgent({ ok: false, error: 'timeout' });
  // 11 Des 06.30 WIB: belum waktunya laporan, tapi cek pembaruan jalan
  s.clock.t = Date.UTC(2026, 11, 10, 23, 30);
  await s.mon.tick();
  assert.equal(s.wa.filter(x => /Laporan Kesehatan/.test(x)).length, 0);
  assert.equal(s.wa.filter(x => /🆕 \*Pembaruan tersedia/.test(x)).length, 1);
  // 07.05 WIB
  s.clock.t = Date.UTC(2026, 11, 11, 0, 5);
  await s.mon.tick();
  await s.mon.tick();
  const reports = s.wa.filter(x => /Laporan Kesehatan/.test(x));
  assert.equal(reports.length, 1);
  const r = reports[0];
  assert.match(r, /Pesan live masuk: ✅ 5 \(\+1 sinkron\)/);
  assert.match(r, /Putus-sambung: 1× \(500×1\)/);
  assert.match(r, /1 berhasil, 1 gagal/);
  assert.match(r, /gemini-4-hydrogen-high/);
  assert.match(r, /Rp10\.000\.000 \(\+0,0%\) vs beli-tahan −19,7%/);
  assert.match(r, /belum diatur/);
  assert.match(r, /7\.0\.0-rc14 → 7\.2\.0/);
  assert.doesNotMatch(r, /Belum ada catatan/);
  assert.match(s.mon.buildReport({ date: '2026-12-01' }), /Belum ada catatan/);
  assert.equal(s.wa.filter(x => /🆕 \*Pembaruan tersedia/.test(x)).length, 1, 'pembaruan yang sama tidak dikabarkan ulang');
});

test('penghitung bertahan setelah restart', async () => {
  const s = setup();
  s.mon.recordInbound({ live: true });
  s.mon.recordAgent({ ok: false, error: 'x' });
  s.mon.flush();
  const again = createHealthMonitor({ file: path.join(s.dir, 'h.json'), sendWhatsApp: async () => true, now: () => s.clock.t, log: { warn() {} } });
  const st = again.state();
  assert.equal(st.days['2026-12-11'].live, 1);
  assert.equal(st.agentFailStreak, 1);
});

test('compareVersions memahami rilis kandidat', () => {
  assert.equal(compareVersions('7.2.0', '7.0.0-rc14'), 1);
  assert.equal(compareVersions('7.0.0-rc14', '7.0.0-rc9'), 1);
  assert.equal(compareVersions('7.0.0', '7.0.0-rc14'), 1);
  assert.equal(compareVersions('7.2.0', '7.2.0'), 0);
  assert.equal(compareVersions('6.7.24', '7.2.0'), -1);
});

test('mailer: percakapan SMTP lengkap + pesan UTF-8', async () => {
  const got = [];
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    sock.on('error', () => {}); // klien menutup koneksi tepat setelah QUIT
    let inData = false;
    let buf = '';
    sock.write('220 tes ESMTP\r\n');
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        got.push(line);
        if (inData) {
          if (line === '.') { inData = false; sock.write('250 OK diterima\r\n'); }
          continue;
        }
        if (line.startsWith('EHLO')) sock.write('250-tes\r\n250 AUTH PLAIN\r\n');
        else if (line.startsWith('AUTH PLAIN')) sock.write('235 OK\r\n');
        else if (line.startsWith('MAIL') || line.startsWith('RCPT')) sock.write('250 OK\r\n');
        else if (line === 'DATA') { inData = true; sock.write('354 lanjut\r\n'); }
        else if (line === 'QUIT') { sock.write('221 dah\r\n'); sock.end(); }
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    await sendMail({ host: '127.0.0.1', port, secure: false, user: 'joko@contoh.id', pass: 'rahasia', to: 'mas@contoh.id' }, { subject: 'Alarm — tes', text: 'Halo\n.baris titik' });
  } finally {
    server.close();
  }
  const auth = got.find(l => l.startsWith('AUTH PLAIN')).slice(11);
  assert.equal(Buffer.from(auth, 'base64').toString(), '\0joko@contoh.id\0rahasia');
  assert.ok(got.includes('RCPT TO:<mas@contoh.id>'));
  assert.ok(got.some(l => l.startsWith('Subject: =?UTF-8?B?')));
});

test('mailer: penolakan server menjadi Error yang jelas', async () => {
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.write('220 tes\r\n');
    sock.on('data', (d) => {
      if (String(d).startsWith('EHLO')) sock.write('250 tes\r\n');
      else if (String(d).startsWith('AUTH')) sock.write('535 5.7.8 Username and Password not accepted\r\n');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(
      sendMail({ host: '127.0.0.1', port: server.address().port, secure: false, user: 'a@b.c', pass: 'x', to: 'd@e.f' }, { subject: 's', text: 't' }),
      /535 5\.7\.8/
    );
  } finally {
    server.close();
  }
});

test('mailer: konfigurasi & pesan', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'joko-mail-'));
  const f = path.join(dir, 'm.json');
  assert.equal(loadMailConfig(f), null);
  fs.writeFileSync(f, JSON.stringify({ user: 'a@gmail.com', pass: 'p', to: 'b@contoh.id' }));
  assert.deepEqual(loadMailConfig(f), { host: 'smtp.gmail.com', port: 465, secure: true, user: 'a@gmail.com', pass: 'p', to: 'b@contoh.id', from: 'a@gmail.com' });
  const msg = buildMessage({ from: 'a@gmail.com', to: 'b@contoh.id', subject: 'Plain', text: 'x' });
  assert.match(msg, /Subject: Plain\r\n/);
  assert.match(msg, /Content-Transfer-Encoding: base64/);
});
