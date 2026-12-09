// Ubah mcp_config.json laptop (Windows) -> versi Linux untuk VPS. Tulis ke stdout (langsung dipipa ke ssh, tidak disimpan).
import fs from 'node:fs';
import os from 'node:os';
const src = JSON.parse(fs.readFileSync(os.homedir() + '/.gemini/config/mcp_config.json', 'utf8'));
const servers = src.mcpServers || src;
const out = {};
for (const [id, v] of Object.entries(servers)) {
  const e = { ...v };
  if (id === 'joko') { e.command = '/usr/bin/node'; e.args = ['/home/joko/kantor-agent/joko-mcp-server.mjs']; }
  else if (id === 'github') { e.command = '/home/joko/.local/bin/github-mcp-server'; e.disabled = !process.argv.includes('--github'); }
  else if (e.command && /[A-Za-z]:\\/.test(e.command)) { e.disabled = true; }
  out[id] = e;
}
process.stdout.write(JSON.stringify(src.mcpServers ? { ...src, mcpServers: out } : out, null, 2));
