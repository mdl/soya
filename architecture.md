# Soya — Solana Token Analyser Architecture

## Overview

**Soya** is a local-first, AI-agent-driven Solana token analysis system. It monitors token signals from multiple sources, performs autonomous multi-step analysis, and delivers actionable alerts via Telegram. The system learns from outcomes over time to improve its analysis quality.

**Core principle:** An LLM agent autonomously decides what data it needs, gathers it via tools (browser automation, APIs, blockchain queries), forms an opinion, and tracks outcomes to self-improve.

---

## System Constraints

| Constraint | Value |
|---|---|
| **Budget** | ≤ $50/mo for external APIs |
| **Hardware** | i9-13900K, 64GB RAM, RX 6900XT (AMD), 500GB SSD |
| **Latency target** | 1–2 minutes per token analysis |
| **Trading** | No auto-trading — alerts only |
| **Operation** | 24/7, resilient to restarts |
| **Users** | Solo operator |

> [!IMPORTANT]
> The AMD RX 6900XT uses ROCm, not CUDA. Local LLM inference options:
> - **ROCm + llama.cpp** — works on 6900XT, good performance for 7B–13B models
> - **CPU inference** — with 64GB RAM and 13900K, viable for up to 30B models (slower)
> - **Ollama with ROCm build** — simplest developer experience
>
> Recommendation: Use ROCm-accelerated Ollama for local models, with a cheap cloud API fallback (e.g., GPT-4o-mini, Claude Haiku) for complex analysis that needs stronger reasoning.

---

## High-Level Architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│                       SIGNAL SOURCES (Phase 1+2)                     │
│                                                                      │
│  Phase 1: Telegram channels (trading alerts, calls, signal groups)   │
│  Phase 2: On-chain monitoring (new mints, LP events via Helius)      │
│           DEXScreener/Birdeye new pairs API                          │
└────────────────────────────┬─────────────────────────────────────────┘
                             │ raw token signal (CA + context)
                             ▼
┌──────────────────────────────────────────────────────────────────────┐
│                        FAST FILTER (< 1 sec)                         │
│                                                                      │
│  Rule-based + lightweight checks to discard obvious garbage:         │
│  • Already analysed? (dedup)                                         │
│  • Minimum liquidity threshold                                       │
│  • Mint/freeze authority checks                                      │
│  • Honeypot / known scam pattern detection                           │
│  • Token age check (too old = not interesting)                       │
│  ~90% of tokens eliminated here                                      │
└────────────────────────────┬─────────────────────────────────────────┘
                             │ candidate tokens (~10%)
                             ▼
┌──────────────────────────────────────────────────────────────────────┐
│                     AGENT ANALYSIS ENGINE                             │
│                                                                      │
│  LLM Agent with tool access — autonomously decides analysis flow:    │
│                                                                      │
│  Available Tools:                                                    │
│  ┌─────────────┐ ┌──────────────┐ ┌──────────────┐                  │
│  │  Browser     │ │ Blockchain   │ │  Social      │                  │
│  │  Automation  │ │ APIs         │ │  Analysis    │                  │
│  │ (Playwright) │ │ (Helius/RPC) │ │ (Twitter/TG) │                  │
│  └─────────────┘ └──────────────┘ └──────────────┘                  │
│  ┌─────────────┐ ┌──────────────┐ ┌──────────────┐                  │
│  │  Vector DB   │ │ DEX Data     │ │  Wallet      │                  │
│  │  Memory      │ │ (price/vol)  │ │  Analysis    │                  │
│  │ (similarity) │ │ (chart data) │ │ (smart money)│                  │
│  └─────────────┘ └──────────────┘ └──────────────┘                  │
│                                                                      │
│  Output: structured TokenAnalysis with score + reasoning             │
└────────────────────────────┬─────────────────────────────────────────┘
                             │ scored analysis
                             ▼
                    ┌────────┴────────┐
                    │   Score ≥ 7?    │
                    └────────┬────────┘
                       yes ╱   ╲ no
                          ╱     ╲
           ┌─────────────╱       ╲──────────────┐
           │ ALERT (Telegram)     │ LOG + SKIP   │
           │ + start observation  │              │
           └──────────┬──────────┘              │
                      │                          │
                      ▼                          ▼
