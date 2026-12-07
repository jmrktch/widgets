const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dotenv = require("dotenv");
const { readSymbolMeta, normalizeSymbol, isValidSymbol } = require("./store");

const DELAY_MINUTES = Number(process.env.DELAY_MINUTES || 20);
const API_BASE = process.env.MARKETECH_API_BASE || "https://api.marketech.com.au";
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 15_000);
const ENV_PATH = path.join(__dirname, "..", ".env");
const RUNTIME_COOKIE_PATH = path.join(__dirname, "..", "data", "runtime-cookie.json");
const AUTH_STATE_PATH = process.env.FOCUS_AUTH_STATE_PATH || path.join(__dirname, "..", ".focus-auth-state.json");
const CONTRACT_TYPES = [
  "NotSet",
  "Stock",
  "Fx",
  "Option",
  "Warrant",
  "Future",
  "Bond",
  "Index",
  "Cash",
  "ConvertibleNote",
  "FixedInterest",
  "Commodity",
  "Statistic",
  "Fund",
  "InterestRate",
  "Cfd",
  "Binary",
  "Bungee",
  "Sprint",
  "Right",
  "TrustUnit",
  "StructuredProduct",
  "DepositoryReceipt",
  "Unsupported",
  "PartlyPaid",
  "Note"
];
const DEFAULT_SEARCH_PRODUCT_TYPE = "Stock";

function companyNameFor(symbol) {
  const meta = readSymbolMeta();
  return meta[normalizeSymbol(symbol)]?.name || null;
}

function productTypeFor(symbol, override) {
  return override || readSymbolMeta()[normalizeSymbol(symbol)]?.productType || "Stock";
}

function toIso(date) {
  return new Date(date.getTime()).toISOString();
}

function readRuntimeCookieFile() {
  try {
    if (!fs.existsSync(RUNTIME_COOKIE_PATH)) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(RUNTIME_COOKIE_PATH, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return {
      cookie: typeof parsed.cookie === "string" ? parsed.cookie : "",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null
    };
  } catch {
    return null;
  }
}

function getCookieFromEnv() {
  const runtimeCookie = readRuntimeCookieFile();
  if (runtimeCookie?.cookie) {
    return runtimeCookie.cookie;
  }

  try {
    if (fs.existsSync(ENV_PATH)) {
      const env = dotenv.parse(fs.readFileSync(ENV_PATH, "utf8"));
      return env.MARKETECH_COOKIE || process.env.MARKETECH_COOKIE || "";
    }
  } catch {
    // Fall through.
  }
  return process.env.MARKETECH_COOKIE || "";
}

function getApiSessionCookie() {
  try {
    const state = JSON.parse(fs.readFileSync(AUTH_STATE_PATH, "utf8"));
    const nowSeconds = Date.now() / 1000;
    return (state?.cookies || [])
      .filter((cookie) => String(cookie.domain || "").replace(/^\./, "") === "api.marketech.com.au")
      .filter((cookie) => !cookie.expires || cookie.expires <= 0 || cookie.expires > nowSeconds)
      .map((cookie) => `${cookie.name}=${cookie.value}`);
  } catch {
    return [];
  }
}

function getRequestCookieHeader() {
  const parts = getCookieFromEnv().split(";").map((part) => part.trim()).filter(Boolean);
  const byName = new Map(parts.map((part) => [part.slice(0, part.indexOf("=")).trim(), part]));
  for (const cookie of getApiSessionCookie()) {
    const name = cookie.slice(0, cookie.indexOf("="));
    // The API-domain cookie in storage state is more specific than the
    // broadly serialised runtime value, so it wins when both are named `at`.
    byName.set(name, cookie);
  }
  return Array.from(byName.values()).join("; ");
}

function hashCookieValue(value) {
  if (!value) {
    return null;
  }
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 12);
}

