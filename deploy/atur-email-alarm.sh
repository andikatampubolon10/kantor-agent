#!/usr/bin/env bash
# Atur email cadangan untuk alarm kesehatan Joko (dipakai bila WhatsApp bermasalah).
# Jalankan di VPS sebagai user joko:   bash ~/kantor-agent/deploy/atur-email-alarm.sh
#
# Butuh "Sandi Aplikasi" Gmail (bukan sandi Google biasa):
#   1. Akun Google pengirim harus memakai Verifikasi 2 Langkah.
#   2. Buka https://myaccount.google.com/apppasswords -> buat sandi bernama "Joko".
#   3. Salin 16 hurufnya, tempel saat diminta di bawah (tidak tampil di layar).
set -euo pipefail
cd "$(dirname "$0")/.."
FILE=.joko-alert-email.json

read -r -p "Gmail pengirim (mis. akun.joko@gmail.com): " SMTP_USER
read -r -s -p "Sandi Aplikasi Gmail (16 huruf, tidak tampil): " SMTP_PASS; echo
SMTP_PASS=${SMTP_PASS// /}
read -r -p "Kirim alarm ke email [${SMTP_USER}]: " SMTP_TO
SMTP_TO=${SMTP_TO:-$SMTP_USER}

umask 077
SMTP_USER="$SMTP_USER" SMTP_PASS="$SMTP_PASS" SMTP_TO="$SMTP_TO" node -e '
const fs = require("fs");
fs.writeFileSync(process.argv[1], JSON.stringify({ host: "smtp.gmail.com", port: 465, user: process.env.SMTP_USER, pass: process.env.SMTP_PASS, to: process.env.SMTP_TO }, null, 2), { mode: 0o600 });
' "$FILE"
chmod 600 "$FILE"

echo "Mengirim email tes..."
if node --input-type=module -e '
import { loadMailConfig, sendMail } from "./mailer.mjs";
const cfg = loadMailConfig(process.argv[1]);
await sendMail(cfg, { subject: "[Joko] Tes email alarm", text: "Email alarm cadangan Joko sudah aktif. Bila WhatsApp Joko bermasalah, peringatan juga dikirim ke sini." });
' "$FILE"; then
  echo "Berhasil. Cek kotak masuk ${SMTP_TO}. Alarm Joko kini juga dikirim lewat email (tanpa perlu restart)."
else
  echo "GAGAL mengirim email. Periksa alamat & Sandi Aplikasi, lalu jalankan skrip ini lagi."
  exit 1
fi
