FROM node:26-alpine

# Install yt-dlp from PyPI instead of the Alpine package, which lags behind
# YouTube extraction changes. A venv keeps it isolated from the system Python.
RUN apk add --no-cache ffmpeg python3 \
    && python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir --upgrade yt-dlp

ENV PATH="/opt/yt-dlp/bin:$PATH"

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY index.js renderer.js ssdp.js dataStore.js dial.js ./

# Refresh yt-dlp on every start, then hand PID 1 to node. A failed update must
# not keep the receiver down when the network is unavailable.
ENTRYPOINT ["/bin/sh", "-c", "/opt/yt-dlp/bin/pip install --quiet --no-input --disable-pip-version-check --no-cache-dir --timeout 15 --retries 1 --upgrade yt-dlp || echo 'yt-dlp update failed; continuing'; exec node index.js"]
