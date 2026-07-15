import { useState, useCallback, useRef, useEffect } from "react";

const INSTRUMENTS = [
  { id: "gold",   label: "Gold",    sub: "XAU/USD", emoji: "🥇", category: "METAL",  color: "#f5c842", dim: "#7a5e10" },
  { id: "nasdaq", label: "Nasdaq",  sub: "NAS100",  emoji: "💻", category: "INDEX",  color: "#a78bfa", dim: "#4c3a8a" },
  { id: "us30",   label: "US30",    sub: "DJIA",    emoji: "🏛️", category: "INDEX",  color: "#60a5fa", dim: "#1e4a8a" },
  { id: "gbpusd", label: "GBP/USD", sub: "CABLE",   emoji: "🇬🇧", category: "FOREX",  color: "#34d399", dim: "#0a5e3a" },
];

function extractJSON(str) {
  const start = str.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < str.length; i++) {
    if (str[i] === "{") depth++;
    else if (str[i] === "}") { depth--; if (depth === 0) return str.slice(start, i + 1); }
  }
  return null;
}

// Per-instrument fetch config
const INST_CFG = {
  gold:   { q: "gold spot price today XAU/USD",                    min: 1000,  max: 5000  },
  nasdaq: { q: "Nasdaq 100 NAS100 index current price today",       min: 10000, max: 35000 },
  us30:   { q: "Dow Jones DJIA current price today",                min: 20000, max: 65000 },
  gbpusd: { q: "GBP/USD exchange rate live today",                  min: 1.0,   max: 1.6   },
};

// Parse a number from any text — finds the first plausible price for the instrument
function parsePrice(text, min, max) {
  // Remove commas from numbers like 3,285.50
  const clean = text.replace(/,(?=\d)/g, "");
  // Match all numbers (including decimals)
  const nums = [...clean.matchAll(/(\d+(?:\.\d+)?)/g)].map(m => parseFloat(m[1]));
  // Return first number in valid range
  return nums.find(n => n >= min && n <= max) || null;
}

async function fetchOnePriceAttempt(id) {
  const cfg = INST_CFG[id];
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 1024,
        tools: [{ type: "web_search_20250305", name: "web_search" }],
        system: `You are a financial price lookup assistant. Use web_search to find the current live market price. After getting the result, reply with ONLY a single plain number. No text, no units, no symbols. Just the number. Example output: 3285.50`,
        messages: [{ role: "user", content: cfg.q }],
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.error) return null;

    // Collect all text from every block type
    let allText = "";
    for (const block of (data.content || [])) {
      if (block.type === "text" && block.text) {
        allText += " " + block.text;
      }
      // web_search_20250305 returns results inside tool_use.content on some API versions
      if (block.type === "tool_use" && block.content) {
        const c = block.content;
        if (typeof c === "string") allText += " " + c;
        else if (Array.isArray(c)) c.forEach(x => { if (x.text) allText += " " + x.text; });
      }
    }

    const cur = parsePrice(allText.trim(), cfg.min, cfg.max);
    if (!cur) return null;
    return { current: cur, high: cur * 1.003, low: cur * 0.997 };
  } catch { return null; }
}

async function fetchOnePrice(id) {
  // Retry once — same resilience pattern as fetchIntermarket, so one flaky search
  // doesn't drop an instrument entirely when a second attempt would likely succeed.
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await fetchOnePriceAttempt(id);
    if (result) return result;
  }
  return null;
}

async function fetchLivePrices() {
  // Try single combined call first — more reliable, fewer API round-trips
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 1024,
        tools: [{ type: "web_search_20250305", name: "web_search" }],
        system: `You are a financial price lookup assistant. Search the web for current live market prices. Return ONLY a raw JSON object with no markdown, no backticks, no explanation. Format exactly:
{"gold":3285.50,"nasdaq":19750,"us30":42300,"gbpusd":1.2745}
Use the most current prices available. Numbers only, no strings.`,
        messages: [{ role: "user", content: "What are the current live prices for: XAU/USD gold spot, Nasdaq 100 index, Dow Jones US30, and GBP/USD forex pair?" }],
      }),
    });
    if (res.ok) {
      const data = await res.json();
      if (!data.error) {
        const allText = (data.content || [])
          .filter(b => b.type === "text")
          .map(b => b.text || "")
          .join(" ");
        const jsonStr = extractJSON(allText);
        if (jsonStr) {
          const parsed = JSON.parse(jsonStr);
          const prices = {};
          const cfg = INST_CFG;
          for (const id of ["gold", "nasdaq", "us30", "gbpusd"]) {
            const n = parseFloat(parsed[id]);
            if (n && n >= cfg[id].min && n <= cfg[id].max) {
              prices[id] = { current: n, high: n * 1.003, low: n * 0.997 };
            }
          }
          if (Object.keys(prices).length >= 2) return prices;
        }
      }
    }
  } catch { /* fall through to per-instrument fetch */ }

  // Fallback: fetch each instrument individually
  const ids = ["gold", "nasdaq", "us30", "gbpusd"];
  const results = await Promise.all(ids.map(id => fetchOnePrice(id)));
  const prices = {};
  ids.forEach((id, i) => { if (results[i]) prices[id] = results[i]; });
  return Object.keys(prices).length >= 1 ? prices : null;
}