function getCookieDiagnostics() {
  const runtimeCookie = readRuntimeCookieFile();
  let fileCookie = "";
  let envFileExists = false;
  let envFileMtime = null;

  try {
    if (fs.existsSync(ENV_PATH)) {
      envFileExists = true;
      const stats = fs.statSync(ENV_PATH);
      envFileMtime = new Date(stats.mtimeMs).toISOString();
      const env = dotenv.parse(fs.readFileSync(ENV_PATH, "utf8"));
      fileCookie = env.MARKETECH_COOKIE || "";
    }
  } catch {
    // Best-effort diagnostics only.
  }

  const processCookie = process.env.MARKETECH_COOKIE || "";
  const runtimeCookieValue = runtimeCookie?.cookie || "";
  const activeCookie = runtimeCookieValue || fileCookie || processCookie || "";

  return {
    runtimeCookieExists: Boolean(runtimeCookie),
    runtimeCookieUpdatedAt: runtimeCookie?.updatedAt || null,
    runtimeCookiePresent: Boolean(runtimeCookieValue),
    runtimeCookieLength: runtimeCookieValue.length,
    runtimeCookieHash: hashCookieValue(runtimeCookieValue),
    envFileExists,
    envFileMtime,
    activeCookieSource: runtimeCookieValue ? "runtime_file" : fileCookie ? "env_file" : processCookie ? "process_env" : "missing",
    fileCookiePresent: Boolean(fileCookie),
    processCookiePresent: Boolean(processCookie),
    activeCookiePresent: Boolean(activeCookie),
    fileCookieLength: fileCookie.length,
    processCookieLength: processCookie.length,
    activeCookieLength: activeCookie.length,
    fileCookieHash: hashCookieValue(fileCookie),
    processCookieHash: hashCookieValue(processCookie),
    activeCookieHash: hashCookieValue(activeCookie),
    fileMatchesProcessEnv: Boolean(fileCookie) && Boolean(processCookie) && fileCookie === processCookie
  };
}

async function postJson(endpointPath, body) {
  const cookie = getRequestCookieHeader();
  if (!cookie) {
    const error = new Error("Server is missing MARKETECH_COOKIE.");
    error.status = 500;
    throw error;
  }

  const response = await fetch(`${API_BASE}${endpointPath}`, {
    method: "POST",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json;charset=UTF-8",
      Accept: "application/json, text/plain, */*",
      Cookie: cookie,
      Origin: "https://focus.marketech.com.au",
      Referer: "https://focus.marketech.com.au/"
    },
    body: JSON.stringify(body)
  });

  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const error = new Error(`Upstream API error (${response.status}).`);
    error.status = response.status;
    error.payload = parsed;
    throw error;
  }

  return parsed;
}

async function getJson(endpointPath) {
  const cookie = getRequestCookieHeader();
  if (!cookie) {
    const error = new Error("Server is missing MARKETECH_COOKIE.");
    error.status = 500;
    throw error;
  }
  const response = await fetch(`${API_BASE}${endpointPath}`, {
    method: "GET",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    headers: { Accept: "application/json, text/plain, */*", Cookie: cookie, Origin: "https://focus.marketech.com.au", Referer: "https://focus.marketech.com.au/" }
  });
  const text = await response.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { ok: response.ok, status: response.status, payload: parsed };
}

function getChartRangeConfig(intervalKey) {
  const normalized = String(intervalKey || "day").trim().toLowerCase();

  if (normalized === "minute") {
    return {
      intervalKey: "minute",
      label: "Minute",
      maxRangeLabel: "5D",
      interval: { Amount: 5, Basis: "Minute" },
      startOffsetMs: 5 * 24 * 60 * 60 * 1000
    };
  }

  if (normalized === "hour") {
    return {
      intervalKey: "hour",
      label: "Hour",
      maxRangeLabel: "14D",
      interval: { Amount: 1, Basis: "Hour" },
      startOffsetMs: 14 * 24 * 60 * 60 * 1000
    };
  }

  if (normalized === "day") {
    return {
      intervalKey: "day",
      label: "Day",
      maxRangeLabel: "3M",
      interval: { Amount: 1, Basis: "Day" },
      startOffsetMs: 91 * 24 * 60 * 60 * 1000,
      endSnap: "day"
    };
  }

  if (normalized === "month") {
    return {
      intervalKey: "month",
      label: "Month",
      maxRangeLabel: "3Y",
      interval: { Amount: 1, Basis: "Month" },
      startOffsetMs: 3 * 365 * 24 * 60 * 60 * 1000,
      endSnap: "month"
    };
  }

  const error = new Error(`Unsupported chart interval "${intervalKey}".`);
  error.status = 400;
  throw error;
}

