# For hosts that build from a Dockerfile (Render, Fly, Koyeb, HF Spaces).
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY . .
# The app files are in this repo and are copied by `COPY . .`. They used to be pulled from a
# Supabase storage bucket at build time, but that URL is CDN-cached and handed the builder
# stale and truncated copies, so a deploy could silently run old code. The repo is the source
# of truth now: commit the file here and redeploy.
# The session lives in Supabase, not on this disk, so a restart loses nothing.
# A transient storage error must never take the socket down: log unhandled rejections instead of exiting.
CMD ["node", "--unhandled-rejections=warn", "index.js"]
