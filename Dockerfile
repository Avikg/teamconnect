# RelayDesk server image (signaling + relay credentials). Build from the repo root:
#   docker build -t relaydesk-server .
FROM node:22-alpine
WORKDIR /srv
COPY server/package.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY server/*.js ./
ENV PORT=8787 HOST=0.0.0.0
EXPOSE 8787
USER node
CMD ["node", "server.js"]
