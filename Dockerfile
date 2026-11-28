FROM node:22-slim

# Install Python 3, FFmpeg (librubberband, libx264, libass), and clean fonts for ASS subtitles
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    ffmpeg \
    fonts-dejavu-core \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json bun.lock* package-lock.json* ./
RUN npm install --legacy-peer-deps

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

CMD ["npx", "tsx", "server.ts"]
