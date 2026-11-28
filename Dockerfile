FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
ENV NODE_ENV=production DATABASE_PATH=/data/store.db PORT=3000
VOLUME /data
EXPOSE 3000
CMD ["node", "--env-file-if-exists=.env", "src/server.js"]
