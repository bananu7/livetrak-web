# build stage
FROM node:22

WORKDIR /var/lib/app
COPY ./package.json ./version.tx[t] ./
COPY ./package-lock.json ./
COPY ./tsconfig.json ./
COPY ./tsconfig.node.json ./
COPY ./vite.config.ts ./

COPY ./index.html ./
COPY ./src/ ./src/
# API response types shared with the backend (type-only import)
COPY ./backend/src/api/types.ts ./backend/src/api/types.ts
COPY ./public/ ./public/

RUN npm ci
RUN npm run build

#run stage
FROM nginx
COPY --from=0 /var/lib/app/dist /usr/share/nginx/html