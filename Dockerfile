# Production image. Also used for "npx prisma migrate deploy", which each release runs once before starting.
FROM node:22-alpine AS base
WORKDIR /app
# Prisma's engine needs openssl.
RUN apk add --no-cache openssl

FROM base AS builder
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci
COPY tsconfig*.json nest-cli.json ./
COPY src ./src
RUN npx prisma generate && npm run build

FROM builder AS pruned
RUN npm prune --omit=dev && npx prisma generate

FROM base AS runtime
ENV NODE_ENV=production
COPY package*.json ./
COPY --from=pruned /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
RUN mkdir -p /app/media && chown node:node /app/media
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=40s CMD wget -qO /dev/null http://127.0.0.1:4000/health || exit 1
CMD ["node", "dist/main.js"]
