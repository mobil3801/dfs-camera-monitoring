# DFS Camera Monitoring on a Linux server (see README, "Run on a rented server").
# One image: the app, Debian's ffmpeg (FFMPEG_PATH below) and go2rtc for smooth live video.
# Node.js 26 (the current long-term-support line) on Debian 13, whose ffmpeg is 7.1.
FROM node:26-trixie-slim

# tzdata: the container's clock is the project's time zone, New York (TZ in .env, public/js/time.js). ca-certificates: HTTPS to AI providers and GitHub. ffmpeg: the
# ffmpeg-static package's Linux build crashes on a hostname lookup, so cameras addressed by name need the system one.
# openssh-client: the console installs and updates its site servers over SSH (server/servers.js). openssl: the
# console's certificate for the vision model server (server/modelserver.js).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tzdata ffmpeg openssh-client openssl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Face recognition and the person check run on the CPU: skip onnxruntime-node's optional download of the CUDA libraries.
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
# What a site server is built from: the console copies its own build, these files included, to the servers it
# installs (server/servers.js BUILD_FILES; README "Site servers").
COPY Dockerfile docker-compose.site.yml .dockerignore ./

# Everything the app keeps (database, images, alert clips, models, logs) lives in /data: mount a volume there.
# The server saves alert clips only. CLIP_DAYS=30: each clip is kept
# 30 days from its alert, not changeable in Settings (server/config.js).
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 CLIP_DAYS=30 FFMPEG_PATH=/usr/bin/ffmpeg
VOLUME /data
EXPOSE 8080
# A site server answers https with a certificate of its own making (TLS_CERT, docker-compose.site.yml): the check
# asks the app on this same machine, so it takes that certificate as it is.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "const t=process.env.TLS_CERT;if(t)process.env.NODE_TLS_REJECT_UNAUTHORIZED='0';fetch((t?'https':'http')+'://127.0.0.1:'+(process.env.PORT||8080)+'/api/setup/whoami').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server/index.js"]
