const WATCHLIST_KEY = "stock_agent_watchlist";
const API_KEY_STORAGE = "stock_agent_gemini_key";
const GEMINI_MODEL = "gemini-3.5-flash-lite"; // Fast, low-cost Gemini model

// DOM Elements
const tickerInput = document.getElementById("tickerInput");
const startDateInput = document.getElementById("startDate");
const endDateInput = document.getElementById("endDate");
const analyzeBtn = document.getElementById("analyzeBtn");
const statusBar = document.getElementById("statusBar");
const watchlistContainer = document.getElementById("watchlistContainer");

// Modal Elements
const apiModal = document.getElementById("apiModal");
const apiKeyInput = document.getElementById("apiKeyInput");
document.getElementById("settingsBtn").onclick = () => {
  apiKeyInput.value = localStorage.getItem(API_KEY_STORAGE) || "";
  apiModal.classList.remove("hidden");
};
document.getElementById("closeModalBtn").onclick = () => apiModal.classList.add("hidden");
document.getElementById("saveKeyBtn").onclick = () => {
  localStorage.setItem(API_KEY_STORAGE, apiKeyInput.value.trim());
  apiModal.classList.add("hidden");
};

// Default date range: Last 3 months (90 days)
function initDates() {
  const today = new Date();
  const past = new Date();
  past.setDate(today.getDate() - 90);
  endDateInput.value = today.toISOString().split("T")[0];
  startDateInput.value = past.toISOString().split("T")[0];
}

// --- Watchlist Management (localStorage) ---
function getWatchlist() {
  return JSON.parse(localStorage.getItem(WATCHLIST_KEY) || "[]");
}

function saveToWatchlist(ticker) {
  let list = getWatchlist();
  if (!list.includes(ticker)) {
    list.unshift(ticker);
    localStorage.setItem(WATCHLIST_KEY, JSON.stringify(list));
    renderWatchlist();
  }
}

function removeFromWatchlist(ticker, e) {
  e.stopPropagation();
  const list = getWatchlist().filter((t) => t !== ticker);
  localStorage.setItem(WATCHLIST_KEY, JSON.stringify(list));
  renderWatchlist();
}

function renderWatchlist() {
  const list = getWatchlist();
  watchlistContainer.innerHTML = list.length
    ? ""
    : '<span class="muted">No stocks saved yet. Search one below!</span>';

  list.forEach((ticker) => {
    const chip = document.createElement("div");
    chip.className = "chip";
    chip.innerHTML = `<span>${ticker}</span><span class="remove" title="Remove">×</span>`;
    chip.onclick = () => {
      tickerInput.value = ticker;
      runAnalysis();
    };
    chip.querySelector(".remove").onclick = (e) => removeFromWatchlist(ticker, e);
    watchlistContainer.appendChild(chip);
  });
}

// --- CORS Proxy Fetcher ---
async function fetchWithProxy(targetUrl) {
  const proxies = [
    `https://api.allorigins.win/raw?url=${encodeURIComponent(targetUrl)}`,
    `https://corsproxy.io/?${encodeURIComponent(targetUrl)}`
  ];
  for (const proxyUrl of proxies) {
    try {
      const res = await fetch(proxyUrl);
      if (res.ok) return await res.text();
    } catch (err) {
      console.warn("Proxy failed, trying fallback...", err);
    }
  }
  throw new Error("Could not fetch data through CORS proxy.");
}

// --- 1. Fetch Stock & S&P 500 Price Data (Yahoo Finance) ---
async function fetchPriceData(symbol, startStr, endStr) {
  const p1 = Math.floor(new Date(startStr).getTime() / 1000);
  const p2 = Math.floor(new Date(endStr).getTime() / 1000) + 86400;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d`;

  const text = await fetchWithProxy(url);
  const json = JSON.parse(text);
  const result = json.chart?.result?.[0];
  if (!result) throw new Error(`No price data found for ${symbol}`);

  const closes = result.indicators.quote[0].close.filter((v) => v !== null);
  const latest = closes[closes.length - 1];
  const prevDay = closes.length > 1 ? closes[closes.length - 2] : latest;
  const startPrice = closes[0];

  return {
    symbol: result.meta.symbol,
    currency: result.meta.currency || "USD",
    latest: latest.toFixed(2),
    dailyPct: (((latest - prevDay) / prevDay) * 100).toFixed(2),
    periodPct: (((latest - startPrice) / startPrice) * 100).toFixed(2)
  };
}

// --- 2. Fetch Google News RSS with Date Chunking ---
async function fetchNewsChunked(ticker, startStr, endStr) {
  const start = new Date(startStr);
  const end = new Date(endStr);
  const chunkDays = 14; // Split into 2-week windows to bypass the ~100 article RSS cap
  const allArticles = [];
  const seenTitles = new Set();

  let curr = new Date(start);
  while (curr < end) {
    let next = new Date(curr);
    next.setDate(next.getDate() + chunkDays);
    if (next > end) next = new Date(end);

    const after = curr.toISOString().split("T")[0];
    const before = next.toISOString().split("T")[0];
    setStatus(`Fetching Google News (${after} to ${before})...`);

    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(ticker + " stock")}+after:${after}+before:${before}&hl=en-US&gl=US&ceid=US:en`;

    try {
      const xmlText = await fetchWithProxy(rssUrl);
      const doc = new DOMParser().parseFromString(xmlText, "text/xml");
      const items = doc.querySelectorAll("item");

      items.forEach((item) => {
        const title = item.querySelector("title")?.textContent || "";
        const link = item.querySelector("link")?.textContent || "#";
        const pubDate = item.querySelector("pubDate")?.textContent || "";
        const source = item.querySelector("source")?.textContent || "News";

        if (title && !seenTitles.has(title)) {
          seenTitles.add(title);
          allArticles.push({ title, link, pubDate: new Date(pubDate), source });
        }
      });
    } catch (e) {
      console.warn(`Skipped chunk ${after}-${before}`, e);
    }

    curr = next;
  }

  return allArticles.sort((a, b) => b.pubDate - a.pubDate);
}

