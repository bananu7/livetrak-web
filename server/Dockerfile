# Peaks worker. Build from the repository root:
#   docker build -f server/Dockerfile .

FROM node:22 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY server/ ./server/
RUN npm run server:build

FROM node:22-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/server/dist ./dist
# the compiled worker is ESM and has no runtime dependencies
RUN echo '{"type":"module"}' > package.json
USER node
CMD ["node", "dist/main.js"]