┌──────────────────────────────────────────────────────────────────────┐
│                     OBSERVATION ENGINE                                │
│                                                                      │
│  • Tracks price, volume, holder count at intervals                   │
│  • Agent periodically re-evaluates: still promising? rugged? dead?   │
│  • Exit conditions: rug detected, volume dies, 30d timeout           │
│  • Generates final outcome label (gem / neutral / rug)               │
└────────────────────────────┬─────────────────────────────────────────┘
                             │ labeled outcome
                             ▼
┌──────────────────────────────────────────────────────────────────────┐
│                    KNOWLEDGE & LEARNING LAYER                        │
│                                                                      │
│  • Store token profile + outcome as embedding in Vector DB           │
│  • "Have we seen tokens like this before? How did they perform?"     │
│  • Update agent system prompts based on performance stats            │
│  • Human can add labels/corrections via Telegram commands            │
└──────────────────────────────────────────────────────────────────────┘
```

---

## Component Details

### 1. Signal Sources

#### Phase 1 — Telegram Channel Monitor
The primary input source. Listens to public/subscribed Telegram channels where traders and bots post token calls.

| Detail | Decision |
|---|---|
| **Library** | `gramjs` (Telegram client, userbot-style) or `telegraf` (bot API) |
| **Approach** | Userbot that joins signal channels and listens for messages containing Solana contract addresses (CAs) |
| **Parsing** | Regex + LLM extraction of CAs from messages with context (caller sentiment, urgency) |
| **Rate** | Depends on channels — likely 50–500 signals/day |

> [!NOTE]
> Telegram userbot approach requires a personal Telegram account and API credentials from https://my.telegram.org. This is the most flexible approach — a regular bot can only see messages in groups where it's added as member.

#### Phase 2 — On-Chain Monitoring (Later)
- Helius WebSocket for new token mints + LP creation events
- DEXScreener / Birdeye new-pairs APIs
- Rate: thousands/day — fast filter becomes critical

---

### 2. Fast Filter

A deterministic, rule-based gate that runs before the expensive LLM analysis. No LLM calls here — pure data checks.

```
Input: raw token CA
  │
  ├─ Is CA already in our database? → SKIP (dedup)
  ├─ Fetch basic token info (Helius / Solana RPC)
  │    ├─ Has mint authority? → FLAG (potential supply inflation)
  │    ├─ Has freeze authority? → FLAG (can freeze holders)
  │    └─ Total supply sanity check
  ├─ Fetch LP info (Jupiter / Raydium API)
  │    ├─ Liquidity < $1K? → SKIP (too small)
  │    └─ LP burned/locked? → note for agent
  ├─ Known scam patterns (blacklisted deployers, copy-paste contracts)
  │
  Output: PASS (→ agent analysis) or SKIP (→ log and discard)