function alignDateForChartEnd(date, endSnap) {
  const aligned = new Date(date.getTime());

  if (endSnap === "day") {
    aligned.setUTCHours(16, 0, 0, 0);
    return aligned;
  }

  if (endSnap === "week") {
    const day = aligned.getUTCDay();
    aligned.setUTCDate(aligned.getUTCDate() - day);
    aligned.setUTCHours(16, 0, 0, 0);
    return aligned;
  }

  if (endSnap === "month") {
    aligned.setUTCDate(1);
    aligned.setUTCMonth(aligned.getUTCMonth() + 1);
    aligned.setUTCDate(0);
    aligned.setUTCHours(16, 0, 0, 0);
    return aligned;
  }

  return aligned;
}

function parseTotmResult(result) {
  const ticker = normalizeSymbol(result?.symbol);
  const messages = Array.isArray(result?.payload?.Messages) ? result.payload.Messages : [];
  const latest = messages[0];

  if (!latest || typeof latest.Last !== "number") {
    return null;
  }

  let change = null;
  let changePercent = null;
  if (typeof latest.PreviousClose === "number") {
    change = latest.Last - latest.PreviousClose;
    changePercent = latest.PreviousClose !== 0 ? (change / latest.PreviousClose) * 100 : null;
  }

  return {
    ticker,
    companyName: companyNameFor(ticker),
    price: latest.Last,
    change,
    changePercent,
    delayedByMinutes: DELAY_MINUTES,
    sharesOutstanding: typeof latest.SharesOutstanding === "number" ? latest.SharesOutstanding : null,
    marketCap: typeof latest.SharesOutstanding === "number" ? latest.Last * latest.SharesOutstanding : null,
    priceTime: latest.LastTraded || null,
    candleTime: latest.TimeStamp || null,
    priceSourceMode: "totm"
  };
}

async function fetchContractDetailsForSymbol(symbol, options = {}) {
  const ticker = normalizeSymbol(symbol);
  const productType = productTypeFor(ticker, options.productType);
  const exchange = options.exchange ?? "XASX";
  const payload = await postJson("/contracts/get", {
    contractKey: { ProviderKey: "$", ProductType: productType, Exchange: exchange, Symbol: ticker }
  });
  const messages = Array.isArray(payload) ? payload : Array.isArray(payload?.Messages) ? payload.Messages : payload ? [payload] : [];
  const contract = messages.find((item) => normalizeSymbol(item?.Symbol) === ticker) || messages[0];
  if (!contract) {
    const error = new Error(`No contract details returned for ${ticker}.`);
    error.status = 404;
    throw error;
  }
  return {
    ticker,
    companyName: contract.Name || contract.DisplayName || companyNameFor(ticker),
    productType: contract.ProductType || productType,
    exchange: contract.Exchange || exchange,
    sector: contract.Sector || null,
    industry: contract.Industry || null,
    subIndustry: contract.SubIndustry || null
  };
}

function mapCandlesPayload(payload) {
  return Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.Messages)
      ? payload.Messages
      : [];
}

function calculateQuoteMetrics(candles, mode) {
  const latest = candles[candles.length - 1];
  let change = null;
  let changePercent = null;

  if (mode === "intraday" && typeof candles[0]?.Open === "number" && typeof latest?.Close === "number") {
    change = latest.Close - candles[0].Open;
    changePercent = candles[0].Open !== 0 ? (change / candles[0].Open) * 100 : null;
  } else if (candles.length >= 2 && typeof candles[candles.length - 2]?.Close === "number" && typeof latest?.Close === "number") {
    const previousClose = candles[candles.length - 2].Close;
    change = latest.Close - previousClose;
    changePercent = previousClose !== 0 ? (change / previousClose) * 100 : null;
  }

  return { latest, change, changePercent };
}

