FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    fontconfig \
    curl \
    fonts-noto-core \
    fonts-khmeros \
    fonts-noto-extra \
    libass9 \
    libharfbuzz0b \
    libfribidi0 \
    && mkdir -p /usr/local/share/fonts/truetype/khmer \
    && curl -fL --retry 3 --connect-timeout 20 "https://notofonts.github.io/khmer/fonts/NotoSansKhmer/googlefonts/ttf/NotoSansKhmer-Regular.ttf" -o /usr/local/share/fonts/truetype/khmer/NotoSansKhmer-Regular.ttf \
    && pip3 install --no-cache-dir --break-system-packages edge-tts \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY . .

EXPOSE 10000
CMD ["node", "server.js"]