```

**Tech:** Pure TypeScript, no LLM. Latency target: <1 second. This is where we save 90% of our token budget.

---

### 3. Agent Analysis Engine

The core intelligence. An LLM agent with tool-use capabilities that autonomously decides how to analyse a token.

#### Agent Design

```typescript
// Conceptual agent loop
interface TokenAnalysis {
  contractAddress: string;
  score: number;           // 1-10
  confidence: number;      // 0-1
  reasoning: string;       
  signals: Signal[];       // structured findings
  recommendation: 'alert' | 'observe' | 'skip';
  suggestedObservationDays: number;
}
```

**Agent flow:**
1. Receives candidate token + any context from signal source
2. Consults vector DB: "Have I seen similar tokens? What happened?"
3. Decides which tools to call based on what it knows vs. what it needs
4. Iterates: gather data → think → gather more → conclude
5. Outputs structured `TokenAnalysis`

#### Agent Tools

| Tool | What It Does | Implementation |
|---|---|---|
| `fetch_token_metadata` | On-chain token data (supply, authorities, holders) | Helius API / Solana RPC |
| `fetch_dex_data` | Price, volume, liquidity, chart data | DEXScreener API / Birdeye API |
| `browse_website` | Open any URL, extract content (dextools, bubblemaps, token website) | Playwright headless browser |
| `search_twitter` | Find mentions, sentiment, account age of promoters | Twitter/X search (scraping or API) |
| `search_telegram` | Search TG for token mentions across groups | Telegram search via userbot |
| `analyse_wallet` | Check deployer/top holder wallet history | Helius API / Solscan API |
| `query_memory` | Vector similarity search against past tokens | Qdrant / local vector DB |
| `check_smart_money` | Check if known profitable wallets are buying | Custom tracked wallet list + Helius |
| `fetch_holders` | Top holder distribution, concentration analysis | Helius API |
| `check_honeypot` | Simulate buy/sell to detect honeypot | RugCheck API / custom simulation |

#### LLM Strategy

Given the $50/mo budget and AMD GPU:

| Role | Model | Where | Est. Cost |
|---|---|---|---|
| **Fast triage** (tool routing, quick decisions) | Llama 3.1 8B or Qwen 2.5 7B | Local (ROCm Ollama) | $0 |
| **Deep analysis** (complex reasoning, final scoring) | GPT-4o-mini or Claude 3.5 Haiku | Cloud API | ~$10–20/mo |
| **Embedding generation** | `nomic-embed-text` or `mxbai-embed-large` | Local (Ollama) | $0 |

**Budget breakdown at ~200 deep analyses/month:**
- GPT-4o-mini: ~$0.075 per analysis (3K input + 1K output tokens) = ~$15/mo
- Local model handles tool routing, simple checks, embedding = $0
- Total LLM cost: **~$15–20/mo**

> [!TIP]
> The local model handles ~80% of LLM calls (tool selection, data parsing, quick assessments). The cloud API is only used for final complex reasoning when the local model's output is uncertain or for the initial deep dive on a candidate token.

---

### 4. Data Storage

#### PostgreSQL (primary structured data)

```
┌─────────────────┐     ┌──────────────────┐     ┌───────────────────┐
│     tokens       │────▶│  token_analyses  │────▶│  observations     │
│                  │     │                  │     │                   │
│ ca (PK)          │     │ id (PK)          │     │ id (PK)           │
│ name             │     │ token_ca (FK)    │     │ analysis_id (FK)  │
│ symbol           │     │ score            │     │ price             │
│ created_at       │     │ confidence       │     │ volume_24h        │
│ source           │     │ reasoning        │     │ holder_count      │
│ source_context   │     │ recommendation   │     │ liquidity         │
│ status           │     │ signals (JSONB)  │     │ observed_at       │
│ outcome_label    │     │ llm_model_used   │     │ notes             │
│ outcome_details  │     │ analysed_at      │     └───────────────────┘
│ metadata (JSONB) │     │ cost_usd         │
└─────────────────┘     └──────────────────┘
                                                  ┌───────────────────┐
                                                  │  human_labels     │
                                                  │                   │
                                                  │ id (PK)           │
                                                  │ token_ca (FK)     │
                                                  │ label             │
                                                  │ notes             │
                                                  │ labeled_at        │
                                                  └───────────────────┘