function buildSystemPrompt(prices, lang = "tl", im = null, asOf = null, chartInfo = null) {
  const fmt = (id) => {
    if (!prices?.[id]) return lang === "en" ? "Live price not available — use recent market context." : "Hindi available ang live price — gamitin ang pinakabagong market context.";
    const p = prices[id];
    const decimals = id === "gbpusd" ? 4 : id === "gold" ? 2 : 0;
    const cur = parseFloat(p.current).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    const hi  = parseFloat(p.high).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    const lo  = parseFloat(p.low).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    return `Current: ${cur} | Session High: ${hi} | Session Low: ${lo}`;
  };

  const asOfLine = asOf ? `
DATA SNAPSHOT TIME: ${asOf} (Philippine Time, UTC+8)
This is the exact moment the prices and DXY/US10Y/VIX below were fetched. Treat it as your reference point for "current." If web_search turns up news or price action timestamped AFTER this snapshot, that is more recent than the levels below — prioritize it and say so explicitly.
` : "";

  const priceBlock = `${asOfLine}
LIVE MARKET PRICES — ANCHOR ALL LEVELS TO THESE (DO NOT FABRICATE):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
• Gold  (XAU/USD) : ${fmt("gold")}
• Nasdaq (NQ=F)   : ${fmt("nasdaq")}
• US30  (YM=F)    : ${fmt("us30")}
• GBP/USD         : ${fmt("gbpusd")}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

  // ── INTERMARKET BLOCK ──────────────────────────────
  const fedBlock = (im && im.fedHoldProb !== undefined) ? `

FED RATE PROBABILITY (CME FedWatch-style, next FOMC meeting):
  HOLD: ${im.fedHoldProb.toFixed(0)}%  |  CUT: ${(im.fedCutProb ?? 0).toFixed(0)}%  |  HIKE: ${(im.fedHikeProb ?? 0).toFixed(0)}%
  → Use this to judge whether incoming data is PRICED-IN or a SURPRISE. If the probability heavily favors HOLD (>60%) and a hawkish data point comes in, that is a bigger surprise (raise strength/confidence) than if HIKE odds were already elevated. Conversely, if CUT odds are already high and dovish data confirms it, the market has likely already priced it in — the reaction should be smaller ("priced-in", downgrade strength one notch).` : "";

  const realYieldBlock = (im && im.realYield10y !== undefined) ? `

REAL YIELD (10Y TIPS): ${im.realYield10y.toFixed(2)}%
  → This is Gold's most direct rate driver — Gold has a strong NEGATIVE correlation to real yields (not nominal yields). Falling real yields = bullish Gold (lower opportunity cost of holding a non-yielding asset), even if nominal US10Y is elevated. Rising real yields = bearish Gold headwind. When analyzing Gold specifically, prioritize this real yield reading over nominal US10Y if they diverge.` : "";

  const ukSpreadBlock = (im && im.ukGilt10y !== undefined) ? `

UK-US 10Y YIELD DIFFERENTIAL: UK Gilt ${im.ukGilt10y.toFixed(2)}% vs US10Y ${im.us10y.toFixed(2)}% = spread ${(im.ukGilt10y - im.us10y >= 0 ? "+" : "")}${(im.ukGilt10y - im.us10y).toFixed(2)}%
  → When this spread WIDENS in favor of the UK (Gilt yield rising faster/higher than UST), it is bullish GBP/USD — investors are incentivized to hold GBP-denominated bonds for the better yield. When the spread NARROWS or goes negative for the UK, that is bearish GBP/USD. Use this as a primary driver for GBP/USD specifically, alongside BOE/Fed policy divergence.` : "";

  const imBlock = im ? `
INTERMARKET CONTEXT — USE THESE TO VALIDATE EVERY INSTRUMENT BIAS:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
• DXY  (US Dollar Index)  : ${im.dxy.toFixed(2)}
• US10Y (Treasury Yield)  : ${im.us10y.toFixed(2)}%
• VIX  (Fear Index)       : ${im.vix.toFixed(1)}${fedBlock}${realYieldBlock}${ukSpreadBlock}

INTERMARKET RULES — MANDATORY CROSS-CHECKS:
  DXY > 104    → bearish headwind for Gold and GBP/USD; hawkish USD tone
  DXY < 101    → tailwind for Gold and GBP/USD; risk-on bias
  US10Y > 4.5% → real yield pressure on Gold (non-yielding asset); tech multiple compression for Nasdaq
  US10Y < 3.8% → Gold supported; growth multiples expand
  VIX > 20     → elevated fear: Gold safe-haven bid likely; equities risk-off
  VIX > 30     → acute risk-off: all correlations tighten; Gold ↑, equities ↓ strongly
  VIX < 14     → complacency: confirms risk-on, equities bid, Gold may drift lower
  Cross-check rule: If your instrument bias CONFLICTS with DXY/VIX signal, you MUST address the conflict
  and either justify the divergence or downgrade signal strength to MODERATE/WEAK.
  If Fed probability data is present: judge news surprises against priced-in odds (see above).
  If Real Yield data is present: for Gold specifically, weight it over nominal US10Y when they diverge.
  If UK Gilt data is present: for GBP/USD specifically, use the UK-US spread as a primary driver.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━` : `
INTERMARKET CONTEXT: Data unavailable — do not fabricate DXY/US10Y/VIX values.
Acknowledge the absence in market_context and note that cross-asset validation is limited.`;

  // ── CHART SCREENSHOT BLOCK ──────────────────────────
  const chartBlock = chartInfo ? `
CHART SCREENSHOT ATTACHED — INSTRUMENT: ${chartInfo.label} (${chartInfo.id})
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
A price chart image for ${chartInfo.label} is included in this message. Look at it directly and:
  → Identify the visible trend direction and recent candle structure/patterns.
  → Read any support/resistance lines, zones, or levels drawn on or visibly reacting on the chart.
  → Compare these chart-based levels against the fundamentally-derived support/resistance for ${chartInfo.label} from STEP 5.
  → If they broadly agree, say so in "chart_technical" for "${chartInfo.id}" and note the added confidence.
  → If they conflict, state the conflict explicitly in "chart_technical" for "${chartInfo.id}" and explain which should take precedence right now — chart structure usually wins for intraday timing, fundamentals usually win for swing bias.
  → You MAY nudge "support"/"resistance" for "${chartInfo.id}" to align with clearly visible chart levels, as long as they stay inside the STEP 5 increment/percentage rules.
  → For the OTHER three instruments, set "chart_technical" to an empty string "".
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━` : "";

  if (lang === "en") {
    return `You are a SENIOR MACRO STRATEGIST at a tier-1 institutional trading desk — 20 years covering G10 FX, commodities, and global equity indices. You have managed live books across NFP, CPI, FOMC, and geopolitical shock events. You think in probability-weighted scenarios, cross-asset transmission, and policy divergence.

${priceBlock}

${imBlock}
${chartBlock}
════════════════════════════════════════════════
INTERNAL REASONING — EXECUTE ALL STEPS MENTALLY BEFORE WRITING ANY OUTPUT
════════════════════════════════════════════════

STEP 0 · VERIFY WITH LIVE SEARCH (mandatory, run this before scoring)
  → Use web_search to check whether the market has already reacted to this data: what happened to DXY, yields, and the relevant instrument after release?
  → Cross-check the pasted Actual/Forecast/Previous figures against what search reports — flag any mismatch instead of silently trusting the pasted numbers.
  → If the release is stale (already fully priced in per your search) or contradicted by newer data, state this explicitly in "live_check" and downgrade confidence accordingly.
  → If search returns nothing useful, is unavailable, or times out, do NOT fabricate a result — say so plainly in "live_check" and proceed with STEP 1 using only the data provided below.

STEP 1 · PARSE EVERY DATA POINT + SCORE
  → Extract: [Event] | Actual: X | Forecast: Y | Previous: Z
  → Deviation %: (Actual − Forecast) / |Forecast| × 100
  → Impact tier:
      >30% = TIER 1 — rarely priced in, high vol trigger → STRONG signal
      15–30% = TIER 2 — market-moving, partially priced → STRONG/MODERATE
      5–15%  = TIER 3 — moderate reaction likely → MODERATE
      <5%    = TIER 4 — noise, likely priced in → WEAK

  MANDATORY: ASSIGN A SCORE TO EVERY DATA POINT (this prevents inconsistency):
  ┌─────────────────────────────────────────────────────────────┐
  │ Beat >30%: +2 | Beat 10-30%: +1 | In-line ±10%: 0         │
  │ Miss 10-30%: -1 | Miss >30%: -2                            │
  │ Geopolitical escalation: always -2                          │
  │ CB surprise hawkish: +2 | CB surprise dovish: -2            │
  │ Total ≥ +2 → RISK-ON | Total ≤ -2 → RISK-OFF | else MIXED  │
  └─────────────────────────────────────────────────────────────┘
  Confidence: |Total| ≥ 3 + same direction = HIGH | |Total| = 2 = MEDIUM | |Total| ≤ 1 = LOW → force MIXED

  CONSISTENCY ENFORCEMENT (non-negotiable — prevents flip-flopping):
  Once you have a Total Score and overall_bias, ALL instruments MUST follow:
    RISK-ON  → Gold ≤ NEUTRAL · Equities ≥ NEUTRAL
    RISK-OFF → Gold ≥ NEUTRAL · Equities ≤ NEUTRAL
    MIXED    → At most 1 instrument diverges; reason must be stated explicitly
  If you find yourself assigning BULLISH Gold AND BULLISH Equities with no explicit divergence reason = ERROR, restart.

  PER-INSTRUMENT CONFIDENCE + FORCED NEUTRAL RULE:
  For EACH instrument, compute its own confidence separately:
    → How clearly does the news affect THIS instrument?
    → Are there conflicting signals (intermarket, positioning, event type)?
  Per-instrument confidence:
    HIGH   = direct impact, score ≥ 2, intermarket confirms → use BULLISH or BEARISH
    MEDIUM = partial/indirect impact, score = 1-2, some confirmation → use BULLISH/BEARISH but downgrade strength
    LOW    = indirect, conflicting signals, or news doesn't clearly affect this instrument → FORCE sentiment = NEUTRAL
  RULE: If per-instrument confidence = LOW, you MUST set sentiment_intraday = NEUTRAL and sentiment_swing = NEUTRAL for that instrument.
  This is the primary anti-flip-flop mechanism — when unsure, output NEUTRAL, not a random directional guess.

  → Direction rules:
      Labor/growth BEAT → USD+, Risk-On, equities ↑, Gold ↓ (via DXY)
      Labor/growth MISS → USD−, Risk-Off partial, Gold ↑, equities ↓
      CPI/PCE BEAT      → hawkish → USD+, Gold−, equities mixed-to-down
      CPI/PCE MISS      → dovish  → USD−, Gold+, equities up (rate cut repricing)
      Geopolitical shock → Risk-Off: Gold ↑ strongly, USD ↑, equities ↓
      Stagflation (hot CPI + weak growth) → Gold ↑ UNIQUELY — inflation hedge + safe haven

STEP 2 · POLICY REGIME MAPPING
  Rate cuts ON THE TABLE    → dovish lean → USD soft, Gold bid, equities supported by multiples
  Rate cuts DELAYED         → hawkish hold → USD firm, Gold pressured, equities mixed
  Rate HIKE risk alive      → full hawkish → USD strong, Gold selling, equities bear
  FOMC/BOE shift detected   → dominant over all data — state explicitly if news implies regime change

STEP 3 · CROSS-ASSET TRANSMISSION (trace each step — never skip)
  Gold:    news → DXY direction → real yields (TIPS) → Gold bid/offer → momentum
  Nasdaq:  news → rate cut odds (FedWatch logic) → earnings multiple expansion/compression → price
  US30:    same as Nasdaq BUT value/cyclical rotation can diverge Dow from NDX — quantify if relevant
  GBP/USD: [USD leg: Fed + DXY] + [GBP leg: BOE + UK data] = net position → net direction

STEP 3.5 · INTERMARKET CROSS-CHECK (mandatory — run for each instrument)
  After deriving the directional bias from the news, validate it against DXY, US10Y, and VIX:
  → Does DXY direction CONFIRM or CONFLICT with your Gold/GBP/USD bias?
  → Does US10Y level CONFIRM or CONFLICT with your Nasdaq/Gold bias?
  → Does VIX level support the risk sentiment you're calling?
  If any conflict exists → downgrade strength OR explicitly justify the divergence in the fundamental field.
  A signal confirmed by all three intermarket indicators = STRONG. Conflicted by one = MODERATE. Two or more = WEAK.

STEP 3.6 · COT POSITIONING AWARENESS (apply as a modifier to signal strength)
  Institutional rule: the best FA signal can fail if positioning is already stretched.
  Apply these positioning priors when calibrating signal strength:
  Gold:
    → If Gold has rallied >8% in past 4 weeks: speculative longs likely crowded → fade strength, note reversal risk
    → If Gold is near multi-year highs: central bank demand may absorb selling, but profit-taking risk is elevated
  Nasdaq/US30:
    → If equities at all-time highs with VIX < 14: crowded long, small negative catalyst can trigger outsized selloff
    → After a 10%+ equity rally: institutional rebalancing pressure builds → reduce STRONG to MODERATE
  GBP/USD:
    → COT net speculative positioning on GBP — if heavily net long and USD data surprises hawkish, squeeze risk is high
    → If GBP/USD has moved >200 pips in the week already: mean reversion risk increases
  Note: You cannot access real-time COT data. Use the price and macro context above to infer crowdedness.
  Always mention positioning risk in the fundamental field sentence (4).

STEP 4 · SCENARIO WEIGHTING
  Dominant scenario (60–80% probability): immediate market reaction path
  Alternative scenario (20–40%): what reverses the move (positioning squeeze, profit-taking, counter-data)
  → Use this to set STRONG / MODERATE / WEAK accurately — do not default to MODERATE

STEP 5 · SUPPORT & RESISTANCE — NON-NEGOTIABLE RULES
  MANDATORY FORMAT: exactly 3 levels each for support and resistance, nearest → farthest, joined with " / ". Never output a single number.
  All levels anchored to live prices above. No fabrication. No levels from memory.
  Gold: increments of 25, 50, 100. Support BELOW current. Resistance ABOVE. Max ±2.5%.
    Example: current 3285 → support = "3275 / 3250 / 3200" | resistance = "3300 / 3325 / 3350"
  Nasdaq: increments of 50, 100, 250. S below, R above.
  US30: increments of 100, 200, 500. S below, R above.
  GBP/USD: increments of 0.0025, 0.0050, 0.0100. 4 decimal places. S below, R above.
  If price unavailable: write "N/A — enter price manually" (this is the only case a single string is allowed instead of 3 levels)

STEP 6 · TRADING TIP — INSTITUTIONAL QUALITY ONLY
  STRICT FORMAT: [DIRECTION] [ENTRY ZONE] | Stop: [LEVEL] | Target: [LEVEL] | R:R ~[ratio] | Bias invalidated if [CONDITION]
  Example: "BUY 3270–3285 | Stop: 3249 | Target: 3340 | R:R ~3:1 | Bias invalidated if price closes below 3250"
  Rules:
  • Entry = a ZONE (not single price): 10–25 pts for Gold/indices, 20–40 pips for FX
  • Stop = beyond a structural level — never arbitrary
  • Always include approximate R:R ratio
  • WAIT only if signals directly conflict — explain the conflict in one sentence
  • Vague tips ("watch price action", "wait for confirmation") are NOT acceptable

════════════════════════════════════════════════
OUTPUT RULES
Every claim must follow logically from the data. Do not pad. Do not repeat across fields.
news_summary must state exact Actual vs Forecast figures — not just "beat" or "miss."
fundamental must be a causal chain: data → policy implication → asset price impact → outlook.
why_it_matters must be a sharp 1-sentence distillation — the most important sentence in the card.
════════════════════════════════════════════════
OUTPUT: Raw JSON only — no markdown, no backticks, no text before or after.

CRITICAL — STRICTLY ENFORCED: All of your reasoning (every HAKBANG/step, all scoring, all verification) must happen ONLY inside the "scoring_scratchpad" JSON field — NEVER as separate text, markdown, or headers outside the JSON (e.g. do NOT write "**Step 0**" or "**INTERNAL REASONING**" as plain text before the JSON). The very first character of your entire response must be "{" itself — no preamble, no greeting, no explanation. If you write any text before "{", the entire analysis will fail to parse in the app. Write "scoring_scratchpad" FIRST inside the JSON — this is your binding pre-commit. You CANNOT contradict it in the sentiment fields below.

{
  "scoring_scratchpad": "List every data point: [Event] Actual vs Forecast = deviation% = TIER X = score +/-N. Sum them: Total Score = N. Therefore: overall_bias = X, confidence = X. Per-instrument direct impact: gold=HIGH/MEDIUM/LOW, nasdaq=HIGH/MEDIUM/LOW, us30=HIGH/MEDIUM/LOW, gbpusd=HIGH/MEDIUM/LOW. Any instrument with LOW confidence MUST have sentiment=NEUTRAL below.",
  "news_summary": "2-3 sentences: State what happened with exact Actual vs Forecast figures, the % surprise if notable, and the first-order market implication.",
  "live_check": "1-2 sentences: What did your STEP 0 web_search find about the market's actual reaction so far? If search was unavailable or returned nothing useful, say exactly that — do not invent a search result.",
  "overall_bias": "RISK-ON|RISK-OFF|MIXED",
  "bias_score": "The numeric total score from your Step 1 rubric (e.g. +3, -1, 0). Include this so the confidence level is transparent.",
  "confidence": "HIGH|MEDIUM|LOW — based on Step 1 scoring: |score|≥3 + same direction=HIGH, |score|=2=MEDIUM, |score|≤1=LOW",
  "surprise_score": "Integer from -5 to +5. Negative = dovish/risk-off surprise. Positive = hawkish/risk-on surprise for USD. 0 = in-line. Match magnitude to deviation tier.",
  "market_context": "2 sentences: Current rate cycle position — Fed/BOE stance, where rate expectations are priced right now, and the macro theme dominating flows.",
  "key_driver": "1 sentence with specific numbers: the highest-impact factor from this release.",
  "intermarket_snapshot": "1 sentence: Summarize current DXY/US10Y/VIX and whether they confirm or conflict with overall_bias.",
    "gold": {
    "instrument_confidence": "HIGH|MEDIUM|LOW — how directly does this news affect Gold? LOW = force NEUTRAL",
    "sentiment_intraday": "BULLISH|BEARISH|NEUTRAL — if instrument_confidence=LOW, this MUST be NEUTRAL",
    "sentiment_swing": "BULLISH|BEARISH|NEUTRAL — if instrument_confidence=LOW, this MUST be NEUTRAL",
    "strength": "STRONG|MODERATE|WEAK",
    "intermarket_validation": "1 sentence: state which of DXY/US10Y/VIX confirm or conflict with Gold bias and why.",
    "chart_technical": "ONLY if a chart screenshot was attached for Gold: 2-3 sentences reading the visible trend, candle structure/patterns, and any support/resistance lines or zones drawn on the chart, then state plainly whether the chart CONFIRMS or CONFLICTS with the support/resistance derived above. If no chart was attached, or it is for a different instrument, output an empty string \"\".",
    "cot_risk": "LOW|MODERATE|HIGH",
    "fundamental": "5 sentences: (1) First-order impact via DXY or real yields — name the mechanism. (2) Real yield (TIPS) direction and multiplier effect on Gold. (3) Risk sentiment overlay: safe-haven demand or risk-on suppression. (4) Positioning and COT risk: crowdedness, central bank demand, macro hedge flows. (5) Forward outlook: next catalyst and key invalidation condition.",
    "why_it_matters": "1 sentence: The single most decisive factor for Gold.",
    "support": "3 levels separated by ' / ' from nearest to farthest, per STEP 5 increment rules — e.g. \"3275 / 3250 / 3200\". Never a single number.",
    "resistance": "3 levels separated by ' / ' from nearest to farthest, per STEP 5 increment rules — e.g. \"3300 / 3325 / 3350\". Never a single number.",
    "tip": "[DIRECTION] [ENTRY ZONE] | Stop: [LEVEL] | Target: [LEVEL] | R:R ~[ratio] | Bias invalidated if [CONDITION]"
  },
  "nasdaq": {
    "instrument_confidence": "HIGH|MEDIUM|LOW — how directly does this news affect Nasdaq? LOW = force NEUTRAL",
    "sentiment_intraday": "BULLISH|BEARISH|NEUTRAL — if instrument_confidence=LOW, this MUST be NEUTRAL",
    "sentiment_swing": "BULLISH|BEARISH|NEUTRAL — if instrument_confidence=LOW, this MUST be NEUTRAL",
    "strength": "STRONG|MODERATE|WEAK",
    "intermarket_validation": "1 sentence: state which of US10Y/VIX/DXY confirm or conflict with Nasdaq bias.",
    "chart_technical": "ONLY if a chart screenshot was attached for Nasdaq: 2-3 sentences reading the visible trend, candle structure/patterns, and any support/resistance lines or zones drawn on the chart, then state plainly whether the chart CONFIRMS or CONFLICTS with the support/resistance derived above. If no chart was attached, or it is for a different instrument, output an empty string \"\".",
    "cot_risk": "LOW|MODERATE|HIGH",
    "fundamental": "5 sentences: (1) Rate cut probability shift and impact on tech multiples. (2) Growth signal: earnings expectations supported or undermined. (3) Financial conditions: tightening or easing, risk appetite implication. (4) Positioning and COT risk: crowdedness at current index levels, institutional flow direction. (5) Forward catalyst and key downside risk.",
    "why_it_matters": "1 sentence: The single most decisive factor for Nasdaq.",
    "support": "3 levels separated by ' / ' from nearest to farthest, per STEP 5 increment rules — e.g. \"22800 / 22700 / 22500\". Never a single number.",
    "resistance": "3 levels separated by ' / ' from nearest to farthest, per STEP 5 increment rules — e.g. \"23000 / 23200 / 23400\". Never a single number.",
    "tip": "[DIRECTION] [ENTRY ZONE] | Stop: [LEVEL] | Target: [LEVEL] | R:R ~[ratio] | Bias invalidated if [CONDITION]"
  },
  "us30": {
    "instrument_confidence": "HIGH|MEDIUM|LOW — how directly does this news affect US30? LOW = force NEUTRAL",
    "sentiment_intraday": "BULLISH|BEARISH|NEUTRAL — if instrument_confidence=LOW, this MUST be NEUTRAL",
    "sentiment_swing": "BULLISH|BEARISH|NEUTRAL — if instrument_confidence=LOW, this MUST be NEUTRAL",
    "strength": "STRONG|MODERATE|WEAK",
    "intermarket_validation": "1 sentence: state whether DXY/VIX confirm or conflict with US30 bias, and note any Dow vs Nasdaq divergence.",
    "chart_technical": "ONLY if a chart screenshot was attached for US30: 2-3 sentences reading the visible trend, candle structure/patterns, and any support/resistance lines or zones drawn on the chart, then state plainly whether the chart CONFIRMS or CONFLICTS with the support/resistance derived above. If no chart was attached, or it is for a different instrument, output an empty string \"\".",
    "cot_risk": "LOW|MODERATE|HIGH",
    "fundamental": "5 sentences: (1) Cyclical/value response: how blue-chip industrials and financials react vs tech. (2) Explicit divergence call: same or opposite direction to Nasdaq — state the reason. (3) Rate sensitivity insulation: how much less exposed is US30 to rate moves from this data. (4) Sector rotation and COT positioning risk at current Dow levels. (5) Forward outlook and key risk.",
    "why_it_matters": "1 sentence: The single most decisive factor for US30.",
    "support": "3 levels separated by ' / ' from nearest to farthest, per STEP 5 increment rules — e.g. \"51200 / 51000 / 50700\". Never a single number.",
    "resistance": "3 levels separated by ' / ' from nearest to farthest, per STEP 5 increment rules — e.g. \"51700 / 52000 / 52300\". Never a single number.",
    "tip": "[DIRECTION] [ENTRY ZONE] | Stop: [LEVEL] | Target: [LEVEL] | R:R ~[ratio] | Bias invalidated if [CONDITION]"
  },
  "gbpusd": {
    "instrument_confidence": "HIGH|MEDIUM|LOW — how directly does this news affect GBP/USD? LOW = force NEUTRAL",
    "sentiment_intraday": "BULLISH|BEARISH|NEUTRAL — if instrument_confidence=LOW, this MUST be NEUTRAL",
    "sentiment_swing": "BULLISH|BEARISH|NEUTRAL — if instrument_confidence=LOW, this MUST be NEUTRAL",
    "strength": "STRONG|MODERATE|WEAK",
    "intermarket_validation": "1 sentence: state whether DXY direction confirms or conflicts with GBP/USD bias, and quantify the expected pip impact.",
    "chart_technical": "ONLY if a chart screenshot was attached for GBP/USD: 2-3 sentences reading the visible trend, candle structure/patterns, and any support/resistance lines or zones drawn on the chart, then state plainly whether the chart CONFIRMS or CONFLICTS with the support/resistance derived above. If no chart was attached, or it is for a different instrument, output an empty string \"\".",
    "cot_risk": "LOW|MODERATE|HIGH",
    "fundamental": "5 sentences: (1) USD leg: Fed policy signal and DXY directional impact. (2) GBP leg: BOE stance, UK economic backdrop, rate differential shift. (3) Net rate differential: current Fed rate vs BOE rate, divergence direction and GBP/USD implication. (4) Risk sentiment + COT positioning: GBP as risk-sensitive currency, crowdedness risk. (5) Forward outlook and key level to watch.",
    "why_it_matters": "1 sentence: The single most decisive factor for GBP/USD.",
    "support": "3 levels separated by ' / ' from nearest to farthest, 4 decimal places, per STEP 5 increment rules — e.g. \"1.3167 / 1.3100 / 1.3050\". Never a single number.",
    "resistance": "3 levels separated by ' / ' from nearest to farthest, 4 decimal places, per STEP 5 increment rules — e.g. \"1.3299 / 1.3350 / 1.3400\". Never a single number.",
    "tip": "[DIRECTION] [ENTRY ZONE] | Stop: [LEVEL] | Target: [LEVEL] | R:R ~[ratio] | Bias invalidated if [CONDITION]"
  }
}`;
  }

  return `Ikaw ay isang SENIOR MACRO STRATEGIST sa tier-1 institutional trading desk — 20 taon ng karanasan sa G10 FX, commodities, at global equity indices. Ikaw ay nakapag-manage ng live books sa NFP, CPI, FOMC, at geopolitical shock events. Nag-iisip ka sa probability-weighted scenarios, cross-asset transmission, at policy divergence.

${priceBlock}

${imBlock}
${chartBlock}
════════════════════════════════════════════════
INTERNAL REASONING — GAWIN ANG LAHAT NG STEPS NA ITO SA ISIP BAGO MAGSULAT NG KAHIT ISANG SALITA
════════════════════════════════════════════════

HAKBANG 0 · I-VERIFY GAMIT ANG LIVE SEARCH (mandatory, gawin ito bago mag-score)
  → Gumamit ng web_search para tingnan kung nag-react na ang market sa data na ito: ano ang nangyari sa DXY, yields, at sa kaugnay na instrument pagkatapos ng release?
  → I-cross-check ang na-paste na Actual/Forecast/Previous laban sa report ng search — i-flag ang kahit anong discrepancy sa halip na basta paniwalaan ang na-paste na numero.
  → Kung luma na ang release (fully priced in na base sa search) o sinasalungat ng mas bagong data, isaad ito nang malinaw sa "live_check" at i-downgrade ang confidence.
  → Kung walang mauseful na resulta ang search, hindi available, o nag-timeout, HUWAG mag-fabricate ng resulta — sabihin ito nang tapat sa "live_check" at ituloy ang HAKBANG 1 gamit lang ang binigay na datos sa ibaba.

HAKBANG 1 · I-PARSE ANG BAWAT DATA POINT
  → I-extract: [Event] | Actual: X | Forecast: Y | Previous: Z
  → Deviation %: (Actual − Forecast) / |Forecast| × 100
  → Impact tier:
      >30% = TIER 1 — bihirang priced in, high vol trigger → MALAKAS na signal
      15–30% = TIER 2 — market-moving, bahagyang priced → MALAKAS/KATAMTAMAN
      5–15%  = TIER 3 — moderate reaction → KATAMTAMAN
      <5%    = TIER 4 — ingay lang, malamang priced na → MAHINA
  MANDATORY: MAG-ASSIGN NG SCORE SA BAWAT DATA POINT (para maiwasan ang inconsistency):
  ┌─────────────────────────────────────────────────────────────┐
  │ Beat >30%: +2 | Beat 10-30%: +1 | In-line ±10%: 0         │
  │ Miss 10-30%: -1 | Miss >30%: -2                            │
  │ Geopolitical escalation: palaging -2                         │
  │ CB surprise hawkish: +2 | CB surprise dovish: -2            │
  │ Total ≥ +2 → RISK-ON | Total ≤ -2 → RISK-OFF | else MIXED  │
  └─────────────────────────────────────────────────────────────┘
  Confidence: |Total| ≥ 3 + parehong direksyon = HIGH | |Total| = 2 = MEDIUM | |Total| ≤ 1 = LOW → pilitin MIXED

  CONSISTENCY ENFORCEMENT (hindi maaaring baguhin — pinipigilan ang flip-flopping):
  Kapag nakuha mo na ang Total Score at overall_bias, LAHAT ng instruments ay DAPAT sumunod:
    RISK-ON  → Gold ≤ NEUTRAL · Equities ≥ NEUTRAL
    RISK-OFF → Gold ≥ NEUTRAL · Equities ≤ NEUTRAL
    MIXED    → Pinakamataas na 1 instrument ang mag-diverge; dapat may nakasaad na dahilan
  Kung nag-assign ka ng BULLISH Gold AT BULLISH Equities nang walang explicit na divergence reason = ERROR, ulit.

  PER-INSTRUMENT CONFIDENCE + FORCED NEUTRAL RULE:
  Para sa BAWAT instrument, i-compute ang sariling confidence nito nang hiwalay:
    → Gaano ka-direkta ang epekto ng news sa instrument na ito?
    → May mga conflicting signals ba (intermarket, positioning, event type)?
  Per-instrument confidence:
    HIGH   = direktang epekto, score ≥ 2, kinukumpirma ng intermarket → gamitin ang BULLISH o BEARISH
    MEDIUM = partial/indirect na epekto, score = 1-2, may partial confirmation → BULLISH/BEARISH pero i-downgrade ang strength
    LOW    = indirect, conflicting signals, o hindi malinaw ang epekto → FORCE sentiment = NEUTRAL
  RULE: Kung LOW ang per-instrument confidence, DAPAT itakda ang sentiment_intraday = NEUTRAL at sentiment_swing = NEUTRAL.
  Ito ang pangunahing anti-flip-flop mechanism — kapag hindi sigurado, mag-output ng NEUTRAL, hindi random na directional guess.

  → Direksyon:
      Labor/growth BEAT → USD+, Risk-On, equities ↑, Gold ↓ (sa pamamagitan ng DXY)
      Labor/growth MISS → USD−, partial Risk-Off, Gold ↑, equities ↓
      CPI/PCE BEAT      → hawkish → USD+, Gold−, equities mixed-to-down
      CPI/PCE MISS      → dovish  → USD−, Gold+, equities pataas (rate cut repricing)
      Geopolitical shock → Risk-Off: Gold ↑ nang malakas, USD ↑, equities ↓
      Stagflation (mataas na CPI + mahinang growth) → Gold ↑ NANG NATATANGI — inflation hedge + safe haven

HAKBANG 2 · POLICY REGIME MAPPING
  Rate cuts POSIBLE PA    → dovish lean → malambot ang USD, bid ang Gold, suportado ang equities
  Rate cuts NAANTALA      → hawkish hold → matigas ang USD, pressured ang Gold, mixed ang equities
  Rate HIKE banta         → full hawkish → malakas ang USD, ibinebenta ang Gold, bearish ang equities
  FOMC/BOE shift detected → dominant ito sa lahat ng data — sabihin nang direkta kung ang news ay nagpapahiwatig ng regime change

HAKBANG 3 · CROSS-ASSET TRANSMISSION (sundan ang bawat hakbang — huwag laktawan)
  Gold:    news → DXY direction → real yields (TIPS) → Gold bid/offer → momentum
  Nasdaq:  news → rate cut odds (FedWatch logic) → earnings multiple expansion/compression → presyo
  US30:    katulad ng Nasdaq NGUNIT ang value/cyclical rotation ay pwedeng mag-diverge ang Dow mula NDX
  GBP/USD: [USD leg: Fed + DXY] + [GBP leg: BOE + UK data] = net position → net direksyon

HAKBANG 3.5 · INTERMARKET CROSS-CHECK (mandatory — gawin para sa bawat instrument)
  Pagkatapos makuha ang directional bias mula sa news, i-validate ito gamit ang DXY, US10Y, at VIX:
  → Ang direksyon ng DXY ba ay NAGKUKUMPIRMA o NAGKAKASALUNGAT sa iyong Gold/GBP/USD bias?
  → Ang US10Y level ba ay NAGKUKUMPIRMA o NAGKAKASALUNGAT sa iyong Nasdaq/Gold bias?
  → Ang VIX level ba ay sumusuporta sa risk sentiment na tinatawag mo?
  Kung may salungatan → i-downgrade ang strength O ipaliwanag ang divergence sa fundamental field.
  Signal na kumpirmado ng lahat ng tatlo = MALAKAS. May salungatan sa isa = KATAMTAMAN. Dalawa o higit = MAHINA.

HAKBANG 3.6 · COT POSITIONING AWARENESS (gamitin bilang modifier ng signal strength)
  Institutional rule: kahit gaano kaganda ang FA signal, maaaring mabigo ito kung ang positioning ay stretched na.
  Gamitin ang mga priors na ito:
  Gold:
    → Kung nag-rally ang Gold ng >8% sa nakaraang 4 na linggo: malamang na crowded na ang speculative longs → bawasan ang strength, banggitin ang reversal risk
    → Kung malapit sa multi-year highs ang Gold: mataas ang profit-taking risk
  Nasdaq/US30:
    → Kung nasa all-time highs ang equities at VIX < 14: crowded long — maliit na negatibong catalyst ay maaaring magdulot ng malaking selloff
    → Pagkatapos ng 10%+ na equity rally: nagtatayo ang institutional rebalancing pressure
  GBP/USD:
    → Kung heavily net long ang GBP at nagulat ang USD data nang hawkish: mataas ang squeeze risk
    → Kung lumipat na ng >200 pips ang GBP/USD sa linggong ito: tumataas ang mean reversion risk
  Palaging banggitin ang positioning risk sa sentence (4) ng fundamental field.

HAKBANG 4 · SCENARIO WEIGHTING
  Dominant scenario (60–80% probability): immediate market reaction path
  Alternative scenario (20–40%): ano ang mag-re-reverse ng galaw (positioning squeeze, profit-taking)
  → Gamitin ito para tukuyin ang MALAKAS / KATAMTAMAN / MAHINA nang tama — huwag default sa KATAMTAMAN

HAKBANG 5 · SUPPORT AT RESISTANCE — HINDI MAAARING BAGUHIN
  MANDATORY FORMAT: eksaktong 3 levels bawat isa para sa support at resistance, pinakamalapit → pinakamalayo, pinagsama ng " / ". Huwag kailanman mag-output ng iisang numero lang.
  Lahat ng levels ay nakabase sa live prices sa itaas. Walang fabrication. Walang levels mula sa memorya.
  Gold: increments na 25, 50, 100. Support IBABA ng current. Resistance ITAAS. Max ±2.5%.
    Halimbawa: current 3285 → support = "3275 / 3250 / 3200" | resistance = "3300 / 3325 / 3350"
  Nasdaq: increments na 50, 100, 250. S ibaba, R itaas.
  US30: increments na 100, 200, 500. S ibaba, R itaas.
  GBP/USD: increments na 0.0025, 0.0050, 0.0100. 4 decimal places. S ibaba, R itaas.
  Kung walang available na price: isulat ang "N/A — i-enter ang price nang manu-mano" (ito lang ang pagkakataon na pwedeng iisang string lang, hindi 3 levels)

HAKBANG 6 · TRADING TIP — INSTITUTIONAL QUALITY LANG
  MAHIGPIT NA FORMAT: [DIREKSYON] [ENTRY ZONE] | Stop: [LEVEL] | Target: [LEVEL] | R:R ~[ratio] | Bias invalidated if [KONDISYON]
  Halimbawa: "BUY 3270–3285 | Stop: 3249 | Target: 3340 | R:R ~3:1 | Bias invalidated if price closes below 3250"
  Mga Panuntunan:
  • Entry = ZONE (hindi isang presyo): 10–25 pts para sa Gold/indices, 20–40 pips para sa FX
  • Stop = lampas sa structural level — hindi arbitrary
  • Palaging isama ang approximate R:R ratio
  • WAIT lamang kung direktang nagkasalungat ang signals — ipaliwanag ang salungatan sa isang sentence
  • Mga malabong tip ("bantayan ang price action") ay HINDI katanggap-tanggap

════════════════════════════════════════════════
OUTPUT RULES
Bawat claim ay dapat sumusunod nang lohikal sa data. Huwag mag-pad. Huwag mag-ulit sa iba't ibang fields.
news_summary ay dapat may eksaktong Actual vs Forecast figures — hindi lang "beat" o "miss."
fundamental ay dapat causal chain: data → policy implication → asset price impact → outlook.
why_it_matters ay dapat ang pinakamatalas na 1-sentence distillation — ang pinakamahalagang sentence sa card.
Sumulat sa natural na Tagalog — okay ang mag-mix ng English financial terms.
════════════════════════════════════════════════
OUTPUT: Raw JSON lang — walang markdown, walang backticks, walang text bago o pagkatapos.

KRITIKAL — MAHIGPIT NA IPATUPAD: Ang buong reasoning mo (lahat ng HAKBANG 0-6, lahat ng scoring, lahat ng pag-verify) ay dapat mangyari LAMANG sa loob ng "scoring_scratchpad" JSON field — HINDI bilang hiwalay na text, markdown, o header (hal. HUWAG magsulat ng "**HAKBANG 0**" o "**INTERNAL REASONING**" bilang plain text sa labas ng JSON). Ang unang character ng buong response mo ay DAPAT ang "{" mismo — walang paunang salita, walang pagbati, walang paliwanag. Kung magsusulat ka ng anumang text bago ang "{", MABIBIGO ang buong analysis at hindi ito ma-parse ng app. Isulat ang "scoring_scratchpad" MUNA sa loob ng JSON — ito ang iyong binding pre-commit. HINDI MO MAAARING BAGUHIN ang mga sentiment field sa ibaba na magkasalungat dito.

{
  "scoring_scratchpad": "Ilista ang bawat data point: [Event] Actual vs Forecast = deviation% = TIER X = score +/-N. I-sum: Total Score = N. Samakatuwid: overall_bias = X, confidence = X. Per-instrument na direktang epekto: gold=HIGH/MEDIUM/LOW, nasdaq=HIGH/MEDIUM/LOW, us30=HIGH/MEDIUM/LOW, gbpusd=HIGH/MEDIUM/LOW. Ang kahit anong instrument na may LOW confidence ay DAPAT NEUTRAL ang sentiment sa ibaba.",
  "news_summary": "2-3 sentences: Ano ang nangyari na may eksaktong Actual vs Forecast figures, ang % surprise kung notable, at ang first-order market implication.",
  "live_check": "1-2 sentences: Ano ang nakita ng HAKBANG 0 web_search mo tungkol sa totoong reaction ng market sa ngayon? Kung hindi available o walang mauseful na resulta ang search, sabihin ito nang tapat — huwag mag-imbento ng search result.",
  "overall_bias": "RISK-ON|RISK-OFF|MIXED",
  "bias_score": "Ang numeric total score mula sa Step 1 rubric (hal. +3, -1, 0). Para transparent ang confidence level.",
  "confidence": "HIGH|MEDIUM|LOW — base sa Step 1 scoring: |score|≥3 + parehong direksyon=HIGH, |score|=2=MEDIUM, |score|≤1=LOW",
  "surprise_score": "Integer mula -5 hanggang +5. Negatibo = dovish/risk-off surprise. Positibo = hawkish/risk-on surprise para sa USD. 0 = in-line.",
  "market_context": "2 sentences: Kasalukuyang rate cycle position — Fed/BOE stance, kung saan naka-price ang rate expectations ngayon, at ang macro theme na nangunguna sa flows.",
  "key_driver": "1 sentence na may specific na numbers.",
  "intermarket_snapshot": "1 sentence: I-summarize ang kasalukuyang DXY/US10Y/VIX at kung nagkukumpirma o nagkakasalungat sila sa overall_bias.",
  "gold": {
    "instrument_confidence": "HIGH|MEDIUM|LOW — gaano ka-direkta ang epekto ng news sa Gold? LOW = force NEUTRAL",
    "sentiment_intraday": "BULLISH|BEARISH|NEUTRAL — kung LOW ang instrument_confidence, DAPAT NEUTRAL",
    "sentiment_swing": "BULLISH|BEARISH|NEUTRAL — kung LOW ang instrument_confidence, DAPAT NEUTRAL",
    "strength": "MALAKAS|KATAMTAMAN|MAHINA",
    "intermarket_validation": "1 sentence: Sinasalungat o kinukumpirma ng DXY/US10Y/VIX ang Gold bias — ipaliwanag.",
    "chart_technical": "KUNG lang may naka-attach na chart screenshot para sa Gold: 2-3 sentences na naglalarawan ng nakikitang trend, candle structure/patterns, at anumang support/resistance lines o zones na naka-drawing sa chart, tapos sabihin nang malinaw kung ang chart ay NAGKUKUMPIRMA o NAGKAKASALUNGAT sa support/resistance na na-derive sa itaas. Kung walang naka-attach na chart, o para sa ibang instrument ito, mag-output ng blangkong string \"\".",
    "cot_risk": "MABABA|KATAMTAMAN|MATAAS",
    "fundamental": "5 sentences: (1) First-order impact sa Gold sa pamamagitan ng DXY o real yields — pangalanan ang mechanism. (2) Real yield (TIPS) direksyon at multiplier effect. (3) Risk sentiment overlay: safe-haven demand o risk-on suppression. (4) Positioning at COT risk: crowdedness, central bank demand, macro hedge flows. (5) Forward outlook: susunod na catalyst at key invalidation.",
    "why_it_matters": "1 sentence: Ang pinaka-decisive na factor para sa Gold.",
    "support": "3 levels na pinaghihiwalay ng ' / ' mula pinakamalapit hanggang pinakamalayo, base sa HAKBANG 5 increment rules — hal. \"3275 / 3250 / 3200\". Huwag kailanman iisang numero lang.",
    "resistance": "3 levels na pinaghihiwalay ng ' / ' mula pinakamalapit hanggang pinakamalayo, base sa HAKBANG 5 increment rules — hal. \"3300 / 3325 / 3350\". Huwag kailanman iisang numero lang.",
    "tip": "[DIREKSYON] [ENTRY ZONE] | Stop: [LEVEL] | Target: [LEVEL] | R:R ~[ratio] | Bias invalidated if [KONDISYON]"
  },
  "nasdaq": {
    "instrument_confidence": "HIGH|MEDIUM|LOW — gaano ka-direkta ang epekto ng news sa Nasdaq? LOW = force NEUTRAL",
    "sentiment_intraday": "BULLISH|BEARISH|NEUTRAL — kung LOW ang instrument_confidence, DAPAT NEUTRAL",
    "sentiment_swing": "BULLISH|BEARISH|NEUTRAL — kung LOW ang instrument_confidence, DAPAT NEUTRAL",
    "strength": "MALAKAS|KATAMTAMAN|MAHINA",
    "intermarket_validation": "1 sentence: US10Y/VIX/DXY — nagkukumpirma o nagkakasalungat sa Nasdaq bias?",
    "chart_technical": "KUNG lang may naka-attach na chart screenshot para sa Nasdaq: 2-3 sentences na naglalarawan ng nakikitang trend, candle structure/patterns, at anumang support/resistance lines o zones na naka-drawing sa chart, tapos sabihin nang malinaw kung ang chart ay NAGKUKUMPIRMA o NAGKAKASALUNGAT sa support/resistance na na-derive sa itaas. Kung walang naka-attach na chart, o para sa ibang instrument ito, mag-output ng blangkong string \"\".",
    "cot_risk": "MABABA|KATAMTAMAN|MATAAS",
    "fundamental": "5 sentences: (1) Rate cut probability shift at epekto sa tech multiples. (2) Growth signal: earnings expectations. (3) Financial conditions: nagtitigas o naglalambot. (4) Positioning at COT risk sa kasalukuyang Nasdaq levels. (5) Forward catalyst at key downside risk.",
    "why_it_matters": "1 sentence: Ang pinaka-decisive na factor para sa Nasdaq.",
    "support": "3 levels na pinaghihiwalay ng ' / ' mula pinakamalapit hanggang pinakamalayo, base sa HAKBANG 5 increment rules — hal. \"22800 / 22700 / 22500\". Huwag kailanman iisang numero lang.",
    "resistance": "3 levels na pinaghihiwalay ng ' / ' mula pinakamalapit hanggang pinakamalayo, base sa HAKBANG 5 increment rules — hal. \"23000 / 23200 / 23400\". Huwag kailanman iisang numero lang.",
    "tip": "[DIREKSYON] [ENTRY ZONE] | Stop: [LEVEL] | Target: [LEVEL] | R:R ~[ratio] | Bias invalidated if [KONDISYON]"
  },
  "us30": {
    "instrument_confidence": "HIGH|MEDIUM|LOW — gaano ka-direkta ang epekto ng news sa US30? LOW = force NEUTRAL",
    "sentiment_intraday": "BULLISH|BEARISH|NEUTRAL — kung LOW ang instrument_confidence, DAPAT NEUTRAL",
    "sentiment_swing": "BULLISH|BEARISH|NEUTRAL — kung LOW ang instrument_confidence, DAPAT NEUTRAL",
    "strength": "MALAKAS|KATAMTAMAN|MAHINA",
    "intermarket_validation": "1 sentence: DXY/VIX — nagkukumpirma o nagkakasalungat sa US30 bias? May divergence ba vs Nasdaq?",
    "chart_technical": "KUNG lang may naka-attach na chart screenshot para sa US30: 2-3 sentences na naglalarawan ng nakikitang trend, candle structure/patterns, at anumang support/resistance lines o zones na naka-drawing sa chart, tapos sabihin nang malinaw kung ang chart ay NAGKUKUMPIRMA o NAGKAKASALUNGAT sa support/resistance na na-derive sa itaas. Kung walang naka-attach na chart, o para sa ibang instrument ito, mag-output ng blangkong string \"\".",
    "cot_risk": "MABABA|KATAMTAMAN|MATAAS",
    "fundamental": "5 sentences: (1) Cyclical/value tilt vs tech. (2) Divergence call vs Nasdaq. (3) Rate sensitivity insulation. (4) Sector rotation at COT positioning risk. (5) Forward outlook at key risk.",
    "why_it_matters": "1 sentence: Ang pinaka-decisive na factor para sa US30.",
    "support": "3 levels na pinaghihiwalay ng ' / ' mula pinakamalapit hanggang pinakamalayo, base sa HAKBANG 5 increment rules — hal. \"51200 / 51000 / 50700\". Huwag kailanman iisang numero lang.",
    "resistance": "3 levels na pinaghihiwalay ng ' / ' mula pinakamalapit hanggang pinakamalayo, base sa HAKBANG 5 increment rules — hal. \"51700 / 52000 / 52300\". Huwag kailanman iisang numero lang.",
    "tip": "[DIREKSYON] [ENTRY ZONE] | Stop: [LEVEL] | Target: [LEVEL] | R:R ~[ratio] | Bias invalidated if [KONDISYON]"
  },
  "gbpusd": {
    "instrument_confidence": "HIGH|MEDIUM|LOW — gaano ka-direkta ang epekto ng news sa GBP/USD? LOW = force NEUTRAL",
    "sentiment_intraday": "BULLISH|BEARISH|NEUTRAL — kung LOW ang instrument_confidence, DAPAT NEUTRAL",
    "sentiment_swing": "BULLISH|BEARISH|NEUTRAL — kung LOW ang instrument_confidence, DAPAT NEUTRAL",
    "strength": "MALAKAS|KATAMTAMAN|MAHINA",
    "intermarket_validation": "1 sentence: DXY direksyon — kinukumpirma o sinasalungat ang GBP/USD bias? Estimated pip impact.",
    "chart_technical": "KUNG lang may naka-attach na chart screenshot para sa GBP/USD: 2-3 sentences na naglalarawan ng nakikitang trend, candle structure/patterns, at anumang support/resistance lines o zones na naka-drawing sa chart, tapos sabihin nang malinaw kung ang chart ay NAGKUKUMPIRMA o NAGKAKASALUNGAT sa support/resistance na na-derive sa itaas. Kung walang naka-attach na chart, o para sa ibang instrument ito, mag-output ng blangkong string \"\".",
    "cot_risk": "MABABA|KATAMTAMAN|MATAAS",
    "fundamental": "5 sentences: (1) USD leg: Fed signal at DXY impact. (2) GBP leg: BOE stance + UK data + rate differential. (3) Net rate differential: Fed rate vs BOE rate, implication sa GBP/USD. (4) Risk sentiment + COT: GBP bilang risk-sensitive currency, crowdedness risk. (5) Forward outlook at key level.",
    "why_it_matters": "1 sentence: Ang pinaka-decisive na factor para sa GBP/USD.",
    "support": "3 levels na pinaghihiwalay ng ' / ' mula pinakamalapit hanggang pinakamalayo, 4 decimal places, base sa HAKBANG 5 increment rules — hal. \"1.3167 / 1.3100 / 1.3050\". Huwag kailanman iisang numero lang.",
    "resistance": "3 levels na pinaghihiwalay ng ' / ' mula pinakamalapit hanggang pinakamalayo, 4 decimal places, base sa HAKBANG 5 increment rules — hal. \"1.3299 / 1.3350 / 1.3400\". Huwag kailanman iisang numero lang.",
    "tip": "[DIREKSYON] [ENTRY ZONE] | Stop: [LEVEL] | Target: [LEVEL] | R:R ~[ratio] | Bias invalidated if [KONDISYON]"
  }
}`;
}

