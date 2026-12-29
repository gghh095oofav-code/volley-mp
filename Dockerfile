FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY server.js ./
COPY src ./src
COPY client ./client
COPY update ./update
COPY tools ./tools
# Render injects PORT; the server reads it (default 8080).
EXPOSE 8080
CMD ["node", "server.js"]