```

**Why PostgreSQL:** Supports JSONB for flexible metadata, reliable, well-supported with `pgvector` extension if we want to consolidate vector search later. Runs locally with minimal resources.

#### Vector Database — Qdrant (self-hosted)

Stores token profile embeddings for similarity search.

- **Embedding model:** `nomic-embed-text` via local Ollama (768-dim, fast)
- **What gets embedded:** Structured text summary of each analysed token (metadata + analysis + outcome)
- **Query:** "Find me the 5 most similar tokens to this candidate. What were their outcomes?"
- **Why Qdrant:** Self-hosted (free), fast, good TypeScript SDK, purpose-built for vector search

---

### 5. Observation Engine

A background scheduler that tracks tokens after initial analysis.

```
┌─────────────────────────────────────────────────────────────┐
│                   OBSERVATION SCHEDULER                      │
│                                                              │
│  Every N minutes (configurable per token):                   │
│  1. Fetch current price, volume, holders from DEX APIs       │
│  2. Store observation snapshot                               │
│  3. If enough data points, ask LLM:                          │ 
│     "Given this trajectory, is this token a gem or a rug?"   │
│                                                              │
│  Exit conditions:                                            │
│  • Liquidity drops to 0 → label as RUG                       │
│  • Price < 90% from alert price after 7d → label as BAD      │
│  • Price > 3x from alert price → label as GEM                │
│  • 30 days elapsed → label based on overall performance      │
│  • Agent decides it has seen enough                          │
│                                                              │
│  On exit: generate final label, embed into vector DB         │
└─────────────────────────────────────────────────────────────┘
```

**Observation intervals:**
- First 24h: every 5 minutes
- Days 2–7: every 30 minutes
- Days 7–30: every 2 hours
- After 30d: stop (unless manually extended)

---

### 6. Alert System (Telegram Bot)

A separate Telegram bot that sends alerts to you and accepts commands.

**Outgoing alerts:**
```
🚨 SOYA ALERT — Score: 8.5/10

Token: $EXAMPLE (ExAmPLe...CA123)
Source: @CallerChannel — "This one is going to moon"

Key Findings:
✅ LP burned, no mint authority
✅ 3 smart money wallets bought early  
✅ Similar to $WINNER (3 months ago, 12x)
⚠️ Top 10 holders own 35%
❌ Twitter account created 2 days ago

Reasoning: Strong on-chain fundamentals with smart money 
confirmation. Social presence is weak but early. Pattern 
matches successful tokens from Q4 batch.

