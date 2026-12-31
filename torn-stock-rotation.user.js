// ==UserScript==
// @name         Torn Stock Rotation (40-day mean reversion + profit log)
// @namespace    itaporarox.torn
// @version      2.4.0
// @description  40-day mean-reversion ranking for rotating Torn stocks + automatic log of your buys/sells and profit. Never buys or sells on its own.
// @match        https://www.torn.com/page.php?sid=stocks*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @connect      tornsy.com
// @connect      api.torn.com
// @connect      raw.githubusercontent.com
// @updateURL    https://raw.githubusercontent.com/itaporarox/torn-scripts/main/torn-stock-rotation.user.js
// @downloadURL  https://raw.githubusercontent.com/itaporarox/torn-scripts/main/torn-stock-rotation.user.js
// @run-at       document-idle
// ==/UserScript==

/*
 * STRATEGY (tested on 5.5 years of tornsy data, incl. 1 out-of-sample year):
 *   Every 5 days, hold the K stocks (default 3) whose price is FURTHEST BELOW their own
 *   40-day mean (in standard deviations). Sell the ones that dropped out of the top K.
 *   Simulated result: ~20–29%/year, max drawdown ~2%. NOT a guarantee.
 *
 * TORN RULES COMPLIANCE
 * - No requests to www.torn.com. Only reads/edits the DOM of the stocks page you have open.
 * - Buying/selling is 100% manual, through Torn's normal interface.
 * - api.torn.com: user→stocks every 60s ONLY while this page is open and visible
 *   (to detect your buys/sells), and torn→stocks once a day (id→acronym map). Allowed.
 * - tornsy.com (external, public, no key): current prices and daily history.
 *   None of your data and never your key is sent there.
 * - raw.githubusercontent.com: every 6h the script downloads its own file (plain GET, nothing sent)
 *   only to read the @version line and show an "update available" link.
 */