// --- 3. Ask Gemini AI "Why is it moving?" ---
async function analyzeWithGemini(ticker, stockData, spData, articles, apiKey) {
  const headlines = articles
    .slice(0, 120) // Cap to top 120 most recent headlines for speed
    .map((a) => `- [${a.pubDate.toISOString().split("T")[0]}] ${a.title}`)
    .join("\n");

  const prompt = `You are a concise, objective financial research analyst.
Stock: ${ticker}
Latest Price: ${stockData.latest} ${stockData.currency}
1-Day Change: ${stockData.dailyPct}% | Selected Period Change: ${stockData.periodPct}%
S&P 500 Benchmark -> 1-Day Change: ${spData.dailyPct}% | Selected Period Change: ${spData.periodPct}%

Recent News Headlines:
${headlines || "No headlines found."}

Task:
1. Explain clearly WHY ${ticker} is rising or falling based on the headlines and how it compares to the broader S&P 500 (is it company-specific or a broader market move?).
2. List the top 3-5 key catalysts/events from this date range in bullet points.
3. IMPORTANT: If the headlines do not show a clear reason for a price move, explicitly state "No clear company-specific news found" rather than guessing.`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
  });

  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error?.message || "Gemini API request failed.");
  }

  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text || "No response from AI.";
}

// --- UI Helpers ---
function setStatus(msg) {
  statusBar.textContent = msg;
  statusBar.classList.remove("hidden");
}

function renderPriceCard(data, titleEl, priceEl, changeEl, periodEl, label) {
  titleEl.textContent = label;
  priceEl.textContent = `$${data.latest}`;
  const isUp = parseFloat(data.dailyPct) >= 0;
  changeEl.textContent = `${isUp ? "+" : ""}${data.dailyPct}% (1D)`;
  changeEl.className = `badge ${isUp ? "up" : "down"}`;
  periodEl.textContent = `Selected range: ${parseFloat(data.periodPct) >= 0 ? "+" : ""}${data.periodPct}%`;
}

// --- Main Workflow ---
async function runAnalysis() {
  const ticker = tickerInput.value.trim().toUpperCase();
  const startStr = startDateInput.value;
  const endStr = endDateInput.value;
  const apiKey = localStorage.getItem(API_KEY_STORAGE);

  if (!ticker) return alert("Please enter a stock ticker (e.g., NVDA).");
  if (!apiKey) {
    apiModal.classList.remove("hidden");
    return;
  }

  analyzeBtn.disabled = true;
  saveToWatchlist(ticker);

  try {
    setStatus(`Fetching price data for ${ticker} and S&P 500...`);
    const [stockData, spData] = await Promise.all([
      fetchPriceData(ticker, startStr, endStr),
      fetchPriceData("^GSPC", startStr, endStr)
    ]);

    renderPriceCard(stockData, document.getElementById("stockTitle"), document.getElementById("stockPrice"), document.getElementById("stockChange"), document.getElementById("periodChange"), ticker);
    renderPriceCard(spData, { textContent: "" }, document.getElementById("spPrice"), document.getElementById("spChange"), document.getElementById("spPeriodChange"), "S&P 500");
    document.getElementById("priceSection").classList.remove("hidden");

    const articles = await fetchNewsChunked(ticker, startStr, endStr);
    document.getElementById("newsCount").textContent = articles.length;
    document.getElementById("newsList").innerHTML = articles
      .map((a) => `<li><a href="${a.link}" target="_blank">${a.title}</a><div class="news-meta">${a.source} • ${a.pubDate.toLocaleDateString()}</div></li>`)
      .join("");
    document.getElementById("newsSection").classList.remove("hidden");

    setStatus("Analyzing catalysts with Gemini AI...");
    const aiText = await analyzeWithGemini(ticker, stockData, spData, articles, apiKey);
    document.getElementById("aiOutput").textContent = aiText;
    document.getElementById("aiSection").classList.remove("hidden");

    statusBar.classList.add("hidden");
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  } finally {
    analyzeBtn.disabled = false;
  }
}

analyzeBtn.onclick = runAnalysis;
tickerInput.addEventListener("keypress", (e) => { if (e.key === "Enter") runAnalysis(); });

initDates();
renderWatchlist();
