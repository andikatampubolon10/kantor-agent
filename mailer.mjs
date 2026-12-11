/**
 * Pengirim email SMTP minimal (tanpa dependensi) untuk alarm cadangan Joko.
 * Dipakai bila WhatsApp sendiri yang bermasalah, sehingga alarm tetap sampai.
 *
 * Konfigurasi di file JSON (mis. .joko-alert-email.json, izin 600), dibuat Mas lewat
 * deploy/atur-email-alarm.sh:
 *   { "host": "smtp.gmail.com", "port": 465, "user": "akun@gmail.com",
 *     "pass": "<sandi aplikasi>", "to": "tujuan@contoh.id" }
 * Port 465 = TLS langsung (SMTPS). Opsi secure:false hanya untuk tes lokal.
 */
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';

export function loadMailConfig(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!c || !c.user || !c.pass || !c.to) return null;
    return { host: c.host || 'smtp.gmail.com', port: Number(c.port) || 465, secure: c.secure !== false, user: String(c.user), pass: String(c.pass), to: String(c.to), from: c.from ? String(c.from) : String(c.user) };
  } catch {
    return null;
  }
}

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

/** Pesan MIME teks UTF-8 (badan base64, baris 76 karakter). */
export function buildMessage({ from, to, subject, text, date = new Date() }) {
  const body = b64(String(text).replace(/\r?\n/g, '\r\n')).replace(/.{1,76}/g, '$&\r\n');
  return [
    `From: Joko <${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body
  ].join('\r\n');
}

/** Kirim satu email. Melempar Error bila server menolak / koneksi gagal. */
export function sendMail(config, { subject, text }, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const { host, port, secure = true, user, pass, to, from = user } = config;
    const socket = secure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    let buf = '';
    let waiter = null;
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('SMTP: waktu habis')), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('error', (e) => finish(new Error(`SMTP: ${e.message}`)));
    socket.on('close', () => finish(new Error('SMTP: koneksi ditutup server')));
    socket.on('data', (d) => {
      buf += d;
      // Balasan lengkap: baris terakhir berbentuk "kode<spasi>teks".
      const lines = buf.split('\r\n');
      const last = lines.length >= 2 ? lines[lines.length - 2] : '';
      if (/^\d{3} /.test(last) && waiter) {
        const reply = buf;
        buf = '';
        const w = waiter;
        waiter = null;
        w(reply);
      }
    });
    const expect = (code) => new Promise((res, rej) => {
      waiter = (reply) => (reply.startsWith(String(code)) ? res(reply) : rej(new Error(`SMTP: diharapkan ${code}, dapat "${reply.trim().split('\r\n').pop().slice(0, 160)}"`)));
    });
    const cmd = (line, code) => { const p = expect(code); socket.write(`${line}\r\n`); return p; };

    (async () => {
      await expect(220);
      await cmd('EHLO joko.local', 250);
      await cmd(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`, 235);
      await cmd(`MAIL FROM:<${from}>`, 250);
      await cmd(`RCPT TO:<${to}>`, 250);
      await cmd('DATA', 354);
      const msg = buildMessage({ from, to, subject, text }).replace(/\r\n\./g, '\r\n..');
      await cmd(`${msg}\r\n.`, 250);
      socket.write('QUIT\r\n');
      finish(null, true);
    })().catch((e) => finish(e));
  });
}
