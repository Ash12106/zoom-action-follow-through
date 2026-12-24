FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY bin ./bin
COPY public ./public
ENV NODE_ENV=production PORT=8787 DATABASE_PATH=/data/app.db SETTINGS_STORE_PATH=/data/company-settings.json
VOLUME ["/data"]
EXPOSE 8787
USER node
CMD ["node", "bin/server.js"]
