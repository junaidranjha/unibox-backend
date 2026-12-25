#!/bin/sh
set -e

echo "[entrypoint] waiting for postgres..."
until node -e "require('net').createConnection({host: process.env.PG_HOST || 'postgres', port: 5432}).on('connect', () => process.exit(0)).on('error', () => process.exit(1))" 2>/dev/null; do
  sleep 1
done
echo "[entrypoint] postgres is up"

echo "[entrypoint] running prisma migrate deploy..."
npx prisma migrate deploy

if [ "${RUN_SEED:-false}" = "true" ]; then
  echo "[entrypoint] seeding database..."
  npx ts-node prisma/seed.ts || echo "[entrypoint] seed skipped/failed (continuing)"
fi

echo "[entrypoint] starting dev server..."
exec npm run dev
