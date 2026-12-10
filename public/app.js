/* StockPeg dashboard — vanilla JS, no build step. */
const $ = (s) => document.querySelector(s);

const fmtUsd = (n, dp = 2) =>
  n == null ? "n/a" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
const fmtBps = (n) => (n >= 0 ? "+" : "") + Number(n).toFixed(1) + " bps";
const badge = (v) => `<span class="badge ${v.toLowerCase()}">${v}</span>`;

async function loadBoard() {
  const res = await fetch("/api/watchlist");
  const data = await res.json();
  $("#mode").textContent = "Mode: " + (data.mode ?? "unknown");
  $("#updated").textContent = data.updatedAt ? "updated " + new Date(data.updatedAt).toLocaleString() : "not yet scanned";
  const body = $("#board-body");
  if (!data.rows || data.rows.length === 0) {
    body.innerHTML = `<tr><td colspan="8">No data yet — the watchdog is scanning. Try Refresh in a few seconds.</td></tr>`;
    return;
  }
  body.innerHTML = data.rows
    .map((r) => {
      const cls = r.worstBps > 0 ? "bps-pos" : r.worstBps < 0 ? "bps-neg" : "";
      return `<tr data-mint="${r.mint}">
        <td><strong>${r.symbol}</strong><br><span class="hint">${r.name}</span></td>
        <td class="num">${fmtUsd(r.referencePriceUsd, 4)}</td>
        <td>${r.worstPool ?? "—"}</td>
        <td class="num ${cls}">${fmtBps(r.worstBps)}</td>
        <td>${badge(r.verdict)}</td>
        <td>${r.cheapestPool ?? "—"}</td>
        <td class="num">${r.crossPoolSpreadBps != null ? fmtBps(r.crossPoolSpreadBps) : "—"}</td>
        <td class="num">${fmtUsd(r.volume24hUsd, 0)}</td>
      </tr>`;
    })
    .join("");
  body.querySelectorAll("tr[data-mint]").forEach((tr) =>
    tr.addEventListener("click", () => showDetail(tr.dataset.mint)),
  );
}

async function loadBriefs() {
  const res = await fetch("/api/briefs");
  const data = await res.json();
  const ul = $("#briefs");
  if (!data.briefs || data.briefs.length === 0) {
    ul.innerHTML = "<li>No briefs yet — briefs appear when a token crosses its alert threshold (or run <code>npm run cli -- brief &lt;mint&gt;</code>).</li>";
    return;
  }
  ul.innerHTML = data.briefs
    .map((f) => `<li><a href="/api/briefs/${encodeURIComponent(f)}" target="_blank" rel="noopener">${f}</a></li>`)
    .join("");
}

async function showDetail(mint) {
  const sec = $("#detail-section");
  sec.hidden = false;
  $("#detail").innerHTML = "Scanning live…";
  const res = await fetch(`/api/scan/${encodeURIComponent(mint)}`);
  const data = await res.json();
  if (data.error) {
    $("#detail").innerHTML = `<p>Live scan failed: ${data.error}</p>`;
    return;
  }
  const p = data.parity;
  const s = data.snapshot;
  $("#detail-title").textContent = `${p.symbol} — ${p.name}`;
  const rows = p.pools
    .map((d) => {
      const cls = d.bps > 0 ? "bps-pos" : d.bps < 0 ? "bps-neg" : "";
      return `<tr><td><a href="${d.pool.url}" target="_blank" rel="noopener">${d.pool.name}</a></td><td>${d.pool.dex}</td><td class="num">${fmtUsd(d.pool.priceUsd, 4)}</td><td class="num ${cls}">${fmtBps(d.bps)}</td><td class="num">${fmtUsd(d.pool.reserveUsd, 0)}</td></tr>`;
    })
    .join("");
  const excluded = p.excludedPools
    .map((d) => `<tr><td>${d.pool.name}</td><td>${d.pool.dex}</td><td colspan="3">excluded: ${d.excludeReason}</td></tr>`)
    .join("");
  $("#detail").innerHTML = `
    <p>Mode: <strong>${p.mode}</strong> · ${p.referenceLabel}: <strong>${fmtUsd(p.referencePriceUsd, 4)}</strong> ·
    verdict ${badge(p.verdict)} · 24h volume ${fmtUsd(s.volume24hUsd, 0)} ·
    <a href="${s.sourceUrl}" target="_blank" rel="noopener">GeckoTerminal</a></p>
    <table><thead><tr><th>Pool</th><th>DEX</th><th>Price</th><th>Dislocation</th><th>Reserve</th></tr></thead>
    <tbody>${rows}${excluded}</tbody></table>
    ${data.mintInfo ? `<p class="hint">On-chain supply: ${Number(data.mintInfo.supplyUi).toLocaleString()} ${p.symbol} · mint authority: ${data.mintInfo.mintAuthority ?? "none"} · freeze authority: ${data.mintInfo.freezeAuthority ?? "none"} (Solana RPC)</p>` : ""}`;
  const actionUrl = `${location.origin}/api/actions/arb/${mint}`;
  const dir = p.worstBps < 0 ? "buy" : "sell";
  $("#blink-desc").textContent =
    `Worst dislocation ${fmtBps(p.worstBps)} — suggested action: ${dir === "buy" ? "buy the discount" : "sell the premium"} via Jupiter. ` +
    `The Action builds the swap for your wallet to sign; StockPeg never holds keys.`;
  const link = $("#blink-link");
  link.href = actionUrl;
  link.textContent = actionUrl;
  // Latest brief for this token, if any.
  const briefsRes = await fetch("/api/briefs");
  const briefs = await briefsRes.json();
  const mine = (briefs.briefs || []).find((f) => f.toLowerCase().includes(p.symbol.toLowerCase()));
  if (mine) {
    const b = await fetch(`/api/briefs/${encodeURIComponent(mine)}`);
    $("#brief").textContent = await b.text();
  } else {
    $("#brief").textContent = "No brief for this token yet.";
  }
  sec.scrollIntoView({ behavior: "smooth" });
}

$("#refresh").addEventListener("click", loadBoard);
loadBoard();
loadBriefs();
