# For hosts that build from a Dockerfile (Render, Fly, Koyeb, HF Spaces).
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY . .
# The session lives in Supabase, not on this disk, so a restart loses nothing.
# A transient storage error must never take the socket down: log unhandled rejections instead of exiting.
CMD ["node", "--unhandled-rejections=warn", "index.js"]
