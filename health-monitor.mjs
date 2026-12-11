/**
 * Pemantau kesehatan Joko: mendeteksi kerusakan yang "senyap" lalu mengabari Mas.
 *
 * Latar belakang (Des 2026): model AI hilang dan WhatsApp berhenti mengirim pesan live,
 * dua-duanya baru ketahuan berhari-hari kemudian. Modul ini:
 *  - mencatat pesan masuk (live/sinkron), putus-sambung WhatsApp, dan hasil panggilan AI;
 *  - tiap beberapa menit memeriksa kondisi alarm dan mengirim peringatan (WhatsApp + email
 *    cadangan), diulang tiap beberapa jam selama masih bermasalah, plus kabar saat pulih;
 *  - mengirim laporan kesehatan harian (default 07.00 WIB);
 *  - memeriksa versi terbaru library WhatsApp (Baileys) sekali sehari.
 * Penghitung disimpan ke file agar tidak hilang saat restart.
 */
import { readJsonFile, writeJsonAtomic } from './json-store.mjs';

const WIB_MS = 7 * 3600 * 1000;
const HOUR = 3600 * 1000;
const MIN = 60 * 1000;
export const wibDate = (t) => new Date(t + WIB_MS).toISOString().slice(0, 10);
export const wibHour = (t) => new Date(t + WIB_MS).getUTCHours();

export const DEFAULT_HEALTH_CONFIG = Object.freeze({
  reportHour: 7,              // laporan harian (WIB)
  noLiveMs: 3 * HOUR,         // tanpa pesan live selama ini = alarm
  liveWatchHours: [9, 22],    // ...hanya diperiksa pada jam-jam ramai (WIB)
  waDownMs: 15 * MIN,         // WhatsApp tidak tersambung selama ini = alarm
  flapWindowMs: HOUR,
  flapCount: 10,              // putus-sambung sebanyak ini dalam 1 jam = alarm
  agentFailStreak: 3,         // panggilan AI gagal berturut-turut = alarm
  diskFreePctMin: 10,
  memAvailMbMin: 200,
  realertMs: 6 * HOUR,        // ulangi alarm yang masih aktif
  keepDays: 14
});

/** Bandingkan versi semver sederhana (7.0.0-rc14 < 7.2.0). */
export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre = ''] = String(v || '').replace(/^v/, '').split('-');
    return { nums: core.split('.').map(n => parseInt(n, 10) || 0), pre };
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] || 0) - (y.nums[i] || 0);
    if (d) return Math.sign(d);
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre, 'en', { numeric: true });
}

const emptyDay = () => ({ live: 0, sync: 0, disconnects: 0, codes: {}, agentOk: 0, agentFail: 0, errors: [], alarms: [] });

const fmtInt = (n) => Number(n || 0).toLocaleString('id-ID');
const fmtPct = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1).replace('.', ',')}%`;
const fmtRp = (n) => `Rp${Math.round(n).toLocaleString('id-ID')}`;
const fmtDur = (ms) => {
  const m = Math.round(ms / MIN);
  if (m < 60) return `${m} menit`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} jam${m % 60 ? ` ${m % 60} menit` : ''}`;
  return `${Math.floor(h / 24)} hari ${h % 24} jam`;
};
const fmtClock = (t) => new Date(t + WIB_MS).toISOString().slice(11, 16).replace(':', '.');
const fmtDayLabel = (date) => {
  const d = new Date(`${date}T00:00:00Z`);
  return d.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
};

/**
 * @param {object} o
 * @param {string} o.file                     file penyimpanan penghitung
 * @param {(text:string)=>Promise<boolean>} o.sendWhatsApp
 * @param {null|((subject:string,text:string)=>Promise<any>)} [o.sendEmail]  null = belum diatur
 * @param {() => boolean} [o.emailEnabled]  apakah konfigurasi email sudah ada (dibaca ulang tiap kirim)
 * @param {object} o.probes  { wa(): {ready}, system(): {diskFreePct, memAvailMb, uptimeMs}, trading(): {...}|null, models(): {heavy, light, fallback}|null }
 * @param {() => Promise<Array<{name:string,current:string,latest:string}>>} [o.checkUpdates]
 */