Links: DexScreener | Birdeye | BubbleMaps
```

**Incoming commands:**
| Command | Action |
|---|---|
| `/status` | Show system stats (tokens analysed today, alerts, observations active) |
| `/label <CA> <gem\|rug\|neutral> [notes]` | Add human label to a token |
| `/observe <CA>` | Manually add a token to observation |
| `/analyse <CA>` | Force analysis of a specific token |
| `/performance` | Show prediction accuracy stats |
| `/config` | View/update system config |

---

### 7. Knowledge & Learning Layer

The self-improvement loop that makes the system smarter over time.

**How it works:**
1. Every labeled outcome (gem/rug/neutral) gets embedded into vector DB
2. Agent system prompt includes performance stats: "Your accuracy this month: 62%. Your most common false positive pattern: low-liquidity memecoins with fake social buzz."
3. Before each analysis, agent queries vector DB for similar past tokens
4. Monthly: automated report comparing predictions vs. outcomes
5. Human labels supplement automated labels for edge cases

**Bootstrapping (Week 1-4):**
- System runs in "observation only" mode — analyses everything but sets a high alert threshold
- Collects outcome data passively
- After ~100 labeled tokens, vector similarity becomes meaningful
- Human labels accelerate bootstrapping

---

## Technology Stack

| Component | Technology | Rationale |
|---|---|---|
| **Language** | TypeScript (Node.js) | User familiarity, excellent async, good Solana ecosystem support |
| **Runtime** | Node.js 22+ (LTS) | Stable, performant |
| **Browser Automation** | Playwright | Best headless browser lib, works with all sites |
| **Telegram Client** | `gramjs` (userbot for monitoring) + `telegraf` (bot for alerts) | Full Telegram API access |
| **LLM (local)** | Ollama (ROCm build) with Llama 3.1 8B / Qwen 2.5 | Free, fast on 6900XT |
| **LLM (cloud)** | OpenAI GPT-4o-mini / Anthropic Claude Haiku | Cheap, strong reasoning |
| **Embedding** | `nomic-embed-text` via Ollama | Free, local, good quality |
| **Structured DB** | PostgreSQL 16 (local Docker) | Reliable, JSONB support, pgvector option |
| **Vector DB** | Qdrant (local Docker) | Free self-hosted, purpose-built, TS SDK |
| **Job Scheduling** | `BullMQ` + Redis | Reliable job queue for observation tasks |
| **Process Manager** | Docker Compose | All services in one `docker-compose.yml` |
| **Blockchain** | `@solana/web3.js` + Helius API (free tier) | Standard Solana SDK + enriched data |
| **DEX Data** | DEXScreener API (free) + Birdeye API | Price, volume, chart data |

---

## Project Structure

```
soya/
├── docker-compose.yml            # All services: app, postgres, qdrant, redis, ollama
├── .env                          # API keys, config
├── package.json
├── tsconfig.json
│
├── src/
│   ├── index.ts                  # Main entry, orchestration
│   │
│   ├── sources/                  # Signal source adapters
│   │   ├── telegram-monitor.ts   # Userbot channel listener
│   │   ├── dexscreener-new.ts    # New pairs from DEXScreener (Phase 2)
│   │   └── helius-webhooks.ts    # On-chain events (Phase 2)
│   │
│   ├── filter/                   # Fast pre-filter
│   │   ├── fast-filter.ts        # Rule-based token filter
│   │   ├── rules/                # Individual filter rules
│   │   └── types.ts
│   │
│   ├── agent/                    # LLM Agent core
│   │   ├── agent.ts              # Agent loop (ReAct-style)
│   │   ├── prompts/              # System prompts, dynamic context
│   │   ├── tools/                # Agent tool implementations
│   │   │   ├── browser.ts        # Playwright-based web browsing
│   │   │   ├── blockchain.ts     # On-chain data fetching
│   │   │   ├── dex.ts            # DEX data (price, volume, LP)
│   │   │   ├── social.ts         # Twitter/TG search
│   │   │   ├── wallet.ts         # Wallet analysis
│   │   │   ├── memory.ts         # Vector DB similarity query
│   │   │   └── honeypot.ts       # Honeypot/rug checks
│   │   └── llm/                  # LLM provider abstraction
│   │       ├── provider.ts       # Interface
│   │       ├── ollama.ts         # Local Ollama
│   │       └── openai.ts         # Cloud API
│   │
│   ├── observation/              # Token tracking over time
│   │   ├── observer.ts           # Observation scheduler
│   │   ├── labeler.ts            # Automated outcome labeling
│   │   └── snapshots.ts          # Price/volume snapshot collection
│   │
│   ├── knowledge/                # Learning layer
│   │   ├── embeddings.ts         # Generate & store embeddings
│   │   ├── similarity.ts         # Query similar past tokens
│   │   └── performance.ts        # Prediction accuracy tracking
│   │
│   ├── alerts/                   # Telegram alert bot
│   │   ├── bot.ts                # Telegraf bot setup
│   │   ├── commands.ts           # /label, /analyse, /status, etc.
│   │   └── formatters.ts         # Alert message formatting
│   │
│   ├── db/                       # Database layer
│   │   ├── postgres.ts           # PostgreSQL client + queries
│   │   ├── qdrant.ts             # Qdrant vector DB client
│   │   ├── redis.ts              # Redis/BullMQ connection
│   │   └── migrations/           # DB schema migrations
│   │
│   └── utils/                    # Shared utilities
│       ├── config.ts             # Environment config
│       ├── logger.ts             # Structured logging
│       ├── solana.ts             # Solana helpers
│       └── rate-limiter.ts       # API rate limiting
│
└── scripts/
    ├── setup.sh                  # Initial setup (Docker, Ollama models)
    └── seed-wallets.ts           # Seed smart money wallet list
