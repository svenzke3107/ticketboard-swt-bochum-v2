# Ticketboard: reines Node.js ohne Fremdpakete, daher kein "npm install" nötig.
FROM node:22-slim

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000

WORKDIR /app
COPY backend ./backend
COPY frontend ./frontend

RUN mkdir -p /data && chown node:node /data

WORKDIR /app/backend
USER node
EXPOSE 3000

CMD ["node", "src/server.js"]
