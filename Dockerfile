
FROM node:20-bookworm-slim

# ffmpeg (convertir y unir audio/video), python (yt-dlp) y unzip (instalador de Deno)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip ffmpeg ca-certificates curl unzip \
    && rm -rf /var/lib/apt/lists/*

# Deno: motor de JavaScript que yt-dlp usa para los desafíos de YouTube
ENV DENO_INSTALL=/usr/local
RUN curl -fsSL https://deno.land/install.sh | sh

# yt-dlp con sus componentes por defecto (incluye yt-dlp-ejs)
RUN pip3 install --no-cache-dir --break-system-packages -U "yt-dlp[default]"

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./

ENV NODE_ENV=production
EXPOSE 10000
CMD ["node", "server.js"]