```

---

## Estimated Monthly Costs

| Service | Usage | Cost |
|---|---|---|
| **Helius API** | Free tier (100K credits/mo) | $0 |
| **GPT-4o-mini** | ~200 deep analyses × ~4K tokens each | ~$15 |
| **DEXScreener API** | Free (with rate limits) | $0 |
| **Birdeye API** | Free tier or minimal | $0–10 |
| **Twitter/X data** | Scraping (Nitter alternatives) or free search | $0 |
| **Ollama (local)** | All local inference | $0 |
| **PostgreSQL** | Local Docker | $0 |
| **Qdrant** | Local Docker | $0 |
| **Redis** | Local Docker | $0 |
| **Electricity** | PC running 24/7 (~200W) | ~$15–25 |
| **Total** | | **~$30–50/mo** |

---

## Phased Rollout

### Phase 1 — Foundation (Weeks 1–3)
- [ ] Docker Compose setup (Postgres, Qdrant, Redis, Ollama)
- [ ] Telegram channel monitor (listen + extract CAs)
- [ ] Fast filter (basic rules)
- [ ] Agent with 3–4 core tools (blockchain, DEX data, browser, memory)
- [ ] Basic Telegram alert bot
- [ ] Observation engine (price tracking)
- [ ] Automated labeling (gem/rug/neutral by price performance)

### Phase 2 — Intelligence (Weeks 4–6)
- [ ] Vector DB integration (embed + query similar tokens)
- [ ] Smart money wallet tracking
- [ ] Social analysis tools (Twitter, Telegram search)
- [ ] Agent prompt improvement based on Phase 1 labeled data
- [ ] Human labeling commands via Telegram
- [ ] Performance tracking dashboard (CLI or simple web)

### Phase 3 — Scale & Polish (Weeks 7+)
- [ ] On-chain monitoring (Helius webhooks for new mints)
- [ ] BubbleMaps / advanced holder analysis
- [ ] Web dashboard for review + labeling
- [ ] Self-improving prompt system (auto-update based on accuracy)
- [ ] Drift detection (alert when market regime changes)
- [ ] Advanced observation (agent decides observation intervals)

---

## Key Risks & Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **ROCm / Ollama compatibility issues** | Local LLM doesn't work | Fall back to CPU inference (slower but works with 64GB RAM) or use cloud API exclusively |
| **Telegram anti-bot detection** | Channel monitoring stops | Use proper delays, human-like patterns; rotate sessions |
| **API rate limits** | Analysis blocked | Aggressive caching, rate limiter utility, multiple free-tier accounts |
| **Website scraping breaks** | Browser tools fail | Abstract scraping logic, make agent resilient to missing data |
| **Bootstrapping cold start** | No labeled data = bad similarity search | Run observation-only for 2–4 weeks; manually label 50+ tokens |
| **Budget overrun on LLM** | Exceeds $50/mo | Hard cap on cloud API calls/day; local model handles overflow |
| **False positive flood** | Too many alerts | Start with high threshold (score ≥ 8), tune down as accuracy improves |

---

## Open Design Questions

1. **Telegram channels to monitor:** Do you have a list of channels already? Or should the system discover good channels?
2. **Smart money wallets:** Do you have a seed list, or should we start with publicly known profitable wallets (from Nansen/similar)?
3. **Alert threshold:** Start at score ≥ 8/10 to avoid noise, or lower to cast a wider net during bootstrapping?
4. **Multiple LLM providers:** Should we support hot-swapping between providers (Ollama ↔ OpenAI ↔ Anthropic) for resilience?
