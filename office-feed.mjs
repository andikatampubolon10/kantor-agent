/**
 * Jembatan aktivitas Joko -> Kantor 3D (skills/kantor-agent).
 * ------------------------------------------------------------
 * Kantor 3D membaca transkrip berformat Claude Code di ~/.claude/projects/<slug-project>/:
 *   <sesi>.jsonl                               sesi utama  -> Ketua (Joko) di mejanya
 *   <sesi>/subagents/agent-<id>.jsonl + .meta.json   satu pekerjaan -> anggota tim / freelancer
 * Modul ini menulis file itu untuk setiap pekerjaan agen Joko (balas chat, panel, jadwal, trading,
 * transkripsi, coding). Isinya HANYA label tugas & tahap kerja — tidak pernah isi pesan, nama/nomor
 * kontak, atau hasil kerja (panel kantor bisa dibuka dari domain publik).
 *
 *   const feed = createOfficeFeed({ projectDir });
 *   const job = feed.start({ kind: 'trading', title: 'Analisis paper trading' });
 *   job.step('Memakai model claude-opus');  ...  job.end({ ok: true });
 *
 * Tulis gagal = diabaikan (kantor hanya tampilan; tidak boleh mengganggu Joko).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const OFFICE_KINDS = Object.freeze({
  chat: 'Membalas chat WhatsApp',
  panel: 'Menjawab chat dari panel',
  jadwal: 'Menjalankan tugas terjadwal',
  trading: 'Analisis paper trading',
  transkrip: 'Menganalisis transkrip rekaman',
  coding: 'Mode coding',
  tamu: 'Membalas tamu'
});

const KEEP_DAYS = 8;          // kantor menampilkan 7 hari terakhir
const HEARTBEAT_MS = 5 * 60 * 1000; // < running_window kantor (15 mnt) supaya pekerjaan panjang tetap "berjalan"

export function transcriptsRoot(projectDir, home = os.homedir()) {
  return path.join(home, '.claude', 'projects', path.resolve(projectDir).replace(/[^a-zA-Z0-9]/g, '-'));
}

/** Label aman: satu baris, tanpa karakter kontrol, dipotong. */
export function safeLabel(s, max = 100) {
  const t = String(s ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function createOfficeFeed({ projectDir, home = os.homedir(), now = () => Date.now(), log = console, heartbeatMs = HEARTBEAT_MS } = {}) {
  const root = transcriptsRoot(projectDir, home);
  const iso = () => new Date(now()).toISOString();
  const day = () => {
    const d = new Date(now() + 7 * 3600 * 1000); // tanggal WIB
    return d.toISOString().slice(0, 10);
  };
  const session = () => `joko-${day()}`;
  const active = new Map();
  let seq = 0;
  let warned = false;

  const write = (file, obj, append = true) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      (append ? fs.appendFileSync : fs.writeFileSync)(file, JSON.stringify(obj) + '\n');
    } catch (err) {
      if (!warned) { warned = true; log.warn?.(`[Kantor] ⚠️ Gagal menulis aktivitas kantor: ${err.message}`); }
    }
  };
  const main = (content, stop) => write(path.join(root, `${session()}.jsonl`), { type: 'assistant', timestamp: iso(), message: { ...(stop ? { stop_reason: 'end_turn' } : {}), content } });

  function cleanup() {
    const cutoff = now() - KEEP_DAYS * 86400 * 1000;
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.name.startsWith('joko-')) continue;
      const p = path.join(root, e.name);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true }); } catch { /* abaikan */ }
    }
  }
  cleanup();

  return {
    root,
    activeCount: () => active.size,
    /**
     * Mulai satu pekerjaan. kind: kunci OFFICE_KINDS; title: label tambahan (tanpa data pribadi).
     * Mengembalikan { id, step(text), end({ ok, note }) }.
     */
    start({ kind = 'chat', title = '' } = {}) {
      const id = `${now().toString(36)}${(++seq).toString(36)}`;
      const sess = session();
      const base = path.join(root, sess, 'subagents', `agent-${id}`);
      const desc = safeLabel([OFFICE_KINDS[kind] || safeLabel(kind, 40), safeLabel(title, 60)].filter(Boolean).join(': '), 120);
      write(`${base}.meta.json`, { agentType: safeLabel(kind, 40) || 'joko', description: desc }, false);
      write(`${base}.jsonl`, { type: 'user', timestamp: iso(), message: { content: `Tugas: ${desc}` } }, false);
      main([{ type: 'tool_use', name: 'Agent', input: { description: desc } }]);
      let done = false;
      const step = (text) => {
        if (done) return;
        write(`${base}.jsonl`, { type: 'assistant', timestamp: iso(), message: { content: [{ type: 'tool_use', name: safeLabel(text, 60) || 'Bekerja', input: {} }] } });
      };
      const started = now();
      const hb = setInterval(() => step(`Masih bekerja (${Math.round((now() - started) / 60000)} mnt)`), heartbeatMs);
      hb.unref?.();
      const job = {
        id,
        step,
        end({ ok = true, note = '' } = {}) {
          if (done) return;
          done = true;
          clearInterval(hb);
          active.delete(id);
          const text = ok ? `Selesai${note ? `: ${safeLabel(note, 80)}` : ''}` : `Gagal${note ? `: ${safeLabel(note, 80)}` : ''}`;
          write(`${base}.jsonl`, { type: 'assistant', timestamp: iso(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
          if (active.size === 0) main([{ type: 'text', text: 'Semua pekerjaan selesai.' }], true);
        }
      };
      active.set(id, job);
      step('Menyiapkan tugas');
      return job;
    }
  };
}
