# Rug Radar

Every pool just created on Solana, checked against the things that actually cost people money.

Most "new token" dashboards show you price and volume. That is the part that is already too late.
Rug Radar asks four questions instead, and answers them from the chain:

1. **Can supply still be minted?** — `mintAuthority` on the mint account
2. **Can holder accounts be frozen?** — `freezeAuthority` on the mint account
3. **Is the liquidity real?** — pool reserves across the DEX pools GeckoTerminal tracks
4. **How concentrated is it?** — top-10 holder share, when the data exists

Then it writes one sentence a person would actually repeat, plus a sortable board.

## Run it

Node 20+. No dependencies, no build step.

```bash
node radar.mjs                # newest pools, writes out/radar.{html,md,json}
node radar.mjs --pages 2      # wider scan (slower: one paced call per token)
node radar.mjs --json         # raw report to stdout
```

Proxy, if your network needs one:

```bash
export HTTPS_PROXY=http://127.0.0.1:7890
export NODE_USE_ENV_PROXY=1
```

Env: `SOLANA_RPC`, `GAP_MS` (GeckoTerminal pacing, default 2100), `CACHE_TTL_MS` (default 10 min).

## Sample output

```
Of the 17 newest Solana pools, 0 can still have supply minted and 0 can have
holder accounts frozen. 0 have more than 60% of supply in ten accounts, 0 are
flagged as honeypots, and the median pool depth is $1.4K.
```

That is the point: the newest pools on Solana are, in aggregate, tiny. Median depth
under $1,400 means a $5,000 sell wipes the pool. The launchpads that dominate the
newest-page today (pump.fun lineage) do revoke mint authority — which is worth knowing
too, and is exactly the kind of thing you cannot tell by looking at the price.

## How it works

```
new_pools (GeckoTerminal)  ->  dedupe by base mint
   for each token:
     token info (GeckoTerminal)  -> holders / honeypot / dev holding
     getAccountInfo (Solana RPC) -> mintAuthority, freezeAuthority, supply
   score  = 100 - sum(flag weights)
   band   = low >= 80, elevated >= 55, high >= 30, critical < 30
```

Flag weights (all in one place, `FLAGS` in `radar.mjs`):

| flag | weight |
|---|---|
| reported honeypot | 40 |
| mint authority live | 30 |
| top-10 hold > 60% | 25 |
| pool depth < $5k | 20 |
| freeze authority live | 12 |
| deployer holds > 10% | 12 |
| top-10 hold > 35% | 10 |
| pool depth < $25k | 10 |

On-chain authority is read from the Solana RPC, not from a third party. When the RPC is
unavailable the code falls back to GeckoTerminal's reading and records which source
answered (`authorities.source`).

## Honest limits

- Holder concentration is only shown when GeckoTerminal has computed it for that token;
  freshly created tokens usually do not have it yet, and it renders as `-` rather than
  as a guess.
- `new_pools` returns the newest page; deeper pagination is not offered by the public API,
  so the board is a snapshot of the last few minutes, not a census.
- Safety score is a reading, not a prediction. A token can score 100 and still go to zero.

## Files

```
radar.mjs      fetch + score + render, single file
out/radar.html the board
out/radar.md   same, as Markdown for a post
out/radar.json full report, every field
```
