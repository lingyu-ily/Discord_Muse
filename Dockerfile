FROM node:24-bookworm-slim AS builder

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY web/package.json web/package-lock.json* ./web/
RUN npm --prefix web ci

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
RUN npm run build

FROM node:24-bookworm-slim AS runner

RUN apt-get update -y && \
    apt-get install -y --no-install-recommends ffmpeg curl ca-certificates tar && \
    rm -rf /var/lib/apt/lists/* && \
    ARCH=$(uname -m) && \
    if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then ASSET="yt-dlp_linux_aarch64"; GL_ASSET="go-librespot_linux_arm64.tar.gz"; else ASSET="yt-dlp_linux"; GL_ASSET="go-librespot_linux_x86_64.tar.gz"; fi && \
    curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/${ASSET}" -o /usr/local/bin/yt-dlp && \
    chmod +x /usr/local/bin/yt-dlp && \
    curl -fsSL "https://github.com/devgianlu/go-librespot/releases/latest/download/${GL_ASSET}" -o /tmp/go-librespot.tar.gz && \
    tar -xzf /tmp/go-librespot.tar.gz -C /usr/local/bin go-librespot && \
    chmod +x /usr/local/bin/go-librespot && \
    rm -f /tmp/go-librespot.tar.gz

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist

ENV NODE_ENV=production
ENV WEB_HOST=0.0.0.0
ENV WEB_PORT=3000
ENV DATA_DIR=/app/data

EXPOSE 3000
VOLUME ["/app/data"]

CMD ["node", "dist/index.js"]
