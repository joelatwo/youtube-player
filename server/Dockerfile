FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY src ./src
COPY scripts ./scripts
ENV DATA_DIR=/data
EXPOSE 4600
CMD ["node", "src/server.js"]