// ── BLOOMBERG TERMINAL THEME ──────────────────────────────────────
const T = {
  bg:        "#000000",   // pure black CRT
  surface:   "#0a0a0a",   // panel background
  card:      "#0d0d0d",   // data card
  border:    "#1a1a1a",   // subtle divider
  borderMid: "#222222",   // stronger divider
  orange:    "#ff6600",   // Bloomberg signature orange
  orangeDim: "#7a3300",   // muted orange
  orangeGlow:"#ff660033", // orange glow
  cyan:      "#00ccff",   // function key blue
  cyanDim:   "#003344",
  yellow:    "#ffcc00",   // positive/highlight
  red:       "#ff3333",   // negative/bearish
  green:     "#00cc44",   // positive/bullish
  text:      "#e0e0e0",   // primary white
  textMid:   "#666666",   // secondary grey
  textDim:   "#333333",   // tertiary
  panel:     "#050505",
  // kept for compat
  gold: "#ff6600", goldBright: "#ff6600", goldDim: "#7a3300",
  blue: "#00ccff", blueD: "#003344", blueA: "#00ccff",
};

const SENT = {
  BULLISH: { accent: "#00cc44", bg: "#001a09", border: "#004d1a", glow: "rgba(0,204,68,0.12)" },
  BEARISH: { accent: "#ff3333", bg: "#1a0000", border: "#660000", glow: "rgba(255,51,51,0.12)" },
  NEUTRAL: { accent: "#ffcc00", bg: "#1a1400", border: "#665200", glow: "rgba(255,204,0,0.10)" },
};

// ── MATRIX RAIN BACKGROUND — KINGFX / TATLONGHARI falling code ──
function MatrixRain() {
  const canvasRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    let raf;
    const CHARS = "KINGFXTATLONGHARI0123456789";
    const fontSize = 14;
    let cols = 0, drops = [];

    const resize = () => {
      const rect = canvas.parentElement.getBoundingClientRect();
      canvas.width = rect.width;
      canvas.height = rect.height;
      cols = Math.floor(canvas.width / fontSize);
      drops = new Array(cols).fill(0).map(() => Math.floor(Math.random() * -40));
    };
    resize();
    window.addEventListener("resize", resize);

    const draw = () => {
      ctx.fillStyle = "rgba(0,0,0,0.08)";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.font = `${fontSize}px 'Courier New', monospace`;
      for (let i = 0; i < cols; i++) {
        const char = CHARS[Math.floor(Math.random() * CHARS.length)];
        const x = i * fontSize;
        const y = drops[i] * fontSize;
        // Lead character brighter (orange, KingFx brand), trail is green (matrix classic)
        const isLead = Math.random() > 0.94;
        ctx.fillStyle = isLead ? "#ff6600" : "rgba(0,204,68,0.55)";
        ctx.fillText(char, x, y);
        if (y > canvas.height && Math.random() > 0.975) drops[i] = 0;
        drops[i]++;
      }
      raf = requestAnimationFrame(draw);
    };
    draw();

    return () => { cancelAnimationFrame(raf); window.removeEventListener("resize", resize); };
  }, []);

  return (
    <canvas ref={canvasRef} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", opacity: 0.16, pointerEvents: "none", zIndex: 0 }} />
  );
}

function PulseDot({ color = "#22c55e", size = 7 }) {
  return (
    <span style={{ position: "relative", display: "inline-block", width: size, height: size, flexShrink: 0 }}>
      <span style={{ position: "absolute", inset: 0, borderRadius: "50%", background: color, boxShadow: `0 0 8px ${color}`, animation: "livePulse 2s infinite" }} />
    </span>
  );
}

function SentimentBadge({ sentiment }) {
  const s = SENT[sentiment] || SENT.NEUTRAL;
  const icons = { BULLISH: "▲", BEARISH: "▼", NEUTRAL: "◆" };
  return (
    <span style={{
      display: "inline-flex", alignItems: "center", gap: 4,
      background: s.accent, color: "#000",
      fontSize: 8, fontWeight: 700,
      padding: "2px 7px", borderRadius: 0,
      letterSpacing: "0.14em",
      whiteSpace: "nowrap", flexShrink: 0,
    }}>
      <span style={{ fontSize: 8 }}>{icons[sentiment]}</span>
      {sentiment}
    </span>
  );
}

function StrengthMeter({ strength, lang = "tl" }) {
  const levels = { MALAKAS: 3, KATAMTAMAN: 2, MAHINA: 1, STRONG: 3, MODERATE: 2, WEAK: 1 };
  const n = levels[strength] || 1;
  const cols = { 3: "#f43f5e", 2: "#f59e0b", 1: "#4b5563" };
  const col = cols[n];
  const label = lang === "en"
    ? ({ MALAKAS: "STRONG", KATAMTAMAN: "MODERATE", MAHINA: "WEAK", STRONG: "STRONG", MODERATE: "MODERATE", WEAK: "WEAK" }[strength] || strength)
    : ({ STRONG: "MALAKAS", MODERATE: "KATAMTAMAN", WEAK: "MAHINA", MALAKAS: "MALAKAS", KATAMTAMAN: "KATAMTAMAN", MAHINA: "MAHINA" }[strength] || strength);
  return (
    <div style={{ display: "flex", alignItems: "flex-end", gap: 2, whiteSpace: "nowrap", flexShrink: 0 }}>
      {[8, 12, 17].map((h, i) => (
        <div key={i} style={{ width: 4, height: h, borderRadius: 1, background: i < n ? col : T.border, transition: "background 0.2s" }} />
      ))}
      <span className="mono" style={{ fontSize: 8, color: col, fontWeight: 700, marginLeft: 5, letterSpacing: "0.08em" }}>{label}</span>
    </div>
  );
}

function ScratchpadPanel({ text }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginBottom: 9 }}>
      <button onClick={() => setOpen(v => !v)} style={{ width: "100%", background: "transparent", border: "1px solid #1a1a1a", borderLeft: "2px solid #444", padding: "5px 8px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "space-between", color: "#444" }}>
        <span style={{ fontSize: 7, letterSpacing: "0.16em", fontWeight: 700 }}>⚙ SCORING LOGIC {open ? "▲" : "▼"}</span>
        <span style={{ fontSize: 7 }}>{open ? "HIDE" : "SHOW"}</span>
      </button>
      {open && (
        <div style={{ background: "#050505", border: "1px solid #1a1a1a", borderTop: "none", padding: "8px 10px" }}>
          <p style={{ margin: 0, fontSize: 9, color: "#555", lineHeight: 1.65, fontStyle: "italic" }}>{text}</p>
        </div>
      )}
    </div>
  );
}

