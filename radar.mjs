#!/usr/bin/env node
// Rug Radar - scans the newest Solana pools and checks each token against the things
// that actually cost people money: can supply still be minted, can holders be frozen,
// how concentrated is the supply, and is there enough depth to exit.
//
//   node radar.mjs                 # newest page of pools (~20), writes out/
//   node radar.mjs --pages 2       # two pages (~40 tokens, slower)
//   node radar.mjs --json          # machine-readable to stdout
//
// Data: GeckoTerminal (new pools, token info) + Solana JSON-RPC (mint account).

import fs from "node:fs";
import path from "node:path";

const GT = "https://api.geckoterminal.com/api/v2";
const RPC = process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com";
const GAP_MS = Number(process.env.GAP_MS || 2100);
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 10 * 60 * 1000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastCall = 0;
const CACHE = path.join(process.cwd(), ".cache");

function cachePath(url) {
  const safe = Buffer.from(url).toString("base64url").slice(0, 60);
  return path.join(CACHE, safe + ".json");
}
function cacheGet(url) {
  try {
    const j = JSON.parse(fs.readFileSync(cachePath(url), "utf8"));
    if (Date.now() - j.at < CACHE_TTL_MS) return j.value;
  } catch {}
  return null;
}
function cacheSet(url, value) {
  try {
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(cachePath(url), JSON.stringify({ at: Date.now(), value }));
  } catch {}
}

async function pacedFetch(url, opts) {
  const hit = cacheGet(url);
  if (hit) return hit;
  const wait = GAP_MS - (Date.now() - lastCall);
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  const res = await fetch(url, opts);
  const text = await res.text();
  if (!res.ok) throw new Error(res.status + " " + url);
  const json = JSON.parse(text);
  cacheSet(url, json);
  return json;
}

async function newPools(page) {
  const j = await pacedFetch(GT + "/networks/solana/new_pools?page=" + page, { headers: { accept: "application/json" } });
  return (j && j.data ? j.data : []).map((p) => {
    const a = p.attributes || {};
    return {
      pool: a.address,
      name: a.name,
      dex: a.dex_id || (p.relationships && p.relationships.dex ? p.relationships.dex.data.id : "unknown"),
      createdAt: a.pool_created_at,
      reserveUsd: Number(a.reserve_in_usd || 0),
      volume24hUsd: Number((a.volume_usd && a.volume_usd.h24) || 0),
      baseMint:
        (p.relationships && p.relationships.base_token && p.relationships.base_token.data.id
          ? p.relationships.base_token.data.id.replace(/^solana_/, "")
          : null),
      baseSymbol: String(a.name || "").split(" / ")[0],
      priceUsd: Number(a.base_token_price_usd || 0),
    };
  });
}

async function tokenInfo(mint) {
  const j = await pacedFetch(GT + "/networks/solana/tokens/" + mint + "/info", { headers: { accept: "application/json" } });
  const a = (j && j.data && j.data.attributes) || {};
  const d = a.holders && a.holders.distribution_percentage;
  return {
    mint,
    symbol: a.symbol,
    name: a.name,
    holders: a.holders ? a.holders.count : null,
    top10Pct: d && d.top_10 !== undefined ? Number(d.top_10) : null,
    mintAuthority: a.mint_authority !== undefined ? a.mint_authority : null,
    freezeAuthority: a.freeze_authority !== undefined ? a.freeze_authority : null,
    isHoneypot: a.is_honeypot !== undefined ? a.is_honeypot : null,
    devHoldingPct: a.developer_holding_percentage !== undefined ? Number(a.developer_holding_percentage) : null,
  };
}

async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const b = await res.json();
  if (b.error) throw new Error(b.error.message);
  return b.result;
}

