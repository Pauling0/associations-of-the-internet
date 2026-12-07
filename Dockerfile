FROM node:20-bookworm-slim

# Piper (computer voice) with one German and one English voice.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/piper \
 && /opt/piper/bin/pip install --no-cache-dir piper-tts==1.9.0 \
 && mkdir /opt/voices && cd /opt/voices \
 && /opt/piper/bin/python -m piper.download_voices de_DE-thorsten-medium en_US-joe-medium

WORKDIR /app
COPY server.js ./
COPY frontend ./frontend
ENV PORT=8080 DATA_DIR=/data TRUST_PROXY=1 PIPER_PYTHON=/opt/piper/bin/python PIPER_VOICES=/opt/voices
RUN mkdir /data && chown node:node /data
VOLUME /data
EXPOSE 8080
USER node
CMD ["node", "server.js"]