async function fetchCandlesForSymbol(symbol, interval, start, end, productTypeOverride, exchangeOverride) {
  const ticker = normalizeSymbol(symbol);
  const payload = await postJson("/candles/get", {
    contractKey: {
      ProviderKey: "$",
      ProductType: productTypeFor(ticker, productTypeOverride),
      // Some Focus instruments (commodities and benchmark bonds) deliberately
      // have no exchange. Preserve an explicit empty string rather than
      // silently converting it to the ASX default.
      Exchange: exchangeOverride ?? "XASX",
      Symbol: ticker
    },
    interval,
    start: toIso(start),
    end: toIso(end),
    options: {
      CompleteOnly: false
    }
  });

  return mapCandlesPayload(payload);
}

async function searchContracts() {
  const payload = await postJson("/contracts/search", {
    searchTerm: {
      Terms: [
        {
          Text: DEFAULT_SEARCH_PRODUCT_TYPE,
          Fields: "ProductType"
        }
      ]
    }
  });

  const raw = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.Messages)
      ? payload.Messages
      : [];

  return raw
    .filter((item) =>
      item &&
      item.Exchange === "XASX" &&
      item.ProductType === DEFAULT_SEARCH_PRODUCT_TYPE &&
      isValidSymbol(item.Symbol)
    )
    .map((item) => ({
      symbol: normalizeSymbol(item.Symbol),
      name: item.Name || null,
      productType: item.ProductType || DEFAULT_SEARCH_PRODUCT_TYPE,
      isPrimaryListing: Boolean(item.IsPrimaryListing)
    }));
}

async function lookupContract(symbol) {
  const ticker = normalizeSymbol(symbol);
  const payload = await postJson("/contracts/search", {
    searchTerm: {
      Terms: [{ Text: ticker, Fields: "Symbol" }]
    }
  });
  const raw = Array.isArray(payload) ? payload : Array.isArray(payload?.Messages) ? payload.Messages : [];
  const exactMatches = raw.filter((item) => item && normalizeSymbol(item.Symbol) === ticker);
  const preferred = exactMatches.find((item) => item.Exchange === "XASX") || exactMatches[0];
  if (!preferred) {
    const error = new Error(`No contract found for ${ticker}.`);
    error.status = 404;
    throw error;
  }
  return {
    symbol: ticker,
    name: preferred.Name || preferred.DisplayName || null,
    productType: preferred.ProductType || "Stock",
    exchange: preferred.Exchange || "XASX"
  };
}

async function fetchQuoteForSymbol(symbol, options = {}) {
  const ticker = normalizeSymbol(symbol);
  const productType = productTypeFor(ticker, options.productType);
  const totmPayload = await postJson("/totm/get", {
    contractKey: {
      ProviderKey: "$",
      ProductType: productType,
      Exchange: options.exchange ?? "XASX",
      Symbol: ticker
    },
    interval: {
      Basis: "Day",
      Amount: 1
    },
    version: 2
  });

  const totmQuote = parseTotmResult({
    symbol: ticker,
    payload: totmPayload
  });
  if (totmQuote || options.totmOnly) {
    return totmQuote;
  }

  const delayedEnd = new Date(Date.now() - DELAY_MINUTES * 60 * 1000);
  const attempts = [
    {
      mode: "intraday",
      interval: { Amount: 5, Basis: "Minute" },
      start: new Date(delayedEnd.getTime() - 24 * 60 * 60 * 1000),
      end: delayedEnd
    },
    {
      mode: "daily",
      interval: { Amount: 1, Basis: "Day" },
      start: new Date(delayedEnd.getTime() - 365 * 24 * 60 * 60 * 1000),
      end: delayedEnd
    },
    {
      mode: "weekly",
      interval: { Amount: 1, Basis: "Week" },
      start: new Date(delayedEnd.getTime() - 5 * 365 * 24 * 60 * 60 * 1000),
      end: delayedEnd
    }
  ];

  for (const attempt of attempts) {
    const candles = await fetchCandlesForSymbol(ticker, attempt.interval, attempt.start, attempt.end, productType, options.exchange);
    if (candles.length === 0) {
      continue;
    }

    const { latest, change, changePercent } = calculateQuoteMetrics(candles, attempt.mode);
    if (typeof latest?.Close !== "number") {
      continue;
    }

    return {
      ticker,
      companyName: companyNameFor(ticker),
      price: latest.Close,
      change,
      changePercent,
      delayedByMinutes: DELAY_MINUTES,
      priceTime: latest.LastTraded || null,
      candleTime: latest.TimeStamp || null,
      priceSourceMode: attempt.mode
    };
  }

  const error = new Error(`No quote data returned for ${ticker}.`);
  error.status = 404;
  throw error;
}

