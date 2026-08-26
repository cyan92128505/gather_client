# Pin a Node LTS that supports process.loadEnvFile (>= 20.12) and global fetch (>= 18).
FROM node:22-slim

WORKDIR /app

# Install deps first so this layer is cached unless package files change.
COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

# State dir for the presence on/off setting, owned by the unprivileged user.
RUN mkdir -p /app/data /app/logs && chown -R node:node /app/data /app/logs

# Don't run as root.
USER node

CMD ["node", "main.js"]