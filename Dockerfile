# DFS Camera Monitoring on a Linux server (see README, "Run on a rented server").
# One image: the app, its own ffmpeg (the ffmpeg-static package) and go2rtc for smooth live video.
FROM node:24-bookworm-slim

# tzdata: alert times and DVR playback use local time (TZ in .env). ca-certificates: HTTPS to AI providers and GitHub.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tzdata \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Face recognition runs on the CPU: skip onnxruntime-node's optional download of the CUDA libraries.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip ONNXRUNTIME_NODE_INSTALL=skip
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit && npm cache clean --force

# go2rtc (MIT, https://github.com/AlexxIT/go2rtc): server/relay.js looks for it in bin/. TARGETARCH is amd64 or arm64.
ARG TARGETARCH=amd64
ADD --chmod=755 https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_${TARGETARCH} bin/go2rtc

COPY README.md ./
COPY server server
COPY public public
COPY scripts scripts

# Everything the app keeps (database, images, alert clips, models, logs) lives in /data: mount a volume there.
# RECORDING=off: the server saves alert clips only, no around-the-clock recording. CLIP_DAYS=30: each clip is kept
# 30 days from its alert, not changeable in Settings (server/config.js).
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 RECORDING=off CLIP_DAYS=30
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/setup/whoami').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server/index.js"]