export function createHealthMonitor({
  file,
  sendWhatsApp,
  sendEmail = null,
  emailEnabled = () => !!sendEmail,
  probes = {},
  checkUpdates = async () => [],
  config = {},
  now = () => Date.now(),
  log = console
}) {
  const cfg = { ...DEFAULT_HEALTH_CONFIG, ...config };
  const startedAt = now();
  const st = readJsonFile(file, null, { validate: (d) => d && typeof d === 'object' && d.days && typeof d.days === 'object' }) || {
    days: {}, lastLiveAt: 0, lastAgentOkAt: 0, agentFailStreak: 0, lastAgentError: '', alerts: {}, lastReportDate: '', lastUpdateCheckDate: '', updates: [], notifiedUpdates: {}
  };
  st.alerts ||= {};
  st.notifiedUpdates ||= {};
  st.updates ||= [];
  const disconnectTimes = [];
  let waDownSince = 0;
  let dirty = false;
  let timer = null;
  let ticking = false;

  const today = () => {
    const d = wibDate(now());
    st.days[d] ||= emptyDay();
    return st.days[d];
  };
  const touch = () => { dirty = true; };
  const save = () => {
    if (!dirty) return;
    const keep = Object.keys(st.days).sort().slice(-cfg.keepDays);
    for (const d of Object.keys(st.days)) if (!keep.includes(d)) delete st.days[d];
    try { writeJsonAtomic(file, st); dirty = false; } catch (err) { log.warn?.(`[Kesehatan] Gagal menyimpan ${file}: ${err.message}`); }
  };

  // ---------- pencatatan ----------
  function recordInbound({ live }) {
    const d = today();
    if (live) { d.live++; st.lastLiveAt = now(); } else d.sync++;
    touch();
  }
  function recordDisconnect(code) {
    const d = today();
    d.disconnects++;
    const k = String(code ?? '?');
    d.codes[k] = (d.codes[k] || 0) + 1;
    const t = now();
    disconnectTimes.push(t);
    while (disconnectTimes.length && t - disconnectTimes[0] > cfg.flapWindowMs) disconnectTimes.shift();
    touch();
  }
  function recordAgent({ ok, error }) {
    const d = today();
    if (ok) {
      d.agentOk++;
      st.agentFailStreak = 0;
      st.lastAgentOkAt = now();
    } else {
      d.agentFail++;
      st.agentFailStreak = (st.agentFailStreak || 0) + 1;
      st.lastAgentError = String(error || 'galat').slice(0, 200);
      d.errors.push(st.lastAgentError);
      if (d.errors.length > 5) d.errors.shift();
    }
    touch();
  }

  // ---------- alarm ----------
  function evaluate() {
    const t = now();
    const found = {};
    const wa = probes.wa?.() || {};
    if (wa.ready) waDownSince = 0;
    else if (!waDownSince) waDownSince = t;
    if (waDownSince && t - waDownSince >= cfg.waDownMs) {
      found['wa-terputus'] = `WhatsApp Joko tidak tersambung selama ${fmtDur(t - waDownSince)}. Joko tidak bisa menerima maupun mengirim pesan.`;
    }
    const lastLive = Math.max(st.lastLiveAt || 0, startedAt);
    const h = wibHour(t);
    if (h >= cfg.liveWatchHours[0] && h < cfg.liveWatchHours[1] && t - lastLive >= cfg.noLiveMs) {
      found['tanpa-pesan'] = `Sudah ${fmtDur(t - lastLive)} tidak ada satu pun pesan WhatsApp live yang masuk${st.lastLiveAt ? ` (terakhir ${fmtClock(st.lastLiveAt)} WIB)` : ''}, padahal biasanya ratusan per hari. Kemungkinan WhatsApp berhenti mengirim pesan ke Joko (pesan Mas tidak terbaca) — perlu dicek/diperbarui.`;
    }
    if (disconnectTimes.filter(x => t - x <= cfg.flapWindowMs).length >= cfg.flapCount) {
      found['wa-putus-sambung'] = `Koneksi WhatsApp putus-sambung ${disconnectTimes.length}× dalam 1 jam terakhir (kode: ${Object.entries(today().codes).map(([c, n]) => `${c}×${n}`).join(', ')}).`;
    }
    if ((st.agentFailStreak || 0) >= cfg.agentFailStreak) {
      found['ai-gagal'] = `${st.agentFailStreak} panggilan AI berturut-turut gagal. Galat terakhir: ${st.lastAgentError || '-'}`;
    }
    const sys = probes.system?.() || {};
    if (typeof sys.diskFreePct === 'number' && sys.diskFreePct < cfg.diskFreePctMin) {
      found['disk-penuh'] = `Disk VPS hampir penuh: sisa ${sys.diskFreePct.toFixed(0)}%.`;
    }
    if (typeof sys.memAvailMb === 'number' && sys.memAvailMb < cfg.memAvailMbMin) {
      found['ram-habis'] = `RAM VPS hampir habis: tersedia ${Math.round(sys.memAvailMb)} MB.`;
    }
    return found;
  }

  async function notify(subject, text, { email = true } = {}) {
    let wa = false;
    let mail = false;
    try { wa = !!(await sendWhatsApp(text)); } catch (err) { log.warn?.(`[Kesehatan] Kirim WhatsApp gagal: ${err.message}`); }
    if (email && sendEmail && emailEnabled()) {
      try { await sendEmail(subject, text.replace(/\*/g, '')); mail = true; } catch (err) { log.warn?.(`[Kesehatan] Kirim email gagal: ${err.message}`); }
    }
    return { wa, mail };
  }

  async function check() {
    const t = now();
    const found = evaluate();
    for (const [key, msg] of Object.entries(found)) {
      const a = st.alerts[key];
      if (a && t - a.lastSentAt < cfg.realertMs) continue;
      const first = !a;
      log.warn?.(`[Kesehatan] 🚨 ${key}: ${msg}`);
      const sent = await notify(`[Joko] Alarm: ${key}`, `🚨 *Alarm Kesehatan Joko*${first ? '' : ' (masih terjadi)'}\n\n${msg}`);
      st.alerts[key] = { since: a?.since || t, lastSentAt: t, msg, viaEmail: (a?.viaEmail || sent.mail) };
      if (first) today().alarms.push({ key, at: t });
      touch();
    }
    for (const key of Object.keys(st.alerts)) {
      if (found[key]) continue;
      const a = st.alerts[key];
      delete st.alerts[key];
      touch();
      log.log?.(`[Kesehatan] ✅ ${key} pulih setelah ${fmtDur(t - a.since)}.`);
      await notify(`[Joko] Pulih: ${key}`, `✅ *Joko pulih*: ${key} sudah normal kembali (bermasalah ${fmtDur(t - a.since)}).`, { email: !!a.viaEmail });
    }
    save();
    return found;
  }

  // ---------- laporan ----------
  function dayLine(d) {
    const codes = Object.entries(d.codes).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, n]) => `${c}×${n}`).join(', ');
    return { codes };
  }

  function buildReport({ date = wibDate(now() - 24 * HOUR) } = {}) {
    const d = st.days[date] || emptyDay();
    const wa = probes.wa?.() || {};
    const sys = probes.system?.() || {};
    const lines = [`🩺 *Laporan Kesehatan Joko* — ${fmtDayLabel(date)}`, ''];
    if (!st.days[date]) lines.push('_(Belum ada catatan untuk hari ini — pemantau baru aktif; angka lengkap mulai laporan berikutnya.)_', '');

    const liveIcon = d.live > 0 ? '✅' : '🚨';
    const { codes } = dayLine(d);
    lines.push(`*WhatsApp* ${wa.ready ? '✅ tersambung' : '⚠️ sedang tidak tersambung'}`);
    lines.push(`• Pesan live masuk: ${liveIcon} ${fmtInt(d.live)}${d.sync ? ` (+${fmtInt(d.sync)} sinkron)` : ''}`);
    lines.push(`• Putus-sambung: ${fmtInt(d.disconnects)}×${codes ? ` (${codes})` : ''}`);

    const total = d.agentOk + d.agentFail;
    const aiIcon = d.agentFail === 0 ? '✅' : (d.agentOk >= d.agentFail ? '⚠️' : '🚨');
    lines.push('', `*AI (Antigravity)* ${total ? `${aiIcon} ${fmtInt(d.agentOk)} berhasil, ${fmtInt(d.agentFail)} gagal` : 'tidak ada panggilan'}`);
    const models = probes.models?.();
    if (models) lines.push(`• Model: berat ${models.heavy}, ringan ${models.light}, cadangan ${models.fallback}`);
    if (d.errors.length) lines.push(`• Galat terakhir: ${d.errors[d.errors.length - 1].slice(0, 140)}`);

    const tr = probes.trading?.();
    if (tr) {
      lines.push('', `*Paper trading* ekuitas ${fmtRp(tr.equity)} (${fmtPct(tr.returnPct)}) vs beli-tahan ${fmtPct(tr.benchmarkReturnPct)}`);
      lines.push(`• Transaksi: ${fmtInt(tr.trades)}${tr.lastDecision ? ` • keputusan terakhir ${tr.lastDecision}` : ''}${tr.lastError ? ` • ⚠️ ${String(tr.lastError).slice(0, 100)}` : ''}`);
    }

    lines.push('', '*Server*');
    const parts = [];
    if (typeof sys.diskFreePct === 'number') parts.push(`disk sisa ${sys.diskFreePct.toFixed(0)}%`);
    if (typeof sys.memAvailMb === 'number') parts.push(`RAM tersedia ${(sys.memAvailMb / 1024).toFixed(1).replace('.', ',')} GB`);
    if (typeof sys.uptimeMs === 'number') parts.push(`Joko aktif ${fmtDur(sys.uptimeMs)}`);
    if (parts.length) lines.push(`• ${parts.join(' • ')}`);
    lines.push(`• Email alarm cadangan: ${sendEmail && emailEnabled() ? '✅ aktif' : '⚠️ belum diatur (jalankan deploy/atur-email-alarm.sh)'}`);
    if (st.updates.length) {
      lines.push(`• Pembaruan tersedia: ${st.updates.map(u => `${u.name} ${u.current} → ${u.latest}`).join(', ')}`);
    } else if (st.lastUpdateCheckDate) {
      lines.push('• Library WhatsApp: versi terbaru ✅');
    }

    const active = Object.entries(st.alerts);
    const alarmsYesterday = d.alarms.length;
    lines.push('', active.length
      ? `🚨 *Alarm aktif:* ${active.map(([k, a]) => `${k} (sejak ${fmtClock(a.since)})`).join(', ')}`
      : `✅ Tidak ada alarm aktif${alarmsYesterday ? ` (kemarin ${alarmsYesterday} alarm, sudah pulih)` : ''}.`);
    return lines.join('\n');
  }

  async function runUpdateCheck() {
    try {
      const list = await checkUpdates();
      st.updates = (list || []).filter(u => u && u.latest && u.current && compareVersions(u.latest, u.current) > 0);
      st.lastUpdateCheckDate = wibDate(now());
      touch();
      for (const u of st.updates) {
        if (st.notifiedUpdates[u.name] === u.latest) continue;
        st.notifiedUpdates[u.name] = u.latest;
        await notify(`[Joko] Pembaruan ${u.name}`, `🆕 *Pembaruan tersedia*: ${u.name} ${u.current} → *${u.latest}*.\nLibrary yang usang pernah membuat Joko berhenti menerima pesan (Des 2026), jadi sebaiknya diperbarui.`, { email: false });
      }
    } catch (err) {
      log.warn?.(`[Kesehatan] Cek pembaruan gagal: ${err.message}`);
    }
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      await check();
      const t = now();
      const date = wibDate(t);
      if (st.lastUpdateCheckDate !== date && wibHour(t) >= cfg.reportHour - 1) await runUpdateCheck();
      if (st.lastReportDate !== date && wibHour(t) >= cfg.reportHour) {
        st.lastReportDate = date;
        touch();
        await notify('[Joko] Laporan kesehatan harian', buildReport(), { email: false });
      }
      save();
    } catch (err) {
      log.warn?.(`[Kesehatan] Pemeriksaan gagal: ${err.message}`);
    } finally {
      ticking = false;
    }
  }

  function statusText() {
    return buildReport({ date: wibDate(now()) }).replace('*Laporan Kesehatan Joko* —', '*Kesehatan Joko hari ini* —');
  }

  return {
    recordInbound,
    recordDisconnect,
    recordAgent,
    check,
    tick,
    buildReport,
    statusText,
    runUpdateCheck,
    sendTestAlarm: () => notify('[Joko] Tes alarm', '🧪 Tes alarm Joko: jalur WhatsApp & email cadangan berfungsi.'),
    start({ everyMs = 5 * MIN } = {}) {
      if (timer) return;
      timer = setInterval(() => tick(), everyMs);
      timer.unref?.();
      setTimeout(() => tick(), 60 * 1000).unref?.();
    },
    stop() { clearInterval(timer); timer = null; save(); },
    flush: save,
    state: () => st
  };
}
