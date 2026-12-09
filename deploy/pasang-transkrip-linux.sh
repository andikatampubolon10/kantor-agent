#!/usr/bin/env bash
# Pasang mesin transkripsi Joko di VPS Linux (Ubuntu): ffmpeg + whisper.cpp (dibangun dari sumber) + model.
# Jalankan sebagai user joko:  bash ~/kantor-agent/deploy/pasang-transkrip-linux.sh
# Butuh: sudo untuk apt (ffmpeg, cmake). Hasil: ~/.local/opt/whisper/{whisper-cli,models/...}
set -euo pipefail

WHISPER_TAG="v1.9.5"
MODEL_FILE="ggml-large-v3-turbo-q5_0.bin"
MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODEL_FILE}"
MODEL_SHA256="394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2"
DEST="$HOME/.local/opt/whisper"
SRC="$HOME/.cache/whisper.cpp-src"

echo "== 1/3 ffmpeg & alat build (apt) =="
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg cmake build-essential git >/dev/null
ffmpeg -version | head -1

echo "== 2/3 whisper.cpp ${WHISPER_TAG} (build dari sumber resmi) =="
rm -rf "$SRC"
git clone --quiet --depth 1 --branch "$WHISPER_TAG" https://github.com/ggml-org/whisper.cpp.git "$SRC"
cmake -S "$SRC" -B "$SRC/build" -DCMAKE_BUILD_TYPE=Release -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON -DBUILD_SHARED_LIBS=OFF >/dev/null
cmake --build "$SRC/build" --config Release -j"$(nproc)" --target whisper-cli >/dev/null
mkdir -p "$DEST/models"
install -m 755 "$SRC/build/bin/whisper-cli" "$DEST/whisper-cli"
"$DEST/whisper-cli" --help >/dev/null 2>&1 && echo "whisper-cli OK"
rm -rf "$SRC"

echo "== 3/3 model ${MODEL_FILE} (~550 MB) =="
if [ ! -f "$DEST/models/$MODEL_FILE" ] || ! echo "$MODEL_SHA256  $DEST/models/$MODEL_FILE" | sha256sum -c --status; then
  curl -fL --retry 3 -o "$DEST/models/$MODEL_FILE.part" "$MODEL_URL"
  echo "$MODEL_SHA256  $DEST/models/$MODEL_FILE.part" | sha256sum -c --status || { echo "SHA-256 model TIDAK cocok, dibatalkan."; rm -f "$DEST/models/$MODEL_FILE.part"; exit 1; }
  mv "$DEST/models/$MODEL_FILE.part" "$DEST/models/$MODEL_FILE"
fi
echo "Model terverifikasi."
echo "Selesai. Restart Joko: sudo systemctl restart joko"