async function mintAuthorities(mint, fallback) {
  try {
    const r = await rpc("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
    const info = r && r.value && r.value.data ? r.value.data.parsed.info : null;
    if (!info) return fallback;
    return {
      mintAuthority: info.mintAuthority || null,
      freezeAuthority: info.freezeAuthority || null,
      supply: Number(info.supply) / 10 ** Number(info.decimals),
      source: "solana-rpc",
    };
  } catch {
    return fallback;
  }
}

const FLAGS = {
  "mint-live": { weight: 30, text: "supply can still be minted" },
  "freeze-live": { weight: 12, text: "holder accounts can be frozen" },
  honeypot: { weight: 40, text: "reported honeypot" },
  concentrated: { weight: 25, text: "top 10 hold >60% of supply" },
  "concentrated-mid": { weight: 10, text: "top 10 hold >35% of supply" },
  "thin-liquidity": { weight: 20, text: "pool depth under $5k" },
  "thin-liquidity-mid": { weight: 10, text: "pool depth under $25k" },
  "dev-holding": { weight: 12, text: "deployer still holds >10%" },
};

function score(hit) {
  const flags = [];
  const mint = hit.authorities || {};
  if (mint.mintAuthority) flags.push("mint-live");
  if (mint.freezeAuthority) flags.push("freeze-live");
  if (hit.token && hit.token.isHoneypot === true) flags.push("honeypot");
  if (hit.token && hit.token.top10Pct > 60) flags.push("concentrated");
  else if (hit.token && hit.token.top10Pct > 35) flags.push("concentrated-mid");
  if (hit.pool.reserveUsd < 5000) flags.push("thin-liquidity");
  else if (hit.pool.reserveUsd < 25000) flags.push("thin-liquidity-mid");
  if (hit.token && typeof hit.token.devHoldingPct === "number" && hit.token.devHoldingPct > 10) flags.push("dev-holding");

  const penalty = flags.reduce((a, f) => a + ((FLAGS[f] && FLAGS[f].weight) || 0), 0);
  const safety = Math.max(0, 100 - penalty);
  const band = safety >= 80 ? "low" : safety >= 55 ? "elevated" : safety >= 30 ? "high" : "critical";
  return { flags, safety, band };
}

function money(n) {
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  return "$" + Math.round(n);
}
function esc(s) {
  return String(s === null || s === undefined ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
function bandColor(b) {
  return { low: "#0f7b3f", elevated: "#7a5c00", high: "#a35400", critical: "#a01b1b" }[b] || "#5b6570";
}

function renderMarkdown(r) {
  const L = ["# Rug Radar - newest Solana pools", "", "*" + r.startedAt + "*", "", "> " + r.note, ""];
  L.push("| token | dex | depth | top10 | mint | freeze | safety | flags |");
  L.push("|---|---|---|---|---|---|---|---|");
  for (const h of r.hits) {
    L.push(
      "| " + (h.token && h.token.symbol ? h.token.symbol : h.pool.baseSymbol) +
        " | " + h.pool.dex +
        " | " + money(h.pool.reserveUsd) +
        " | " + (h.token && h.token.top10Pct != null ? h.token.top10Pct.toFixed(1) + "%" : "-") +
        " | " + (h.authorities && h.authorities.mintAuthority ? "live" : "renounced") +
        " | " + (h.authorities && h.authorities.freezeAuthority ? "live" : "renounced") +
        " | " + h.safety + " (" + h.band + ")" +
        " | " + (h.flags.join(", ") || "none") + " |"
    );
  }
  return L.join("\n");
}

function renderHtml(r) {
  const rows = r.hits
    .map((h) => {
      const c = bandColor(h.band);
      const flags = h.flags.length
        ? h.flags.map((f) => '<span class="tag">' + esc((FLAGS[f] && FLAGS[f].text) || f) + "</span>").join("")
        : '<span class="tag ok">no flags</span>';
      return (
        "<tr>" +
        "<td><b>" + esc((h.token && h.token.symbol) || h.pool.baseSymbol) + "</b><span class=\"sub\">" + esc((h.token && h.token.name) || "") + "</span></td>" +
        "<td>" + esc(h.pool.dex) + "</td>" +
        '<td class="n">' + money(h.pool.reserveUsd) + "</td>" +
        '<td class="n">' + (h.token && h.token.top10Pct != null ? h.token.top10Pct.toFixed(1) + "%" : "-") + "</td>" +
        '<td class="' + (h.authorities && h.authorities.mintAuthority ? "bad" : "good") + '">' + (h.authorities && h.authorities.mintAuthority ? "live" : "renounced") + "</td>" +
        '<td class="' + (h.authorities && h.authorities.freezeAuthority ? "bad" : "good") + '">' + (h.authorities && h.authorities.freezeAuthority ? "live" : "renounced") + "</td>" +
        '<td><span class="score" style="background:' + c + '">' + h.safety + "</span></td>" +
        '<td class="flags">' + flags + "</td>" +
        "</tr>"
      );
    })
    .join("");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Rug Radar - newest Solana pools</title>
<style>
 *{box-sizing:border-box}
 body{margin:0;background:#fbfcfd;color:#101418;font:15px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial}
 .wrap{max-width:1100px;margin:0 auto;padding:40px 24px 80px}
 h1{font-size:28px;margin:0 0 4px;letter-spacing:-.02em}
 .sub2{color:#5b6570;font-size:13px;margin-bottom:24px}
 .note{background:#fff;border:1px solid #e3e7ec;border-left:3px solid #101418;border-radius:8px;padding:14px 18px;margin-bottom:26px;font-size:15px}
 .kpi{display:flex;gap:14px;flex-wrap:wrap;margin-bottom:26px}
 .k{flex:1 1 140px;background:#fff;border:1px solid #e3e7ec;border-radius:10px;padding:14px 16px}
 .k b{display:block;font-size:26px;letter-spacing:-.02em}
 .k span{color:#5b6570;font-size:12px;text-transform:uppercase;letter-spacing:.07em}
 table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e3e7ec;border-radius:10px;overflow:hidden}
 th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.07em;color:#5b6570;padding:11px 12px;border-bottom:1px solid #e3e7ec;background:#f7f9fb}
 td{padding:11px 12px;border-bottom:1px solid #f0f3f6;vertical-align:top}
 tr:last-child td{border-bottom:0}
 td.n{font-variant-numeric:tabular-nums}
 td .sub{display:block;color:#8a949e;font-size:12px}
 .good{color:#0f7b3f}.bad{color:#a01b1b;font-weight:600}
 .score{display:inline-block;min-width:34px;text-align:center;padding:3px 8px;border-radius:6px;color:#fff;font-weight:700;font-size:13px}
 .tag{display:inline-block;background:#fdf1f1;color:#a01b1b;border:1px solid #f3d6d6;border-radius:99px;padding:2px 9px;font-size:11px;margin:0 4px 4px 0}
 .tag.ok{background:#eefaf2;color:#0f7b3f;border-color:#cdebd8}
 footer{margin-top:30px;color:#5b6570;font-size:12px}
</style></head><body><div class="wrap">
 <h1>Rug Radar</h1>
 <div class="sub2">Every pool just created on Solana, checked against the four things that actually cost people money. Scanned ${esc(r.startedAt)}.</div>
 <div class="note">${esc(r.note)}</div>
 <div class="kpi">
   <div class="k"><b>${r.totals.scanned}</b><span>pools scanned</span></div>
   <div class="k"><b>${r.totals.mintLive}</b><span>can still mint</span></div>
   <div class="k"><b>${r.totals.freezeLive}</b><span>can still freeze</span></div>
   <div class="k"><b>${r.totals.concentrated}</b><span>top-10 &gt; 60%</span></div>
   <div class="k"><b>${money(r.totals.medianDepth)}</b><span>median depth</span></div>
 </div>
 <table><thead><tr>
   <th>token</th><th>dex</th><th>depth</th><th>top 10</th><th>mint</th><th>freeze</th><th>safety</th><th>why</th>
 </tr></thead><tbody>${rows}</tbody></table>
 <footer>Data: GeckoTerminal new pools + token info, Solana mainnet RPC for mint accounts. Safety = 100 minus weighted flags. Not financial advice - it is what the chain says right now.</footer>
</div></body></html>`;
}

async function main() {
  const argv = process.argv.slice(2);
  const pages = Number((argv[argv.indexOf("--pages") + 1]) || 1) || 1;
  const asJson = argv.includes("--json");
  const startedAt = new Date().toISOString();

  const pools = [];
  for (let p = 1; p <= pages; p++) {
    const rows = await newPools(p);
    pools.push(...rows);
    if (rows.length < 20) break;
  }

  const seen = new Set();
  const unique = pools.filter((p) => p.baseMint && !seen.has(p.baseMint) && seen.add(p.baseMint));

  process.stderr.write("scanning " + unique.length + " new pools...\n");
  const hits = [];
  for (const pool of unique) {
    let token = null;
    try {
      token = await tokenInfo(pool.baseMint);
    } catch {}
    const authorities = await mintAuthorities(pool.baseMint, {
      mintAuthority: token ? token.mintAuthority : null,
      freezeAuthority: token ? token.freezeAuthority : null,
      source: "geckoterminal",
    });
    const hit = { pool, token, authorities };
    hits.push({ ...hit, ...score(hit) });
    process.stderr.write(".");
  }
  process.stderr.write("\n");

  hits.sort((a, b) => a.safety - b.safety);

  const depths = hits.map((h) => h.pool.reserveUsd).sort((a, b) => a - b);
  const totals = {
    scanned: hits.length,
    mintLive: hits.filter((h) => h.authorities && h.authorities.mintAuthority).length,
    freezeLive: hits.filter((h) => h.authorities && h.authorities.freezeAuthority).length,
    honeypots: hits.filter((h) => h.token && h.token.isHoneypot === true).length,
    concentrated: hits.filter((h) => h.token && (h.token.top10Pct || 0) > 60).length,
    critical: hits.filter((h) => h.band === "critical").length,
    medianDepth: depths.length ? depths[Math.floor(depths.length / 2)] : 0,
  };

  const note =
    "Of the " + totals.scanned + " newest Solana pools, " + totals.mintLive + " can still have supply minted " +
    "and " + totals.freezeLive + " can have holder accounts frozen. " + totals.concentrated +
    " have more than 60% of supply in ten accounts, " + totals.honeypots +
    " are flagged as honeypots, and the median pool depth is " + money(totals.medianDepth) + ".";

  const report = { startedAt, finishedAt: new Date().toISOString(), totals, note, hits };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  fs.mkdirSync("out", { recursive: true });
  fs.writeFileSync("out/radar.json", JSON.stringify(report, null, 2));
  fs.writeFileSync("out/radar.html", renderHtml(report));
  fs.writeFileSync("out/radar.md", renderMarkdown(report));
  console.log(note);
  console.log("\nwritten: out/radar.html  out/radar.md  out/radar.json");
}

main().catch((e) => {
  console.error("failed:", e.message);
  process.exit(1);
});