async function fetchQuotesBatch(symbols) {
  const uniqueSymbols = Array.from(new Set(symbols.map(normalizeSymbol).filter(Boolean)));
  const results = await Promise.allSettled(
    uniqueSymbols.map((symbol) => fetchQuoteForSymbol(symbol))
  );

  const authFailures = results.filter((result) =>
    result.status === "rejected" &&
    (result.reason?.status === 401 || result.reason?.status === 403)
  ).length;

  if (authFailures > 0 && authFailures === results.length) {
    const error = new Error(`Quote batch auth failure (${authFailures}/${results.length}).`);
    error.status = 401;
    error.isAuthFailure = true;
    throw error;
  }

  return results
    .filter((result) => result.status === "fulfilled" && result.value)
    .map((result) => result.value);
}

function mapChartCandles(candles) {
  return candles
    .filter((candle) =>
      candle &&
      candle.TimeStamp &&
      typeof candle.Open === "number" &&
      typeof candle.High === "number" &&
      typeof candle.Low === "number" &&
      typeof candle.Close === "number"
    )
    .map((candle) => ({
      time: candle.TimeStamp,
      open: candle.Open,
      high: candle.High,
      low: candle.Low,
      close: candle.Close,
      volume: candle.Volume ?? null,
      trades: candle.Trades ?? null,
      lastTraded: candle.LastTraded || null
    }));
}

async function fetchChartForSymbol(symbol, intervalKey = "day", options = {}) {
  const ticker = normalizeSymbol(symbol);
  const config = getChartRangeConfig(intervalKey);
  const rawEnd = new Date(Date.now() - DELAY_MINUTES * 60 * 1000);
  const end = alignDateForChartEnd(rawEnd, config.endSnap);
  const start = new Date(end.getTime() - config.startOffsetMs);
  const candles = await fetchCandlesForSymbol(
    ticker,
    config.interval,
    start,
    end,
    productTypeFor(ticker, options.productType),
    options.exchange
  );
  const chartCandles = mapChartCandles(candles);

  if (chartCandles.length === 0) {
    const error = new Error(`No chart data returned for ${ticker}.`);
    error.status = 404;
    throw error;
  }

  return {
    ticker,
    intervalKey: config.intervalKey,
    label: config.label,
    maxRangeLabel: config.maxRangeLabel,
    interval: config.interval,
    delayedByMinutes: DELAY_MINUTES,
    candles: chartCandles
  };
}

async function fetchChartsBatch(symbols, intervalKey) {
  const uniqueSymbols = Array.from(new Set(symbols.map(normalizeSymbol).filter(Boolean)));
  const results = await Promise.allSettled(
    uniqueSymbols.map((symbol) => fetchChartForSymbol(symbol, intervalKey))
  );

  const authFailures = results.filter((result) =>
    result.status === "rejected" &&
    (result.reason?.status === 401 || result.reason?.status === 403)
  ).length;

  if (authFailures > 0 && authFailures === results.length) {
    const error = new Error(`Chart batch auth failure (${authFailures}/${results.length}).`);
    error.status = 401;
    error.isAuthFailure = true;
    throw error;
  }

  return results
    .filter((result) => result.status === "fulfilled" && result.value)
    .map((result) => result.value);
}

module.exports = {
  fetchQuoteForSymbol,
  fetchQuotesBatch,
  fetchChartsBatch,
  fetchChartForSymbol,
  fetchContractDetailsForSymbol,
  getChartRangeConfig,
  searchContracts,
  lookupContract,
  postJson,
  getJson,
  getCookieDiagnostics,
  CONTRACT_TYPES
};
