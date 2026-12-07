FROM node:20-alpine
WORKDIR /app
COPY server.js ./
COPY frontend ./frontend
ENV PORT=8080 DATA_DIR=/data TRUST_PROXY=1
RUN mkdir /data && chown node:node /data
VOLUME /data
EXPOSE 8080
USER node
CMD ["node", "server.js"]
