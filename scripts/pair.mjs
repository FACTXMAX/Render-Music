#!/usr/bin/env node
// Prints a one-time pairing code for a new device.
//   SERVER=https://music-sync-xxxx.onrender.com ADMIN_SECRET=... node scripts/pair.mjs
const server = (process.env.SERVER || process.argv[2] || '').replace(/\/$/, '');
const secret = process.env.ADMIN_SECRET;
if (!server || !secret) {
  console.error('Usage: SERVER=https://<your-service>.onrender.com ADMIN_SECRET=<secret> node scripts/pair.mjs');
  process.exit(1);
}
const res = await fetch(`${server}/v1/pair/code`, { method: 'POST', headers: { authorization: `Bearer ${secret}` } });
const body = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`Failed (${res.status}):`, body);
  process.exit(1);
}
console.log(`\nPairing code: ${body.code}\nValid for ${Math.round(body.expiresInSec / 60)} minutes, single use.\n`);
