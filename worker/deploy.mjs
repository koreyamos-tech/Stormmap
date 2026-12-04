// Deploys the alerts server to Cloudflare (run by .github/workflows/alerts.yml).
// Needs CLOUDFLARE_API_TOKEN ("Edit Cloudflare Workers" template) and CLOUDFLARE_ACCOUNT_ID.
// Creates the KV namespace and a workers.dev subdomain if the account doesn't have them yet, deploys with wrangler,
// checks the server answers, and writes its address to alerts-url.txt for the workflow to publish.
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const TOKEN = process.env.CLOUDFLARE_API_TOKEN, ACC = process.env.CLOUDFLARE_ACCOUNT_ID, NAME = "stormmap-alerts";
const api = async (path, method = "GET", body) => {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACC}${path}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok && j.success !== false, status: r.status, j };
};

// 1) KV namespace for sign-ups and the server's push keys
let ns = (await api("/storage/kv/namespaces?per_page=100")).j.result?.find(n => n.title === NAME);
if (!ns) { const c = await api("/storage/kv/namespaces", "POST", { title: NAME }); if (!c.ok) throw new Error("couldn't create KV namespace: " + JSON.stringify(c.j.errors)); ns = c.j.result; console.log("created KV namespace"); }
writeFileSync("wrangler.toml", readFileSync("wrangler.toml", "utf8").replace("__KV_ID__", ns.id));

// 2) workers.dev subdomain (new accounts don't have one until it's picked)
let sd = (await api("/workers/subdomain")).j.result?.subdomain;
if (!sd) {
  for (const name of ["stormmap-" + ACC.slice(0, 6), "stormmap-" + Math.random().toString(36).slice(2, 8)]) {
    const r = await api("/workers/subdomain", "PUT", { subdomain: name }); if (r.ok) { sd = r.j.result?.subdomain || name; console.log("registered", sd + ".workers.dev"); break; }
  }
  if (!sd) throw new Error("couldn't register a workers.dev subdomain; open Workers & Pages in the Cloudflare dashboard once to pick one");
}

// 3) deploy
execFileSync("npx", ["--yes", "wrangler@4", "deploy"], { stdio: "inherit", env: process.env });

// 4) check it answers, then hand the address to the workflow
const url = `https://${NAME}.${sd}.workers.dev`;
for (let a = 0; a < 6; a++) {
  try { const r = await fetch(url + "/vapid"); if (r.ok && (await r.json()).publicKey) { writeFileSync("alerts-url.txt", url); console.log("alerts server is live at", url); process.exit(0); } } catch { }
  await new Promise(r => setTimeout(r, 10000));
}
throw new Error("deployed, but " + url + " didn't answer yet; run the workflow again in a minute");
