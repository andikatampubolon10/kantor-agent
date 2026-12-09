#!/usr/bin/env bash
# Pindahkan Joko dari laptop (Windows) ke VPS Linux. Jalankan lewat pindah-ke-vps.bat (Git Bash).
#   1. hentikan Joko di laptop + matikan autostart (sesi WhatsApp tidak boleh dipakai 2 mesin)
#   2. salin kode & data (sesi WhatsApp, memori, paper trading, jadwal, akses grup) ke VPS
#   3. konfigurasi konektor MCP versi Linux + token OAuth konektor
#   4. pasang & nyalakan layanan systemd 'joko', cek panel menyala
# Syarat: VPS sudah disiapkan (user joko, Node 22, agy login) dan kunci ~/.ssh/joko_vps terpasang.
set -euo pipefail
VPS="${1:?Pakai: pindah-ke-vps.sh <IP-VPS>}"
KEY="$HOME/.ssh/joko_vps"
SSHO=(-i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15)
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"
STARTUP="$APPDATA/Microsoft/Windows/Start Menu/Programs/Startup/AntigravityWhatsAppAssistant.vbs"

say() { printf '\n\033[36m== %s\033[0m\n' "$*"; }

say "0/5 Cek koneksi VPS & agy"
ssh "${SSHO[@]}" joko@"$VPS" 'test -x ~/.local/bin/agy && node -v' || { echo "VPS belum siap (agy/Node)."; exit 1; }

say "1/5 Hentikan Joko di laptop"
cmd //c "stop-wa-assistant.bat" < /dev/null > /dev/null 2>&1 || true
if [ -f "$STARTUP" ]; then mv "$STARTUP" "$STARTUP.dipindah-ke-vps"; echo "Autostart laptop dimatikan."; fi
if curl -s -m 3 http://127.0.0.1:8795/ >/dev/null; then echo "Joko di laptop MASIH hidup (port 8795). Hentikan dulu, lalu ulangi."; exit 1; fi
echo "Joko di laptop sudah berhenti."

say "2/5 Salin kode terbaru & data Joko"
DATA=()
for f in baileys_auth_info .wa-assistant-session.json .joko-state.json .joko-memory.json .joko-settings.json \
         .joko-trading.json .joko-trading.arsip-*.json .group-history.json .group-access.json .personal-access.json \
         cron-jobs.json .joko-admin-token .joko-tools-token .tj-cache threads-cookies.json .latest-briefing-draft.txt; do
  [ -e "$f" ] && DATA+=("$f")
done
ssh "${SSHO[@]}" joko@"$VPS" 'mkdir -p ~/kantor-agent && cd ~/kantor-agent && [ -d baileys_auth_info ] && mv baileys_auth_info baileys_auth_backup_$(date +%Y%m%d%H%M) || true'
{ git ls-files -z; git ls-files -z --others --exclude-standard deploy; printf '%s\0' "${DATA[@]}"; } | tar --null -T - -cf - | ssh "${SSHO[@]}" joko@"$VPS" 'tar -xf - -C ~/kantor-agent && cd ~/kantor-agent && chmod 600 .joko-admin-token .joko-tools-token 2>/dev/null; chmod -R go-rwx baileys_auth_info; npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null && echo "kode + data tersalin"'

say "3/5 Konektor MCP (versi Linux) & token OAuth"
GH=""; ssh "${SSHO[@]}" joko@"$VPS" 'test -x ~/.local/bin/github-mcp-server' && GH="--github"
node "$HERE/deploy/mcp-linux.mjs" $GH | ssh "${SSHO[@]}" joko@"$VPS" 'mkdir -p ~/.gemini/config && umask 077 && cat > ~/.gemini/config/mcp_config.json'
CLI="$HOME/.gemini/antigravity-cli"
( cd "$CLI" && tar -cf - mcp_oauth_tokens.json mcp ) | ssh "${SSHO[@]}" joko@"$VPS" 'mkdir -p ~/.gemini/antigravity-cli && tar -xf - -C ~/.gemini/antigravity-cli && chmod 600 ~/.gemini/antigravity-cli/mcp_oauth_tokens.json && echo "konektor tersalin"'
[ -z "$GH" ] && echo "(GitHub MCP belum ada di VPS -> dimatikan dulu; konektor lain aktif)"

say "4/5 Pasang & nyalakan layanan systemd"
ssh "${SSHO[@]}" root@"$VPS" 'cp /home/joko/kantor-agent/deploy/joko.service /etc/systemd/system/joko.service && systemctl daemon-reload && systemctl enable --now joko && sleep 12 && systemctl is-active joko'

say "5/5 Cek Joko di VPS"
ssh "${SSHO[@]}" joko@"$VPS" 'curl -s -m 5 http://127.0.0.1:8795/ | head -c 300; echo; tail -n 6 ~/kantor-agent/logs/joko-$(date +%F).log 2>/dev/null'
echo
echo "SELESAI. Joko sekarang berjalan di VPS $VPS."
echo "Panel admin : ssh -L 8795:127.0.0.1:8795 joko@$VPS  lalu buka http://127.0.0.1:8795/admin"
echo "Log         : ssh joko@$VPS 'journalctl -u joko -f'   (atau logs/ di ~/kantor-agent)"
echo "Batal pindah: ssh root@$VPS 'systemctl disable --now joko', lalu kembalikan autostart:"
echo "              mv \"$STARTUP.dipindah-ke-vps\" \"$STARTUP\" && start-wa-assistant.bat"
