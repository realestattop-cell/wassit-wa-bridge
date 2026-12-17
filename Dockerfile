# For hosts that build from a Dockerfile (Render, Fly, Koyeb, HF Spaces).
FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY . .
# The session lives in Supabase, not on this disk, so a restart loses nothing.
CMD ["node", "index.js"]