(function () {
  'use strict';

  // ───────────── Config ─────────────
  const TORNSY = 'https://tornsy.com/api';
  const N_DAYS = 40;               // mean window
  const ROTATE_DAYS = 5;           // days between rotations
  const HIST_CACHE_H = 6;          // daily history cache (hours)
  const POLL_MS = 60000;           // refresh while the page is open
  const SELL_FEE = 0.001;          // Torn sell fee (0.1%)
  const PI_RATE = 800000 / 1.66e9; // private island: daily yield per $ (comparison)
  const SCRIPT_VERSION = '2.4.0';  // keep equal to @version
  const UPDATE_URL = 'https://raw.githubusercontent.com/itaporarox/torn-scripts/main/torn-stock-rotation.user.js';
  const UPDATE_CHECK_MS = 6 * 3600 * 1000;
  const LOG = (...a) => console.log('[StockRotation]', ...a);
  const ERR = (...a) => console.error('[StockRotation]', ...a);

  const cfg = {
    get k() { return GM_getValue('k', 3); },
    get apiKey() { return GM_getValue('apiKey', ''); },
    get budget() { return GM_getValue('budget', 0); },            // total $ for the rotation
    get reserved() { return GM_getValue('reserved', {}); },   // { ACR: benefit-block shares (excluded) }
  };

  // ───────────── Style ─────────────
  GM_addStyle(`
    #tsr{background:#1e1e1e;color:#ddd;border:1px solid #444;border-radius:6px;margin:8px 0 12px;padding:8px;font:12px/1.4 Arial,sans-serif}
    #tsr h3{margin:0 0 6px;font-size:14px;color:#fff}
    #tsr h4{margin:10px 0 4px;font-size:13px;color:#fff}
    #tsr button{background:#3a3a3a;color:#fff;border:1px solid #555;border-radius:4px;padding:4px 10px;margin:0 4px 4px 0;cursor:pointer}
    #tsr button:hover{background:#4a4a4a}
    #tsr input,#tsr textarea{background:#111;color:#ddd;border:1px solid #555;border-radius:4px;padding:3px 6px}
    #tsr .box{display:none;margin:4px 0;padding:6px;border:1px dashed #555;border-radius:4px}
    #tsr .wrap{overflow-x:auto;max-width:100%}
    #tsr table.t{border-collapse:collapse;width:100%}
    #tsr table.t th{background:#2b2b2b;white-space:nowrap}
    #tsr table.t th,#tsr table.t td{border-bottom:1px solid #333;padding:3px 5px;text-align:right;white-space:nowrap}
    #tsr table.t td:first-child,#tsr table.t th:first-child{text-align:left}
    #tsr .up{color:#5fd35f}#tsr .down{color:#ff6b6b}#tsr .mut{color:#888}
    #tsr .top{background:#1f3d1f}
    #tsr .tag{border-radius:3px;padding:1px 5px;font-weight:bold}
    #tsr .buy{background:#1f4d1f;color:#9f9}#tsr .sell{background:#5a1f1f;color:#f99}#tsr .keep{background:#333;color:#ccc}
    #tsr .banner{padding:6px;border-radius:4px;margin:6px 0;background:#2a2a10;border:1px solid #665}
    #tsr .act{margin-top:6px;padding:5px 0;border-top:1px solid #444;display:flex;flex-wrap:wrap;align-items:center;gap:6px}
    #tsr .act .go{margin-left:auto;background:#2d5a2d;border-color:#4a8a4a;font-weight:bold}
    #tsr .kpi{display:inline-block;margin:0 14px 6px 0}#tsr .kpi b{display:block;font-size:14px;color:#fff}
  `);

  // ───────────── Utils ─────────────
  const $ = (s) => document.querySelector(s);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmt = (n, d = 2) => (n == null || !isFinite(n) ? '—' : n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
  const money = (n) => {
    if (n == null || !isFinite(n)) return '—';
    const a = Math.abs(n), s = n < 0 ? '-' : '';
    if (a >= 1e9) return `${s}$${fmt(a / 1e9, 2)}b`;
    if (a >= 1e6) return `${s}$${fmt(a / 1e6, 2)}m`;
    if (a >= 1e3) return `${s}$${fmt(a / 1e3, 0)}k`;
    return `${s}$${fmt(a, 0)}`;
  };
  const cls = (n) => (n >= 0 ? 'up' : 'down');
  const setStatus = (t) => { const e = $('#tsr-status'); if (e) e.textContent = t; };

  function getJSON(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, timeout: 20000,
        onload: (r) => { try { resolve(JSON.parse(r.responseText)); } catch { reject(new Error(`Invalid JSON (${r.status}) ${url.split('?')[0]}`)); } },
        onerror: () => reject(new Error('Network error: ' + url.split('?')[0])),
        ontimeout: () => reject(new Error('Timeout: ' + url.split('?')[0])),
      });
    });
  }

  // ───────────── Data: tornsy ─────────────
  async function fetchPrices() {
    const j = await getJSON(`${TORNSY}/stocks`);
    if (!j || !Array.isArray(j.data)) throw new Error('Unexpected tornsy /stocks response');
    const out = {};
    for (const s of j.data) {
      const acr = String(s.stock).toUpperCase(), p = parseFloat(s.price);
      if (acr !== 'TCSE' && isFinite(p) && p > 0) out[acr] = { price: p, name: s.name };
    }
    return out;
  }

  async function fetchDaily(acr) {
    const key = 'd1_' + acr, c = GM_getValue(key, null);
    if (c && Date.now() - c.t < HIST_CACHE_H * 3600000) return c.closes;
    const from = Math.floor(Date.now() / 1000) - (N_DAYS + 15) * 86400;
    const j = await getJSON(`${TORNSY}/${acr.toLowerCase()}?interval=d1&from=${from}&limit=200`);
    if (!j || !Array.isArray(j.data)) throw new Error('Unexpected history: ' + acr);
    // d1 rows: [ts, open, high, low, close, total_shares]; drop today's (incomplete) candle
    const today = Math.floor(Date.now() / 86400000) * 86400;
    const closes = j.data.sort((a, b) => a[0] - b[0]).filter((r) => r[0] < today).map((r) => +r[4]).filter((x) => x > 0);
    GM_setValue(key, { t: Date.now(), closes });
    await sleep(200);
    return closes;
  }

  // z = distance of current price from the 40d mean, in std devs (log scale, same as the backtest)
  function zScore(closes, price) {
    const w = closes.slice(-(N_DAYS - 1)).concat([price]).map(Math.log);
    if (w.length < N_DAYS) return null;
    const m = w.reduce((a, b) => a + b, 0) / w.length;
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / w.length);
    return sd > 0 ? (w[w.length - 1] - m) / sd : 0;
  }

  // ───────────── Data: Torn API (fail-closed) ─────────────
  async function tornApi(path) {
    const key = cfg.apiKey;
    if (!/^[A-Za-z0-9]{16}$/.test(key)) return null;
    if (GM_getValue('keyBlocked', false)) { setStatus('Key blocked after a permanent error. Save the key again in ⚙ to retry.'); return null; }
    if (Date.now() < GM_getValue('rateUntil', 0)) return null;
    const j = await getJSON(`https://api.torn.com/${path}&key=${key}&comment=StockRotation`);
    if (j && j.error) {
      const { code, error } = j.error;
      ERR(`Torn API error ${code}: ${error}`);
      if ([2, 10, 13, 18].includes(code)) { GM_setValue('keyBlocked', true); stopPolling(); }
      if (code === 5) { const d = new Date(); d.setSeconds(60, 0); GM_setValue('rateUntil', d.getTime()); }
      if (code === 22 || code === 23) ERR('API version changed for this selection — the script needs an update.');
      setStatus(`Torn API: error ${code} (${error}).`);
      return null;
    }
    return j;
  }

  async function idMap() {
    const c = GM_getValue('idMap', null);
    if (c && Date.now() - c.t < 86400000) return c.map;
    const j = await tornApi('torn/?selections=stocks');
    if (!j || typeof j.stocks !== 'object' || !j.stocks) return c ? c.map : null;
    const map = {};
    for (const [id, s] of Object.entries(j.stocks)) if (s && s.acronym) map[id] = String(s.acronym).toUpperCase();
    GM_setValue('idMap', { t: Date.now(), map });
    return map;
  }

  // Returns { ACR: { shares, cost } } — everything you own (incl. benefit blocks)
  async function fetchHoldings() {
    const j = await tornApi('user/?selections=stocks');
    if (!j || typeof j.stocks !== 'object' || j.stocks === null) return null;
    const map = await idMap(); if (!map) return null;
    const out = {};
    for (const s of Object.values(j.stocks)) {
      const acr = map[s.stock_id]; if (!acr) continue;
      let sh = 0, cost = 0;
      for (const t of Object.values(s.transactions || {})) { sh += +t.shares || 0; cost += (+t.shares || 0) * (+t.bought_price || 0); }
      const total = +s.total_shares || sh;
      if (total > 0) out[acr] = { shares: total, cost: sh === total ? cost : (sh > 0 ? cost / sh * total : 0) };
    }
    return out;
  }

  // ───────────── Profit log (local ledger) ─────────────
  // Only the "rotation" part counts: total shares − reserved shares (benefit blocks).
  // Buy detected  → cost = increase in total cost reported by the API (exact buy price).
  // Sell detected → proceeds = shares sold × price when detected × (1 − 0.1%);
  //                 cost = previous average price. If detection is late (page closed), marked "approx".
  const LEDGER_KEY = 'ledger_v3'; // new key: older versions mixed in old lots' prices, so we start clean
  const emptyLedger = () => ({ pos: {}, raw: {}, events: [], start: null, lastSeen: 0, lastRotation: 0, rot: null, snaps: [] });
  const L = {
    get: () => Object.assign(emptyLedger(), GM_getValue(LEDGER_KEY, {})),
    set: (l) => GM_setValue(LEDGER_KEY, l),
  };

  // Rotation shares of a stock = what you own − benefit-block shares
  const stratShares = (acr, h) => Math.max((h[acr] ? h[acr].shares : 0) - Math.min(cfg.reserved[acr] || 0, h[acr] ? h[acr].shares : 0), 0);

  // Start tracking from what you have now, at today's price (zero profit, no fake trades)
  function baseline(led, hold, prices) {
    led.pos = {};
    for (const acr of Object.keys(hold)) {
      const sh = stratShares(acr, hold), pr = prices[acr] && prices[acr].price;
      if (sh > 0 && pr) led.pos[acr] = { shares: sh, cost: sh * pr };
    }
    led.raw = hold; led.lastSeen = Date.now();
    led.start = Object.keys(led.pos).length ? (led.start || Date.now()) : null;
  }

  // The ledger keeps its OWN cost for rotation shares, so old lots / benefit blocks never leak in.
  // Buy  → cost = exact price of the new lot (from the change in the API's total cost for that stock).
  // Sell → proceeds = shares × price when noticed × (1 − 0.1%); cost removed at the ledger's average.
  function reconcile(hold, prices) {
    const led = L.get(), now = Date.now();
    if (!led.lastSeen) { baseline(led, hold, prices); L.set(led); return; }
    const approx = now - led.lastSeen > 3 * POLL_MS;
    let changed = false;
    for (const acr of new Set([...Object.keys(led.pos), ...Object.keys(hold)])) {
      const p = led.pos[acr] || { shares: 0, cost: 0 }, want = stratShares(acr, hold), d = want - p.shares;
      if (Math.abs(d) < 1) continue;
      const price = (prices[acr] && prices[acr].price) || 0;
      if (d > 0) {
        const rPrev = led.raw[acr] || { shares: 0, cost: 0 }, rNow = hold[acr] || { shares: 0, cost: 0 };
        const dRaw = rNow.shares - rPrev.shares, dCost = rNow.cost - rPrev.cost;
        const lotPrice = dRaw > 0 && dCost > 0 ? dCost / dRaw : price;
        const cost = d * lotPrice;
        led.events.push({ t: now, acr, type: 'buy', shares: d, price: lotPrice, value: cost });
        led.pos[acr] = { shares: p.shares + d, cost: p.cost + cost };
      } else {
        const sold = -d, avg = p.shares ? p.cost / p.shares : price, proceeds = sold * price * (1 - SELL_FEE);
        led.events.push({ t: now, acr, type: 'sell', shares: sold, price, value: proceeds, pnl: proceeds - sold * avg, approx });
        const left = p.shares - sold;
        if (left >= 1) led.pos[acr] = { shares: left, cost: avg * left }; else delete led.pos[acr];
      }
      changed = true;
    }
    if (!led.start && Object.keys(led.pos).length) led.start = now;
    led.raw = hold; led.lastSeen = now;
    // one snapshot per day for the chart
    const day = new Date().toISOString().slice(0, 10), st = stats(led, prices);
    const snap = { day, invested: st.invested, value: st.value, realized: st.realized };
    if (led.snaps.length && led.snaps[led.snaps.length - 1].day === day) led.snaps[led.snaps.length - 1] = snap; else led.snaps.push(snap);
    L.set(led);
    if (changed) LOG('Trades detected and logged');
  }

  function stats(led, prices) {
    let invested = 0, value = 0;
    for (const [acr, p] of Object.entries(led.pos || {})) {
      invested += p.cost;
      const pr = prices[acr] && prices[acr].price;
      value += pr ? p.shares * pr * (1 - SELL_FEE) : p.cost;
    }
    const realized = led.events.filter((e) => e.type === 'sell').reduce((a, e) => a + (e.pnl || 0), 0);
    const unreal = value - invested, total = realized + unreal;
    const days = led.start ? (Date.now() - led.start) / 86400000 : null;
    return { invested, value, realized, unreal, total, days, perDay: days && days >= 1 ? total / days : null };
  }

  function exportCSV() {
    const led = L.get();
    const rows = [['date', 'stock', 'type', 'shares', 'price', 'value', 'realized_profit', 'approx']];
    for (const e of led.events) rows.push([new Date(e.t).toISOString(), e.acr, e.type, e.shares, e.price.toFixed(2), e.value.toFixed(0), e.pnl != null ? e.pnl.toFixed(0) : '', e.approx ? 'yes' : '']);
    rows.push([]); rows.push(['day', 'invested', 'current_value', 'realized_profit_cum']);
    for (const s of led.snaps) rows.push([s.day, s.invested.toFixed(0), s.value.toFixed(0), s.realized.toFixed(0)]);
    const blob = new Blob([rows.map((r) => r.join(',')).join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `torn-stocks-history-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove(); // local download, no network
  }

  // ───────────── Update notice ─────────────
  const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
  function renderUpdate() {
    const latest = (GM_getValue('upd', {}) || {}).latest, box = $('#tsr-upd');
    if (!box) return;
    box.innerHTML = latest && newer(latest, SCRIPT_VERSION)
      ? `<a href="${UPDATE_URL}" target="_blank" rel="noopener" class="banner" style="display:block;color:#ffd866;text-decoration:none">⬆ Update available: v${latest} (you have v${SCRIPT_VERSION}) — tap to update</a>` : '';
  }
  function checkUpdate() {
    const c = GM_getValue('upd', {}) || {};
    renderUpdate();
    if (c.at && Date.now() - c.at < UPDATE_CHECK_MS) return;
    GM_setValue('upd', { at: Date.now(), latest: c.latest || '' }); // remember the attempt even if it fails
    GM_xmlhttpRequest({
      method: 'GET', url: UPDATE_URL + '?t=' + Date.now(), timeout: 15000,
      onload: (r) => {
        const m = /@version\s+([0-9.]+)/.exec(r.responseText || '');
        if (m) { GM_setValue('upd', { at: Date.now(), latest: m[1] }); renderUpdate(); }
      },
      onerror: () => ERR('Update check failed'),
    });
  }

  // ───────────── UI ─────────────
  function panelHTML() {
    return `
      <h3>📈 Stock Rotation <span class="mut" style="font-size:11px">v${SCRIPT_VERSION}</span></h3>
      <div id="tsr-upd"></div>
      <button id="tsr-run">Refresh ranking</button>
      <button data-box="tsr-cfg">⚙ Config</button>
      <button data-box="tsr-hist">📒 History</button>
      <button data-box="tsr-rank">Full ranking</button>
      <button data-box="tsr-tos">Terms / ToS</button>
      <div id="tsr-status" class="mut">Loading…</div>

      <div id="tsr-cfg" class="box">
        <div>Torn API key (Limited): <input id="tsr-key" type="password" placeholder="16 characters" style="width:150px">
          <button id="tsr-key-save">Save</button><button id="tsr-key-del">Delete</button></div>
        <div>Rotation budget: <input id="tsr-budget" placeholder="e.g. 5b, 750m" style="width:110px"> <button id="tsr-budget-save">Save</button><button id="tsr-budget-wallet">Use wallet</button>
          <span class="mut">Total money for the rotation. Profit is added automatically.</span></div>
        <div>Stocks to hold (K): <input id="tsr-k" type="number" min="1" max="10" style="width:50px"> <button id="tsr-k-save">Save</button>
          <span class="mut">3 earned the most in testing; 5 is more diversified.</span></div>
        <div style="margin-top:6px"><b>Benefit blocks (excluded)</b> — format <code>ACRONYM:shares</code>, one per line:<br>
          <textarea id="tsr-res" rows="4" style="width:220px"></textarea><br>
          <button id="tsr-res-save">Save</button>
          <button id="tsr-res-now">Mark everything I own now as benefit blocks</button>
          <div class="mut">Do this BEFORE starting the rotation, so your BBs stay out of the profit math.</div></div>
      </div>

      <div id="tsr-tos" class="box">
        <table class="t" style="width:auto">
          <tr><td>Data storage</td><td>Only locally (in your browser)</td></tr>
          <tr><td>Data sharing</td><td>Nobody</td></tr>
          <tr><td>Purpose of use</td><td>Competitive advantage: personal stock analysis and profit tracking</td></tr>
          <tr><td>Key storage & sharing</td><td>Stored in your browser only / Not shared</td></tr>
          <tr><td>Key access level</td><td>Limited (user → stocks; torn → stocks)</td></tr>
        </table>
        Prices/history: <a href="https://tornsy.com/api" target="_blank" rel="noopener">tornsy.com</a> (public third-party service; never receives your key or your data).
        <a href="https://www.torn.com/api.html" target="_blank" rel="noopener">Torn API ToS</a>.
      </div>

      <div id="tsr-banner"></div>
      <div id="tsr-kpis"></div>
      <div id="tsr-rank" class="box wrap"></div>
      <div id="tsr-hist" class="box"></div>
      <div class="mut" style="margin-top:4px">Dev = how far below/above its ${N_DAYS}-day mean the price is (in standard deviations).
        Rotate every ${ROTATE_DAYS} days: hold the K with the lowest Dev. Past simulation ≠ guarantee.</div>`;
  }

  let prices = {}, ranking = [], holdings = null;
  const state = { actions: [] };

  // ───────────── Action plan (what to do now, with exact share counts) ─────────────
  function plan() {
    const k = cfg.k, led = L.get(), pos = led.pos || {};
    const px = (a) => prices[a] && prices[a].price;
    let value = 0; for (const [a, p] of Object.entries(pos)) value += p.shares * (px(a) || 0);
    const held = Object.keys(pos);
    const daysSince = led.lastRotation ? (Date.now() - led.lastRotation) / 86400000 : Infinity;
    // A rotation stays OPEN (same targets, same amount per stock) until every buy/sell is done.
    if (!led.rot && (!held.length || daysSince >= ROTATE_DAYS) && ranking.length && (cfg.budget || held.length)) {
      // money for the rotation = budget + everything earned so far; without a budget, current value
      const total = cfg.budget ? Math.max(cfg.budget + stats(led, prices).total, 0) : value;
      led.rot = { targets: ranking.slice(0, k).map((r) => r.acr), per: total / k, openedAt: Date.now() };
      L.set(led);
    }
    const rot = led.rot;
    let sells = [], buys = [];
    if (rot) {
      const tset = new Set(rot.targets);
      sells = held.filter((a) => !tset.has(a)).map((a) => ({ type: 'sell', acr: a, name: prices[a] && prices[a].name, shares: Math.floor(pos[a].shares), price: px(a) || 0 }));
      buys = rot.targets.map((a) => {
        const pr = px(a) || 0, have = (pos[a] ? pos[a].shares : 0) * pr;
        return { type: 'buy', acr: a, name: prices[a] && prices[a].name, shares: pr ? Math.floor(Math.max(0, rot.per - have) / pr) : 0, price: pr };
      }).filter((b) => b.shares > 0 && b.shares * b.price > rot.per * 0.02);
      if (!sells.length && !buys.length) { // everything done → close the rotation, start the 5-day clock
        led.rot = null; led.lastRotation = Date.now(); L.set(led);
        return plan();
      }
    }
    return { pos, value, per: rot ? rot.per : null, daysSince, sells, buys, held };
  }

  function renderAll() {
    const led = L.get(), p = plan(), px = (a) => prices[a] && prices[a].price;
    let html = '';
    if (!cfg.budget && !p.held.length) {
      html = `<div class="banner">Set your <b>rotation budget</b> in ⚙ Config (e.g. <code>5b</code>) to get exact amounts.</div>`;
    } else if (p.sells.length || p.buys.length) {
      const card = (a, i) => `<div class="act"><span class="tag ${a.type}">${a.type === 'buy' ? 'BUY' : 'SELL'}</span>
          <b>${a.acr}</b> · <b>${fmt(a.shares, 0)}</b> shares <span class="mut">≈ ${money(a.shares * a.price)} @ $${fmt(a.price)}</span>
          <button class="go" data-i="${i}">Go ›</button></div>`;
      const all = [...p.sells, ...p.buys];
      html = `<div class="banner"><b>${p.held.length ? 'Rotation day' : 'Start the rotation'}</b>${p.sells.length ? ' — sell first, then buy' : ''}
        <span class="mut"> · ${money(p.per)} per stock · don't buy anything else meanwhile</span>${all.map(card).join('')}</div>`;
      state.actions = all;
    } else {
      const rows = p.held.map((a) => {
        const s = p.pos[a], pl = s.cost ? (s.shares * (px(a) || 0) * (1 - SELL_FEE)) / s.cost - 1 : null;
        return `<b>${a}</b> ${pl != null ? `<span class="${cls(pl)}">${pl >= 0 ? '+' : ''}${fmt(pl * 100, 2)}%</span>` : ''}`;
      }).join(' · ');
      html = `<div class="banner">Nothing to do. Next rotation in <b>${fmt(Math.max(ROTATE_DAYS - p.daysSince, 0), 1)} days</b>.<br>Holding: ${rows}</div>`;
      state.actions = [];
    }
    $('#tsr-banner').innerHTML = html;
    document.querySelectorAll('#tsr .go').forEach((b) => b.onclick = () => goTo(state.actions[+b.dataset.i]));

    // KPIs (compact)
    const st = stats(led, prices);
    $('#tsr-kpis').innerHTML = led.start ? `
        <span class="kpi">Total profit<b class="${cls(st.total)}">${money(st.total)}</b></span>
        <span class="kpi">Avg/day<b class="${st.perDay == null ? 'mut' : cls(st.perDay)}">${st.perDay == null ? 'after day 1' : money(st.perDay)}</b></span>
        <span class="kpi">PI equivalent<b class="mut">${money(st.invested * PI_RATE)}/day</b></span>`
      : (cfg.apiKey ? '' : '<div class="mut">Add your key in ⚙ so the script can log your profit automatically.</div>');

    // Full ranking (hidden by default)
    const k = cfg.k;
    const rows = ranking.map((r, i) => `<tr class="${i < k ? 'top' : ''}"><td><b>${i + 1}. ${r.acr}</b></td>
        <td>$${fmt(r.price)}</td><td class="${cls(-r.z)}">${fmt(r.z, 2)}</td>
        <td class="${cls(r.vsMean)}">${r.vsMean >= 0 ? '+' : ''}${fmt(r.vsMean * 100, 1)}%</td></tr>`).join('');
    $('#tsr-rank').innerHTML = `<table class="t"><thead><tr><th>Stock</th><th>Price</th><th>Dev</th><th>vs 40d mean</th></tr></thead><tbody>${rows}</tbody></table>`;

    renderHistory(led, st);
  }

  // ───────────── "Go" button: find the stock on the page and fill the amount ─────────────
  // Rules: one user click → at most ONE click on a page element (opening that stock's panel).
  // Filling the input is just editing a text field (no network). You press Buy/Sell yourself.
  function findRow(acr, name) {
    const root = document.querySelector('#stockmarketroot') || document.body;
    const A = acr.toUpperCase();
    const isRow = (el) => {
      const img = el.querySelector('img');
      const meta = img ? `${img.getAttribute('src') || ''} ${img.getAttribute('alt') || ''} ${img.getAttribute('title') || ''}`.toUpperCase() : '';
      return meta.includes('/' + A + '.') || meta.includes(' ' + A) || meta.trim() === A || (name && (el.textContent || '').includes(name));
    };
    for (const ul of root.querySelectorAll('ul[class*="stock___"], ul[class*="stock_"]')) if (isRow(ul)) return ul;
    // fallback: smallest <ul> that contains the stock
    let best = null;
    for (const ul of root.querySelectorAll('ul')) {
      if (ul.closest('#tsr') || !isRow(ul)) continue;
      if (!best || ul.querySelectorAll('*').length < best.querySelectorAll('*').length) best = ul;
    }
    return best;
  }

  function setNativeValue(el, v) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // The input that sits next to a "Buy"/"Sell" button inside this stock's area
  function findInput(scope, kind) {
    const btns = [...scope.querySelectorAll('button, a, span, div, input[type="button"], input[type="submit"]')]
      .filter((b) => !b.closest('#tsr') && (b.children.length === 0 || b.tagName === 'BUTTON') && ((b.value || b.textContent || '').trim().toLowerCase() === kind));
    for (const b of btns) {
      let p = b.parentElement;
      for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
        const inp = [...p.querySelectorAll('input')].find((x) => !['hidden', 'button', 'submit', 'checkbox', 'radio'].includes(x.type) && x.offsetParent !== null);
        if (inp) return inp;
      }
    }
    return null;
  }

  function fallbackCopy(a, why) {
    try { navigator.clipboard.writeText(String(a.shares)); } catch (e) { /* ignore */ }
    setStatus(`${why} — ${fmt(a.shares, 0)} copied to clipboard, paste it in the ${a.type} box.`);
  }

  function goTo(a) {
    if (!a) return;
    const row = findRow(a.acr, a.name);
    if (!row) { ERR('Row not found for', a.acr); return fallbackCopy(a, `Couldn't find ${a.acr} on the page`); }
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.style.outline = '2px solid #5fd35f'; setTimeout(() => { row.style.outline = ''; }, 5000);
    const scope = row.parentElement || row;
    const fill = (inp) => {
      setNativeValue(inp, a.shares);
      inp.scrollIntoView({ behavior: 'smooth', block: 'center' }); inp.focus();
      setStatus(`${a.type === 'buy' ? 'Buy' : 'Sell'} ${fmt(a.shares, 0)} ${a.acr} filled in — check it and press ${a.type === 'buy' ? 'Buy' : 'Sell'} yourself.`);
    };
    const now = findInput(scope, a.type);
    if (now) return fill(now);
    // Open the stock's panel with ONE click (the "owned" column opens buy/sell on the stocks page)
    const opener = row.querySelector('li[class*="stockOwned"]') || row.querySelector('li[class*="Owned"]') || row.querySelector('li') || row;
    opener.click();
    const obs = new MutationObserver(() => { const i = findInput(scope, a.type); if (i) { obs.disconnect(); clearTimeout(to); fill(i); } });
    obs.observe(scope, { childList: true, subtree: true });
    const to = setTimeout(() => {
      obs.disconnect();
      const i = findInput(scope, a.type);
      if (i) return fill(i);
      ERR(`No ${a.type} input found for ${a.acr}. Row HTML (for debugging):`, row.outerHTML.slice(0, 2000));
      fallbackCopy(a, `Opened ${a.acr} but couldn't find the ${a.type} box`);
    }, 4000);
  }

  function renderHistory(led, st) {
    const ev = [...led.events].reverse().slice(0, 100).map((e) => `<tr>
      <td>${new Date(e.t).toLocaleString('en-US')}</td><td>${e.acr}</td>
      <td><span class="tag ${e.type === 'buy' ? 'buy' : 'sell'}">${e.type}</span></td>
      <td>${fmt(e.shares, 0)}</td><td>$${fmt(e.price)}${e.approx ? ' <span class="mut">approx</span>' : ''}</td>
      <td>${money(e.value)}</td><td class="${e.pnl != null ? cls(e.pnl) : ''}">${e.pnl != null ? money(e.pnl) : ''}</td></tr>`).join('');
    // simple chart of total profit per day
    const pts = led.snaps.map((s) => s.realized + (s.value - s.invested));
    let svg = '';
    if (pts.length >= 2) {
      const w = 300, h = 60, lo = Math.min(0, ...pts), hi = Math.max(0, ...pts), sp = hi - lo || 1;
      const xy = pts.map((v, i) => `${(i / (pts.length - 1) * w).toFixed(1)},${(h - (v - lo) / sp * h).toFixed(1)}`).join(' ');
      const y0 = (h - (0 - lo) / sp * h).toFixed(1);
      svg = `<svg width="${w}" height="${h}" style="background:#151515;border-radius:4px"><line x1="0" x2="${w}" y1="${y0}" y2="${y0}" stroke="#444"/><polyline fill="none" stroke="#5fd35f" stroke-width="1.5" points="${xy}"/></svg>`;
    }
    $('#tsr-hist').innerHTML = `
      <h4>Cumulative total profit by day</h4>${svg || '<div class="mut">Shows up from day 2.</div>'}
      <h4>Logged trades</h4>
      <button id="tsr-csv">Download CSV</button><button id="tsr-reset">Reset history</button>
      <div class="wrap"><table class="t"><thead><tr><th>When</th><th>Stock</th><th>Type</th><th>Qty</th><th>Price</th><th>Value</th><th>Profit</th></tr></thead>
      <tbody>${ev || '<tr><td colspan="7" class="mut">No trades yet.</td></tr>'}</tbody></table></div>
      <div class="mut">Sells are logged at the price when the script noticed them. Keep this page open while selling for exact values.</div>`;
    $('#tsr-csv').onclick = exportCSV;
    $('#tsr-reset').onclick = () => {
      if (!confirm('Delete all trade and profit history? This cannot be undone.')) return;
      const led = emptyLedger(); if (holdings) baseline(led, holdings, prices); L.set(led);
      renderAll();
    };
  }

  // ───────────── Loop ─────────────
  let busy = false;
  async function refreshRanking() {
    const list = Object.keys(prices), out = [];
    for (let i = 0; i < list.length; i++) {
      const acr = list[i];
      setStatus(`History ${i + 1}/${list.length}: ${acr}`);
      try {
        const closes = await fetchDaily(acr), p = prices[acr].price, z = zScore(closes, p);
        if (z == null) continue;
        const w = closes.slice(-(N_DAYS - 1)).concat([p]);
        out.push({ acr, name: prices[acr].name, price: p, z, vsMean: p / (w.reduce((a, b) => a + b, 0) / w.length) - 1 });
      } catch (e) { ERR(acr, e); }
    }
    ranking = out.sort((a, b) => a.z - b.z);
  }

  async function tick(full) {
    if (busy) return; busy = true;
    try {
      prices = await fetchPrices();
      if (full || !ranking.length) await refreshRanking();
      else for (const r of ranking) if (prices[r.acr]) r.price = prices[r.acr].price;
      if (cfg.apiKey) {
        const h = await fetchHoldings();
        if (h) { holdings = h; reconcile(h, prices); }
      }
      renderAll();
      setStatus(`Updated ${new Date().toLocaleTimeString('en-US')}${cfg.apiKey ? ' · tracking your trades every 60s' : ''}`);
    } catch (e) { ERR(e); setStatus('Error: ' + e.message); }
    finally { busy = false; }
  }

  let timer = null;
  function startPolling() { if (!timer) timer = setInterval(() => { if (!document.hidden) tick(false); }, POLL_MS); }
  function stopPolling() { clearInterval(timer); timer = null; }

  function wire() {
    $('#tsr-run').onclick = () => { clearHistCache(); tick(true); };
    document.querySelectorAll('#tsr [data-box]').forEach((b) => b.onclick = () => {
      const el = document.getElementById(b.dataset.box); el.style.display = el.style.display === 'block' ? 'none' : 'block';
    });
    $('#tsr-k').value = cfg.k;
    const parseMoney = (t) => { const m = String(t).trim().toLowerCase().replace(/[$,\s]/g, '').match(/^([\d.]+)([kmb]?)$/); return m ? +m[1] * ({ k: 1e3, m: 1e6, b: 1e9 }[m[2]] || 1) : null; };
    if (cfg.budget) $('#tsr-budget').value = money(cfg.budget).replace('$', '');
    $('#tsr-budget-save').onclick = () => {
      const v = parseMoney($('#tsr-budget').value);
      if (v == null) return setStatus('Budget not understood. Use e.g. 5b, 750m or 5000000000.');
      GM_setValue('budget', v); setStatus(`Rotation budget: ${money(v)}`); renderAll();
    };
    $('#tsr-budget-wallet').onclick = () => { // reads the wallet shown in Torn's sidebar (DOM only)
      const el = document.querySelector('#user-money');
      const v = el && (parseFloat(el.getAttribute('data-money')) || parseMoney(el.textContent));
      if (!v) return setStatus("Couldn't read your wallet from the page — type the budget instead.");
      $('#tsr-budget').value = money(v).replace('$', ''); setStatus('Wallet copied — press Save to use it.');
    };
    $('#tsr-res').value = Object.entries(cfg.reserved).map(([a, n]) => `${a}:${n}`).join('\n');
    $('#tsr-key-save').onclick = () => {
      const k = $('#tsr-key').value.trim();
      if (!/^[A-Za-z0-9]{16}$/.test(k)) return setStatus('Invalid key: must be 16 letters/numbers.');
      GM_setValue('apiKey', k); GM_setValue('keyBlocked', false); $('#tsr-key').value = '';
      setStatus('Key saved.'); startPolling(); tick(false);
    };
    $('#tsr-key-del').onclick = () => { GM_setValue('apiKey', ''); stopPolling(); setStatus('Key deleted.'); };
    $('#tsr-k-save').onclick = () => { const v = Math.max(1, Math.min(10, parseInt($('#tsr-k').value, 10) || 3)); GM_setValue('k', v); renderAll(); };
    $('#tsr-res-save').onclick = () => {
      const res = {};
      for (const line of $('#tsr-res').value.split('\n')) {
        const m = line.trim().toUpperCase().match(/^([A-Z]{3,4})\s*:\s*(\d+)$/); if (m) res[m[1]] = +m[2];
      }
      GM_setValue('reserved', res);
      const led = L.get(); if (holdings) { baseline(led, holdings, prices); L.set(led); } // re-baseline, avoids fake trades
      setStatus('Benefit blocks saved.'); renderAll();
    };
    $('#tsr-res-now').onclick = () => {
      if (!holdings) return setStatus('Save your key and wait for your stocks to load first.');
      const res = {}; for (const [a, v] of Object.entries(holdings)) res[a] = v.shares;
      GM_setValue('reserved', res);
      $('#tsr-res').value = Object.entries(res).map(([a, n]) => `${a}:${n}`).join('\n');
      const led = L.get(); baseline(led, holdings, prices); led.rot = null; L.set(led);
      setStatus('Everything you own now is marked as benefit blocks. Rotation starts from zero.'); renderAll();
    };
  }

  function clearHistCache() { for (const acr of Object.keys(prices)) GM_setValue('d1_' + acr, null); }

  // Insert the panel once the page mounts (DOM only, no network).
  let tries = 0;
  const t = setInterval(() => {
    const host = document.querySelector('#stockmarketroot') || document.querySelector('.content-wrapper') || document.querySelector('#mainContainer');
    if (!host && ++tries <= 40) return;
    clearInterval(t);
    if (document.getElementById('tsr')) return;
    const p = document.createElement('div'); p.id = 'tsr'; p.innerHTML = panelHTML();
    (host || document.body).prepend(p);
    wire();
    checkUpdate();
    tick(false);
    if (cfg.apiKey) startPolling();
  }, 500);
})();
