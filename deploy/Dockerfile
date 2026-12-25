# EFZ ランクサーバー（Node 24: TypeScript をそのまま実行）
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
ENV PORT=8080 UDP_PORT=18081 TRUST_PROXY=1
RUN mkdir -p /data/videos && chown node:node /data/videos
USER node
EXPOSE 8080/tcp 18081/udp
CMD ["node", "src/main.ts"]
