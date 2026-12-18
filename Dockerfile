# For hosts that build from a Dockerfile (Render, Fly, Koyeb, HF Spaces).
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY . .
# The app files are pulled from the source bucket at build time, so shipping a change never
# depends on a git push: upload the file there and redeploy. The query string is a cache
# buster: without it the storage CDN can hand the builder a stale copy of a file that was
# just uploaded, and the deploy silently runs the old code.
ENV SRC_BASE=https://zhonwjdqefycnkpcyvqf.supabase.co/storage/v1/object/public/bridge-src
RUN node -e "const fs=require('fs');(async()=>{for(const f of ['index.js','health.js','send-route.js','publish.js','auth-supabase.js']){const r=await fetch(process.env.SRC_BASE+'/'+f+'?v='+Date.now());if(!r.ok)throw new Error(f+' '+r.status);const t=await r.text();fs.writeFileSync(f,t);console.log('pulled',f,t.length,'bytes')}})()"
# The session lives in Supabase, not on this disk, so a restart loses nothing.
# A transient storage error must never take the socket down: log unhandled rejections instead of exiting.
CMD ["node", "--unhandled-rejections=warn", "index.js"]