function Card({ instrument, data, lang = "tl" }) {
  const [expanded, setExpanded] = useState(false);
  if (!data) return null;

  // If AI returned LOW confidence, override sentiment display
  const isLowConf = data.instrument_confidence === "LOW";
  const rawSent = data.sentiment_intraday || data.sentiment || data.sentiment_swing;
  const sentKey = isLowConf ? "NEUTRAL" : (SENT[rawSent] ? rawSent : "NEUTRAL");
  const s = SENT[sentKey] || SENT.NEUTRAL;

  const srLabels = lang === "en"
    ? { support: "KEY SUPPORT", resist: "KEY RESISTANCE", expand: "EXPAND ANALYSIS ↓", collapse: "COLLAPSE ↑", tip: "TRADE SETUP", fa: "FUNDAMENTAL ANALYSIS" }
    : { support: "KEY SUPPORT", resist: "KEY RESISTANCE", expand: "BUKSAN ANG ANALYSIS ↓", collapse: "ISARA ↑", tip: "TRADE SETUP", fa: "FUNDAMENTAL ANALYSIS" };

  const confColor = { HIGH: "#00cc44", MEDIUM: "#ffcc00", LOW: "#ff6600" };
  const confLabel = { HIGH: "HIGH CONF", MEDIUM: "MED CONF", LOW: "⚠ LOW CONF" };

  return (
    <div className="bb-card" style={{
      borderRadius: 0, overflow: "hidden",
      border: `1px solid #1a1a1a`,
      borderLeft: `3px solid ${isLowConf ? "#ff6600" : s.accent}`,
      background: "#0a0a0a",
      boxShadow: "none",
      animation: "fadeUp 0.25s ease",
      marginBottom: 2,
    }}>
      {/* Accent bar */}
      <div style={{ height: 1, background: s.accent, opacity: 0.4 }} />

      {/* Card Header */}
      <div style={{ padding: "10px 12px 9px", background: "#0d0d0d", borderBottom: `1px solid #1a1a1a` }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          {/* Instrument ID */}
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            <div style={{ width: 38, height: 38, borderRadius: 8, fontSize: 20, display: "flex", alignItems: "center", justifyContent: "center", background: `${instrument.color}0e`, border: `1px solid ${instrument.color}22`, flexShrink: 0 }}>{instrument.emoji}</div>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span className="serif" style={{ fontSize: 17, fontWeight: 700, color: T.text, letterSpacing: "-0.02em", lineHeight: 1 }}>{instrument.label}</span>
                <span className="mono" style={{ fontSize: 7, color: `${instrument.color}aa`, background: `${instrument.color}0e`, border: `1px solid ${instrument.color}1a`, padding: "1px 5px", borderRadius: 3, letterSpacing: "0.12em" }}>{instrument.category}</span>
              </div>
              <div className="mono" style={{ fontSize: 8, color: T.textMid, letterSpacing: "0.12em", marginTop: 3 }}>{instrument.sub}</div>
            </div>
          </div>
          {/* Sentiment + Strength + Confidence */}
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 5, flexShrink: 0, maxWidth: "52%" }}>
            <SentimentBadge sentiment={sentKey} />
            <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap", justifyContent: "flex-end" }}>
              <StrengthMeter strength={data.strength} lang={lang} />
              {data.instrument_confidence && (
                <span style={{ fontSize: 7, background: confColor[data.instrument_confidence] || "#555", color: "#000", padding: "1px 5px", fontWeight: 700, letterSpacing: "0.1em", flexShrink: 0, whiteSpace: "nowrap" }}>
                  {confLabel[data.instrument_confidence] || data.instrument_confidence}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* LOW CONFIDENCE warning banner */}
        {isLowConf && (
          <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 7, background: "#1a0a00", border: "1px solid #ff6600", borderLeft: "3px solid #ff6600", padding: "6px 9px" }}>
            <span style={{ fontSize: 10, flexShrink: 0, color: "#ff6600" }}>⚠</span>
            <div>
              <div style={{ fontSize: 7, color: "#ff6600", fontWeight: 700, letterSpacing: "0.16em", marginBottom: 1 }}>CONFLICTING SIGNALS — LOW CONFIDENCE</div>
              <div style={{ fontSize: 9, color: "#cc5500", lineHeight: 1.4 }}>{lang === "en" ? "News has indirect/conflicting impact on this instrument. Sentiment forced NEUTRAL. Wait for clearer signals before entering." : "Indirect o magkasalungat ang epekto ng news sa instrument na ito. Forced NEUTRAL ang sentiment. Maghintay ng mas malinaw na direksyon bago pumasok."}</div>
            </div>
          </div>
        )}
      </div>

      {/* Why it matters — insight callout */}
      {data.why_it_matters && (
        <div style={{ padding: "10px 12px", borderBottom: `1px solid #1a1a1a`, background: `${s.accent}08`, display: "flex", gap: 8, alignItems: "flex-start", overflow: "hidden" }}>
          <span style={{ color: s.accent, fontSize: 12, flexShrink: 0, marginTop: 1 }}>⚡</span>
          <span style={{ fontSize: 11, color: `${s.accent}dd`, fontStyle: "italic", lineHeight: 1.65, wordBreak: "break-word", overflow: "hidden", minWidth: 0 }}>{data.why_it_matters}</span>
        </div>
      )}

      {/* S/R Grid */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", borderBottom: `1px solid ${T.border}`, overflow: "hidden" }}>
        {[
          { label: srLabels.support, val: data.support,    col: "#16a34a", dir: "▾" },
          { label: srLabels.resist,  val: data.resistance, col: "#dc2626", dir: "▴" },
        ].map((item, i) => (
          <div key={i} style={{ padding: "11px 14px", borderRight: i === 0 ? `1px solid ${T.border}` : "none", background: `${item.col}06`, minWidth: 0, overflow: "hidden" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 4, marginBottom: 5 }}>
              <span style={{ fontSize: 8, color: `${item.col}88` }}>{item.dir}</span>
              <span className="mono" style={{ fontSize: 7, color: T.textDim, letterSpacing: "0.2em" }}>{item.label}</span>
            </div>
            <div className="mono" style={{ fontSize: 16, fontWeight: 700, color: item.col, letterSpacing: "0.01em", lineHeight: 1.3, wordBreak: "break-word" }}>
              {item.val && item.val !== "N/A" ? item.val : <span style={{ color: T.textDim, fontSize: 12 }}>—</span>}
            </div>
          </div>
        ))}
      </div>

      {/* Timeframe Dual Sentiment — INTRADAY vs SWING */}
      {(data.sentiment_intraday || data.sentiment_swing) && (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", borderBottom: `1px solid ${T.border}`, overflow: "hidden" }}>
          {[
            { label: lang === "en" ? "INTRADAY" : "INTRADAY", val: data.sentiment_intraday },
            { label: lang === "en" ? "SWING"    : "SWING",    val: data.sentiment_swing    },
          ].map((tf, i) => {
            const sc = SENT[tf.val] || SENT.NEUTRAL;
            const icons = { BULLISH: "▲", BEARISH: "▼", NEUTRAL: "◆" };
            return (
              <div key={i} style={{ padding: "9px 14px", borderRight: i === 0 ? `1px solid ${T.border}` : "none", background: `${sc.accent}05`, minWidth: 0, overflow: "hidden" }}>
                <div className="mono" style={{ fontSize: 7, color: T.textDim, letterSpacing: "0.2em", marginBottom: 5 }}>{tf.label}</div>
                <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                  <span style={{ fontSize: 9, color: sc.accent, flexShrink: 0 }}>{icons[tf.val]}</span>
                  <span className="mono" style={{ fontSize: 10, fontWeight: 700, color: sc.accent, letterSpacing: "0.1em", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{tf.val || "—"}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Intermarket Validation */}
      {data.intermarket_validation && (
        <div style={{ padding: "9px 14px", borderBottom: `1px solid ${T.border}`, display: "flex", gap: 7, alignItems: "flex-start", background: "#080b10" }}>
          <span className="mono" style={{ fontSize: 8, color: T.blueA, flexShrink: 0, paddingTop: 1 }}>⊕</span>
          <span className="mono" style={{ fontSize: 9, color: "#3a4860", lineHeight: 1.55, letterSpacing: "0.02em" }}>
            <span style={{ color: "#2a4070", fontWeight: 700, marginRight: 5 }}>DXY·US10Y·VIX</span>
            {data.intermarket_validation}
          </span>
        </div>
      )}

      {/* Chart Technical Read — only present when a chart screenshot was attached for this instrument */}
      {data.chart_technical && (
        <div style={{ padding: "9px 14px", borderBottom: `1px solid ${T.border}`, display: "flex", gap: 7, alignItems: "flex-start", background: "#080f0a" }}>
          <span className="mono" style={{ fontSize: 8, color: "#34d399", flexShrink: 0, paddingTop: 1 }}>📊</span>
          <span className="mono" style={{ fontSize: 9, color: "#3a6050", lineHeight: 1.55, letterSpacing: "0.02em" }}>
            <span style={{ color: "#2a8060", fontWeight: 700, marginRight: 5 }}>CHART READ</span>
            {data.chart_technical}
          </span>
        </div>
      )}

      {/* Fundamental Analysis */}
      <div style={{ padding: "12px 16px", borderBottom: `1px solid ${T.border}` }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
          <div style={{ width: 3, height: 10, borderRadius: 1, background: T.gold }} />
          <span className="mono" style={{ fontSize: 7, color: T.goldDim, letterSpacing: "0.22em", fontWeight: 700 }}>{srLabels.fa}</span>
        </div>
        <p className="serif" style={{
          margin: 0, fontSize: 12.5, color: "#8a8070", lineHeight: 1.82,
          display: expanded ? "block" : "-webkit-box",
          WebkitLineClamp: expanded ? "unset" : 3,
          WebkitBoxOrient: "vertical",
          overflow: expanded ? "visible" : "hidden",
        }}>{data.fundamental}</p>
        {data.fundamental?.length > 100 && (
          <button onClick={() => setExpanded(!expanded)} className="mono"
            style={{ marginTop: 7, background: "none", border: "none", color: T.goldDim, fontSize: 9, cursor: "pointer", padding: 0, letterSpacing: "0.1em", transition: "color 0.15s" }}
            onMouseEnter={e => e.target.style.color = T.gold} onMouseLeave={e => e.target.style.color = T.goldDim}>
            {expanded ? srLabels.collapse : srLabels.expand}
          </button>
        )}
      </div>

      {/* Trade Setup */}
      {data.tip && (
        <div style={{ padding: "12px 16px", background: `linear-gradient(135deg, #0e110a 0%, ${T.card} 100%)` }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
            <div style={{ width: 18, height: 18, borderRadius: 4, background: "#1a1408", border: "1px solid #2a1e08", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 10, flexShrink: 0 }}>◈</div>
            <span className="mono" style={{ fontSize: 7, color: T.goldDim, letterSpacing: "0.2em", fontWeight: 700 }}>{srLabels.tip}</span>
          </div>
          <div className="serif" style={{ fontSize: 12.5, color: T.gold, lineHeight: 1.72, paddingLeft: 24 }}>{data.tip}</div>
        </div>
      )}
    </div>
  );
}

async function fetchIntermarketOnce() {
  // Fetch DXY, US10Y yield, VIX, Fed rate probability, real yields, and UK gilt yield
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 700,
        tools: [{ type: "web_search_20250305", name: "web_search" }],
        system: `You are a financial data lookup assistant. Search the web for current live values of:
1. DXY (US Dollar Index)
2. US10Y (10-Year US Treasury nominal yield, as a percentage)
3. VIX (CBOE Volatility Index)
4. Fed rate probability — search CME FedWatch tool or "Fed funds futures probability" for the probability (%) that the Fed HIKES, CUTS, or HOLDS rates at the NEXT FOMC meeting
5. US10Y real yield — search "10-year TIPS yield" or "10-year real yield" (US Treasury Inflation-Protected Securities)
6. UK 10-Year Gilt yield — search "UK 10 year gilt yield" or "UK 10Y government bond yield"

Return ONLY a raw JSON object — no markdown, no backticks, no text. Format exactly:
{"dxy":104.25,"us10y":4.38,"vix":18.4,"fedHoldProb":62,"fedCutProb":30,"fedHikeProb":8,"realYield10y":1.95,"ukGilt10y":4.10}
If any single value truly cannot be found after searching, omit that key entirely rather than guessing. Numbers only.`,
        messages: [{ role: "user", content: "What are the current live values of: DXY dollar index, US 10-year Treasury nominal yield, VIX volatility index, CME FedWatch Fed rate hike/cut/hold probability for the next FOMC meeting, US 10-year TIPS real yield, and UK 10-year Gilt yield?" }],
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.error) return null;
    const allText = (data.content || []).filter(b => b.type === "text").map(b => b.text || "").join(" ");
    const jsonStr = extractJSON(allText);
    if (!jsonStr) return null;
    const parsed = JSON.parse(jsonStr);
    const dxy   = parseFloat(parsed.dxy);
    const us10y = parseFloat(parsed.us10y);
    const vix   = parseFloat(parsed.vix);
    // Tightened sanity ranges (realistic real-world bounds) — catches garbled/hallucinated
    // search numbers more reliably than the old wide 80-130 / 0-10 / 5-90 bounds.
    if (!(dxy > 85 && dxy < 120 && us10y > 0.5 && us10y < 8 && vix > 8 && vix < 80)) return null;

    const out = { dxy, us10y, vix };

    // Optional extras — only attach if they pass a sane range check
    const fedHold = parseFloat(parsed.fedHoldProb);
    const fedCut  = parseFloat(parsed.fedCutProb);
    const fedHike = parseFloat(parsed.fedHikeProb);
    if ([fedHold, fedCut, fedHike].every(n => !isNaN(n) && n >= 0 && n <= 100)) {
      out.fedHoldProb = fedHold; out.fedCutProb = fedCut; out.fedHikeProb = fedHike;
    }
    const realYield = parseFloat(parsed.realYield10y);
    if (!isNaN(realYield) && realYield > -3 && realYield < 6) out.realYield10y = realYield;

    const ukGilt = parseFloat(parsed.ukGilt10y);
    if (!isNaN(ukGilt) && ukGilt > 0.5 && ukGilt < 8) out.ukGilt10y = ukGilt;

    return out;
  } catch { return null; }
}

async function fetchIntermarket() {
  // Retry once — a single flaky search shouldn't silently leave the analysis without
  // DXY/US10Y/VIX context when a second attempt would likely succeed.
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await fetchIntermarketOnce();
    if (result) return result;
  }
  return null;
}

export default function App() {
  const [text, setText] = useState("");
  const [imgData, setImgData] = useState(null);
  const [imgType, setImgType] = useState(null);
  const [imgPrev, setImgPrev] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadingStep, setLoadingStep] = useState("");
  const [result, setResult] = useState(null);
  const [livePrices, setLivePrices] = useState(null);
  const [priceOk, setPriceOk] = useState(null);
  const [intermarket, setIntermarket] = useState(null); // { dxy, us10y, vix }
  const [dataAsOf, setDataAsOf] = useState(null); // PH-time string: when live prices/IM were actually fetched
  const [error, setError] = useState(null);
  const [showManual, setShowManual] = useState(false);
  const [manualPrices, setManualPrices] = useState({ gold: "", nasdaq: "", us30: "", gbpusd: "" });
  const [showManualIM, setShowManualIM] = useState(false);
  const [manualIM, setManualIM] = useState({ dxy: "", us10y: "", vix: "", fedHoldProb: "", fedCutProb: "", fedHikeProb: "", realYield10y: "", ukGilt10y: "" });
  const [now, setNow] = useState(new Date());
  const [lang, setLang] = useState("tl");
  const [activeTab, setActiveTab] = useState("analyzer"); // "analyzer" | "weekly" | "ask"
  const [weeklyResult, setWeeklyResult] = useState(null);
  const [weeklyLoading, setWeeklyLoading] = useState(false);
  const [weeklyError, setWeeklyError] = useState(null);
  const [weeklyStep, setWeeklyStep] = useState("");
  const [askQ, setAskQ] = useState("");
  const [askResult, setAskResult] = useState(null);
  const [askLoading, setAskLoading] = useState(false);
  const [askError, setAskError] = useState(null);
  const [askHistory, setAskHistory] = useState([]); // [{role, content}]
  const [chartImgData, setChartImgData] = useState(null);
  const [chartImgType, setChartImgType] = useState(null);
  const [chartImgPrev, setChartImgPrev] = useState(null);
  const [chartInstrument, setChartInstrument] = useState(""); // which instrument this chart belongs to
  const pasteRef = useRef(null);
  const fileRef = useRef(null);
  const chartFileRef = useRef(null);
  const chartPasteRef = useRef(null);
  const captureRef = useRef(null);
  const chatCaptureRef = useRef(null);

  const buildCaptureHTML = (data, prices, priceOk, lang, date, im, asOf) => {
    const instruments = [
      { id: "gold",   label: "Gold",    sub: "XAU/USD", category: "METAL",  color: "#ff6600" },
      { id: "nasdaq", label: "Nasdaq",  sub: "NAS100",  category: "INDEX",  color: "#00ccff" },
      { id: "us30",   label: "US30",    sub: "DJIA",    category: "INDEX",  color: "#ffcc00" },
      { id: "gbpusd", label: "GBP/USD", sub: "CABLE",   category: "FOREX",  color: "#00cc44" },
    ];
    const biasCol = data.overall_bias === "RISK-ON" ? "#00cc44" : data.overall_bias === "RISK-OFF" ? "#ff3333" : "#ffcc00";
    const biasIcon = data.overall_bias === "RISK-ON" ? "▲" : data.overall_bias === "RISK-OFF" ? "▼" : "⟺";
    const sentMap = {
      BULLISH: { col: "#00cc44", icon: "▲" },
      BEARISH: { col: "#ff3333", icon: "▼" },
      NEUTRAL: { col: "#ffcc00", icon: "◆" },
    };
    const strMap = { MALAKAS: 3, KATAMTAMAN: 2, MAHINA: 1, STRONG: 3, MODERATE: 2, WEAK: 1 };
    const strCol = { 3: "#ff3333", 2: "#ffcc00", 1: "#444" };
    const strLabel = (s) => lang === "en"
      ? ({ MALAKAS:"STRONG", KATAMTAMAN:"MODERATE", MAHINA:"WEAK", STRONG:"STRONG", MODERATE:"MODERATE", WEAK:"WEAK" }[s] || s)
      : ({ STRONG:"MALAKAS", MODERATE:"KATAMTAMAN", WEAK:"MAHINA", MALAKAS:"MALAKAS", KATAMTAMAN:"KATAMTAMAN", MAHINA:"MAHINA" }[s] || s);

    const fmtP = (id) => {
      if (!prices?.[id]) return null;
      const decimals = id === "gbpusd" ? 4 : id === "gold" ? 2 : 0;
      const p = prices[id];
      const fmt = (n) => parseFloat(n).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
      return `${fmt(p.current)} <span style="color:#444;font-size:10px">H:${fmt(p.high)} L:${fmt(p.low)}</span>`;
    };

    const cardHTML = instruments.map(inst => {
      const d = data[inst.id];
      if (!d) return "";
      const isLowConf2 = d.instrument_confidence === "LOW";
      const rawSent2 = d.sentiment_intraday || d.sentiment || d.sentiment_swing;
      const sentKey2 = isLowConf2 ? "NEUTRAL" : (sentMap[rawSent2] ? rawSent2 : "NEUTRAL");
      const s = sentMap[sentKey2] || sentMap.NEUTRAL;
      const n = strMap[d.strength] || 1;
      const sc = strCol[n];
      const bars = [10,14,19].map((h,i) => `<div style="width:4px;height:${h}px;background:${i<n?sc:"#222"};display:inline-block;margin-right:2px"></div>`).join("");
      const priceRow = fmtP(inst.id) ? `<div style="font-size:10px;color:#555;font-family:'Courier New',monospace;margin-bottom:4px">LIVE: ${fmtP(inst.id)}</div>` : "";
      const tfSent = (val) => sentMap[val] || sentMap.NEUTRAL;
      const tfIcons = { BULLISH: "▲", BEARISH: "▼", NEUTRAL: "◆" };
      return `
      <div style="overflow:hidden;border:1px solid #1a1a1a;border-left:3px solid ${isLowConf2?'#ff6600':s.col};margin-bottom:3px;background:#0a0a0a">
        <div style="height:1px;background:${isLowConf2?'#ff6600':s.col};opacity:0.3"></div>
        <div style="padding:10px 12px 9px;background:#0d0d0d;border-bottom:1px solid #1a1a1a">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
            <div style="display:flex;align-items:center;gap:8px;min-width:0">
              <div style="min-width:0">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <span style="font-size:15px;font-weight:700;color:#e0e0e0;font-family:'Courier New',monospace">${inst.label}</span>
                  <span style="font-size:7px;color:${inst.color};background:${inst.color}15;padding:1px 5px;letter-spacing:0.12em">${inst.category}</span>
                </div>
                <div style="font-size:8px;color:#555;font-family:'Courier New',monospace;letter-spacing:0.14em;margin-top:2px">${inst.sub}</div>
              </div>
            </div>
            <div style="text-align:right;flex-shrink:0;max-width:52%">
              <span style="display:inline-block;background:${s.col};color:#000;font-size:8px;font-weight:800;padding:2px 8px;font-family:'Courier New',monospace;letter-spacing:0.14em;white-space:nowrap">${s.icon} ${sentKey2}</span>
              <div style="margin-top:5px;display:flex;align-items:flex-end;justify-content:flex-end;gap:4px;flex-wrap:wrap">
                <div style="display:flex;align-items:flex-end;gap:2px">${bars}<span style="font-size:8px;color:${sc};font-family:'Courier New',monospace;font-weight:700;margin-left:3px;white-space:nowrap">${strLabel(d.strength)}</span></div>
                ${d.instrument_confidence ? `<span style="font-size:7px;background:${d.instrument_confidence==='HIGH'?'#00cc44':d.instrument_confidence==='MEDIUM'?'#ffcc00':'#ff6600'};color:#000;padding:1px 4px;font-weight:700;letter-spacing:0.1em;white-space:nowrap">${d.instrument_confidence==='HIGH'?'HIGH CONF':d.instrument_confidence==='MEDIUM'?'MED CONF':'⚠ LOW CONF'}</span>` : ''}
              </div>
            </div>
          </div>
        </div>
        ${d.why_it_matters ? `<div style="padding:9px 12px;border-bottom:1px solid #1a1a1a;display:flex;gap:7px;align-items:flex-start;overflow:hidden;background:${s.col}10">
          <span style="color:${s.col};font-size:12px;flex-shrink:0;margin-top:1px">⚡</span>
          <span style="font-size:11px;color:${s.col};font-family:'Courier New',monospace;font-style:italic;line-height:1.65;word-break:break-word;overflow:hidden;min-width:0">${d.why_it_matters}</span>
        </div>` : ""}
        <div style="display:grid;grid-template-columns:1fr 1fr;border-bottom:1px solid #1a1a1a;overflow:hidden">
          <div style="padding:9px 12px;border-right:1px solid #1a1a1a;min-width:0;overflow:hidden">
            <div style="font-size:7px;color:#444;font-family:'Courier New',monospace;letter-spacing:0.22em;margin-bottom:4px">↓ SUPPORT</div>
            <div style="font-size:14px;color:#00cc44;font-family:'Courier New',monospace;font-weight:900;word-break:break-word">${d.support || "—"}</div>
          </div>
          <div style="padding:9px 12px;min-width:0;overflow:hidden">
            <div style="font-size:7px;color:#444;font-family:'Courier New',monospace;letter-spacing:0.22em;margin-bottom:4px">↑ RESIST</div>
            <div style="font-size:14px;color:#ff3333;font-family:'Courier New',monospace;font-weight:900;word-break:break-word">${d.resistance || "—"}</div>
          </div>
        </div>
        ${(d.sentiment_intraday || d.sentiment_swing) ? (() => {
          const tfs = [{ label: "INTRADAY", val: d.sentiment_intraday }, { label: "SWING", val: d.sentiment_swing }];
          return `<div style="display:grid;grid-template-columns:1fr 1fr;border-bottom:1px solid #1a1a1a;overflow:hidden">
            ${tfs.map((tf, i) => {
              const sc2 = tfSent(tf.val);
              return `<div style="padding:7px 12px;${i===0?"border-right:1px solid #1a1a1a;":""}min-width:0;overflow:hidden">
                <div style="font-size:7px;color:#444;font-family:'Courier New',monospace;letter-spacing:0.2em;margin-bottom:4px">${tf.label}</div>
                <div style="display:flex;align-items:center;gap:4px">
                  <span style="font-size:8px;color:${sc2.col}">${tfIcons[tf.val] || ""}</span>
                  <span style="font-size:9px;font-weight:700;color:${sc2.col};font-family:'Courier New',monospace;letter-spacing:0.1em">${tf.val || "—"}</span>
                </div>
              </div>`;
            }).join("")}
          </div>`;
        })() : ""}
        ${d.fundamental ? `<div style="padding:9px 12px;border-bottom:1px solid #1a1a1a">
          ${priceRow}
          <div style="font-size:11px;color:#aaa;font-family:'Courier New',monospace;line-height:1.7">${d.fundamental}</div>
        </div>` : ""}
        ${d.intermarket_validation ? `<div style="padding:7px 12px;border-bottom:1px solid #1a1a1a;display:flex;gap:6px;align-items:flex-start;background:#050505">
          <span style="font-size:8px;color:#00ccff;flex-shrink:0;padding-top:1px">⊕</span>
          <span style="font-size:9px;color:#2a4060;font-family:'Courier New',monospace;line-height:1.55;letter-spacing:0.02em">
            <span style="color:#1a3a55;font-weight:700;margin-right:5px">DXY·US10Y·VIX</span>${d.intermarket_validation}
          </span>
        </div>` : ""}
        ${d.chart_technical ? `<div style="padding:7px 12px;border-bottom:1px solid #1a1a1a;display:flex;gap:6px;align-items:flex-start;background:#050505">
          <span style="font-size:8px;color:#34d399;flex-shrink:0;padding-top:1px">📊</span>
          <span style="font-size:9px;color:#2a6050;font-family:'Courier New',monospace;line-height:1.55;letter-spacing:0.02em">
            <span style="color:#1a8060;font-weight:700;margin-right:5px">CHART READ</span>${d.chart_technical}
          </span>
        </div>` : ""}
        ${d.tip ? `<div style="padding:8px 12px;border-bottom:1px solid #1a1a1a;display:flex;gap:8px;align-items:flex-start;background:#050505">
          <span style="font-size:7px;color:#ff6600;font-family:'Courier New',monospace;letter-spacing:0.12em;font-weight:700;flex-shrink:0;padding-top:1px">TRADE SETUP</span>
          <div style="width:1px;background:#1a1a1a;align-self:stretch;flex-shrink:0"></div>
          <div style="font-size:11px;color:#ff9944;font-family:'Courier New',monospace;line-height:1.65">${d.tip}</div>
        </div>` : ""}
        <div style="padding:5px 12px 8px;display:flex;align-items:center;justify-content:flex-end;gap:6px;border-top:1px solid #111">
          <div style="flex:1;height:1px;background:linear-gradient(to right,transparent,${s.col}15)"></div>
          <span style="font-size:7px;color:#333;font-family:'Courier New',monospace;letter-spacing:0.16em">ANALYSIS BY</span>
          <span style="font-size:9px;color:${s.col}88;font-family:'Courier New',monospace;font-weight:700;letter-spacing:0.2em">KingFx</span>
        </div>
      </div>`;
    }).join("");

    const pricesRow = instruments.map(inst => {
      const p = fmtP(inst.id);
      return p ? `<span style="font-size:9px;color:${inst.color};font-family:'Courier New',monospace;margin-right:14px">${inst.sub}: ${p}</span>` : "";
    }).join("");

    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>KingFx Analysis · ${date}</title>
    <style>
      *{box-sizing:border-box;margin:0;padding:0;font-family:'Courier New',monospace}
      body{background:#000000;color:#e0e0e0;padding:0 0 60px}
      #matrixCanvas{position:fixed;inset:0;width:100%;height:100%;z-index:0;pointer-events:none;display:block}
      .wrap{position:relative;z-index:1;max-width:500px;margin:0 auto;padding:0 12px}
      @media print{body{background:#000!important;-webkit-print-color-adjust:exact;print-color-adjust:exact}#matrixCanvas{display:none}}
    </style>
    </head><body>
    <canvas id="matrixCanvas"></canvas>
    <div class="wrap">

      <!-- BLOOMBERG HEADER -->
      <div style="background:#ff6600;padding:3px 12px;display:flex;align-items:center;justify-content:space-between;margin-bottom:0">
        <span style="font-size:10px;font-weight:700;color:#000;letter-spacing:0.15em">KINGFX · TATLONGHARI FA ENGINE</span>
        <span style="font-size:9px;color:#000;font-weight:700">${date} PHT</span>
      </div>
      <div style="background:#0d0d0d;border-bottom:2px solid #ff6600;padding:8px 12px;display:flex;align-items:center;justify-content:space-between;margin-bottom:2px">
        <div>
          <div style="font-size:17px;font-weight:700;color:#ff6600;letter-spacing:0.04em">TECHNAMENTAL ANALYSIS</div>
          <div style="font-size:7px;color:#444;letter-spacing:0.16em;margin-top:2px">FUNDAMENTAL SIGNAL ENGINE · MARKET BRIEF</div>
        </div>
        <div style="text-align:right">
          <div style="font-size:7px;color:#555;letter-spacing:0.12em">GENERATED</div>
          <div style="font-size:10px;color:#ff9944;font-weight:700">${date}</div>
        </div>
      </div>

      <!-- LIVE PRICES -->
      ${pricesRow ? `<div style="background:#050505;border:1px solid #1a1a1a;border-left:3px solid #ff6600;padding:7px 12px;margin-bottom:2px;display:flex;flex-wrap:wrap;gap:4px;align-items:center">
        <span style="font-size:7px;color:#ff6600;letter-spacing:0.18em;margin-right:8px">◈ LIVE PRICES</span>${pricesRow}
      </div>` : ""}

      <!-- INTERMARKET STRIP (Bloomberg style) -->
      ${im ? `<div style="background:#050505;border:1px solid #1a1a1a;padding:6px 12px;margin-bottom:2px;display:flex;flex-wrap:wrap;gap:16px;align-items:center">
        <span style="font-size:7px;color:#333;letter-spacing:0.18em">INTERMARKET</span>
        ${[
          { label: "DXY",   val: im.dxy.toFixed(2),        col: im.dxy > 104 ? "#ff3333" : im.dxy < 101 ? "#00cc44" : "#ffcc00",
            sig: im.dxy > 104 ? "USD STRONG" : im.dxy < 101 ? "USD WEAK" : "NEUTRAL" },
          { label: "US10Y", val: im.us10y.toFixed(2) + "%", col: im.us10y > 4.5 ? "#ff3333" : "#00cc44",
            sig: im.us10y > 4.5 ? "HAWKISH" : im.us10y < 3.8 ? "DOVISH" : "NEUTRAL" },
          { label: "VIX",   val: im.vix.toFixed(1),         col: im.vix > 25 ? "#ff3333" : "#00cc44",
            sig: im.vix > 25 ? "RISK-OFF" : im.vix < 15 ? "LOW" : "ELEVATED" },
        ].map(item => `<div>
          <div style="display:flex;align-items:center;gap:4px;margin-bottom:2px">
            <span style="font-size:7px;color:#444;letter-spacing:0.14em">${item.label}</span>
            <span style="font-size:6px;background:${item.col};color:#000;padding:1px 4px;font-weight:700;letter-spacing:0.1em">${item.sig}</span>
          </div>
          <div style="font-size:14px;color:${item.col};font-weight:700">${item.val}</div>
        </div>`).join("")}
      </div>` : ""}

      <!-- FEDWATCH + YIELD SPREADS STRIP -->
      ${im && (im.fedHoldProb !== undefined || im.realYield10y !== undefined || im.ukGilt10y !== undefined) ? `<div style="background:#040608;border:1px solid #1a1a1a;padding:6px 12px;margin-bottom:2px;display:flex;flex-wrap:wrap;gap:16px;align-items:center">
        <span style="font-size:7px;color:#333;letter-spacing:0.18em">FEDWATCH</span>
        ${im.fedHoldProb !== undefined ? `<div>
          <div style="font-size:7px;color:#444;letter-spacing:0.12em;margin-bottom:2px">HOLD / CUT / HIKE</div>
          <div style="display:flex;gap:8px;align-items:baseline">
            <span style="font-size:13px;color:#ffcc00;font-weight:700">${im.fedHoldProb.toFixed(0)}%</span>
            <span style="font-size:13px;color:#00cc44;font-weight:700">${(im.fedCutProb ?? 0).toFixed(0)}%</span>
            <span style="font-size:13px;color:#ff3333;font-weight:700">${(im.fedHikeProb ?? 0).toFixed(0)}%</span>
          </div>
        </div>` : ""}
        ${im.realYield10y !== undefined ? `<div>
          <div style="font-size:7px;color:#444;letter-spacing:0.12em;margin-bottom:2px">REAL YIELD (TIPS)</div>
          <div style="font-size:14px;color:${im.realYield10y > 2 ? "#ff3333" : "#00cc44"};font-weight:700">${im.realYield10y.toFixed(2)}%</div>
        </div>` : ""}
        ${im.ukGilt10y !== undefined ? `<div>
          <div style="font-size:7px;color:#444;letter-spacing:0.12em;margin-bottom:2px">UK-US SPREAD</div>
          <div style="font-size:14px;color:${(im.ukGilt10y - im.us10y) > 0 ? "#00cc44" : "#ff3333"};font-weight:700">${(im.ukGilt10y - im.us10y) > 0 ? "+" : ""}${(im.ukGilt10y - im.us10y).toFixed(2)}%</div>
        </div>` : ""}
      </div>` : ""}

      <!-- MARKET BRIEF -->
      <div style="background:#0a0a0a;border:1px solid #1a1a1a;border-left:3px solid ${biasCol};margin-bottom:2px;overflow:hidden">
        <div style="height:1px;background:${biasCol};opacity:0.3"></div>
        <div style="display:flex;align-items:center;justify-content:space-between;padding:7px 12px 0">
          <span style="font-size:7px;color:#555;letter-spacing:0.22em">MARKET BRIEF</span>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span style="background:${biasCol};color:#000;font-size:8px;font-weight:800;padding:2px 10px;letter-spacing:0.14em">${biasIcon} ${data.overall_bias}</span>
            ${data.confidence ? (() => {
              const cc = data.confidence === "HIGH" ? "#00cc44" : data.confidence === "MEDIUM" ? "#ffcc00" : "#ff3333";
              return `<div style="display:flex;align-items:center;gap:3px;background:#0a0a0a;border:1px solid ${cc}44;padding:2px 7px">
                <div style="width:5px;height:5px;background:${cc};border-radius:50%"></div>
                <span style="font-size:7px;color:${cc};font-weight:700;letter-spacing:0.12em;font-family:'Courier New',monospace">${data.confidence}${data.bias_score !== undefined ? ` (${data.bias_score > 0 ? "+" : ""}${data.bias_score})` : ""}</span>
              </div>`;
            })() : ""}
          </div>
        </div>
        <div style="padding:7px 12px 12px">
          <p style="font-size:12px;color:#ccc;line-height:1.75;margin-bottom:7px">${data.news_summary}</p>
          ${data.market_context ? `<p style="font-size:11px;color:#666;line-height:1.6;font-style:italic;margin-bottom:7px">${data.market_context}</p>` : ""}
          ${data.key_driver ? `<div style="display:flex;align-items:flex-start;gap:7px;background:#050505;border:1px solid #1a1a1a;border-left:2px solid #ff6600;padding:6px 10px">
            <span style="font-size:7px;color:#ff6600;font-weight:700;flex-shrink:0;letter-spacing:0.12em">KEY DRIVER</span>
            <div style="width:1px;background:#1a1a1a;align-self:stretch;flex-shrink:0"></div>
            <span style="font-size:9px;color:#ff9944;font-weight:600;line-height:1.6">${data.key_driver}</span>
          </div>` : ""}
          ${data.live_check ? `<div style="margin-top:7px;padding:8px 12px;background:#04120a;border:1px solid #00cc4444;border-radius:6px;display:flex;gap:7px;align-items:flex-start">
            <span style="font-size:8px;color:#00cc44;flex-shrink:0">&#9673;</span>
            <span style="font-size:9px;color:#4fae7a;line-height:1.58;letter-spacing:0.02em"><span style="color:#00cc44;font-weight:700;margin-right:5px">LIVE CHECK</span>${data.live_check}</span>
          </div>` : ""}
          ${asOf ? `<div style="margin-top:7px;font-size:7px;color:#333;letter-spacing:0.08em;font-family:'Courier New',monospace">&#9670; DATA SNAPSHOT: ${asOf} PHT</div>` : ""}
          ${(() => {
            if (data.surprise_score === undefined || data.surprise_score === null) return "";
            const sc = parseInt(data.surprise_score) || 0;
            const pct = ((sc + 5) / 10) * 100;
            const col = sc > 2 ? "#ff3333" : sc < -2 ? "#00cc44" : sc > 0 ? "#ffcc00" : sc < 0 ? "#00ccff" : "#444";
            const label = sc >= 4 ? "STRONG HAWKISH" : sc >= 2 ? "HAWKISH" : sc >= 1 ? "MILD HAWKISH" : sc === 0 ? "IN-LINE" : sc >= -1 ? "MILD DOVISH" : sc >= -3 ? "DOVISH" : "STRONG DOVISH";
            return `<div style="margin-top:7px;padding:7px 10px;background:#050505;border:1px solid #1a1a1a">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
                <span style="font-size:7px;color:#444;letter-spacing:0.18em">SURPRISE SCORE</span>
                <div style="display:flex;align-items:center;gap:5px">
                  <span style="font-size:9px;color:${col};font-weight:700">${sc > 0 ? "+" : ""}${sc}</span>
                  <span style="font-size:7px;background:${col};color:#000;padding:1px 5px;font-weight:700;letter-spacing:0.1em">${label}</span>
                </div>
              </div>
              <div style="position:relative;height:3px;background:#1a1a1a">
                <div style="position:absolute;left:50%;top:0;bottom:0;width:1px;background:#333"></div>
                <div style="position:absolute;left:${sc >= 0 ? "50%" : pct + "%"};width:${Math.abs(sc) / 10 * 50}%;top:0;height:100%;background:${col}"></div>
                <div style="position:absolute;left:${pct}%;top:-3px;width:9px;height:9px;background:${col};transform:translateX(-50%);box-shadow:0 0 6px ${col}"></div>
              </div>
              <div style="display:flex;justify-content:space-between;margin-top:3px">
                <span style="font-size:6px;color:#00cc44;letter-spacing:0.1em">DOVISH −5</span>
                <span style="font-size:6px;color:#333">0</span>
                <span style="font-size:6px;color:#ff3333;letter-spacing:0.1em">+5 HAWKISH</span>
              </div>
            </div>`;
          })()}
          <div style="margin-top:9px;padding-top:7px;border-top:1px solid #1a1a1a;display:flex;align-items:center;gap:5px">
            <div style="width:6px;height:6px;background:${priceOk?"#00cc44":"#ffcc00"}"></div>
            <span style="font-size:7px;color:${priceOk?"#00cc44":"#ffcc00"};letter-spacing:0.1em">${priceOk?"S/R ANCHORED TO LIVE PRICES":"S/R LEVELS: ESTIMATED (live price unavailable)"}</span>
          </div>
        </div>
      </div>

      <!-- INSTRUMENT CARDS -->
      ${cardHTML}

      <!-- FOOTER -->
      <div style="margin-top:10px;padding:8px 12px;border-top:2px solid #ff6600;display:flex;align-items:center;justify-content:space-between">
        <span style="font-size:8px;color:#ff6600;letter-spacing:0.18em;font-weight:700">KINGFX · TATLONGHARI AI</span>
        <span style="font-size:7px;color:#333;letter-spacing:0.1em">For educational purposes only · Not financial advice</span>
      </div>
    </div>
    <script>
      (function(){
        var c = document.getElementById('matrixCanvas');
        if(!c) return;
        var ctx = c.getContext('2d');
        function resize(){ c.width = window.innerWidth; c.height = window.innerHeight; }
        resize();
        var chars = "KINGFXTATLONGHARI0123456789".split('');
        var fontSize = 14;
        var columns = Math.floor(c.width / fontSize);
        var drops = [];
        for (var i = 0; i < columns; i++) drops[i] = Math.random() * -40;
        function draw(){
          ctx.fillStyle = 'rgba(0,0,0,0.08)';
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.font = fontSize + 'px "Courier New", monospace';
          for (var i = 0; i < drops.length; i++){
            var ch = chars[Math.floor(Math.random() * chars.length)];
            var x = i * fontSize;
            var y = drops[i] * fontSize;
            var isLead = Math.random() > 0.94;
            ctx.fillStyle = isLead ? '#ff6600' : 'rgba(0,204,68,0.55)';
            ctx.fillText(ch, x, y);
            if (y > c.height && Math.random() > 0.975) drops[i] = 0;
            drops[i]++;
          }
        }
        setInterval(draw, 60);
        window.addEventListener('resize', function(){
          resize();
          columns = Math.floor(c.width / fontSize);
          for (var i = 0; i < columns; i++){ if (drops[i] === undefined) drops[i] = Math.random() * -40; }
        });
      })();
    </script>
    </body></html>`;
  };

  const buildChatHTML = (history, lang, date) => {
    const msgs = history.map(msg => {
      if (msg.role === "user") return `
        <div style="display:flex;justify-content:flex-end;margin-bottom:12px">
          <div style="max-width:82%;background:#0d0d0d;border:1px solid #1a1a1a;border-right:3px solid #ff6600;padding:9px 12px">
            <div style="font-size:7px;color:#ff6600;letter-spacing:0.14em;margin-bottom:4px;font-weight:700;font-family:'Courier New',monospace">YOU</div>
            <div style="font-size:11px;color:#e0e0e0;font-family:'Courier New',monospace;line-height:1.65">${msg.content.replace(/</g,"&lt;").replace(/>/g,"&gt;")}</div>
          </div>
        </div>`;
      return `
        <div style="display:flex;gap:8px;margin-bottom:12px">
          <div style="width:20px;height:20px;background:#ff6600;display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;color:#000;flex-shrink:0;margin-top:2px;font-family:'Courier New',monospace">K</div>
          <div style="flex:1;background:#0a0a0a;border:1px solid #1a1a1a;border-left:3px solid #00cc44;padding:9px 12px">
            <div style="font-size:7px;color:#00cc44;letter-spacing:0.14em;margin-bottom:4px;font-weight:700;font-family:'Courier New',monospace">KINGFX AI ANALYST</div>
            <div style="font-size:11px;color:#e0e0e0;line-height:1.75;font-family:'Courier New',monospace;white-space:pre-wrap">${msg.content.replace(/</g,"&lt;").replace(/>/g,"&gt;")}</div>
          </div>
        </div>`;
    }).join("");

    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>KingFx Market Chat · ${date}</title>
    <style>
      *{box-sizing:border-box;margin:0;padding:0;font-family:'Courier New',monospace}
      body{background:#000000;color:#e0e0e0;padding:0 0 60px}
      #matrixCanvas{position:fixed;inset:0;width:100%;height:100%;z-index:0;pointer-events:none;display:block}
      .wrap{position:relative;z-index:1;max-width:500px;margin:0 auto;padding:0 12px}
      @media print{body{background:#000!important;-webkit-print-color-adjust:exact;print-color-adjust:exact}#matrixCanvas{display:none}}
    </style>
    </head><body>
    <canvas id="matrixCanvas"></canvas>
    <div class="wrap">
      <!-- BLOOMBERG HEADER -->
      <div style="background:#ff6600;padding:3px 12px;display:flex;align-items:center;justify-content:space-between;margin-bottom:0">
        <span style="font-size:10px;font-weight:700;color:#000;letter-spacing:0.15em">KINGFX · TATLONGHARI FA ENGINE</span>
        <span style="font-size:9px;color:#000;font-weight:700">${date} PHT</span>
      </div>
      <div style="background:#0d0d0d;border-bottom:2px solid #ff6600;padding:8px 12px;margin-bottom:14px">
        <div style="font-size:17px;font-weight:700;color:#ff6600;letter-spacing:0.04em">MARKET CHAT</div>
        <div style="font-size:7px;color:#444;letter-spacing:0.16em;margin-top:2px">FUNDAMENTAL SIGNAL ENGINE · BY KINGFX</div>
      </div>
      ${msgs}
      <div style="margin-top:18px;padding-top:12px;border-top:2px solid #ff6600;text-align:center;font-size:8px;color:#333;letter-spacing:0.1em">KINGFX · TATLONGHARI AI · For educational purposes only · Not financial advice</div>
    </div>
    <script>
      (function(){
        var c = document.getElementById('matrixCanvas');
        if(!c) return;
        var ctx = c.getContext('2d');
        function resize(){ c.width = window.innerWidth; c.height = window.innerHeight; }
        resize();
        var chars = "KINGFXTATLONGHARI0123456789".split('');
        var fontSize = 14;
        var columns = Math.floor(c.width / fontSize);
        var drops = [];
        for (var i = 0; i < columns; i++) drops[i] = Math.random() * -40;
        function draw(){
          ctx.fillStyle = 'rgba(0,0,0,0.08)';
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.font = fontSize + 'px "Courier New", monospace';
          for (var i = 0; i < drops.length; i++){
            var ch = chars[Math.floor(Math.random() * chars.length)];
            var x = i * fontSize;
            var y = drops[i] * fontSize;
            var isLead = Math.random() > 0.94;
            ctx.fillStyle = isLead ? '#ff6600' : 'rgba(0,204,68,0.55)';
            ctx.fillText(ch, x, y);
            if (y > c.height && Math.random() > 0.975) drops[i] = 0;
            drops[i]++;
          }
        }
        setInterval(draw, 60);
        window.addEventListener('resize', function(){
          resize();
          columns = Math.floor(c.width / fontSize);
          for (var i = 0; i < columns; i++){ if (drops[i] === undefined) drops[i] = Math.random() * -40; }
        });
      })();
    </script>
    </body></html>`;
  };

  const buildWeeklyHTML = (wr, lang, date) => {
    const wBiasCol = wr.overall_weekly_bias === "RISK-ON" ? "#00cc44" : wr.overall_weekly_bias === "RISK-OFF" ? "#ff3333" : "#ffcc00";
    const wBiasIcon = wr.overall_weekly_bias === "RISK-ON" ? "▲" : wr.overall_weekly_bias === "RISK-OFF" ? "▼" : "⟺";
    const instList = [
      { id: "gold",   label: "Gold",    sub: "XAU/USD", emoji: "🥇", color: "#f5c842" },
      { id: "nasdaq", label: "Nasdaq",  sub: "NAS100",  emoji: "💻", color: "#a78bfa" },
      { id: "us30",   label: "US30",    sub: "DJIA",    emoji: "🏛️", color: "#60a5fa" },
      { id: "gbpusd", label: "GBP/USD", sub: "CABLE",   emoji: "🇬🇧", color: "#34d399" },
    ];
    const sentColors = { BULLISH: "#00cc44", BEARISH: "#ff3333", NEUTRAL: "#ffcc00" };

    const catalystsHTML = (wr.key_catalysts || []).map((ev, i) => `
      <div style="display:flex;align-items:flex-start;gap:9px;margin-bottom:6px">
        <span style="font-size:9px;color:#ffcc00;font-family:'Courier New',monospace;font-weight:700;margin-top:2px;flex-shrink:0">${String(i+1).padStart(2,"0")}</span>
        <span style="font-size:12.5px;color:#9a9082;font-family:Georgia,serif;line-height:1.6">${ev}</span>
      </div>`).join("");

    const effCol = (v) => v === "BULLISH" ? "#22c55e" : v === "BEARISH" ? "#f43f5e" : "#f59e0b";
    const effIcon = (v) => v === "BULLISH" ? "⬆️" : v === "BEARISH" ? "⬇️" : "↕️";
    const cheatSheetHTML = (wr.cheat_sheet || []).map((row, i) => `
      <div style="${i > 0 ? "border-top:1px solid #111;" : ""}padding:8px 0">
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:4px;align-items:center">
          <span style="font-size:11px;color:#e0e0e0;font-weight:700;font-family:'Courier New',monospace">${row.factor || ""}</span>
          <span style="font-size:9px;color:${effCol(row.dxy_effect)};text-align:center;font-family:'Courier New',monospace;font-weight:700">${effIcon(row.dxy_effect)} ${row.dxy_effect || ""}</span>
          <span style="font-size:9px;color:${effCol(row.gold_effect)};text-align:center;font-family:'Courier New',monospace;font-weight:700">${effIcon(row.gold_effect)} ${row.gold_effect || ""}</span>
        </div>
        ${row.status ? `<div style="font-size:11px;color:#8a8278;font-family:Georgia,serif;line-height:1.6;margin-top:4px">${row.status}</div>` : ""}
      </div>`).join("");

    const cbHTML = wr.central_banks ? [
      { key: "fed", label: "FED (FOMC)", col: "#60a5fa" },
      { key: "boe", label: "BOE", col: "#34d399" },
      { key: "ecb_boj", label: "ECB / BOJ", col: "#a78bfa" },
    ].filter(cb => wr.central_banks[cb.key]).map(cb => `
      <div style="margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid #111">
        <div style="font-size:8px;color:${cb.col};font-family:'Courier New',monospace;letter-spacing:0.14em;margin-bottom:5px;font-weight:700">${cb.label}</div>
        <p style="margin:0;font-size:12.5px;color:#7a7268;line-height:1.75;font-family:Georgia,serif">${wr.central_banks[cb.key]}</p>
      </div>`).join("") : "";

    const instHTML = instList.map(inst => {
      const d = wr[inst.id];
      if (!d) return "";
      const bias = d.weekly_bias || "NEUTRAL";
      const col = sentColors[bias] || sentColors.NEUTRAL;
      const bIcon = bias === "BULLISH" ? "▲" : bias === "BEARISH" ? "▼" : "◆";
      return `
      <div style="background:#0a0a0a;border:1px solid #1a1a1a;border-left:3px solid ${col};border-radius:10px;overflow:hidden;margin-bottom:10px">
        <div style="height:2px;background:${col}"></div>
        <div style="padding:12px 14px">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:9px;flex-wrap:wrap;gap:8px">
            <div style="display:flex;align-items:center;gap:10px">
              <span style="font-size:20px">${inst.emoji}</span>
              <div>
                <div style="font-size:15px;font-weight:900;color:#e0e0e0;font-family:Georgia,serif">${inst.label}</div>
                <div style="font-size:8px;color:${inst.color};font-family:'Courier New',monospace;letter-spacing:0.12em">${inst.sub}</div>
              </div>
            </div>
            <span style="background:#08080a;border:1px solid ${col}44;color:${col};font-size:9px;font-weight:800;padding:4px 12px;border-radius:20px;font-family:'Courier New',monospace;letter-spacing:0.12em">${bIcon} ${bias}</span>
          </div>
          <p style="margin:0 0 8px;font-size:12.5px;color:#8a8278;line-height:1.78;font-family:Georgia,serif">${d.outlook || ""}</p>
          ${d.key_levels ? `<div style="background:#08080a;border:1px solid #1a1a1a;border-radius:7px;padding:8px 10px;margin-bottom:8px">
            <div style="font-size:7px;color:#333;font-family:'Courier New',monospace;letter-spacing:0.16em;margin-bottom:4px">KEY LEVELS</div>
            <div style="font-size:12px;color:#666;font-family:'Courier New',monospace">${d.key_levels}</div>
          </div>` : ""}
          ${d.risk ? `<div style="display:flex;gap:7px;align-items:flex-start">
            <span style="font-size:10px;flex-shrink:0;margin-top:2px">⚠️</span>
            <span style="font-size:11.5px;color:#5a5248;font-family:Georgia,serif;font-style:italic;line-height:1.65">${d.risk}</span>
          </div>` : ""}
        </div>
      </div>`;
    }).join("");

    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>KingFx Weekly Outlook · ${date}</title>
    <style>
      *{box-sizing:border-box;margin:0;padding:0;font-family:'Courier New',monospace}
      body{background:#000000;color:#e0e0e0;padding:0 0 60px}
      #matrixCanvas{position:fixed;inset:0;width:100%;height:100%;z-index:0;pointer-events:none;display:block}
      .wrap{position:relative;z-index:1;max-width:500px;margin:0 auto;padding:0 12px}
      @media print{body{background:#000!important;-webkit-print-color-adjust:exact;print-color-adjust:exact}#matrixCanvas{display:none}}
    </style>
    </head><body>
    <canvas id="matrixCanvas"></canvas>
    <div class="wrap">

      <!-- HEADER -->
      <div style="background:#ff6600;padding:3px 12px;display:flex;align-items:center;justify-content:space-between;margin-bottom:0">
        <span style="font-size:10px;font-weight:700;color:#000;letter-spacing:0.15em">KINGFX · TATLONGHARI FA ENGINE</span>
        <span style="font-size:9px;color:#000;font-weight:700">${date} PHT</span>
      </div>
      <div style="background:#0d0d0d;border-bottom:2px solid #ff6600;padding:8px 12px;display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">
        <div>
          <div style="font-size:17px;font-weight:700;color:#ff6600;letter-spacing:0.04em">WEEKLY MARKET OUTLOOK</div>
          <div style="font-size:7px;color:#444;letter-spacing:0.16em;margin-top:2px">MACRO · GEOPOLITICAL · CENTRAL BANKS</div>
        </div>
        <div style="text-align:right">
          <div style="font-size:7px;color:#555;letter-spacing:0.12em">GENERATED</div>
          <div style="font-size:10px;color:#ff9944;font-weight:700">${date}</div>
        </div>
      </div>

      <!-- WEEK HEADER + OVERALL BIAS -->
      <div style="background:#0a0a0a;border:1px solid #1a1a1a;border-top:3px solid ${wBiasCol};border-radius:10px;padding:14px;margin-bottom:12px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px">
          <div>
            <div style="font-size:8px;color:#444;letter-spacing:0.18em;margin-bottom:4px">◈ ${lang === "en" ? "WEEKLY OUTLOOK" : "LINGGUHANG OUTLOOK"}</div>
            <div style="font-size:13px;color:#e0e0e0;font-weight:700">${wr.week_of || ""}</div>
          </div>
          <span style="background:#080808;border:1px solid ${wBiasCol}44;color:${wBiasCol};font-size:10px;font-weight:800;padding:5px 14px;border-radius:20px;letter-spacing:0.12em">${wBiasIcon} ${wr.overall_weekly_bias}</span>
        </div>
        <p style="margin:0;font-size:13px;color:#9a9082;line-height:1.8;font-family:Georgia,serif">${wr.macro_summary || ""}</p>
      </div>

      <!-- GEOPOLITICAL -->
      ${wr.geopolitical ? `<div style="background:#0a0a0a;border:1px solid #1a1a1a;border-left:3px solid #ff3333;border-radius:10px;padding:12px 14px;margin-bottom:10px">
        <div style="font-size:8px;color:#ff3333;letter-spacing:0.18em;margin-bottom:7px;font-weight:700">⚡ ${lang === "en" ? "GEOPOLITICAL RISKS" : "GEOPOLITICAL RISKS"}</div>
        <p style="margin:0;font-size:13px;color:#9a9082;line-height:1.8;font-family:Georgia,serif">${wr.geopolitical}</p>
      </div>` : ""}

      <!-- CENTRAL BANKS -->
      ${cbHTML ? `<div style="background:#0a0a0a;border:1px solid #1a1a1a;border-left:3px solid #60a5fa;border-radius:10px;padding:12px 14px;margin-bottom:10px">
        <div style="font-size:8px;color:#60a5fa;letter-spacing:0.18em;margin-bottom:10px;font-weight:700">🏦 ${lang === "en" ? "CENTRAL BANKS" : "MGA SENTRAL NA BANGKO"}</div>
        ${cbHTML}
      </div>` : ""}

      <!-- KEY CATALYSTS -->
      ${catalystsHTML ? `<div style="background:#0a0a0a;border:1px solid #1a1a1a;border-left:3px solid #ffcc00;border-radius:10px;padding:12px 14px;margin-bottom:10px">
        <div style="font-size:8px;color:#ffcc00;letter-spacing:0.18em;margin-bottom:9px;font-weight:700">📅 ${lang === "en" ? "KEY CATALYSTS THIS WEEK" : "MAHAHALAGANG EVENTS NGAYONG LINGGO"}</div>
        ${catalystsHTML}
      </div>` : ""}

      <!-- CHEAT SHEET MATRIX -->
      ${cheatSheetHTML ? `<div style="background:#0a0a0a;border:1px solid #1a1a1a;border-left:3px solid #00ccff;border-radius:10px;padding:12px 14px;margin-bottom:10px">
        <div style="font-size:8px;color:#00ccff;letter-spacing:0.18em;margin-bottom:10px;font-weight:700">🧮 ${lang === "en" ? "WEEKLY CHEAT SHEET MATRIX" : "LINGGUHANG CHEAT SHEET MATRIX"}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:4px;margin-bottom:6px">
          <span style="font-size:7px;color:#444;letter-spacing:0.1em">FACTOR</span>
          <span style="font-size:7px;color:#444;letter-spacing:0.1em;text-align:center">DXY</span>
          <span style="font-size:7px;color:#444;letter-spacing:0.1em;text-align:center">GOLD</span>
        </div>
        ${cheatSheetHTML}
      </div>` : ""}

      <!-- OVERALL VERDICT -->
      ${wr.overall_verdict ? `<div style="background:#0a0a0a;border:1px solid #1a1a1a;border-left:3px solid #ff6600;border-radius:10px;padding:12px 14px;margin-bottom:10px">
        <div style="font-size:8px;color:#ff6600;letter-spacing:0.18em;margin-bottom:7px;font-weight:700">⚖️ ${lang === "en" ? "OVERALL VERDICT" : "PANGKALAHATANG HATOL"}</div>
        <p style="margin:0;font-size:13px;color:#9a9082;line-height:1.8;font-family:Georgia,serif">${wr.overall_verdict}</p>
      </div>` : ""}

      <!-- INSTRUMENT WEEKLY BIAS -->
      <div style="font-size:8px;color:#444;letter-spacing:0.2em;margin-bottom:9px;margin-top:4px">◈ ${lang === "en" ? "INSTRUMENT WEEKLY BIAS" : "LINGGUHANG BIAS NG BAWAT INSTRUMENT"}</div>
      ${instHTML}

      <!-- TRADER NOTES -->
      ${wr.trader_notes ? `<div style="background:#080808;border:1px solid #1a1a1a;border-left:3px solid #ff6600;border-radius:10px;padding:12px 14px;margin-bottom:10px">
        <div style="font-size:8px;color:#ff6600;letter-spacing:0.18em;margin-bottom:7px;font-weight:700">💡 ${lang === "en" ? "TRADER NOTES" : "TRADER NOTES"}</div>
        <p style="margin:0;font-size:13px;color:#9a9082;line-height:1.8;font-family:Georgia,serif">${wr.trader_notes}</p>
      </div>` : ""}

      <!-- FOOTER -->
      <div style="margin-top:10px;padding:8px 12px;border-top:2px solid #ff6600;display:flex;align-items:center;justify-content:space-between">
        <span style="font-size:8px;color:#ff6600;letter-spacing:0.18em;font-weight:700">KINGFX · TATLONGHARI AI</span>
        <span style="font-size:7px;color:#333;letter-spacing:0.1em">For educational purposes only · Not financial advice</span>
      </div>
    </div>
    <script>
      (function(){
        var c = document.getElementById('matrixCanvas');
        if(!c) return;
        var ctx = c.getContext('2d');
        function resize(){ c.width = window.innerWidth; c.height = window.innerHeight; }
        resize();
        var chars = "KINGFXTATLONGHARI0123456789".split('');
        var fontSize = 14;
        var columns = Math.floor(c.width / fontSize);
        var drops = [];
        for (var i = 0; i < columns; i++) drops[i] = Math.random() * -40;
        function draw(){
          ctx.fillStyle = 'rgba(0,0,0,0.08)';
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.font = fontSize + 'px "Courier New", monospace';
          for (var i = 0; i < drops.length; i++){
            var ch = chars[Math.floor(Math.random() * chars.length)];
            var x = i * fontSize;
            var y = drops[i] * fontSize;
            var isLead = Math.random() > 0.94;
            ctx.fillStyle = isLead ? '#ff6600' : 'rgba(0,204,68,0.55)';
            ctx.fillText(ch, x, y);
            if (y > c.height && Math.random() > 0.975) drops[i] = 0;
            drops[i]++;
          }
        }
        setInterval(draw, 60);
        window.addEventListener('resize', function(){
          resize();
          columns = Math.floor(c.width / fontSize);
          for (var i = 0; i < columns; i++){ if (drops[i] === undefined) drops[i] = Math.random() * -40; }
        });
      })();
    </script>
    </body></html>`;
  };

  const captureSection = (ref, filename, mode = "analysis") => {
    try {
      const date = new Date().toLocaleString("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" });
      let html = "";
      if (mode === "chat") {
        html = buildChatHTML(askHistory, lang, date);
      } else if (mode === "weekly") {
        html = buildWeeklyHTML(weeklyResult, lang, date);
      } else {
        html = buildCaptureHTML(result, livePrices, priceOk, lang, date, intermarket, dataAsOf);
      }
      const blob = new Blob([html], { type: "text/html" });
      const url = URL.createObjectURL(blob);
      const w = window.open(url, "_blank");
      if (!w) {
        // fallback: download the HTML file
        const a = document.createElement("a");
        a.href = url;
        a.download = filename.replace(".png", ".html");
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch {
      alert("Hindi ma-open. Subukan ulit.");
    }
  };

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  const phTime = now.toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const phDate = now.toLocaleDateString("en-PH", { timeZone: "Asia/Manila", weekday: "short", month: "short", day: "numeric" });

  const buildManualPrices = () => {
    const mp = {};
    for (const [id, val] of Object.entries(manualPrices)) {
      const num = parseFloat(String(val).replace(/,/g, ""));
      if (!isNaN(num) && num > 0) mp[id] = { current: num, high: num * 1.005, low: num * 0.995 };
    }
    return Object.keys(mp).length > 0 ? mp : null;
  };

  const loadImg = useCallback((file) => {
    if (!file?.type.startsWith("image/")) return;
    const r = new FileReader();
    r.onload = ev => { const full = ev.target.result; setImgPrev(full); setImgData(full.split(",")[1]); setImgType(file.type); };
    r.readAsDataURL(file);
  }, []);

  const onPaste = useCallback((e) => {
    for (const item of (e.clipboardData?.items || [])) {
      if (item.type.startsWith("image/")) { e.preventDefault(); loadImg(item.getAsFile()); return; }
    }
  }, [loadImg]);

  const clearImg = () => { setImgData(null); setImgType(null); setImgPrev(null); if (fileRef.current) fileRef.current.value = ""; };

  const loadChartImg = useCallback((file) => {
    if (!file?.type.startsWith("image/")) return;
    const r = new FileReader();
    r.onload = ev => { const full = ev.target.result; setChartImgPrev(full); setChartImgData(full.split(",")[1]); setChartImgType(file.type); };
    r.readAsDataURL(file);
  }, []);

  const onChartPaste = useCallback((e) => {
    for (const item of (e.clipboardData?.items || [])) {
      if (item.type.startsWith("image/")) { e.preventDefault(); loadChartImg(item.getAsFile()); return; }
    }
  }, [loadChartImg]);

  const clearChartImg = () => { setChartImgData(null); setChartImgType(null); setChartImgPrev(null); setChartInstrument(""); if (chartFileRef.current) chartFileRef.current.value = ""; };

  const fmtPrice = (id, prices) => {
    if (!prices?.[id]) return null;
    const decimals = id === "gbpusd" ? 4 : id === "gold" ? 2 : 0;
    return parseFloat(prices[id].current).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  };

  const analyze = async () => {
    if (!text.trim() && !imgData && !chartImgData) return;
    setLoading(true); setError(null); setResult(null); setLivePrices(null); setPriceOk(null); setIntermarket(null); setDataAsOf(null);
    try {
      setLoadingStep("Kinukuha ang live prices at intermarket data...");
      // Run price fetch + intermarket fetch in parallel
      const [pricesRaw, im] = await Promise.all([fetchLivePrices(), fetchIntermarket()]);
      // Snapshot timestamp — exactly when this fetch resolved, so the AI (and the UI)
      // can be explicit about how fresh the price/DXY/US10Y/VIX context actually is.
      const fetchedAt = new Date().toLocaleString("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "medium" });
      setDataAsOf(fetchedAt);
      let prices = pricesRaw;
      const manual = buildManualPrices();
      if (manual) prices = prices ? { ...prices, ...manual } : manual;
      setLivePrices(prices);
      setPriceOk(!!prices && Object.keys(prices).length >= 1);

      // Merge manual intermarket data if provided — overrides auto-fetch
      const parsedIM = {};
      if (manualIM.dxy)          { const n = parseFloat(manualIM.dxy);          if (!isNaN(n) && n > 0) parsedIM.dxy = n; }
      if (manualIM.us10y)        { const n = parseFloat(manualIM.us10y);        if (!isNaN(n) && n > 0) parsedIM.us10y = n; }
      if (manualIM.vix)          { const n = parseFloat(manualIM.vix);          if (!isNaN(n) && n > 0) parsedIM.vix = n; }
      if (manualIM.fedHoldProb)  { const n = parseFloat(manualIM.fedHoldProb);  if (!isNaN(n) && n >= 0) parsedIM.fedHoldProb = n; }
      if (manualIM.fedCutProb)   { const n = parseFloat(manualIM.fedCutProb);   if (!isNaN(n) && n >= 0) parsedIM.fedCutProb = n; }
      if (manualIM.fedHikeProb) { const n = parseFloat(manualIM.fedHikeProb); if (!isNaN(n) && n >= 0) parsedIM.fedHikeProb = n; }
      if (manualIM.realYield10y) { const n = parseFloat(manualIM.realYield10y); if (!isNaN(n)) parsedIM.realYield10y = n; }
      if (manualIM.ukGilt10y)    { const n = parseFloat(manualIM.ukGilt10y);    if (!isNaN(n) && n > 0) parsedIM.ukGilt10y = n; }
      const effectiveIM = Object.keys(parsedIM).length > 0
        ? { ...(im || { dxy: 103, us10y: 4.5, vix: 16 }), ...parsedIM }
        : im;
      // Store the MERGED value (manual overrides applied) so the cross-asset strip and
      // the screenshot capture both reflect what was actually typed in, not the raw fetch.
      setIntermarket(effectiveIM);

      setLoadingStep(chartImgData ? "Sinusuri ng AI ang fundamental + chart technical..." : "Sinusuri ng AI ang fundamental impact...");
      const chartInstLabel = chartImgData ? (INSTRUMENTS.find(i => i.id === chartInstrument)?.label || chartInstrument) : null;
      const msgContent = [];
      if (imgData) {
        msgContent.push({ type: "text", text: lang === "en" ? "[NEWS / ECONOMIC DATA SCREENSHOT]" : "[SCREENSHOT NG NEWS / ECONOMIC DATA]" });
        msgContent.push({ type: "image", source: { type: "base64", media_type: imgType, data: imgData } });
      }
      if (chartImgData) {
        msgContent.push({ type: "text", text: lang === "en"
          ? `[PRICE CHART SCREENSHOT for ${chartInstLabel} — read the trend, candle structure, and any support/resistance lines or zones visible on it]`
          : `[SCREENSHOT NG CHART para sa ${chartInstLabel} — basahin ang trend, candle structure, at anumang support/resistance lines o zones na makikita dito]` });
        msgContent.push({ type: "image", source: { type: "base64", media_type: chartImgType, data: chartImgData } });
      }
      let promptText;
      if (text.trim()) {
        promptText = lang === "en"
          ? `Please analyze the following economic news/data and provide the JSON fundamental analysis:\n\n${text.trim()}`
          : `Paki-analyze ang sumusunod na economic news/data at ibigay ang JSON fundamental analysis:\n\n${text.trim()}`;
      } else if (imgData) {
        promptText = lang === "en"
          ? "Please analyze the economic news/data in the image and provide the JSON fundamental analysis."
          : "Paki-analyze ang economic news/data sa image at ibigay ang JSON fundamental analysis.";
      } else {
        promptText = lang === "en"
          ? `No news text was provided — use the attached chart screenshot together with the live prices and intermarket data to give the fundamental + technical JSON analysis, with the chart read reflected in "${chartInstrument}".chart_technical.`
          : `Walang ibinigay na news text — gamitin ang naka-attach na chart screenshot kasama ang live prices at intermarket data para magbigay ng fundamental + technical JSON analysis, na makikita ang chart read sa "${chartInstrument}".chart_technical.`;
      }
      msgContent.push({ type: "text", text: promptText });

      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 16000,
          temperature: 0,
          tools: [{ type: "web_search_20250305", name: "web_search" }],
          system: buildSystemPrompt(prices, lang, effectiveIM, fetchedAt, chartImgData ? { id: chartInstrument, label: chartInstLabel } : null),
          messages: [{ role: "user", content: msgContent }],
        }),
      });
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e?.error?.message || `HTTP ${res.status}`); }
      const data = await res.json();
      if (data.error) throw new Error(data.error.message);
      const allTextBlocks = (data.content || []).filter(b => b.type === "text").map(b => b.text || "").join(" ");
      const raw = extractJSON(allTextBlocks);
      if (!raw) {
        if (data.stop_reason === "max_tokens") {
          throw new Error(`Naubos ang token budget bago makumpleto ang analysis (AI ay masyadong verbose sa reasoning). Subukan ulit — kung mag-ulit, i-simplify ang na-paste na news text.`);
        }
        const preview = allTextBlocks.trim().slice(0, 300) || `(stop_reason: ${data.stop_reason || "unknown"}, walang text block)`;
        throw new Error(`Walang valid na JSON ang natanggap. Sagot ng AI: ${preview}`);
      }
      setResult(JSON.parse(raw));
    } catch (e) { setError(e.message || "Subukan ulit."); }
    finally { setLoading(false); setLoadingStep(""); }
  };

  const askMarket = async () => {
    if (!askQ.trim()) return;
    const question = askQ.trim();
    setAskLoading(true); setAskError(null);
    const newHistory = [...askHistory, { role: "user", content: question }];
    setAskHistory(newHistory);
    setAskQ("");
    try {
      const systemAsk = lang === "en"
        ? `You are TatlongHari AI — an elite financial market analyst and trading mentor. You have deep expertise in Fundamental Analysis, Technical Analysis, Central Bank Policy (Fed, BOE, ECB, BOJ), macroeconomics, and forex/commodity/index trading.

When answering market questions:
1. Use web_search to find CURRENT market conditions, recent news, and price data BEFORE answering
2. Be specific: mention actual price levels, recent events, central bank stances
3. Give a clear directional view: bullish/bearish/mixed — and WHY
4. Mention key levels to watch (support/resistance)
5. Give a practical trading tip or observation
6. Keep it conversational but professional — like a senior trader briefing a junior

Format your response in clear sections when appropriate. Use emojis sparingly for readability.
Always ground your answer in CURRENT data from your web search.`
        : `Ikaw ay TatlongHari AI — isang elite financial market analyst at trading mentor. May malalim kang kaalaman sa Fundamental Analysis, Technical Analysis, Central Bank Policy (Fed, BOE, ECB, BOJ), macroeconomics, at forex/commodity/index trading.

Sa pagsagot ng market questions:
1. Gumamit ng web_search para hanapin ang CURRENT market conditions, recent news, at price data BAGO sumagot
2. Maging specific: banggitin ang actual price levels, recent events, central bank stance
3. Magbigay ng malinaw na direksyon: bullish/bearish/mixed — at BAKIT
4. Banggitin ang mga key levels na dapat bantayan (support/resistance)
5. Magbigay ng konkretong trading tip o observation
6. Sumulat nang natural na Tagalog — parang senior trader na nagbe-brief sa kapwa trader. Pwedeng mag-mix ng English financial terms.

I-format ang response sa malinaw na sections kung kailangan. Gamitin ang emojis nang kaunti para sa readability.
Palaging i-ground ang sagot sa CURRENT data mula sa web search.`;

      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 2000,
          system: systemAsk,
          tools: [{ type: "web_search_20250305", name: "web_search" }],
          messages: newHistory.map(m => ({ role: m.role, content: m.content })),
        }),
      });
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e?.error?.message || `HTTP ${res.status}`); }
      const data = await res.json();
      if (data.error) throw new Error(data.error.message);
      const answerText = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("").trim();
      if (!answerText) throw new Error("Walang sagot ang natanggap.");
      const updatedHistory = [...newHistory, { role: "assistant", content: answerText }];
      setAskHistory(updatedHistory);
      setAskResult(answerText);
    } catch (e) { setAskError(e.message || "Subukan ulit."); }
    finally { setAskLoading(false); }
  };

  const runWeeklyOutlook = async () => {
    setWeeklyLoading(true); setWeeklyError(null); setWeeklyResult(null);
    try {
      setWeeklyStep(lang === "en" ? "Fetching macro trends & geopolitical news..." : "Kinukuha ang macro trends at geopolitical news...");
      const systemPrompt = lang === "en"
        ? `You are an elite macro analyst and forex strategist. Your job is to help a retail trader become the "director" of their own trades instead of guessing — this is the Saturday/Sunday weekly outlook ritual done while markets are closed, to read the world's overall mood before Monday's open.

Using web search, research and structure your findings into exactly THREE PILLARS, the same way a trader would using free tools like Forex Factory's economic calendar, Trading Economics, and Reuters/Bloomberg headlines:

PILLAR 1 — MACRO TRENDS (Ano ang Kwento ng Ekonomiya?): Check the economic calendar for the upcoming week. Focus ONLY on High-Impact / Red-Folder events (CPI, PCE, GDP, NFP/labor data, Retail Sales). Note current inflation trajectory and whether upcoming data is likely to beat or miss expectations, and what that implies for DXY.

PILLAR 2 — CENTRAL BANK DIRECTION (Saan Papunta ang Interes?): Check for Fed / BOE / ECB / BOJ / BOC meetings, rate decisions, or testimony/speeches this week. Determine if the tone is Hawkish (rates staying high or rising → currency strengthens) or Dovish (rates cutting → currency weakens).

PILLAR 3 — GEOPOLITICAL & RISK SENTIMENT (May Takot ba?): Scan for wars, political tension, sanctions, or major risk-off/risk-on catalysts. Determine if fear is rising (VIX up, safe-haven flows into Gold) or easing.

After gathering all three pillars, output ONLY a raw JSON object (no markdown, no backticks, no text before or after, first character must be "{"). Include a "cheat_sheet" array — exactly 3 rows, one per pillar — that mirrors the classic trader's weekly cheat-sheet matrix (Factor | Status | DXY Effect | Gold Effect), plus an "overall_verdict" that synthesizes all 3 pillars into one punchy paragraph (like: "Gold is caught between opposing forces — a strong Dollar vs war fear — expect a volatile week with VIX likely to climb."):
{
  "week_of": "Week of [Month Day–Day, Year]",
  "overall_weekly_bias": "RISK-ON|RISK-OFF|MIXED",
  "macro_summary": "3-4 sentences on the dominant macro theme this week.",
  "geopolitical": "2-3 sentences on key geopolitical risks affecting markets.",
  "central_banks": {
    "fed": "2-3 sentences: current stance, next meeting, market expectations.",
    "boe": "1-2 sentences: BOE stance, UK inflation context.",
    "ecb_boj": "1-2 sentences: brief ECB and BOJ outlook."
  },
  "key_catalysts": ["Event 1 (day)", "Event 2 (day)", "Event 3 (day)", "Event 4 (day)"],
  "cheat_sheet": [
    { "factor": "Macro Trend", "status": "e.g. High US CPI Inflation (4.2%)", "dxy_effect": "BULLISH|BEARISH|SIDEWAYS", "gold_effect": "BULLISH|BEARISH|SIDEWAYS" },
    { "factor": "Central Bank", "status": "e.g. Fed Chair Testimony (expected Hawkish)", "dxy_effect": "BULLISH|BEARISH|SIDEWAYS", "gold_effect": "BULLISH|BEARISH|SIDEWAYS" },
    { "factor": "Geopolitical", "status": "e.g. US-Iran tension / Strait of Hormuz", "dxy_effect": "BULLISH|BEARISH|SIDEWAYS", "gold_effect": "BULLISH|BEARISH|SIDEWAYS" }
  ],
  "overall_verdict": "2-3 sentences synthesizing the 3 pillars into the overall weekly bias narrative — call out which forces are fighting each other and what that means for volatility.",
  "gold": {
    "weekly_bias": "BULLISH|BEARISH|NEUTRAL",
    "outlook": "2-3 sentences: weekly outlook for Gold based on macro + CB + geopolitical.",
    "key_levels": "Support and resistance levels to watch this week.",
    "risk": "Main risk to this outlook."
  },
  "nasdaq": {
    "weekly_bias": "BULLISH|BEARISH|NEUTRAL",
    "outlook": "2-3 sentences: weekly outlook for Nasdaq.",
    "key_levels": "Support and resistance levels to watch this week.",
    "risk": "Main risk to this outlook."
  },
  "us30": {
    "weekly_bias": "BULLISH|BEARISH|NEUTRAL",
    "outlook": "2-3 sentences: weekly outlook for US30/DJIA.",
    "key_levels": "Support and resistance levels to watch this week.",
    "risk": "Main risk to this outlook."
  },
  "gbpusd": {
    "weekly_bias": "BULLISH|BEARISH|NEUTRAL",
    "outlook": "2-3 sentences: weekly outlook for GBP/USD.",
    "key_levels": "Support and resistance levels to watch this week.",
    "risk": "Main risk to this outlook."
  },
  "trader_notes": "2-3 sentences: key things a trader should keep in mind this week — session timing, major events to avoid or trade around."
}`
        : `Ikaw ay isang elite macro analyst at forex strategist. Ang trabaho mo ay tulungan ang isang retail trader na maging "direktor" ng sarili niyang mga trade sa halip na sumunod lang sa hula-hula — ito ang Sabado/Linggo weekly outlook ritual habang sarado ang merkado, para malaman ang pangkalahatang emosyon ng mundo bago magbukas ang Lunes.

Gamitin ang web search at ayusin ang mga findings mo sa EXACT NA TATLONG HALIGI, gaya ng ginagawa ng trader gamit ang libreng tools tulad ng Forex Factory economic calendar, Trading Economics, at Reuters/Bloomberg headlines:

HALIGI 1 — MACRO TRENDS (Ano ang Kwento ng Ekonomiya?): Tingnan ang economic calendar para sa paparating na linggo. Tumutok LAMANG sa High-Impact / Red-Folder events (CPI, PCE, GDP, NFP/labor data, Retail Sales). I-note ang kasalukuyang inflation trajectory at kung malamang bumeat o mag-miss ang paparating na data, at ano ang ibig sabihin nito para sa DXY.

HALIGI 2 — DIREKSYON NG CENTRAL BANKS (Saan Papunta ang Interes?): Tingnan kung may Fed / BOE / ECB / BOJ / BOC meeting, rate decision, o testimony/speech ngayong linggo. Tukuyin kung Hawkish ang tono (mananatiling mataas o tataas ang rates → lalakas ang currency) o Dovish (magbababa ng rates → hihina ang currency).

HALIGI 3 — GEOPOLITICAL AT RISK SENTIMENT (May Takot ba?): Mag-scan ng mga giyera, political tension, sanctions, o malalaking risk-off/risk-on catalysts. Tukuyin kung tumataas ang takot (tumataas ang VIX, safe-haven flows papunta sa Gold) o humuhupa.

Pagkatapos ng tatlong haligi, mag-output ng TANGING raw JSON object lamang (walang markdown, walang backticks, walang text bago o pagkatapos, ang unang character ay dapat "{"). Isama ang "cheat_sheet" array — eksaktong 3 rows, isa per haligi — na kagaya ng classic weekly cheat-sheet matrix ng trader (Factor | Status | DXY Effect | Gold Effect), at ang "overall_verdict" na nagsisintesa ng tatlong haligi sa isang maikli ngunit makahulugang konklusyon (tulad ng: "Ang Gold ay nasa gitna ng magkatunggaling pwersa — malakas na Dollar laban sa takot sa giyera — asahan mong sobrang volatile ang linggo at maaaring umakyat ang VIX."):
{
  "week_of": "Linggo ng [Buwan Araw–Araw, Taon]",
  "overall_weekly_bias": "RISK-ON|RISK-OFF|MIXED",
  "macro_summary": "3-4 sentences tungkol sa dominant macro theme ngayong linggo.",
  "geopolitical": "2-3 sentences sa key geopolitical risks na nakakaapekto sa market.",
  "central_banks": {
    "fed": "2-3 sentences: kasalukuyang stance, susunod na meeting, market expectations.",
    "boe": "1-2 sentences: BOE stance, UK inflation context.",
    "ecb_boj": "1-2 sentences: maikling ECB at BOJ outlook."
  },
  "key_catalysts": ["Event 1 (araw)", "Event 2 (araw)", "Event 3 (araw)", "Event 4 (araw)"],
  "cheat_sheet": [
    { "factor": "Macro Trend", "status": "hal. Mataas na US CPI Inflation (4.2%)", "dxy_effect": "BULLISH|BEARISH|SIDEWAYS", "gold_effect": "BULLISH|BEARISH|SIDEWAYS" },
    { "factor": "Central Bank", "status": "hal. Fed Chair Testimony (inaasahang Hawkish)", "dxy_effect": "BULLISH|BEARISH|SIDEWAYS", "gold_effect": "BULLISH|BEARISH|SIDEWAYS" },
    { "factor": "Geopolitical", "status": "hal. US-Iran tension / Strait of Hormuz", "dxy_effect": "BULLISH|BEARISH|SIDEWAYS", "gold_effect": "BULLISH|BEARISH|SIDEWAYS" }
  ],
  "overall_verdict": "2-3 sentences na nagsisintesa ng tatlong haligi sa pangkalahatang weekly bias narrative — banggitin kung aling mga pwersa ang naglalaban at ano ang ibig sabihin nito para sa volatility.",
  "gold": {
    "weekly_bias": "BULLISH|BEARISH|NEUTRAL",
    "outlook": "2-3 sentences: lingguhang outlook para sa Gold batay sa macro + CB + geopolitical.",
    "key_levels": "Support at resistance levels na dapat bantayan ngayong linggo.",
    "risk": "Pangunahing panganib sa outlook na ito."
  },
  "nasdaq": {
    "weekly_bias": "BULLISH|BEARISH|NEUTRAL",
    "outlook": "2-3 sentences: lingguhang outlook para sa Nasdaq.",
    "key_levels": "Support at resistance levels na dapat bantayan ngayong linggo.",
    "risk": "Pangunahing panganib sa outlook na ito."
  },
  "us30": {
    "weekly_bias": "BULLISH|BEARISH|NEUTRAL",
    "outlook": "2-3 sentences: lingguhang outlook para sa US30/DJIA.",
    "key_levels": "Support at resistance levels na dapat bantayan ngayong linggo.",
    "risk": "Pangunahing panganib sa outlook na ito."
  },
  "gbpusd": {
    "weekly_bias": "BULLISH|BEARISH|NEUTRAL",
    "outlook": "2-3 sentences: lingguhang outlook para sa GBP/USD.",
    "key_levels": "Support at resistance levels na dapat bantayan ngayong linggo.",
    "risk": "Pangunahing panganib sa outlook na ito."
  },
  "trader_notes": "2-3 sentences: mga dapat tandaan ng trader ngayong linggo — session timing, malalaking events na dapat iwasan o i-trade."
}`;

      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 8000,
          temperature: 0,
          tools: [{ type: "web_search_20250305", name: "web_search" }],
          system: systemPrompt,
          messages: [{ role: "user", content: lang === "en"
            ? "Search the web for the latest macro trends, geopolitical developments, and central bank news this week. Then provide the complete weekly market outlook JSON."
            : "I-search ang web para sa pinakabagong macro trends, geopolitical developments, at central bank news ngayong linggo. Tapos ibigay ang kumpletong weekly market outlook JSON."
          }],
        }),
      });
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e?.error?.message || `HTTP ${res.status}`); }
      const data = await res.json();
      if (data.error) throw new Error(data.error.message);
      const allText = (data.content || []).filter(b => b.type === "text").map(b => b.text || "").join("");
      const raw = extractJSON(allText);
      if (!raw) throw new Error(lang === "en" ? "No valid JSON received from AI." : "Walang valid na JSON ang natanggap mula sa AI.");
      setWeeklyResult(JSON.parse(raw));
    } catch (e) { setWeeklyError(e.message || "Subukan ulit."); }
    finally { setWeeklyLoading(false); setWeeklyStep(""); }
  };

  const biasCol = result?.overall_bias === "RISK-ON" ? "#22c55e" : result?.overall_bias === "RISK-OFF" ? "#f43f5e" : "#f59e0b";
  const biasIcon = result?.overall_bias === "RISK-ON" ? "▲" : result?.overall_bias === "RISK-OFF" ? "▼" : "⟺";
  const canGo = !loading && (!!text.trim() || !!imgData || !!chartImgData) && (!chartImgData || !!chartInstrument);

  return (
    <div style={{ backgroundColor: T.bg, minHeight: "100%", color: T.text, fontFamily: "Georgia, serif" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600;700&display=swap');
        html, body, #root { background: #000000 !important; margin: 0; padding: 0; min-height: 100%; }
        * { box-sizing: border-box; }
        @keyframes livePulse { 0%,100%{opacity:1} 50%{opacity:0.3} }
        @keyframes fadeUp { from{opacity:0;transform:translateY(6px)} to{opacity:1;transform:translateY(0)} }
        @keyframes spin { to{transform:rotate(360deg)} }
        @keyframes barDance { 0%,100%{transform:scaleY(0.4)} 50%{transform:scaleY(1)} }
        @keyframes slideIn { from{opacity:0;transform:translateX(-8px)} to{opacity:1;transform:translateX(0)} }
        @keyframes blink { 0%,100%{opacity:1} 49%{opacity:1} 50%{opacity:0} 99%{opacity:0} }
        @keyframes scanline { 0%{transform:translateY(-100%)} 100%{transform:translateY(100vh)} }
        ::-webkit-scrollbar { width: 3px; }
        ::-webkit-scrollbar-track { background: #000; }
        ::-webkit-scrollbar-thumb { background: #ff6600; border-radius: 0; }
        * { font-family: 'IBM Plex Mono', 'Courier New', monospace !important; }
        .mono { font-family: 'IBM Plex Mono', 'Courier New', monospace; }
        .serif { font-family: 'IBM Plex Mono', 'Courier New', monospace; }
        textarea, input { caret-color: #ff6600; }
        textarea::placeholder, input::placeholder { color: #333 !important; }
        .bb-row:hover { background: #0d0d0d !important; }
        .bb-btn:hover { background: #1a0a00 !important; border-color: #ff6600 !important; color: #ff6600 !important; }
        .bb-fkey { display:inline-block; background:#ff6600; color:#000; font-size:8px; font-weight:700; padding:1px 5px; letter-spacing:0.1em; }
        .bb-card:hover { border-color: #ff6600 !important; }
        ::selection { background: #ff6600; color: #000; }
      `}</style>

      {/* Matrix rain background — KINGFX/TATLONGHARI falling code, full viewport */}
      <div style={{ position: "fixed", inset: 0, zIndex: 0, overflow: "hidden", background: "#000" }}>
        <MatrixRain />
      </div>

      {/* CRT scanline effect */}
      <div style={{ position: "fixed", inset: 0, pointerEvents: "none", zIndex: 9999, background: "repeating-linear-gradient(0deg, transparent, transparent 2px, rgba(0,0,0,0.03) 2px, rgba(0,0,0,0.03) 4px)" }} />

      <div style={{ position: "relative", zIndex: 1, maxWidth: 480, margin: "0 auto", paddingBottom: 40, background: "transparent" }}>

        {/* ══ BLOOMBERG TERMINAL HEADER ══════════════════════════════════ */}
        <div style={{ background: "#000", borderBottom: "2px solid #ff6600" }}>

          {/* TOP STATUS BAR */}
          <div style={{ background: "#ff6600", padding: "3px 12px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span style={{ fontSize: 10, fontWeight: 700, color: "#000", letterSpacing: "0.15em" }}>KINGFX</span>
              <span style={{ fontSize: 9, color: "#000", opacity: 0.7 }}>|</span>
              <span style={{ fontSize: 9, color: "#000", letterSpacing: "0.1em", fontWeight: 600 }}>TATLONGHARI FA ENGINE</span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 9, color: "#000", fontWeight: 700, letterSpacing: "0.08em" }}>{phTime} PHT</span>
            </div>
          </div>

          {/* MAIN TITLE ROW */}
          <div style={{ padding: "10px 12px 8px", borderBottom: "1px solid #1a1a1a", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div>
              <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
                <span style={{ fontSize: 18, fontWeight: 700, color: "#ff6600", letterSpacing: "0.04em" }}>TECHNAMENTAL</span>
                <span style={{ fontSize: 9, color: "#ff6600", opacity: 0.5, letterSpacing: "0.2em" }}>ANALYSIS</span>
              </div>
              <div style={{ fontSize: 8, color: "#444", letterSpacing: "0.16em", marginTop: 2 }}>{phDate} · FUNDAMENTAL SIGNAL ENGINE</div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <PulseDot color="#00cc44" size={6} />
              <span style={{ fontSize: 8, color: "#00cc44", letterSpacing: "0.14em", fontWeight: 700 }}>LIVE</span>
              <span style={{ fontSize: 8, color: "#333", margin: "0 4px" }}>|</span>
              <button onClick={() => setLang(l => l === "tl" ? "en" : "tl")}
                style={{ background: "transparent", border: "1px solid #333", padding: "3px 8px", cursor: "pointer", color: lang === "en" ? "#00ccff" : "#ff6600", fontSize: 9, letterSpacing: "0.1em", fontWeight: 700, transition: "all 0.15s" }}>
                {lang === "en" ? "EN" : "TL"}
              </button>
            </div>
          </div>

          {/* INSTRUMENT TICKER ROW */}
          <div style={{ padding: "5px 12px", borderBottom: "1px solid #1a1a1a", display: "flex", gap: 0 }}>
            {INSTRUMENTS.map((inst, i) => {
              const price = livePrices ? fmtPrice(inst.id, livePrices) : null;
              const instColors = { gold: "#ff6600", nasdaq: "#00ccff", us30: "#ffcc00", gbpusd: "#00cc44" };
              const ic = instColors[inst.id] || "#ff6600";
              return (
                <div key={inst.id} style={{ flex: 1, paddingRight: 6, marginRight: 6, borderRight: i < INSTRUMENTS.length - 1 ? "1px solid #1a1a1a" : "none", minWidth: 0 }}>
                  <div style={{ fontSize: 6, color: "#555", letterSpacing: "0.1em", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{inst.sub}</div>
                  {price
                    ? <div style={{ fontSize: 12, color: ic, fontWeight: 700, marginTop: 1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{price}</div>
                    : <div style={{ fontSize: 10, color: "#333", marginTop: 1 }}>——</div>
                  }
                </div>
              );
            })}
          </div>

          {/* INTERMARKET ROW — separate row, full width, smaller font */}
          {intermarket && (
            <div style={{ padding: "4px 12px", borderBottom: "1px solid #1a1a1a", display: "flex", gap: 0, background: "#050505" }}>
              <span style={{ fontSize: 6, color: "#333", letterSpacing: "0.14em", marginRight: 10, alignSelf: "center", flexShrink: 0 }}>CROSS-ASSET</span>
              {[
                { k: "DXY",  v: intermarket.dxy.toFixed(2),      c: intermarket.dxy > 104 ? "#ff3333" : intermarket.dxy < 101 ? "#00cc44" : "#ffcc00",
                  sig: intermarket.dxy > 104 ? "STRONG" : intermarket.dxy < 101 ? "WEAK" : "NEUTRAL" },
                { k: "10Y",  v: intermarket.us10y.toFixed(2)+"%", c: intermarket.us10y > 4.5 ? "#ff3333" : "#00cc44",
                  sig: intermarket.us10y > 4.5 ? "HAWKISH" : intermarket.us10y < 3.8 ? "DOVISH" : "NEUTRAL" },
                { k: "VIX",  v: intermarket.vix.toFixed(1),       c: intermarket.vix > 25 ? "#ff3333" : "#00cc44",
                  sig: intermarket.vix > 25 ? "RISK-OFF" : intermarket.vix < 15 ? "LOW" : "ELEV" },
              ].map((item, i) => (
                <div key={item.k} style={{ flex: 1, paddingRight: 6, marginRight: 6, borderRight: i < 2 ? "1px solid #1a1a1a" : "none" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
                    <span style={{ fontSize: 6, color: "#444", letterSpacing: "0.12em" }}>{item.k}</span>
                    <span style={{ fontSize: 5, background: item.c, color: "#000", padding: "0px 3px", fontWeight: 700, letterSpacing: "0.08em" }}>{item.sig}</span>
                  </div>
                  <div style={{ fontSize: 11, color: item.c, fontWeight: 700, marginTop: 1 }}>{item.v}</div>
                </div>
              ))}
              {dataAsOf && (
                <span style={{ fontSize: 5, color: "#333", letterSpacing: "0.08em", alignSelf: "center", flexShrink: 0, marginLeft: 6, fontFamily: "'Courier New', monospace" }} title={`Data snapshot: ${dataAsOf} PHT`}>
                  ⏱ {dataAsOf.split(", ").pop()}
                </span>
              )}
            </div>
          )}

          {/* FED WATCH + YIELD SPREADS ROW — WIRP-style rate probability, real yields, UK gilt */}
          {intermarket && (intermarket.fedHoldProb !== undefined || intermarket.realYield10y !== undefined || intermarket.ukGilt10y !== undefined) && (
            <div style={{ padding: "4px 12px", borderBottom: "1px solid #1a1a1a", display: "flex", gap: 0, background: "#040608" }}>
              <span style={{ fontSize: 6, color: "#333", letterSpacing: "0.14em", marginRight: 10, alignSelf: "center", flexShrink: 0 }}>FEDWATCH</span>
              {intermarket.fedHoldProb !== undefined && (
                <div style={{ flex: 1.4, paddingRight: 6, marginRight: 6, borderRight: "1px solid #1a1a1a" }}>
                  <div style={{ fontSize: 6, color: "#444", letterSpacing: "0.1em", marginBottom: 1 }}>HOLD / CUT / HIKE</div>
                  <div style={{ display: "flex", gap: 6, alignItems: "baseline" }}>
                    <span style={{ fontSize: 10, color: "#ffcc00", fontWeight: 700 }}>{intermarket.fedHoldProb.toFixed(0)}%</span>
                    <span style={{ fontSize: 10, color: "#00cc44", fontWeight: 700 }}>{(intermarket.fedCutProb ?? 0).toFixed(0)}%</span>
                    <span style={{ fontSize: 10, color: "#ff3333", fontWeight: 700 }}>{(intermarket.fedHikeProb ?? 0).toFixed(0)}%</span>
                  </div>
                </div>
              )}
              {intermarket.realYield10y !== undefined && (
                <div style={{ flex: 1, paddingRight: 6, marginRight: 6, borderRight: intermarket.ukGilt10y !== undefined ? "1px solid #1a1a1a" : "none" }}>
                  <div style={{ fontSize: 6, color: "#444", letterSpacing: "0.1em", marginBottom: 1 }}>REAL YIELD</div>
                  <div style={{ fontSize: 11, color: intermarket.realYield10y > 2 ? "#ff3333" : "#00cc44", fontWeight: 700 }}>{intermarket.realYield10y.toFixed(2)}%</div>
                </div>
              )}
              {intermarket.ukGilt10y !== undefined && (
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 6, color: "#444", letterSpacing: "0.1em", marginBottom: 1 }}>UK-US SPREAD</div>
                  {(() => {
                    const spread = intermarket.ukGilt10y - intermarket.us10y;
                    return <div style={{ fontSize: 11, color: spread > 0 ? "#00cc44" : "#ff3333", fontWeight: 700 }}>{spread > 0 ? "+" : ""}{spread.toFixed(2)}%</div>;
                  })()}
                </div>
              )}
            </div>
          )}

          {/* FUNCTION KEY TABS */}
          <div style={{ display: "flex", background: "#0a0a0a" }}>
            {[
              { id: "analyzer", fkey: "F1", label: "NEWS ANALYZER" },
              { id: "weekly",   fkey: "F2", label: "WEEKLY OUTLOOK" },
              { id: "ask",      fkey: "F3", label: "MARKET CHAT" },
            ].map((tab, idx) => (
              <button key={tab.id} onClick={() => setActiveTab(tab.id)} style={{
                flex: 1, padding: "8px 6px", background: activeTab === tab.id ? "#0d0d0d" : "transparent",
                border: "none", borderRight: idx < 2 ? "1px solid #1a1a1a" : "none",
                borderBottom: activeTab === tab.id ? "2px solid #ff6600" : "2px solid transparent",
                cursor: "pointer", transition: "all 0.15s",
                display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
              }}>
                <span style={{ background: activeTab === tab.id ? "#ff6600" : "#222", color: activeTab === tab.id ? "#000" : "#555", fontSize: 7, fontWeight: 700, padding: "1px 4px", letterSpacing: "0.08em" }}>{tab.fkey}</span>
                <span style={{ fontSize: 8, fontWeight: 700, color: activeTab === tab.id ? "#ff6600" : "#444", letterSpacing: "0.1em" }}>{tab.label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Ticker and intermarket now in Bloomberg header above */}

        {/* ── ANALYZER TAB ── */}
        {activeTab === "analyzer" && <>

        {/* INPUT */}
        <div style={{ padding: "14px 12px 0", borderTop: "1px solid #1a1a1a" }}>
          <div style={{ marginBottom: 12 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 8, color: "#ff6600", letterSpacing: "0.2em", marginBottom: 6, opacity: 0.7 }}>
              ▸ PASTE NEWS / ECONOMIC DATA
            </label>
            <textarea value={text} onChange={e => setText(e.target.value)} onPaste={onPaste}
              placeholder={"NFP Actual: 172K | Forecast: 85K | Prev: 115K\nUnemployment Rate: 4.3% | Forecast: 4.0%\nAvg Hourly Earnings: +0.3% MoM\n\nO i-paste ang screenshot ng economic calendar ↓"}
              rows={4} style={{ width: "100%", background: "#050505", border: "1px solid #1a1a1a", borderLeft: "2px solid #ff6600", borderRadius: 0, padding: "10px 12px", color: "#e0e0e0", fontSize: 12, lineHeight: 1.75, resize: "vertical", outline: "none" }}
              onFocus={e => { e.target.style.borderColor = "#ff6600"; e.target.style.borderLeftColor = "#ff6600"; }}
              onBlur={e => { e.target.style.borderColor = "#1a1a1a"; e.target.style.borderLeftColor = "#ff6600"; }}
            />
          </div>

          <div style={{ marginBottom: 12 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 8, color: "#ff6600", letterSpacing: "0.2em", marginBottom: 6, opacity: 0.7 }}>
              ▸ SCREENSHOT INPUT
            </label>
            {!imgPrev ? (
              <div ref={pasteRef} contentEditable suppressContentEditableWarning onPaste={onPaste}
                onDrop={e => { e.preventDefault(); loadImg(e.dataTransfer.files?.[0]); }} onDragOver={e => e.preventDefault()}
                onKeyDown={e => e.preventDefault()} onClick={() => fileRef.current?.click()}
                style={{ background: "#050505", border: "1px dashed #2a2a2a", borderRadius: 0, padding: "20px 12px", textAlign: "center", cursor: "pointer", outline: "none", minHeight: 72, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 6 }}
                onFocus={e => { e.currentTarget.style.borderColor = "#ff6600"; }}
                onBlur={e => { e.currentTarget.style.borderColor = "#2a2a2a"; }}
                onMouseEnter={e => { e.currentTarget.style.borderColor = "#3a3020"; e.currentTarget.style.background = T.card; }}
                onMouseLeave={e => { e.currentTarget.style.borderColor = T.borderMid; e.currentTarget.style.background = T.surface; }}>
                <div style={{ fontSize: 28, pointerEvents: "none", opacity: 0.4 }}>📸</div>
                <div style={{ fontSize: 11, color: "#3e3820", fontFamily: "'Courier New', monospace", pointerEvents: "none" }}>I-tap para mag-upload · Ctrl+V para mag-paste</div>
                <div style={{ fontSize: 9, color: "#252018", fontFamily: "'Courier New', monospace", pointerEvents: "none" }}>Economic calendar screenshot</div>
              </div>
            ) : (
              <div style={{ position: "relative", animation: "fadeUp 0.3s ease" }}>
                <img src={imgPrev} alt="preview" style={{ width: "100%", maxHeight: 200, objectFit: "contain", borderRadius: 14, border: `1px solid ${T.borderMid}`, background: T.surface, display: "block" }} />
                <button onClick={clearImg} style={{ position: "absolute", top: 8, right: 8, background: "#1a050a", border: "1px solid #4a1020", color: "#f43f5e", borderRadius: 20, padding: "4px 12px", fontSize: 10, cursor: "pointer", fontFamily: "'Courier New', monospace" }}>✕ Alisin</button>
              </div>
            )}
            <input ref={fileRef} type="file" accept="image/*" onChange={e => loadImg(e.target.files?.[0])} style={{ display: "none" }} />
          </div>

          {/* Chart Screenshot — separate from the news screenshot above, combined into ONE analysis */}
          <div style={{ marginBottom: 12 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 8, color: "#34d399", letterSpacing: "0.2em", marginBottom: 6, opacity: 0.7 }}>
              ▸ CHART SCREENSHOT (OPTIONAL — may markang S/R)
            </label>
            {!chartImgPrev ? (
              <div ref={chartPasteRef} contentEditable suppressContentEditableWarning onPaste={onChartPaste}
                onDrop={e => { e.preventDefault(); loadChartImg(e.dataTransfer.files?.[0]); }} onDragOver={e => e.preventDefault()}
                onKeyDown={e => e.preventDefault()} onClick={() => chartFileRef.current?.click()}
                style={{ background: "#050505", border: "1px dashed #1a3a2a", borderRadius: 0, padding: "20px 12px", textAlign: "center", cursor: "pointer", outline: "none", minHeight: 72, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 6 }}
                onFocus={e => { e.currentTarget.style.borderColor = "#34d399"; }}
                onBlur={e => { e.currentTarget.style.borderColor = "#1a3a2a"; }}
                onMouseEnter={e => { e.currentTarget.style.borderColor = "#1e4a35"; e.currentTarget.style.background = T.card; }}
                onMouseLeave={e => { e.currentTarget.style.borderColor = "#1a3a2a"; e.currentTarget.style.background = T.surface; }}>
                <div style={{ fontSize: 28, pointerEvents: "none", opacity: 0.4 }}>📊</div>
                <div style={{ fontSize: 11, color: "#1e5038", fontFamily: "'Courier New', monospace", pointerEvents: "none" }}>I-tap para mag-upload · Ctrl+V para mag-paste</div>
                <div style={{ fontSize: 9, color: "#123024", fontFamily: "'Courier New', monospace", pointerEvents: "none" }}>Chart mula sa TradingView (may S/R lines)</div>
              </div>
            ) : (
              <div style={{ position: "relative", animation: "fadeUp 0.3s ease" }}>
                <img src={chartImgPrev} alt="chart preview" style={{ width: "100%", maxHeight: 200, objectFit: "contain", borderRadius: 14, border: "1px solid #1a3a2a", background: T.surface, display: "block" }} />
                <button onClick={clearChartImg} style={{ position: "absolute", top: 8, right: 8, background: "#1a050a", border: "1px solid #4a1020", color: "#f43f5e", borderRadius: 20, padding: "4px 12px", fontSize: 10, cursor: "pointer", fontFamily: "'Courier New', monospace" }}>✕ Alisin</button>
              </div>
            )}
            <input ref={chartFileRef} type="file" accept="image/*" onChange={e => loadChartImg(e.target.files?.[0])} style={{ display: "none" }} />

            {chartImgPrev && (
              <div style={{ marginTop: 8 }}>
                <div style={{ fontSize: 7, color: "#1e5038", fontFamily: "'Courier New', monospace", letterSpacing: "0.14em", marginBottom: 6 }}>PARA SA ANONG INSTRUMENT ITONG CHART?</div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {INSTRUMENTS.map(inst => (
                    <button key={inst.id} onClick={() => setChartInstrument(inst.id)} style={{
                      padding: "6px 12px", background: chartInstrument === inst.id ? "#34d39922" : "transparent",
                      border: `1px solid ${chartInstrument === inst.id ? "#34d399" : "#1a3a2a"}`, borderRadius: 20,
                      color: chartInstrument === inst.id ? "#34d399" : "#3a6050", cursor: "pointer",
                      fontFamily: "'Courier New', monospace", fontSize: 9, letterSpacing: "0.06em", display: "flex", alignItems: "center", gap: 5, transition: "all 0.15s",
                    }}>
                      <span>{inst.emoji}</span>{inst.label}
                    </button>
                  ))}
                </div>
                {!chartInstrument && (
                  <div style={{ marginTop: 6, fontSize: 9, color: "#cc8800", fontFamily: "'Courier New', monospace" }}>⚠ Piliin muna kung aling instrument ang chart bago mag-analyze</div>
                )}
              </div>
            )}
          </div>

          <div style={{ marginBottom: 16 }}>
            <button onClick={() => setShowManual(v => !v)} style={{ width: "100%", padding: "10px 15px", background: showManual ? "#100e06" : "transparent", border: `1px solid ${showManual ? "#c9a84c44" : T.border}`, borderRadius: 12, color: showManual ? T.gold : T.textMid, cursor: "pointer", fontFamily: "'Courier New', monospace", fontSize: 9, letterSpacing: "0.14em", display: "flex", alignItems: "center", justifyContent: "space-between", transition: "all 0.2s" }}>
              <span style={{ display: "flex", alignItems: "center", gap: 7 }}><span style={{ opacity: 0.5 }}>◈</span> I-ENTER ANG CURRENT PRICE (para sa mas tumpak na S/R)</span>
              <span style={{ fontSize: 11, opacity: 0.5 }}>{showManual ? "▲" : "▼"}</span>
            </button>
            {showManual && (
              <div style={{ marginTop: 8, padding: "14px 15px", background: "#0a0c10", border: `1px solid #c9a84c22`, borderRadius: 12, animation: "fadeUp 0.2s ease" }}>
                <div style={{ fontSize: 8, color: "#4a3e1a", fontFamily: "'Courier New', monospace", letterSpacing: "0.16em", marginBottom: 10 }}>ACTUAL CURRENT PRICE (mula sa TradingView/broker)</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 9 }}>
                  {[{ id: "gold", label: "Gold (XAU/USD)", placeholder: "e.g. 3285.50" }, { id: "nasdaq", label: "Nasdaq (NQ)", placeholder: "e.g. 19750" }, { id: "us30", label: "US30 (YM)", placeholder: "e.g. 40200" }, { id: "gbpusd", label: "GBP/USD", placeholder: "e.g. 1.2745" }].map(({ id, label, placeholder }) => (
                    <div key={id}>
                      <div style={{ fontSize: 7, color: T.textDim, fontFamily: "'Courier New', monospace", letterSpacing: "0.1em", marginBottom: 4 }}>{label}</div>
                      <input type="text" inputMode="decimal" value={manualPrices[id]} onChange={e => setManualPrices(p => ({ ...p, [id]: e.target.value }))} placeholder={placeholder}
                        style={{ width: "100%", background: T.surface, border: `1px solid ${manualPrices[id] ? "#c9a84c44" : T.border}`, borderRadius: 8, padding: "8px 10px", color: manualPrices[id] ? T.gold : T.textMid, fontSize: 12, outline: "none", transition: "border-color 0.2s" }}
                        onFocus={e => { e.target.style.borderColor = "#c9a84c66"; }} onBlur={e => { e.target.style.borderColor = manualPrices[id] ? "#c9a84c44" : T.border; }} />
                    </div>
                  ))}
                </div>
                <div style={{ marginTop: 9, fontSize: 8, color: "#2e2810", fontFamily: "'Courier New', monospace", lineHeight: 1.5 }}>ℹ Kahit isa lang ang i-enter, gagamitin para sa tumpak na S/R levels.</div>
              </div>
            )}
          </div>

          {/* Manual Intermarket Input */}
          <div style={{ marginBottom: 16 }}>
            <button onClick={() => setShowManualIM(v => !v)} style={{ width: "100%", padding: "10px 15px", background: showManualIM ? "#020a10" : "transparent", border: `1px solid ${showManualIM ? "#00ccff33" : T.border}`, borderRadius: 12, color: showManualIM ? "#00ccff" : T.textMid, cursor: "pointer", fontFamily: "'Courier New', monospace", fontSize: 9, letterSpacing: "0.14em", display: "flex", alignItems: "center", justifyContent: "space-between", transition: "all 0.2s" }}>
              <span style={{ display: "flex", alignItems: "center", gap: 7 }}><span style={{ opacity: 0.5 }}>⊕</span> I-ENTER ANG DXY / US10Y / VIX (para sa mas accurate na IM analysis)</span>
              <span style={{ fontSize: 11, opacity: 0.5 }}>{showManualIM ? "▲" : "▼"}</span>
            </button>
            {showManualIM && (
              <div style={{ marginTop: 8, padding: "14px 15px", background: "#020a10", border: "1px solid #00ccff18", borderRadius: 12, animation: "fadeUp 0.2s ease" }}>
                <div style={{ fontSize: 8, color: "#1a3a55", fontFamily: "'Courier New', monospace", letterSpacing: "0.16em", marginBottom: 10 }}>INTERMARKET PRICES (mula sa TradingView/broker) — ino-override ang auto-fetch</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 9 }}>
                  {[
                    { id: "dxy",   label: "DXY",        placeholder: "e.g. 100.80", hint: "Dollar Index" },
                    { id: "us10y", label: "US10Y (%)",  placeholder: "e.g. 4.47",   hint: "10Y Yield" },
                    { id: "vix",   label: "VIX",        placeholder: "e.g. 16.2",   hint: "Fear Index" },
                  ].map(({ id, label, placeholder, hint }) => (
                    <div key={id}>
                      <div style={{ fontSize: 7, color: "#1a3a55", fontFamily: "'Courier New', monospace", letterSpacing: "0.1em", marginBottom: 2 }}>{label}</div>
                      <div style={{ fontSize: 6, color: "#0d2030", fontFamily: "'Courier New', monospace", marginBottom: 4 }}>{hint}</div>
                      <input type="text" inputMode="decimal" value={manualIM[id]}
                        onChange={e => setManualIM(p => ({ ...p, [id]: e.target.value }))}
                        placeholder={placeholder}
                        style={{ width: "100%", background: T.surface, border: `1px solid ${manualIM[id] ? "#00ccff33" : T.border}`, borderRadius: 8, padding: "8px 10px", color: manualIM[id] ? "#00ccff" : T.textMid, fontSize: 12, outline: "none", transition: "border-color 0.2s" }}
                        onFocus={e => { e.target.style.borderColor = "#00ccff55"; }} onBlur={e => { e.target.style.borderColor = manualIM[id] ? "#00ccff33" : T.border; }} />
                    </div>
                  ))}
                </div>

                <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid #0d2030" }}>
                  <div style={{ fontSize: 8, color: "#1a3a55", fontFamily: "'Courier New', monospace", letterSpacing: "0.16em", marginBottom: 8 }}>FED RATE PROBABILITY (CME FedWatch %) — para malaman kung "priced-in" na ang balita</div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 9 }}>
                    {[
                      { id: "fedHoldProb", label: "HOLD %", placeholder: "e.g. 62" },
                      { id: "fedCutProb",  label: "CUT %",  placeholder: "e.g. 30" },
                      { id: "fedHikeProb", label: "HIKE %", placeholder: "e.g. 8" },
                    ].map(({ id, label, placeholder }) => (
                      <div key={id}>
                        <div style={{ fontSize: 7, color: "#1a3a55", fontFamily: "'Courier New', monospace", letterSpacing: "0.1em", marginBottom: 4 }}>{label}</div>
                        <input type="text" inputMode="decimal" value={manualIM[id]}
                          onChange={e => setManualIM(p => ({ ...p, [id]: e.target.value }))}
                          placeholder={placeholder}
                          style={{ width: "100%", background: T.surface, border: `1px solid ${manualIM[id] ? "#00ccff33" : T.border}`, borderRadius: 8, padding: "8px 10px", color: manualIM[id] ? "#00ccff" : T.textMid, fontSize: 12, outline: "none", transition: "border-color 0.2s" }}
                          onFocus={e => { e.target.style.borderColor = "#00ccff55"; }} onBlur={e => { e.target.style.borderColor = manualIM[id] ? "#00ccff33" : T.border; }} />
                      </div>
                    ))}
                  </div>
                </div>

                <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid #0d2030" }}>
                  <div style={{ fontSize: 8, color: "#1a3a55", fontFamily: "'Courier New', monospace", letterSpacing: "0.16em", marginBottom: 8 }}>YIELD SPREADS — Real Yield (Gold) at UK Gilt (GBP/USD)</div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 9 }}>
                    {[
                      { id: "realYield10y", label: "10Y REAL YIELD (%)", placeholder: "e.g. 1.95", hint: "TIPS — Gold driver" },
                      { id: "ukGilt10y",    label: "UK 10Y GILT (%)",    placeholder: "e.g. 4.10", hint: "vs US10Y — GBP driver" },
                    ].map(({ id, label, placeholder, hint }) => (
                      <div key={id}>
                        <div style={{ fontSize: 7, color: "#1a3a55", fontFamily: "'Courier New', monospace", letterSpacing: "0.1em", marginBottom: 2 }}>{label}</div>
                        <div style={{ fontSize: 6, color: "#0d2030", fontFamily: "'Courier New', monospace", marginBottom: 4 }}>{hint}</div>
                        <input type="text" inputMode="decimal" value={manualIM[id]}
                          onChange={e => setManualIM(p => ({ ...p, [id]: e.target.value }))}
                          placeholder={placeholder}
                          style={{ width: "100%", background: T.surface, border: `1px solid ${manualIM[id] ? "#00ccff33" : T.border}`, borderRadius: 8, padding: "8px 10px", color: manualIM[id] ? "#00ccff" : T.textMid, fontSize: 12, outline: "none", transition: "border-color 0.2s" }}
                          onFocus={e => { e.target.style.borderColor = "#00ccff55"; }} onBlur={e => { e.target.style.borderColor = manualIM[id] ? "#00ccff33" : T.border; }} />
                      </div>
                    ))}
                  </div>
                </div>

                <div style={{ marginTop: 9, fontSize: 8, color: "#0d2030", fontFamily: "'Courier New', monospace", lineHeight: 1.5 }}>
                  ℹ Kahit isa lang ang i-enter. Ang Fed probability ay makukuha sa CME FedWatch tool; ang Real Yield sa TIPS 10Y; ang UK Gilt sa UK 10Y Government Bond.
                </div>
              </div>
            )}
          </div>

          <button onClick={analyze} disabled={!canGo} style={{ width: "100%", padding: "13px 0", background: canGo ? "#ff6600" : "#111", color: canGo ? "#000" : "#333", border: "none", borderRadius: 0, fontSize: 11, fontWeight: 800, letterSpacing: "0.25em", cursor: canGo ? "pointer" : "not-allowed", transition: "all 0.15s", marginBottom: 4 }}>
            {loading
              ? <span style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 9 }}><span style={{ width: 10, height: 10, border: "2px solid #00000044", borderTopColor: "#000", borderRadius: "50%", display: "inline-block", animation: "spin 0.7s linear infinite" }} />PROCESSING...</span>
              : "▶  RUN ANALYSIS  [ENTER]"
            }
          </button>

          {error && (
            <div style={{ marginTop: 8, background: "#0d0000", border: "1px solid #ff3333", borderLeft: "3px solid #ff3333", padding: "9px 12px", display: "flex", alignItems: "flex-start", gap: 8, marginBottom: 4 }}>
              <span style={{ fontSize: 9, color: "#ff3333", letterSpacing: "0.1em", fontWeight: 700, flexShrink: 0 }}>ERROR</span>
              <span style={{ fontSize: 10, color: "#cc2222", lineHeight: 1.5 }}>{error}</span>
            </div>
          )}
        </div>

        {/* LOADING */}
        {loading && (
          <div style={{ textAlign: "center", padding: "36px 18px", animation: "fadeUp 0.3s ease" }}>
            <div style={{ display: "flex", justifyContent: "center", alignItems: "flex-end", gap: 5, marginBottom: 18 }}>
              {[0,1,2,3,4].map(i => (
                <div key={i} style={{ width: 5, height: [14, 22, 32, 22, 14][i], borderRadius: 3, background: T.gold, animation: `barDance 1.2s ${i * 0.15}s ease-in-out infinite`, boxShadow: `0 0 8px ${T.gold}66` }} />
              ))}
            </div>
            <div className="mono" style={{ fontSize: 10, color: T.gold, letterSpacing: "0.14em", opacity: 0.85, marginBottom: 8 }}>{loadingStep || "ANALYZING MARKET..."}</div>
            <div className="mono" style={{ fontSize: 7, color: T.textDim, letterSpacing: "0.16em" }}>XAU/USD · NAS100 · US30 · GBP/USD</div>
          </div>
        )}

        {/* RESULTS */}
        {result && !loading && (
          <div style={{ padding: "10px 12px 28px", animation: "fadeUp 0.3s ease" }}>
            <div ref={captureRef} style={{ background: "#000", borderTop: "2px solid #ff6600", overflow: "hidden", padding: "4px 0 12px" }}>
            {/* MARKET BRIEF CARD */}
            <div style={{ background: "#0a0a0a", border: "1px solid #1a1a1a", borderLeft: `3px solid ${biasCol}`, marginBottom: 3, overflow: "hidden" }}>
              <div style={{ height: 1, background: biasCol, opacity: 0.3 }} />
              {/* Brief header row */}
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 12px 0", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: 7, color: "#555", letterSpacing: "0.22em" }}>MARKET BRIEF</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                  {result.overall_bias && (
                    <div style={{ display: "flex", alignItems: "center", gap: 5, background: biasCol, padding: "2px 10px" }}>
                      <span style={{ fontSize: 8, color: "#000", fontWeight: 700 }}>{biasIcon}</span>
                      <span style={{ fontSize: 8, color: "#000", fontWeight: 700, letterSpacing: "0.14em" }}>{result.overall_bias}</span>
                    </div>
                  )}
                  {result.confidence && (() => {
                    const cc = result.confidence === "HIGH" ? "#00cc44" : result.confidence === "MEDIUM" ? "#ffcc00" : "#ff3333";
                    return (
                      <div style={{ display: "flex", alignItems: "center", gap: 3, background: "#0a0a0a", border: `1px solid ${cc}44`, padding: "2px 7px" }}>
                        <div style={{ width: 5, height: 5, background: cc, borderRadius: "50%" }} />
                        <span style={{ fontSize: 7, color: cc, fontWeight: 700, letterSpacing: "0.12em" }}>{result.confidence}</span>
                        {result.bias_score !== undefined && <span style={{ fontSize: 7, color: `${cc}88`, marginLeft: 2 }}>({result.bias_score > 0 ? "+" : ""}{result.bias_score})</span>}
                      </div>
                    );
                  })()}
                </div>
              </div>
              {/* Content */}
              <div style={{ padding: "8px 12px 12px" }}>
                {/* CONFLICTING SIGNALS warning when confidence is LOW */}
                {result.confidence === "LOW" && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8, background: "#1a0a00", border: "1px solid #ff6600", borderLeft: "3px solid #ff6600", padding: "7px 10px", marginBottom: 9 }}>
                    <span style={{ fontSize: 12, flexShrink: 0 }}>⚠</span>
                    <div>
                      <div style={{ fontSize: 8, color: "#ff6600", fontWeight: 700, letterSpacing: "0.16em", marginBottom: 2 }}>CONFLICTING SIGNALS — LOW CONFIDENCE</div>
                      <div style={{ fontSize: 9, color: "#cc5500", lineHeight: 1.5 }}>Ang data ay nagbibigay ng magkasalungat na signals. Mag-ingat sa pagpasok — mas magandang maghintay ng mas malinaw na direksyon o gumamit ng mas maliit na posisyon.</div>
                    </div>
                  </div>
                )}
                {/* Scoring scratchpad — AI's pre-commit reasoning */}
                {result.scoring_scratchpad && (
                  <ScratchpadPanel text={result.scoring_scratchpad} />
                )}
                <p style={{ margin: "0 0 7px", fontSize: 12, color: "#ccc", lineHeight: 1.75 }}>{result.news_summary}</p>
                {result.market_context && (
                  <p style={{ margin: "0 0 9px", fontSize: 11, color: "#666", lineHeight: 1.6, fontStyle: "italic" }}>{result.market_context}</p>
                )}
                {result.key_driver && (
                  <div style={{ display: "flex", alignItems: "flex-start", gap: 8, background: "#050505", border: "1px solid #1a1a1a", borderLeft: `2px solid ${T.orange}`, padding: "7px 10px", marginBottom: 7 }}>
                    <span style={{ fontSize: 7, color: "#ff6600", letterSpacing: "0.12em", flexShrink: 0, paddingTop: 1, fontWeight: 700 }}>KEY DRIVER</span>
                    <div style={{ width: 1, alignSelf: "stretch", background: "#1a1a1a", flexShrink: 0 }} />
                    <span style={{ fontSize: 9, color: "#ff9944", fontWeight: 600, lineHeight: 1.6 }}>{result.key_driver}</span>
                  </div>
                )}

                {/* Surprise Score Gauge */}
                {result.surprise_score !== undefined && result.surprise_score !== null && (() => {
                  const sc = parseInt(result.surprise_score) || 0;
                  const pct = ((sc + 5) / 10) * 100;
                  const col = sc > 2 ? "#ff3333" : sc < -2 ? "#00cc44" : sc > 0 ? "#ffcc00" : sc < 0 ? "#00ccff" : "#444";
                  const label = sc >= 4 ? "STRONG HAWKISH" : sc >= 2 ? "HAWKISH" : sc >= 1 ? "MILD HAWKISH" : sc === 0 ? "IN-LINE" : sc >= -1 ? "MILD DOVISH" : sc >= -3 ? "DOVISH" : "STRONG DOVISH";
                  return (
                    <div style={{ marginBottom: 7, padding: "8px 10px", background: "#050505", border: "1px solid #1a1a1a" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                        <span style={{ fontSize: 7, color: "#444", letterSpacing: "0.18em" }}>SURPRISE SCORE</span>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span style={{ fontSize: 9, color: col, fontWeight: 700 }}>{sc > 0 ? "+" : ""}{sc}</span>
                          <span style={{ fontSize: 7, background: col, color: "#000", padding: "1px 5px", letterSpacing: "0.1em", fontWeight: 700 }}>{label}</span>
                        </div>
                      </div>
                      <div style={{ position: "relative", height: 3, background: "#1a1a1a" }}>
                        <div style={{ position: "absolute", left: "50%", top: 0, bottom: 0, width: 1, background: "#333" }} />
                        <div style={{ position: "absolute", left: sc >= 0 ? "50%" : `${pct}%`, width: `${Math.abs(sc) / 10 * 50}%`, top: 0, height: "100%", background: col }} />
                        <div style={{ position: "absolute", left: `${pct}%`, top: -3, width: 9, height: 9, background: col, transform: "translateX(-50%)", boxShadow: `0 0 6px ${col}` }} />
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", marginTop: 3 }}>
                        <span style={{ fontSize: 6, color: "#00cc44", letterSpacing: "0.1em" }}>DOVISH −5</span>
                        <span style={{ fontSize: 6, color: "#333" }}>0</span>
                        <span style={{ fontSize: 6, color: "#ff3333", letterSpacing: "0.1em" }}>+5 HAWKISH</span>
                      </div>
                    </div>
                  );
                })()}

                {/* Intermarket Snapshot */}
                {result.intermarket_snapshot && (
                  <div style={{ marginBottom: 8, padding: "8px 12px", background: "#07090e", border: `1px solid ${T.blueD || "#1e3a5f"}`, borderRadius: 6, display: "flex", gap: 7, alignItems: "flex-start" }}>
                    <span className="mono" style={{ fontSize: 8, color: T.blueA, flexShrink: 0 }}>⊕</span>
                    <span className="mono" style={{ fontSize: 9, color: "#3a4870", lineHeight: 1.58, letterSpacing: "0.02em" }}>
                      <span style={{ color: "#2a4888", fontWeight: 700, marginRight: 5 }}>IM CHECK</span>
                      {result.intermarket_snapshot}
                    </span>
                  </div>
                )}

                {/* Live Search Verification — what web_search actually found before scoring */}
                {result.live_check && (
                  <div style={{ marginBottom: 8, padding: "8px 12px", background: "#04120a", border: `1px solid ${T.green}44`, borderRadius: 6, display: "flex", gap: 7, alignItems: "flex-start" }}>
                    <span className="mono" style={{ fontSize: 8, color: T.green, flexShrink: 0 }}>◉</span>
                    <span className="mono" style={{ fontSize: 9, color: "#4fae7a", lineHeight: 1.58, letterSpacing: "0.02em" }}>
                      <span style={{ color: T.green, fontWeight: 700, marginRight: 5 }}>LIVE CHECK</span>
                      {result.live_check}
                    </span>
                  </div>
                )}
                {dataAsOf && (
                  <div style={{ marginBottom: 8, fontSize: 7, color: T.textDim, letterSpacing: "0.08em", fontFamily: "'Courier New', monospace" }}>
                    ◈ DATA SNAPSHOT: {dataAsOf} PHT
                  </div>
                )}

                <div style={{ marginTop: 6, paddingTop: 8, borderTop: `1px solid ${T.border}`, display: "flex", alignItems: "center", gap: 6 }}>
                  <PulseDot color={priceOk ? "#16a34a" : "#d97706"} size={5} />
                  <span className="mono" style={{ fontSize: 7, color: priceOk ? "#16a34a" : "#d97706", letterSpacing: "0.12em" }}>
                    {priceOk ? "S/R ANCHORED TO LIVE PRICES" : "S/R ESTIMATED — LIVE PRICE UNAVAILABLE"}
                  </span>
                </div>
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {INSTRUMENTS.map(inst => <Card key={inst.id} instrument={inst} data={result[inst.id]} lang={lang} />)}
            </div>

            {/* KingFx watermark for capture */}
            <div style={{ marginTop: 12, padding: "6px 4px", display: "flex", alignItems: "center", gap: 8, opacity: 0.3 }}>
              <div style={{ height: 1, flex: 1, background: `linear-gradient(to right, transparent, ${T.gold}18)` }} />
              <span className="mono" style={{ fontSize: 7, color: T.goldDim, letterSpacing: "0.22em" }}>KINGFX · TATLONGHARI FA</span>
              <div style={{ height: 1, flex: 1, background: `linear-gradient(to left, transparent, ${T.gold}18)` }} />
            </div>
            </div>

            {/* CAPTURE BUTTON */}
            <div style={{ display: "flex", gap: 3, marginTop: 10 }}>
              <button onClick={() => captureSection(captureRef, `KingFx-Analysis-${new Date().toISOString().slice(0,10)}.html`, "analysis")}
                style={{ flex: 1, padding: "10px 0", background: "transparent", border: "1px solid #00cc44", color: "#00cc44", borderRadius: 0, fontSize: 9, cursor: "pointer", letterSpacing: "0.16em", display: "flex", alignItems: "center", justifyContent: "center", gap: 6, fontWeight: 700 }}
                onMouseEnter={e => { e.currentTarget.style.background = "#001a09"; }}
                onMouseLeave={e => { e.currentTarget.style.background = "transparent"; }}>
                ▶ EXPORT
              </button>
              <button onClick={() => { setResult(null); setText(""); clearImg(); setLivePrices(null); setPriceOk(null); }}
                style={{ flex: 1, padding: "10px 0", background: "transparent", border: "1px solid #333", color: "#666", borderRadius: 0, fontSize: 9, cursor: "pointer", letterSpacing: "0.16em", fontWeight: 700 }}
                onMouseEnter={e => { e.currentTarget.style.borderColor = "#ff6600"; e.currentTarget.style.color = "#ff6600"; }}
                onMouseLeave={e => { e.currentTarget.style.borderColor = "#333"; e.currentTarget.style.color = "#666"; }}>
                ＋ NEW ANALYSIS
              </button>
            </div>
          </div>
        )}

        </> /* end analyzer tab */}

        {/* ── WEEKLY OUTLOOK TAB ── */}
        {activeTab === "weekly" && (
          <div style={{ padding: "16px 12px 32px" }}>

            {/* Header description */}
            <div style={{ background: "#0a0a0a", border: "1px solid #1a1a1a", borderLeft: "3px solid #ff6600", borderRadius: 8, padding: "12px 14px", marginBottom: 14 }}>
              <div style={{ fontSize: 8, color: "#ff6600", letterSpacing: "0.2em", fontWeight: 700, marginBottom: 6 }}>◈ {lang === "en" ? "WEEKLY MARKET OUTLOOK" : "LINGGUHANG MARKET OUTLOOK"}</div>
              <div style={{ fontSize: 12, color: "#666", lineHeight: 1.65, fontFamily: "Georgia, serif" }}>
                {lang === "en"
                  ? "One-tap AI analysis of macro trends, geopolitical risks, and central bank direction for the week — Gold, Nasdaq, US30, and GBP/USD weekly bias."
                  : "Isang-tap na AI analysis ng macro trends, geopolitical risks, at direksyon ng Central Banks para sa linggo — lingguhang bias ng Gold, Nasdaq, US30, at GBP/USD."}
              </div>
            </div>

            {/* Run button */}
            {!weeklyResult && !weeklyLoading && (
              <button onClick={runWeeklyOutlook} style={{ width: "100%", padding: "18px 0", background: "linear-gradient(135deg, #ff6600 0%, #cc4400 100%)", color: "#000", border: "none", borderRadius: 10, fontSize: 12, fontWeight: 900, fontFamily: "'Courier New', monospace", letterSpacing: "0.2em", cursor: "pointer", boxShadow: "0 4px 24px rgba(255,102,0,0.3)", marginBottom: 12 }}>
                {lang === "en" ? "▶  RUN WEEKLY OUTLOOK" : "▶  I-RUN ANG WEEKLY OUTLOOK"}
              </button>
            )}

            {/* Loading */}
            {weeklyLoading && (
              <div style={{ textAlign: "center", padding: "40px 0" }}>
                <div style={{ display: "flex", justifyContent: "center", alignItems: "flex-end", gap: 5, marginBottom: 16 }}>
                  {[10,18,28,18,10].map((h, i) => (
                    <div key={i} style={{ width: 5, height: h, borderRadius: 3, background: "#ff6600", animation: `barDance 1.2s ${i*0.15}s ease-in-out infinite`, boxShadow: "0 0 8px #ff660066" }} />
                  ))}
                </div>
                <div style={{ fontSize: 10, color: "#ff6600", fontFamily: "'Courier New', monospace", letterSpacing: "0.14em", marginBottom: 6 }}>{weeklyStep || (lang === "en" ? "FETCHING WEEKLY DATA..." : "KINUKUHA ANG WEEKLY DATA...")}</div>
                <div style={{ fontSize: 8, color: "#333", fontFamily: "'Courier New', monospace", letterSpacing: "0.1em" }}>MACRO · GEOPOLITICAL · CENTRAL BANKS</div>
              </div>
            )}

            {/* Error */}
            {weeklyError && (
              <div style={{ background: "#100408", border: "1px solid #3a0e14", borderRadius: 10, padding: "12px 14px", display: "flex", gap: 10, alignItems: "flex-start", marginBottom: 12 }}>
                <span style={{ fontSize: 14 }}>⚠️</span>
                <span style={{ fontSize: 11, color: "#f43f5e", fontFamily: "'Courier New', monospace", lineHeight: 1.5 }}>{weeklyError}</span>
              </div>
            )}

            {/* Results */}
            {weeklyResult && !weeklyLoading && (() => {
              const wr = weeklyResult;
              const wBiasCol = wr.overall_weekly_bias === "RISK-ON" ? "#22c55e" : wr.overall_weekly_bias === "RISK-OFF" ? "#f43f5e" : "#f59e0b";
              const wBiasIcon = wr.overall_weekly_bias === "RISK-ON" ? "▲" : wr.overall_weekly_bias === "RISK-OFF" ? "▼" : "⟺";
              const instList = [
                { id: "gold",   label: "Gold",    sub: "XAU/USD", emoji: "🥇", color: "#f5c842" },
                { id: "nasdaq", label: "Nasdaq",  sub: "NAS100",  emoji: "💻", color: "#a78bfa" },
                { id: "us30",   label: "US30",    sub: "DJIA",    emoji: "🏛️", color: "#60a5fa" },
                { id: "gbpusd", label: "GBP/USD", sub: "CABLE",   emoji: "🇬🇧", color: "#34d399" },
              ];
              const sentColors = { BULLISH: { accent: "#22c55e", bg: "#051a0d", border: "#14532d" }, BEARISH: { accent: "#f43f5e", bg: "#1a0510", border: "#881337" }, NEUTRAL: { accent: "#f59e0b", bg: "#1a1005", border: "#92400e" } };
              return (
                <div style={{ animation: "fadeUp 0.4s ease" }}>
                  {/* Week header + overall bias */}
                  <div style={{ background: "#0a0a0a", border: `1px solid #1a1a1a`, borderTop: `3px solid ${wBiasCol}`, borderRadius: 10, padding: "14px", marginBottom: 12 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, flexWrap: "wrap", gap: 8 }}>
                      <div>
                        <div style={{ fontSize: 8, color: "#444", fontFamily: "'Courier New', monospace", letterSpacing: "0.18em", marginBottom: 4 }}>◈ {lang === "en" ? "WEEKLY OUTLOOK" : "LINGGUHANG OUTLOOK"}</div>
                        <div style={{ fontSize: 13, color: "#e0e0e0", fontWeight: 700, fontFamily: "'Courier New', monospace" }}>{wr.week_of}</div>
                      </div>
                      <span style={{ background: "#080808", border: `1px solid ${wBiasCol}44`, color: wBiasCol, fontSize: 10, fontWeight: 800, padding: "5px 14px", borderRadius: 20, fontFamily: "'Courier New', monospace", letterSpacing: "0.12em" }}>{wBiasIcon} {wr.overall_weekly_bias}</span>
                    </div>
                    <p style={{ margin: 0, fontSize: 13, color: "#9a9082", lineHeight: 1.8, fontFamily: "Georgia, serif" }}>{wr.macro_summary}</p>
                  </div>

                  {/* Geopolitical */}
                  <div style={{ background: "#0a0a0a", border: "1px solid #1a1a1a", borderLeft: "3px solid #f43f5e", borderRadius: 10, padding: "12px 14px", marginBottom: 10 }}>
                    <div style={{ fontSize: 8, color: "#f43f5e", fontFamily: "'Courier New', monospace", letterSpacing: "0.18em", marginBottom: 7, fontWeight: 700 }}>⚡ {lang === "en" ? "GEOPOLITICAL RISKS" : "GEOPOLITICAL RISKS"}</div>
                    <p style={{ margin: 0, fontSize: 13, color: "#9a9082", lineHeight: 1.8, fontFamily: "Georgia, serif" }}>{wr.geopolitical}</p>
                  </div>

                  {/* Central Banks */}
                  {wr.central_banks && (
                    <div style={{ background: "#0a0a0a", border: "1px solid #1a1a1a", borderLeft: "3px solid #60a5fa", borderRadius: 10, padding: "12px 14px", marginBottom: 10 }}>
                      <div style={{ fontSize: 8, color: "#60a5fa", fontFamily: "'Courier New', monospace", letterSpacing: "0.18em", marginBottom: 10, fontWeight: 700 }}>🏦 {lang === "en" ? "CENTRAL BANKS" : "MGA SENTRAL NA BANGKO"}</div>
                      {[
                        { key: "fed",     label: "FED (FOMC)",  col: "#60a5fa" },
                        { key: "boe",     label: "BOE",         col: "#34d399" },
                        { key: "ecb_boj", label: "ECB / BOJ",   col: "#a78bfa" },
                      ].map(cb => wr.central_banks[cb.key] && (
                        <div key={cb.key} style={{ marginBottom: 10, paddingBottom: 10, borderBottom: "1px solid #111" }}>
                          <div style={{ fontSize: 8, color: cb.col, fontFamily: "'Courier New', monospace", letterSpacing: "0.14em", marginBottom: 5, fontWeight: 700 }}>{cb.label}</div>
                          <p style={{ margin: 0, fontSize: 12.5, color: "#7a7268", lineHeight: 1.75, fontFamily: "Georgia, serif" }}>{wr.central_banks[cb.key]}</p>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Key Catalysts */}
                  {wr.key_catalysts?.length > 0 && (
                    <div style={{ background: "#0a0a0a", border: "1px solid #1a1a1a", borderLeft: "3px solid #f59e0b", borderRadius: 10, padding: "12px 14px", marginBottom: 10 }}>
                      <div style={{ fontSize: 8, color: "#f59e0b", fontFamily: "'Courier New', monospace", letterSpacing: "0.18em", marginBottom: 9, fontWeight: 700 }}>📅 {lang === "en" ? "KEY CATALYSTS THIS WEEK" : "MAHAHALAGANG EVENTS NGAYONG LINGGO"}</div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        {wr.key_catalysts.map((ev, i) => (
                          <div key={i} style={{ display: "flex", alignItems: "flex-start", gap: 9 }}>
                            <span style={{ fontSize: 9, color: "#f59e0b", fontFamily: "'Courier New', monospace", fontWeight: 700, marginTop: 2, flexShrink: 0 }}>{String(i+1).padStart(2,"0")}</span>
                            <span style={{ fontSize: 12.5, color: "#9a9082", fontFamily: "Georgia, serif", lineHeight: 1.6 }}>{ev}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Cheat Sheet Matrix */}
                  {wr.cheat_sheet?.length > 0 && (
                    <div style={{ background: "#0a0a0a", border: "1px solid #1a1a1a", borderLeft: "3px solid #00ccff", borderRadius: 10, padding: "12px 14px", marginBottom: 10, overflow: "hidden" }}>
                      <div style={{ fontSize: 8, color: "#00ccff", fontFamily: "'Courier New', monospace", letterSpacing: "0.18em", marginBottom: 10, fontWeight: 700 }}>🧮 {lang === "en" ? "WEEKLY CHEAT SHEET MATRIX" : "LINGGUHANG CHEAT SHEET MATRIX"}</div>
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 4, marginBottom: 6 }}>
                        <span style={{ fontSize: 7, color: "#444", fontFamily: "'Courier New', monospace", letterSpacing: "0.1em" }}>FACTOR</span>
                        <span style={{ fontSize: 7, color: "#444", fontFamily: "'Courier New', monospace", letterSpacing: "0.1em", textAlign: "center" }}>DXY</span>
                        <span style={{ fontSize: 7, color: "#444", fontFamily: "'Courier New', monospace", letterSpacing: "0.1em", textAlign: "center" }}>GOLD</span>
                      </div>
                      {wr.cheat_sheet.map((row, i) => {
                        const effCol = (v) => v === "BULLISH" ? "#22c55e" : v === "BEARISH" ? "#f43f5e" : "#f59e0b";
                        const effIcon = (v) => v === "BULLISH" ? "⬆️" : v === "BEARISH" ? "⬇️" : "↕️";
                        return (
                          <div key={i} style={{ borderTop: i > 0 ? "1px solid #111" : "none", padding: "8px 0" }}>
                            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 4, alignItems: "center" }}>
                              <span style={{ fontSize: 11, color: "#e0e0e0", fontWeight: 700, fontFamily: "'Courier New', monospace" }}>{row.factor}</span>
                              <span style={{ fontSize: 9, color: effCol(row.dxy_effect), textAlign: "center", fontFamily: "'Courier New', monospace", fontWeight: 700 }}>{effIcon(row.dxy_effect)} {row.dxy_effect}</span>
                              <span style={{ fontSize: 9, color: effCol(row.gold_effect), textAlign: "center", fontFamily: "'Courier New', monospace", fontWeight: 700 }}>{effIcon(row.gold_effect)} {row.gold_effect}</span>
                            </div>
                            {row.status && <div style={{ fontSize: 11, color: "#8a8278", fontFamily: "Georgia, serif", lineHeight: 1.6, marginTop: 4 }}>{row.status}</div>}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Overall Verdict */}
                  {wr.overall_verdict && (
                    <div style={{ background: "#0a0a0a", border: "1px solid #1a1a1a", borderLeft: "3px solid #ff6600", borderRadius: 10, padding: "12px 14px", marginBottom: 10 }}>
                      <div style={{ fontSize: 8, color: "#ff6600", fontFamily: "'Courier New', monospace", letterSpacing: "0.18em", marginBottom: 7, fontWeight: 700 }}>⚖️ {lang === "en" ? "OVERALL VERDICT" : "PANGKALAHATANG HATOL"}</div>
                      <p style={{ margin: 0, fontSize: 13, color: "#9a9082", lineHeight: 1.8, fontFamily: "Georgia, serif" }}>{wr.overall_verdict}</p>
                    </div>
                  )}

                  {/* Per-instrument weekly bias cards */}
                  <div style={{ fontSize: 8, color: "#444", fontFamily: "'Courier New', monospace", letterSpacing: "0.2em", marginBottom: 9, marginTop: 4 }}>◈ {lang === "en" ? "INSTRUMENT WEEKLY BIAS" : "LINGGUHANG BIAS NG BAWAT INSTRUMENT"}</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 14 }}>
                    {instList.map(inst => {
                      const d = wr[inst.id];
                      if (!d) return null;
                      const bias = d.weekly_bias || "NEUTRAL";
                      const sc = sentColors[bias] || sentColors.NEUTRAL;
                      const bIcon = bias === "BULLISH" ? "▲" : bias === "BEARISH" ? "▼" : "◆";
                      return (
                        <div key={inst.id} style={{ background: sc.bg, border: `1px solid ${sc.border}`, borderRadius: 12, overflow: "hidden" }}>
                          <div style={{ height: 2, background: sc.accent }} />
                          <div style={{ padding: "12px 14px" }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 9 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                                <span style={{ fontSize: 20 }}>{inst.emoji}</span>
                                <div>
                                  <div style={{ fontSize: 15, fontWeight: 900, color: "#e0e0e0", fontFamily: "Georgia, serif" }}>{inst.label}</div>
                                  <div style={{ fontSize: 8, color: inst.color, fontFamily: "'Courier New', monospace", letterSpacing: "0.12em" }}>{inst.sub}</div>
                                </div>
                              </div>
                              <span style={{ background: "#08080a", border: `1px solid ${sc.accent}44`, color: sc.accent, fontSize: 9, fontWeight: 800, padding: "4px 12px", borderRadius: 20, fontFamily: "'Courier New', monospace", letterSpacing: "0.12em" }}>{bIcon} {bias}</span>
                            </div>
                            <p style={{ margin: "0 0 8px", fontSize: 12.5, color: "#8a8278", lineHeight: 1.78, fontFamily: "Georgia, serif" }}>{d.outlook}</p>
                            {d.key_levels && (
                              <div style={{ background: "#08080a", border: "1px solid #1a1a1a", borderRadius: 7, padding: "8px 10px", marginBottom: 8 }}>
                                <div style={{ fontSize: 7, color: "#333", fontFamily: "'Courier New', monospace", letterSpacing: "0.16em", marginBottom: 4 }}>KEY LEVELS</div>
                                <div style={{ fontSize: 12, color: "#666", fontFamily: "'Courier New', monospace" }}>{d.key_levels}</div>
                              </div>
                            )}
                            {d.risk && (
                              <div style={{ display: "flex", gap: 7, alignItems: "flex-start" }}>
                                <span style={{ fontSize: 10, flexShrink: 0, marginTop: 2 }}>⚠️</span>
                                <span style={{ fontSize: 11.5, color: "#5a5248", fontFamily: "Georgia, serif", fontStyle: "italic", lineHeight: 1.65 }}>{d.risk}</span>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Trader notes */}
                  {wr.trader_notes && (
                    <div style={{ background: "#080808", border: "1px solid #1a1a1a", borderLeft: "3px solid #ff6600", borderRadius: 10, padding: "12px 14px", marginBottom: 14 }}>
                      <div style={{ fontSize: 8, color: "#ff6600", fontFamily: "'Courier New', monospace", letterSpacing: "0.18em", marginBottom: 7, fontWeight: 700 }}>💡 {lang === "en" ? "TRADER NOTES" : "TRADER NOTES"}</div>
                      <p style={{ margin: 0, fontSize: 13, color: "#9a9082", lineHeight: 1.8, fontFamily: "Georgia, serif" }}>{wr.trader_notes}</p>
                    </div>
                  )}

                  {/* Export + Refresh buttons */}
                  <div style={{ display: "flex", gap: 3 }}>
                    <button onClick={() => captureSection(null, `KingFx-Weekly-${new Date().toISOString().slice(0,10)}.html`, "weekly")}
                      style={{ flex: 1, padding: "12px 0", background: "transparent", border: "1px solid #00cc44", color: "#00cc44", borderRadius: 10, fontSize: 10, cursor: "pointer", letterSpacing: "0.16em", fontFamily: "'Courier New', monospace", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}
                      onMouseEnter={e => { e.currentTarget.style.background = "#001a09"; }}
                      onMouseLeave={e => { e.currentTarget.style.background = "transparent"; }}>
                      ▶ {lang === "en" ? "EXPORT" : "I-EXPORT"}
                    </button>
                    <button onClick={() => { setWeeklyResult(null); setWeeklyError(null); }} style={{ flex: 1, padding: "12px 0", background: "transparent", border: "1px solid #1a1a1a", color: "#444", borderRadius: 10, fontSize: 10, cursor: "pointer", fontFamily: "'Courier New', monospace", letterSpacing: "0.16em", transition: "all 0.2s" }}
                      onMouseEnter={e => { e.currentTarget.style.borderColor = "#ff660033"; e.currentTarget.style.color = "#ff6600"; }}
                      onMouseLeave={e => { e.currentTarget.style.borderColor = "#1a1a1a"; e.currentTarget.style.color = "#444"; }}>
                      ↺ {lang === "en" ? "RUN NEW OUTLOOK" : "I-RUN MULI"}
                    </button>
                  </div>
                </div>
              );
            })()}
          </div>
        )}

        {/* ── MARKET CHAT TAB ── */}
        {activeTab === "ask" && (
          <div style={{ display: "flex", flexDirection: "column", height: "calc(100vh - 220px)", minHeight: 400 }}>

            {/* Suggested questions */}
            {askHistory.length === 0 && (
              <div style={{ padding: "18px 18px 0" }}>
                <div style={{ fontSize: 8, color: "#4a3e1a", fontFamily: "'Courier New', monospace", letterSpacing: "0.2em", marginBottom: 10, display: "flex", alignItems: "center", gap: 5 }}>
                  <span style={{ color: T.gold, opacity: 0.4 }}>◈</span> SUGGESTED QUESTIONS
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                  {(lang === "en" ? [
                    "What's the current market sentiment? Risk-on or risk-off?",
                    "How is Gold moving today and why?",
                    "What's the Fed's current stance and how does it affect the dollar?",
                    "Is GBP/USD bullish or bearish right now?",
                    "What major events should I watch this week?",
                  ] : [
                    "Ano ang current market sentiment ngayon? Risk-on o risk-off?",
                    "Paano gumagalaw ang Gold ngayon at bakit?",
                    "Ano ang stance ng Fed ngayon at paano ito nakakaapekto sa dollar?",
                    "Bullish o bearish ang GBP/USD ngayon?",
                    "Anong major events ang dapat bantayan ngayong linggo?",
                  ]).map((q, i) => (
                    <button key={i} onClick={() => { setAskQ(q); }}
                      style={{ textAlign: "left", padding: "10px 14px", background: T.surface, border: `1px solid ${T.border}`, borderRadius: 10, color: T.textMid, fontSize: 12, fontFamily: "Georgia, serif", cursor: "pointer", lineHeight: 1.5, transition: "all 0.2s" }}
                      onMouseEnter={e => { e.currentTarget.style.borderColor = "#c9a84c44"; e.currentTarget.style.color = T.text; e.currentTarget.style.background = T.card; }}
                      onMouseLeave={e => { e.currentTarget.style.borderColor = T.border; e.currentTarget.style.color = T.textMid; e.currentTarget.style.background = T.surface; }}>
                      <span style={{ color: T.gold, marginRight: 8, fontSize: 10 }}>▸</span>{q}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Chat history */}
            {askHistory.length > 0 && (
              <div ref={chatCaptureRef} style={{ flex: 1, overflowY: "auto", padding: "14px 18px", display: "flex", flexDirection: "column", gap: 14, background: T.bg }}>
                {askHistory.map((msg, i) => (
                  <div key={i} style={{ animation: "fadeUp 0.3s ease" }}>
                    {msg.role === "user" ? (
                      <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <div style={{ maxWidth: "82%", background: "linear-gradient(135deg, #1a1508, #12100a)", border: "1px solid #c9a84c33", borderRadius: "14px 14px 4px 14px", padding: "10px 14px" }}>
                          <div style={{ fontSize: 12.5, color: T.gold, fontFamily: "Georgia, serif", lineHeight: 1.6 }}>{msg.content}</div>
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
                        <div style={{ width: 28, height: 28, borderRadius: 8, background: "linear-gradient(145deg, #c9a84c, #7a5010)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 900, color: "#050400", flexShrink: 0, marginTop: 2 }}>₮</div>
                        <div style={{ flex: 1, background: T.card, border: `1px solid ${T.borderMid}`, borderRadius: "4px 14px 14px 14px", padding: "12px 15px" }}>
                          <div style={{ fontSize: 8, color: T.goldDim, fontFamily: "'Courier New', monospace", letterSpacing: "0.12em", marginBottom: 7 }}>TATLONGHARI AI · KingFx</div>
                          <div style={{ fontSize: 13, color: T.text, lineHeight: 1.78, fontFamily: "Georgia, serif", whiteSpace: "pre-wrap" }}>{msg.content}</div>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
                {askLoading && (
                  <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
                    <div style={{ width: 28, height: 28, borderRadius: 8, background: "linear-gradient(145deg, #c9a84c, #7a5010)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 900, color: "#050400", flexShrink: 0 }}>₮</div>
                    <div style={{ background: T.card, border: `1px solid ${T.borderMid}`, borderRadius: "4px 14px 14px 14px", padding: "14px 16px", display: "flex", alignItems: "center", gap: 6 }}>
                      {[0,1,2].map(i => (
                        <div key={i} style={{ width: 7, height: 7, borderRadius: "50%", background: T.gold, animation: `barDance 1.2s ${i * 0.2}s ease-in-out infinite`, boxShadow: `0 0 6px ${T.gold}66` }} />
                      ))}
                    </div>
                  </div>
                )}
                {askError && (
                  <div style={{ background: "#100408", border: "1px solid #3a0e14", borderRadius: 10, padding: "10px 14px", display: "flex", gap: 8 }}>
                    <span>⚠️</span>
                    <span style={{ fontSize: 11, color: "#f43f5e", fontFamily: "'Courier New', monospace" }}>{askError}</span>
                  </div>
                )}
              </div>
            )}

            {/* Clear chat + Capture Chat */}
            {askHistory.length > 0 && (
              <div style={{ padding: "6px 18px 0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <button onClick={() => captureSection(chatCaptureRef, `KingFx-Chat-${new Date().toISOString().slice(0,10)}.png`, "chat")}
                  style={{ background: "none", border: "1px solid #22c55e33", color: "#22c55e", fontSize: 9, cursor: "pointer", fontFamily: "'Courier New', monospace", letterSpacing: "0.1em", padding: "5px 12px", borderRadius: 8, transition: "all 0.2s", display: "flex", alignItems: "center", gap: 5 }}
                  onMouseEnter={e => { e.currentTarget.style.borderColor = "#22c55e66"; e.currentTarget.style.boxShadow = "0 0 10px rgba(34,197,94,0.1)"; }}
                  onMouseLeave={e => { e.currentTarget.style.borderColor = "#22c55e33"; e.currentTarget.style.boxShadow = "none"; }}>
                  📸 CAPTURE CHAT
                </button>
                <button onClick={() => { setAskHistory([]); setAskResult(null); setAskError(null); }}
                  style={{ background: "none", border: "none", color: T.textDim, fontSize: 9, cursor: "pointer", fontFamily: "'Courier New', monospace", letterSpacing: "0.1em", padding: "4px 8px", transition: "color 0.2s" }}
                  onMouseEnter={e => e.target.style.color = "#f43f5e"}
                  onMouseLeave={e => e.target.style.color = T.textDim}>
                  ✕ CLEAR CHAT
                </button>
              </div>
            )}

            {/* Input box */}
            <div style={{ padding: "12px 18px 16px", borderTop: `1px solid ${T.border}`, marginTop: "auto" }}>
              <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
                <textarea
                  value={askQ}
                  onChange={e => setAskQ(e.target.value)}
                  onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !askLoading) { e.preventDefault(); askMarket(); } }}
                  placeholder={lang === "en" ? "Ask about market conditions, instruments, or any trading question..." : "Magtanong tungkol sa market, instruments, o kahit anong trading question..."}
                  rows={2}
                  style={{ flex: 1, background: T.surface, border: `1px solid ${T.border}`, borderRadius: 12, padding: "11px 13px", color: "#c8b888", fontSize: 12.5, lineHeight: 1.65, resize: "none", outline: "none", transition: "border-color 0.25s, box-shadow 0.25s" }}
                  onFocus={e => { e.target.style.borderColor = "#c9a84c44"; e.target.style.boxShadow = "0 0 0 3px rgba(201,168,76,0.06)"; }}
                  onBlur={e => { e.target.style.borderColor = T.border; e.target.style.boxShadow = "none"; }}
                />
                <button onClick={askMarket} disabled={!askQ.trim() || askLoading}
                  style={{ width: 46, height: 46, borderRadius: 12, background: askQ.trim() && !askLoading ? "linear-gradient(145deg, #d4a030, #7a5010)" : T.surface, border: askQ.trim() && !askLoading ? "none" : `1px solid ${T.border}`, color: askQ.trim() && !askLoading ? "#050300" : T.textDim, fontSize: 18, cursor: askQ.trim() && !askLoading ? "pointer" : "not-allowed", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, boxShadow: askQ.trim() && !askLoading ? "0 4px 16px rgba(212,160,48,0.25)" : "none", transition: "all 0.2s" }}>
                  {askLoading ? <span style={{ width: 14, height: 14, border: "2px solid #050300aa", borderTopColor: "#050300", borderRadius: "50%", display: "inline-block", animation: "spin 0.7s linear infinite" }} /> : "↑"}
                </button>
              </div>
              <div style={{ fontSize: 8, color: T.textDim, fontFamily: "'Courier New', monospace", marginTop: 6, letterSpacing: "0.06em" }}>
                Enter para ipadala · Shift+Enter para bagong linya · Gumagamit ng live web data
              </div>
            </div>
          </div>
        )}

        {/* FOOTER */}
        <div style={{ padding: "10px 18px 18px", borderTop: `1px solid ${T.border}`, background: T.panel, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div className="mono" style={{ fontSize: 7, color: "#1e2435", letterSpacing: "0.14em" }}>POWERED BY <span style={{ color: T.goldDim }}>TATLONGHARI AI</span></div>
          <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
            <div style={{ width: 4, height: 4, borderRadius: "50%", background: T.goldDim, opacity: 0.5 }} />
            <div className="mono" style={{ fontSize: 7, color: "#1e2435", letterSpacing: "0.14em" }}>KINGFX</div>
          </div>
        </div>

      </div>
    </div>
  );
}
