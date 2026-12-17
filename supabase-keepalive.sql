-- Keeps the free Render web service awake (Render spins down after 15 minutes without traffic).
-- Run once in the Supabase SQL editor. The free plan supports pg_cron + pg_net.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.schedule(
  'wassit-bridge-keepalive',
  '*/5 * * * *',
  $$ select net.http_get('https://wassit-wa-bridge.onrender.com/') $$
);
