// ==UserScript==
// @name         Ita's Torn Manager
// @namespace    torn-oc-spawn-helper
// @version      0.14.0
// @description  Torn manager: OC spawn helper on the Recruiting tab (one native click per press), home-page alerts (spawn, members under reqs, inactive members, trains, stock, refill) and average daily activity on the userlist.
// @match        https://www.torn.com/factions.php*
// @match        https://www.torn.com/index.php*
// @match        https://www.torn.com/page.php*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/itaporarox/torn-scripts/main/ita-torn-manager.user.js
// @downloadURL  https://raw.githubusercontent.com/itaporarox/torn-scripts/main/ita-torn-manager.user.js
// @run-at       document-idle
// ==/UserScript==

/*
 * TERMS OF USE / TRANSPARENCY
 *  - OPTIONAL feature "members below requirements": if YOU paste a Torn API key, the script calls ONLY
 *    https://api.torn.com/v2/faction/crimes and /v2/faction/members (read-only; members only to show names) to compare each member's checkpoint pass rate with the
 *    minimums in REQUIRED_PASS_RATE. Without a key it makes NO requests of its own at all.
 *  - Update notice: at most once per 6 hours it does a plain GET of this script's own file at the raw.githubusercontent.com
 *    URL below (nothing is sent) just to read the @version line. The time and latest version are kept in localStorage.
 *  - Home page (index.php): a floating, draggable box only says whether a spawn is needed and how many members are under
 *    requirements, using the API data only (details are on the OC page). Its position, collapsed state and the last scope count seen on the OC page are kept in
 *    localStorage (nothing else). It never clicks anything; its link just takes you to the OC page when YOU tap it.
 *  - Home page extras (index.php, at most once per 15 min): GET /v2/faction/members (counts members whose last action is 1 day or older)
 *    and GET /v2/company/profile (your own company's trains; only a director's profile has it) and, for a director, GET /v2/company/stock
 *    (only to see whether total stock is 0). It also reads GET /v2/user/refills (only whether your daily energy point refill was used).
 *    Only the resulting numbers/flags are kept in memory.
 *  - Userlist page (page.php?sid=UserList): for the players you are CURRENTLY viewing, GET /v2/user/{id}/personalstats (public data: the
 *    'time played' stat today and 30 days ago, 2 calls per player, up to 5 for accounts younger than 30 days, at most one per second) to show their average minutes per day in front
 *    of the name. Results are cached in localStorage for 12 hours (player id -> minutes/day). It never clicks anything on the page.
 *  - No other external sites, no websockets, no cookies. Crime data from the API is kept in memory only (never stored).
 *  - The API key is stored ONLY in this browser's localStorage, is sent only to api.torn.com, never shared.
 *  - Trains fallback: if the v2 company profile has no trains, GET api.torn.com/company/?selections=detailed (same key, read-only).
 *  - Key access level needed: Limited for the Private Island and stock dividend alerts (GET /v2/user/properties, /v2/user/stocks, plus public
 *    /v2/torn/stocks to identify EVL); Minimal is enough for everything else (a key with faction API access / organized crimes).
 *  - With a working key the script also looks at crimes in Planning finishing within DEMAND_WINDOW_H hours
 *    (same API call, nothing extra) to decide which tier needs more crimes. Without a key the fixed quotas are used.
 *  - Everything else only reads the page you are currently viewing (factions.php, Crimes > Recruiting).
 *
 *  | Data Storage          | Only locally (the key). Crime data: not stored.                |
 *  | Data Sharing          | Nobody                                                         |
 *  | Purpose of Use        | Other: show the user which members are below OC requirements   |
 *  | Key Storage & Sharing | Stored locally in your browser / Not shared                    |
 *  | Key Access Level      | Limited (Minimal works, but PI/dividend alerts stay off)       |
 *
 * HOW IT STAYS INSIDE THE TORN SCRIPTING RULES
 *  - One press of the panel button = exactly ONE click on ONE native element
 *    (the tier button, OR the native SPAWN button, OR the native "Okay" button). Never more.
 *  - Nothing is clicked automatically. The MutationObserver only re-draws this panel's own UI
 *    (text, colours, labels); it never clicks, never sends anything.
 *  - The network request (the spawn itself) happens only when YOU press the button while it says SPAWN.
 *  - API calls go only to api.torn.com, only with a valid-format key, at most once per API_REFRESH_MS; errors
 *    2/10/13/16/18 (and 7) stop all further calls until you press Retry or change the key; error 5 waits for the next minute.
 */

(function () {
  'use strict';
  if (/^\/page\.php/.test(location.pathname)) return; // page.php (userlist) is handled by the activity module at the bottom of this file

  // ===== Configuration =====================================================

  // Card phases (aria-label of the card) that count as an existing crime:
  // recruiting, active, paused, expiring
  const COUNT_PHASES = ['recruiting', 'active', 'paused', 'expiring'];

  // Levels 9-10 are NEVER spawned nor shown.
  const MAX_LEVEL = 8;

  // A tier (pair of levels) is "covered" when:
  //  - each of its levels has at least MIN_PER_LEVEL crime(s) AND MIN_OPEN_SLOTS_PER_LEVEL open slots, AND
  //  - both levels together have at least TIER_TARGET_CRIMES crimes.
  // e.g. with 4: three Lv 7 + one Lv 8 = covered.
  const MIN_PER_LEVEL = 1;
  const TIER_TARGET_CRIMES = 4;
  // Each level must also have at least this many OPEN slots (people who can still join),
  // so a single crime with 1 free slot does not count as "covered". Set to 0 to ignore slots.
  const MIN_OPEN_SLOTS_PER_LEVEL = 2;

  // Ignore presses for this long after a click, so an accidental double-click
  // can never fire two native actions (e.g. two spawns).
  const CLICK_LOCK_MS = 700;

  // ---- Members below requirements (needs a Torn API key) --------------------
  // Minimum checkpoint pass rate (%) per crime level. null = no requirement.
  // Levels 1-2: none | levels 3-7: 65% | level 8: 60%. Levels 9-10 are not tracked.
  const REQUIRED_PASS_RATE = { 1: null, 2: null, 3: 65, 4: 65, 5: 65, 6: 65, 7: 65, 8: 60 };
  const EXTRA_REFRESH_MS = 900000;   // home-only extras (trains, inactive members): at most one round per 15 minutes
  const TRAINS_ALERT = 20;           // director alert when company trains >= this (assumes +1 train/day, so 20 means >20 soon)
  const PI_EXPIRY_DAYS = 2;        // alert when a rented Private Island has this many days (or fewer) left
  // Passive benefit blocks are reported as bonus.available all the time by the API, so they never count as a dividend (wiki list) + EVL (skipped on purpose).
  const NO_DIVIDEND_ACRS = ['ELT', 'IIL', 'IST', 'LOS', 'MSG', 'SYS', 'TCP', 'TGP', 'TCI', 'TCM', 'WSU', 'WLT', 'YAZ', 'EVL'];
  const STOCKS_URL = 'https://www.torn.com/page.php?sid=stocks';
  function stockAcrMap(j, out, d) {
    if (!j || typeof j !== 'object' || d > 5) return out;
    if (typeof j.id === 'number' && typeof j.acronym === 'string') out[j.id] = j.acronym;
    for (const k of Object.keys(j)) stockAcrMap(j[k], out, d + 1);
    return out;
  }
  function findStockId(j, acr, d) {
    if (!j || typeof j !== 'object' || d > 5) return null;
    if (j.acronym === acr && typeof j.id === 'number') return j.id;
    for (const k of Object.keys(j)) { const r = findStockId(j[k], acr, d + 1); if (r !== null) return r; }
    return null;
  }
  const REFILL_TRUE_MEANS_USED = true; // /user/refills booleans are undocumented; assumed true = already used today (flip if the alert looks inverted)
  const INACTIVE_SECONDS = 86400;    // member alert when last action is 1 day or older
  const API_REFRESH_MS = 300000;     // at most one automatic call per 5 minutes
  const API_MIN_MANUAL_MS = 10000;   // manual refresh: at most one per 10 seconds
  const KEY_STORAGE = 'ocsh_api_key';

  // ---- Update notice ---------------------------------------------------------
  // At most once per UPDATE_CHECK_MS the script downloads its own script file (plain GET, nothing sent) from the
  // URL below only to read its "@version" line, and shows a link if a newer version exists. Keep SCRIPT_VERSION
  // equal to the @version line in the header.
  const SCRIPT_VERSION = '0.14.0';
  const UPDATE_URL = 'https://raw.githubusercontent.com/itaporarox/torn-scripts/main/ita-torn-manager.user.js';
  const UPDATE_CHECK_MS = 6 * 3600 * 1000;
  const UPDATE_STORAGE = 'ocsh_update_check';
  const SCOPES_STORAGE = 'ocsh_scopes';     // last scope count seen on the OC page (used by the home-page box)
  const SNOOZE_STORAGE = 'ocsh_home_snooze'; // { alertKey: untilTimestampMs } - alerts you hid for 24h (this browser only)
  const SNOOZE_MS = 24 * 3600 * 1000;
  function readSnooze() {
    try {
      const o = JSON.parse(localStorage.getItem(SNOOZE_STORAGE) || '{}') || {};
      const now = Date.now(), out = {};
      Object.keys(o).forEach((k) => { if (typeof o[k] === 'number' && o[k] > now) out[k] = o[k]; });
      return out;
    } catch (e) { return {}; }
  }
  function snoozeAlert(k) {
    try { const o = readSnooze(); o[k] = Date.now() + SNOOZE_MS; localStorage.setItem(SNOOZE_STORAGE, JSON.stringify(o)); } catch (e) { /* ignore */ }
  }
  const HOME_STORAGE = 'ocsh_home_prefs';   // floating box position + collapsed state

  // ---- Demand mode (only when the API key works) -----------------------------
  // Members of crimes in Planning that finish within DEMAND_WINDOW_H hours will be free soon and need a new
  // crime of that level. A tier is "short" when (members freeing at that level) > (open slots at that level). In this mode the fixed
  // rules above (TIER_TARGET_CRIMES, MIN_OPEN_SLOTS_PER_LEVEL) are ignored; only the floor below applies.
  const DEMAND_WINDOW_H = 48;
  // With fewer scopes than LOW_SCOPE_THRESHOLD we cannot spawn freely, so open slots one level BELOW also count as
  // potential room (those members can run the lower level) and the panel shows a low-scope notice instead of suggesting a spawn.
  const LOW_SCOPE_THRESHOLD = 40;
  const DEMAND_FLOOR_CRIMES_PER_LEVEL = 1; // each level keeps at least this many crimes so newcomers can join (0 = off)

  const TIERS = [
    // cost = scopes per spawn (1-5 by tier; Omega = 5 is never used here).
    // The native SPAWN button is still the source of truth.
    { key: 'Lambda', sym: 'Λ', name: 'Introductory', levels: [1, 2], cost: 1 },
    { key: 'Sigma',  sym: 'Σ', name: 'Simple',       levels: [3, 4], cost: 2 },
    { key: 'Phi',    sym: 'Φ', name: 'Intermediate', levels: [5, 6], cost: 3 },
    { key: 'Psi',    sym: 'Ψ', name: 'Advanced',     levels: [7, 8], cost: 4 },
  ];
  // Labels: "Lv 7-8 · Advanced" (short) and "Lv 7-8 · Advanced (Ψ Psi)" (full)
  const tierShort = (t) => `Lv ${t.levels[0]}-${t.levels[1]} · ${t.name}`;
  const tierFull = (t) => `${tierShort(t)} (${t.sym} ${t.key})`;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const tierCost = (t) => plural(t.cost, 'scope');

  // ==========================================================================

  const PANEL_ID = 'oc-spawn-helper';
  const q = (sel, root) => (root || document).querySelector(sel);
  const qa = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  let lastSignature = '';
  let lockedUntil = 0;
  let manualTarget = null; // tier key chosen via "Choose another tier"
  let missingSince = 0;    // when the native buttons first went missing (a transient state is normal)
  let missingTimer = null;
  const MISSING_GRACE_MS = 3000;

  // Torn class names carry a random suffix (e.g. spawnButton___cSnq7), so we use
  // [class*="prefix"], aria-label and text instead.

  // ----- Reading the page ---------------------------------------------------

  function recruitingTabActive() {
    const btn = q('[class*="buttonsContainer"] button[class*="active___"]');
    return !!btn && /recruiting/i.test(btn.textContent);
  }

  // data[level] = { crimes: number of crimes, open: number of open slots (slots with a Join button) }
  function readData() {
    const data = {};
    for (let i = 1; i <= MAX_LEVEL; i++) data[i] = { crimes: 0, open: 0 };
    qa('[data-oc-id]').forEach((card) => {
      const phase = (q('[class*="iconContainer"]', card)?.getAttribute('aria-label') || '').toLowerCase();
      if (!COUNT_PHASES.includes(phase)) return;
      const lvl = parseInt(q('[class*="levelValue"]', card)?.textContent, 10);
      if (!(lvl >= 1 && lvl <= MAX_LEVEL)) return;
      data[lvl].crimes++;
      data[lvl].open += qa('[class*="waitingJoin"]', card).length;
    });
    return data;
  }

  function readScopes() {
    const n = parseInt(q('[class*="currentScopes"] [class*="amount"]')?.textContent, 10);
    return Number.isFinite(n) ? n : null;
  }

  // Cost of the currently selected tier, as shown on the native SPAWN button.
  function readSpawnCost() {
    const n = parseInt(q('button[class*="spawnButton"] [class*="spawnButtonCosts"]')?.textContent, 10);
    return Number.isFinite(n) ? n : null;
  }

  const tierButton = (tier) => q(`button[aria-label^="${tier.key}"]`);
  const isSelected = (btn) => !!btn && /selected___/.test(btn.className);
  const spawnButton = () => q('button[class*="spawnButton"]');

  // After a spawn, Torn swaps the spawner bar for "An ... has been spawned" + an "Okay" button
  // (same container, extra class "resultContainer").
  function noticeOkayButton() {
    return q('[class*="manualSpawnerContainer"][class*="resultContainer"] button[class*="textBtn"]')
        || q('[class*="resultContainer"] button[class*="textBtn"]');
  }

  // ----- Priority logic -----------------------------------------------------
  // For each uncovered tier, assign a group:
  //   0 = empty tier (no crimes at either level)
  //   1 = everything else, ordered by FEWEST open slots
  //   2 = only the HIGHER level is missing and the lower one exists (whoever can do the higher also does the lower)
  // Order: group, then fewest open slots, then lowest tier.
  // Tiers you cannot afford (scopes < cost) are skipped: 'next' is the first affordable one,
  // 'blocked' is the top-priority tier you could not afford when nothing affordable is pending.
  function evaluate(data, scopes) {
    const demandMode = api.status === 'ok' && api.demand;
    if (demandMode) return evaluateDemand(data, scopes);
    const tiers = TIERS.map((t, idx) => {
      const [lo, hi] = t.levels;
      const total = data[lo].crimes + data[hi].crimes;
      const open = data[lo].open + data[hi].open;
      const thin = t.levels.filter((l) => data[l].crimes >= MIN_PER_LEVEL && data[l].open < MIN_OPEN_SLOTS_PER_LEVEL);
      const levelsOk = t.levels.every((l) => data[l].crimes >= MIN_PER_LEVEL) && thin.length === 0;
      const covered = levelsOk && total >= TIER_TARGET_CRIMES;
      let group = null;
      let reason = '';
      if (!covered) {
        const zeros = t.levels.filter((l) => data[l].crimes < MIN_PER_LEVEL);
        if (total === 0) {
          group = 0;
          reason = `empty tier: no Lv ${lo} or Lv ${hi} crimes`;
        } else if (data[lo].crimes >= MIN_PER_LEVEL && data[hi].crimes < MIN_PER_LEVEL) {
          group = 2;
          reason = `only Lv ${hi} missing (${plural(data[lo].crimes, 'Lv ' + lo + ' crime')} exist)`;
        } else if (zeros.length) {
          group = 1;
          reason = `Lv ${zeros.join(' and ')} missing · ${plural(open, 'open slot')}`;
        } else if (thin.length) {
          group = 1;
          reason = thin.map((l) => `Lv ${l} has only ${plural(data[l].open, 'open slot')}`).join(' · ');
        } else {
          group = 1;
          reason = `${total}/${TIER_TARGET_CRIMES} crimes in tier · ${plural(open, 'open slot')}`;
        }
      }
      const affordable = scopes === null || scopes >= t.cost;
      return { ...t, idx, total, open, covered, group, reason, affordable };
    });
    const pending = tiers
      .filter((t) => !t.covered)
      .sort((a, b) => a.group - b.group || a.open - b.open || a.idx - b.idx);
    const next = pending.find((t) => t.affordable) || null;
    const blocked = !next && pending.length ? pending[0] : null;
    return { tiers, pending, next, blocked };
  }

  // Demand mode: uses the members of crimes finishing soon (from the API) instead of fixed quotas.
  //   group 0 = empty tier | group 1 = short on slots (or a level below the floor) | group 2 = only the higher level missing
  // Order: group, biggest shortage first, fewest open slots, lowest tier.
  function evaluateDemand(data, scopes) {
    // Per level, ascending. Own open slots first; with low scopes, unused open slots of the level below also absorb demand.
    const lowScope = scopes !== null && scopes < LOW_SCOPE_THRESHOLD;
    const levelShort = {};
    const notices = [];
    let leftoverLower = 0;
    for (let l = 1; l <= MAX_LEVEL; l++) {
      const own = data[l].open;
      const dem = api.demand[l] || 0;
      const servedOwn = Math.min(dem, own);
      let remaining = dem - servedOwn;
      if (lowScope && l > 1 && remaining > 0) {
        const used = Math.min(remaining, leftoverLower);
        if (used > 0) { notices.push({ level: l, slots: used }); remaining -= used; }
      }
      levelShort[l] = { demand: dem, open: own, short: remaining };
      leftoverLower = own - servedOwn;
    }
    const tiers = TIERS.map((t, idx) => {
      const [lo, hi] = t.levels;
      const total = data[lo].crimes + data[hi].crimes;
      const open = data[lo].open + data[hi].open;
      // Level by level: people leaving a Lv N crime want a Lv N slot (open slots of the other level do not count).
      const short = t.levels
        .map((l) => ({ l, demand: levelShort[l].demand, open: levelShort[l].open, left: levelShort[l].short }))
        .filter((x) => x.left > 0);
      const demand = (api.demand[lo] || 0) + (api.demand[hi] || 0);
      const shortage = short.reduce((sum, x) => sum + x.left, 0);
      const below = t.levels.filter((l) => data[l].crimes < DEMAND_FLOOR_CRIMES_PER_LEVEL);
      const covered = shortage === 0 && below.length === 0;
      let group = null;
      let reason = '';
      if (!covered) {
        const parts = [];
        if (shortage > 0) parts.push(short.map((x) => `Lv ${x.l}: ${plural(x.demand, 'member')} free up within ${DEMAND_WINDOW_H}h, only ${plural(x.open, 'open slot')}`).join(' · '));
        if (below.length) parts.push(`Lv ${below.join(' and ')} has no crime`);
        reason = parts.join(' · ');
        if (total === 0) group = 0;
        else if (shortage === 0 && below.length === 1 && below[0] === hi) group = 2;
        else group = 1;
      }
      const affordable = scopes === null || scopes >= t.cost;
      // per-level flag so only the level that really lacks slots/crimes turns orange
      const lvlBad = {};
      t.levels.forEach((l) => { lvlBad[l] = levelShort[l].short > 0 || data[l].crimes < DEMAND_FLOOR_CRIMES_PER_LEVEL; });
      return { ...t, idx, total, open, demand, shortage, covered, group, reason, affordable, lvlBad };
    });
    const pending = tiers
      .filter((t) => !t.covered)
      .sort((a, b) => a.group - b.group || b.shortage - a.shortage || a.open - b.open || a.idx - b.idx);
    const next = pending.find((t) => t.affordable) || null;
    const blocked = !next && pending.length ? pending[0] : null;
    return { tiers, pending, next, blocked, notices, lowScope };
  }

  // ----- The single step button ---------------------------------------------
  // Works out what the NEXT single native click should be. The panel button performs exactly that one click:
  //   okay   -> native "Okay" button of the "has been spawned" notice   (step 3/3)
  //   select -> native tier button of the target tier                    (step 1/3)
  //   spawn  -> native SPAWN button                                      (step 2/3)
  function computeStep(data, scopes) {
    const ev = evaluate(data, scopes);
    const okay = noticeOkayButton();
    if (okay) return { type: 'okay', ev, node: okay, label: 'Step 3/3 · Okay (close the notice)', hint: 'The spawn went through. Press to close the notice.' };

    const target = (manualTarget && ev.tiers.find((t) => t.key === manualTarget)) || ev.next;
    if (!target) return { type: ev.blocked ? 'blocked' : 'done', ev, blocked: ev.blocked };

    if (scopes !== null && scopes < target.cost) return { type: 'blocked', ev, blocked: target, target };

    const tBtn = tierButton(target);
    if (!tBtn) return { type: 'missing', ev, target };

    if (!isSelected(tBtn)) {
      return { type: 'select', ev, target, node: tBtn, label: `Step 1/3 · Select ${tierShort(target)}`, hint: target.reason };
    }

    const sp = spawnButton();
    if (!sp || sp.disabled) return { type: 'missing', ev, target };
    const nativeCost = readSpawnCost();
    if (nativeCost !== null && scopes !== null && scopes < nativeCost) {
      return { type: 'blocked', ev, blocked: { ...target, cost: nativeCost }, target };
    }
    return { type: 'spawn', ev, target, node: sp, label: `Step 2/3 · SPAWN ${tierShort(target)}`, hint: `${target.reason} · the level inside the tier is random` };
  }

  // One press = ONE native click, then a short lock against accidental double-clicks.
  function pressStep() {
    if (Date.now() < lockedUntil) return;
    const st = computeStep(readData(), readScopes());
    if (!st.node || !['okay', 'select', 'spawn'].includes(st.type)) return;
    lockedUntil = Date.now() + CLICK_LOCK_MS;
    st.node.click(); // exactly one click on exactly one native element
  }

  // "Choose another tier": makes that tier the target; clicks ONLY its native tier button (if not selected yet).
  function chooseTier(tier) {
    if (Date.now() < lockedUntil) return;
    manualTarget = tier.key;
    const btn = tierButton(tier);
    if (btn && !isSelected(btn)) {
      lockedUntil = Date.now() + CLICK_LOCK_MS;
      btn.click();
    }
    lastSignature = '';
    update();
  }

  // ----- UI -----------------------------------------------------------------

  function injectStyle() {
    if (q('#' + PANEL_ID + '-style')) return;
    const st = document.createElement('style');
    st.id = PANEL_ID + '-style';
    st.textContent = `
      #${PANEL_ID}{margin:8px 0;padding:10px;background:#1f1f1f;border:1px solid #444;border-radius:5px;color:#ddd;font-size:12px}
      #${PANEL_ID} .ocsh-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-weight:bold}
      #${PANEL_ID} .ocsh-scopes{color:#7fc4e8;font-weight:normal}
      #${PANEL_ID} .ocsh-grid{display:flex;gap:6px;margin-bottom:8px}
      #${PANEL_ID} .ocsh-tier{flex:1;background:#292929;border-radius:4px;padding:4px}
      #${PANEL_ID} .ocsh-tier.ocsh-next{outline:1px solid #ffd54a}
      #${PANEL_ID} .ocsh-tier-h{text-align:center;color:#999;font-size:11px;margin-bottom:3px}
      #${PANEL_ID} .ocsh-cells{display:flex;gap:4px}
      #${PANEL_ID} .ocsh-cell{flex:1;text-align:center;border-radius:3px;padding:3px 0}
      #${PANEL_ID} .ocsh-cell b{display:block;font-size:14px}
      #${PANEL_ID} .ocsh-cell small{display:block;font-size:10px;opacity:.85}
      #${PANEL_ID} .ocsh-ok{background:#244a24;color:#b6e8a0}
      #${PANEL_ID} .ocsh-low{background:#5a4a14;color:#ffe08a}
      #${PANEL_ID} .ocsh-zero{background:#5a1f1f;color:#ffb3b3}
      #${PANEL_ID} .ocsh-main{width:100%;height:auto !important;line-height:34px !important;font-size:14px}
      #${PANEL_ID} .ocsh-main.ocsh-spawn{box-shadow:0 0 0 2px #ffd54a}
      #${PANEL_ID} .ocsh-hint{text-align:center;color:#aaa;margin-top:4px}
      #${PANEL_ID} .ocsh-done{text-align:center;color:#b6e8a0;padding:6px 0}
      #${PANEL_ID} .ocsh-bad{text-align:center;color:#ffb3b3;padding:6px 0}
      #${PANEL_ID} details{margin-top:8px}
      #${PANEL_ID} summary{cursor:pointer;color:#888}
      #${PANEL_ID} .ocsh-alt{margin:4px 6px 0 0;height:auto !important;line-height:22px !important;padding:0 8px}
      #${PANEL_ID} button{touch-action:manipulation;-webkit-tap-highlight-color:transparent}
      #${PANEL_ID} .ocsh-members{margin-top:8px;border-top:1px solid #333;padding-top:6px}
      #${PANEL_ID} .ocsh-warn{color:#ffb454;font-weight:bold}
      #${PANEL_ID} .ocsh-update{display:block;background:#4a3d10;color:#ffe08a;border:1px solid #ffd54a;border-radius:4px;padding:8px;margin-bottom:8px;text-align:center;text-decoration:none;font-weight:bold}
      #${PANEL_ID} .ocsh-lowscope{color:#ffb454;font-size:11px;margin:0 0 8px}
      #oc-spawn-helper-home{position:fixed;top:130px;right:6px;z-index:9999;width:auto;min-width:130px;max-width:200px;background:#1f1f1f;border:1px solid #ffb454;border-radius:6px;box-shadow:0 3px 10px rgba(0,0,0,.6);color:#ddd;font-size:12px}
      #oc-spawn-helper-home .ocsh-h-head{display:flex;align-items:center;justify-content:space-between;padding:2px 4px 2px 8px;background:#3a2f12;color:#ffe08a;font-weight:bold;font-size:12px;cursor:move;touch-action:none;user-select:none;-webkit-user-select:none;border-radius:5px 5px 0 0}
      #oc-spawn-helper-home .ocsh-h-toggle{background:none;border:0;color:#ffe08a;font-size:16px;line-height:1;padding:4px 8px;cursor:pointer}
      #oc-spawn-helper-home .ocsh-h-body{padding:5px 6px}
      #oc-spawn-helper-home.ocsh-h-collapsed .ocsh-h-body{display:none}
      #oc-spawn-helper-home .ocsh-h-collapsed{border-radius:5px}
      #oc-spawn-helper-home #oc-spawn-helper{margin:0;padding:0;border:0;background:transparent}
      #oc-spawn-helper-home .ocsh-h-line{margin:0 0 3px;font-size:12px}
      #oc-spawn-helper-home .ocsh-h-row{display:flex;align-items:flex-start;gap:6px}
      #oc-spawn-helper-home .ocsh-h-row>.ocsh-h-line,#oc-spawn-helper-home .ocsh-h-row>.ocsh-h-tog{flex:1 1 auto;margin:0 0 3px}
      #oc-spawn-helper-home .ocsh-h-x{flex:0 0 auto;background:none;border:0;color:#999;font-size:13px;line-height:1;padding:0 2px;cursor:pointer}
      #oc-spawn-helper-home .ocsh-h-tog{display:block;background:none;border:0;padding:0;margin:0 0 3px;font-size:12px;text-align:left;cursor:pointer;font-family:inherit}
      #oc-spawn-helper-home .ocsh-h-list{max-height:160px;overflow:auto;margin:0 0 4px;padding-left:16px;font-size:12px}
      #oc-spawn-helper-home .ocsh-h-list a{color:#7fc4e8}
      #oc-spawn-helper-home a.ocsh-h-go{display:block;text-align:center;background:#2c5a2c;color:#fff;padding:6px;border-radius:4px;text-decoration:none;font-weight:bold;font-size:12px;margin-top:4px}
      #${PANEL_ID} .ocsh-li{font-size:11px;color:#ddd;padding:3px 0;border-bottom:1px solid #2c2c2c}
      #${PANEL_ID} .ocsh-li a{color:#7fc4e8}
      #${PANEL_ID} .ocsh-link{background:none;border:0;color:#7fc4e8;cursor:pointer;padding:4px 6px;font-size:inherit;text-decoration:underline}
      #${PANEL_ID} .ocsh-meta{color:#888;font-size:11px;margin-top:4px}
      #${PANEL_ID} table.ocsh-tos{width:100%;border-collapse:collapse;margin:6px 0;font-size:11px}
      #${PANEL_ID} table.ocsh-tos td{border:1px solid #333;padding:2px 5px;vertical-align:top}
      #${PANEL_ID} table.ocsh-tos td:first-child{color:#aaa;white-space:nowrap}
      #${PANEL_ID} input.ocsh-key{width:100%;box-sizing:border-box;padding:6px;margin:4px 0;background:#111;color:#eee;border:1px solid #555;border-radius:3px}
      /* Phones / narrow screens: 2x2 tier grid, big tap targets (>= 44px), larger text */
      @media (max-width:600px){
        #${PANEL_ID}{font-size:13px;padding:6px;margin:6px 0}
        #${PANEL_ID} .ocsh-grid{flex-wrap:wrap}
        #${PANEL_ID} .ocsh-tier{flex:1 1 calc(50% - 6px);min-width:0}
        #${PANEL_ID} .ocsh-tier-h{font-size:12px}
        #${PANEL_ID} .ocsh-grid{gap:4px;margin-bottom:6px}
        #${PANEL_ID} .ocsh-tier{padding:3px}
        #${PANEL_ID} .ocsh-tier-h{font-size:10px;margin-bottom:2px;line-height:1.2}
        #${PANEL_ID} .ocsh-cell{padding:3px 0}
        #${PANEL_ID} .ocsh-cell b{display:inline;font-size:14px}
        #${PANEL_ID} .ocsh-cell small{display:inline;font-size:10px;margin-left:3px}
        #${PANEL_ID} .ocsh-cell small:nth-of-type(2){display:block;margin:0}
        #${PANEL_ID} .ocsh-cells{flex-direction:row;gap:3px}
        #${PANEL_ID} .ocsh-main{line-height:44px !important;font-size:15px;min-height:44px}
        #${PANEL_ID} .ocsh-hint{font-size:12px}
        #${PANEL_ID} summary{padding:6px 0}
        #${PANEL_ID} input.ocsh-key{font-size:16px}
        #${PANEL_ID} .ocsh-link{padding:8px 8px}
        #${PANEL_ID} .ocsh-li{font-size:12px}
        #${PANEL_ID} .ocsh-alt{line-height:40px !important;min-height:40px;padding:0 12px;margin:6px 6px 0 0}
      }
    `;
    document.head.appendChild(st);
  }

  // Native tooltips get stuck on touch screens, so only use them where a real mouse hover exists.
  const HAS_HOVER = !!(window.matchMedia && window.matchMedia('(hover: hover)').matches);
  const tip = (text) => (HAS_HOVER ? text : '');

  function el(tag, props, children) {
    const node = document.createElement(tag);
    const { style, className, ...rest } = props || {};
    Object.assign(node, rest);
    if (className) node.className = className;
    if (style) Object.assign(node.style, style);
    (children || []).forEach((c) => node.append(c));
    return node;
  }

  function render(data, scopes, step) {
    const spawner = q('[class*="manualSpawnerContainer"]');
    if (!spawner) return;
    injectStyle();

    const { tiers } = step.ev;
    const target = step.target || step.ev.next;

    // grid: one column per tier, two cells per level
    const grid = el('div', { className: 'ocsh-grid' }, tiers.map((t) => {
      const cells = t.levels.map((l) => {
        const d = data[l];
        const bad = t.lvlBad ? t.lvlBad[l] : !t.covered;
        const cls = d.crimes === 0 ? 'ocsh-zero' : (bad ? 'ocsh-low' : 'ocsh-ok');
        return el('div', { className: 'ocsh-cell ' + cls, title: tip(`Lv ${l}: ${plural(d.crimes, 'crime')}, ${plural(d.open, 'open slot')}` + (api.status === 'ok' && api.demand && api.demand[l] ? `, ${api.demand[l]} members free up within ${DEMAND_WINDOW_H}h` : '')) }, [
          el('b', { textContent: String(l) }),
          el('small', { textContent: plural(d.crimes, 'crime') }),
          el('small', { textContent: plural(d.open, 'slot') + (api.status === 'ok' && api.demand && api.demand[l] ? ` · ↓${api.demand[l]}` : '') }),
        ]);
      });
      return el('div', { className: 'ocsh-tier' + (target && target.key === t.key ? ' ocsh-next' : '') }, [
        el('div', { className: 'ocsh-tier-h', textContent: tierShort(t) }),
        el('div', { className: 'ocsh-cells' }, cells),
      ]);
    }));

    const ev = step.ev;
    const noticeEls = [];
    if (ev && ev.lowScope && ev.notices && ev.notices.length) {
      noticeEls.push(el('div', { className: 'ocsh-lowscope', textContent:
        `⚠ Low scopes (${scopes}/${LOW_SCOPE_THRESHOLD}): ` +
        ev.notices.map((n) => `Lv ${n.level} members should take Lv ${n.level - 1} slots (${n.slots} free)`).join(' · ') }));
    }

    const banner = updateBanner();
    const parts = [
      ...(banner ? [banner] : []),
      el('div', { className: 'ocsh-head' }, [
        el('span', { textContent: 'OC Spawn Helper' }),
        el('span', { className: 'ocsh-scopes', textContent: scopes !== null ? `Scopes: ${scopes}` : '' }),
      ]),
      grid,
      ...noticeEls,
    ];

    if (['okay', 'select', 'spawn'].includes(step.type)) {
      const main = el('button', {
        type: 'button',
        className: 'torn-btn ocsh-main' + (step.type === 'spawn' ? ' ocsh-spawn' : ''),
        textContent: step.label,
        title: tip('One press = one click on one native Torn button.'),
      });
      main.addEventListener('click', pressStep);
      parts.push(main, el('div', { className: 'ocsh-hint', textContent: step.hint || '' }));
    } else if (step.type === 'blocked') {
      parts.push(el('div', {
        className: 'ocsh-bad',
        textContent: `Not enough scopes for ${tierShort(step.blocked)}: needs ${step.blocked.cost}, you have ${scopes}.`,
      }));
    } else if (step.type === 'missing') {
      // Right after SPAWN / Okay Torn swaps its buttons for a moment: stay quiet, only complain if it lasts.
      parts.push(step.phase === 'wait'
        ? el('div', { className: 'ocsh-hint', style: { padding: '6px 0' }, textContent: 'Waiting for Torn…' })
        : el('div', { className: 'ocsh-bad', textContent: 'Native tier/SPAWN button not found or disabled (layout changed?).' }));
    } else {
      parts.push(el('div', { className: 'ocsh-done', textContent: `✓ All covered (levels 1-${MAX_LEVEL}) — nothing to spawn` }));
    }

    parts.push(membersBlock());
    if (api.status === 'ok' && api.pageData) {
      const diff = [];
      for (let l = 1; l <= MAX_LEVEL; l++) {
        const a = api.pageData[l];
        const d = data[l];
        if (a.crimes !== d.crimes || a.open !== d.open) diff.push(`Lv ${l} (page ${d.crimes}/${d.open}, API ${a.crimes}/${a.open})`);
      }
      if (diff.length) parts.push(el('div', { className: 'ocsh-meta', textContent: 'API vs page differ (crimes/slots): ' + diff.join(' · ') }));
    }

    // manual tier choice (covered or not), collapsed
    const alts = tiers.map((t) => {
      const cant = scopes !== null && scopes < t.cost;
      const b = el('button', {
        type: 'button',
        className: 'torn-btn ocsh-alt',
        textContent: tierShort(t),
        disabled: cant,
        title: tip(cant ? `Needs ${t.cost} scopes, you have ${scopes}` : 'Makes this the target tier (selects it on the page).'),
      });
      b.addEventListener('click', () => chooseTier(t));
      return b;
    });
    parts.push(el('details', {}, [el('summary', { textContent: 'Choose another tier' }), el('div', {}, alts)]));

    q('#' + PANEL_ID)?.remove();
    spawner.insertAdjacentElement('afterend', el('div', { id: PANEL_ID }, parts));
  }


  // ----- API: members below requirements (api.torn.com only) ------------------

  const api = { status: 'nokey', flagged: [], checked: 0, updatedAt: 0, msg: '', blocked: false, inflight: false,
                lastTry: 0, backoffUntil: 0, truncated: false, warnOpen: false, keyOpen: false,
                names: {}, namesAt: 0, demand: null, pageData: null };
  // Home-page extras (api.torn.com only): company trains (only if the key owner is a director) and members inactive 1d+.
  const extra = { trains: null, trainsOff: false, inactive: null, inactiveList: [], stockEmpty: null, refillUnused: null, refillOff: false, piUnrented: null, piExpiring: null, propsOff: false, divCount: null, divOff: false, acr: null, lastTry: 0, backoffUntil: 0, inflight: false, blocked: false };

  function getKey() { try { return localStorage.getItem(KEY_STORAGE) || ''; } catch (e) { return ''; } }
  function saveKey(k) { try { localStorage.setItem(KEY_STORAGE, k); return true; } catch (e) { return false; } }
  function removeKey() { try { localStorage.removeItem(KEY_STORAGE); } catch (e) { /* ignore */ } }
  const validKey = (k) => /^[A-Za-z0-9]{16}$/.test(k);
  const redraw = () => { lastSignature = ''; home.sig = ''; update(); }; // only redraws this script's own UI

  function findFlagged(crimes) {
    const flagged = [];
    let checked = 0;
    crimes.forEach((c) => {
      const req = c ? REQUIRED_PASS_RATE[c.difficulty] : null;
      if (req === null || req === undefined || !Array.isArray(c.slots)) return;
      c.slots.forEach((sl) => {
        if (!sl || !sl.user || typeof sl.checkpoint_pass_rate !== 'number') return;
        checked++;
        if (sl.checkpoint_pass_rate < req) {
          flagged.push({
            crimeId: c.id, rate: sl.checkpoint_pass_rate, req, userId: sl.user.id,
          });
        }
      });
    });
    flagged.sort((a, b) => (a.rate - a.req) - (b.rate - b.req)); // worst first
    return { flagged, checked };
  }

  // Members that will be free within DEMAND_WINDOW_H hours, per level (crimes in Planning: ready_at set, not executed).
  function computeDemand(crimes) {
    const demand = {};
    const limit = Date.now() + DEMAND_WINDOW_H * 3600 * 1000;
    crimes.forEach((c) => {
      if (!c || !Array.isArray(c.slots) || typeof c.ready_at !== 'number' || c.executed_at) return;
      if (c.ready_at * 1000 > limit) return;
      const filled = c.slots.filter((sl) => sl && sl.user).length;
      demand[c.difficulty] = (demand[c.difficulty] || 0) + filled;
    });
    return demand;
  }

  // Same shape as readData() (crimes + open slots per level) but built from the API, for pages where the OC list is not shown.
  // A crime counts when it still has at least one open slot and was not executed (that is what the Recruiting list shows;
  // crimes that went back to recruiting after someone left keep their planning dates, so dates are NOT used here).
  function dataFromApi(crimes) {
    const data = {};
    for (let l = 1; l <= MAX_LEVEL; l++) data[l] = { crimes: 0, open: 0 };
    crimes.forEach((c) => {
      if (!c || !data[c.difficulty] || !Array.isArray(c.slots) || c.executed_at) return;
      const open = c.slots.filter((sl) => sl && !sl.user).length;
      if (open === 0) return;
      data[c.difficulty].crimes += 1;
      data[c.difficulty].open += open;
    });
    return data;
  }

  function handleApiError(err) {
    const code = err && err.code;
    console.warn('[OC Spawn Helper] Torn API error', code, err && err.error);
    api.status = 'error'; api.demand = null; api.pageData = null;
    if ([2, 10, 13, 16, 18, 7].includes(code)) {
      api.blocked = true; // permanent: no more calls until the user presses Retry / changes the key
      api.msg = ({
        2: 'The API key is not valid.',
        10: 'The key owner is in federal jail.',
        13: 'The key is disabled because its owner was inactive for 7+ days.',
        16: 'This key has no faction access. Use a minimal key with faction/OC permission.',
        18: 'This API key is paused.',
        7: 'This key cannot read faction crimes (is the key owner in the faction?).',
      })[code];
    } else if (code === 5) {
      api.backoffUntil = (Math.floor(Date.now() / 60000) + 1) * 60000 + 1000; // next minute window
      api.msg = 'Torn API rate limit reached; will retry shortly.';
    } else {
      api.msg = `Torn API error${code !== undefined ? ' ' + code : ''}; will retry.`;
    }
  }

  // Member names for the flagged users (one extra read-only call to api.torn.com, cached in memory for 10 min).
  // Fail-open: if anything is odd the list simply shows [ID] without a name.
  async function fetchNames(key) {
    if (!api.flagged.length) return;
    const missing = api.flagged.some((f) => !api.names[f.userId]);
    if (!missing && Date.now() - api.namesAt < 600000) return;
    if (Date.now() - api.namesAt < 60000) return; // never more than once a minute
    api.namesAt = Date.now();
    try {
      const res = await fetch('https://api.torn.com/v2/faction/members?striptags=true&key=' + encodeURIComponent(key));
      const json = await res.json();
      if (json && json.error) { console.warn('[OC Spawn Helper] names error', json.error.code); return; }
      if (json && Array.isArray(json.members)) {
        json.members.forEach((m) => { if (m && m.id !== undefined && typeof m.name === 'string') api.names[m.id] = m.name; });
      }
    } catch (e) { console.warn('[OC Spawn Helper] names request failed', e); }
  }

  async function fetchMembers(manual) {
    const key = getKey();
    if (!validKey(key)) { api.status = 'nokey'; return; }
    const now = Date.now();
    if (api.inflight || api.blocked || now < api.backoffUntil) return;
    if (now - api.lastTry < (manual ? API_MIN_MANUAL_MS : API_REFRESH_MS)) return;
    api.inflight = true;
    api.lastTry = now;
    if (api.status !== 'ok') api.status = 'loading';
    redraw();
    try {
      const res = await fetch('https://api.torn.com/v2/faction/crimes?cat=available&limit=100&key=' + encodeURIComponent(key));
      const json = await res.json();
      if (json && json.error) {
        handleApiError(json.error);
      } else if (json && Array.isArray(json.crimes)) { // fail closed: only trust the expected shape
        const r = findFlagged(json.crimes);
        Object.assign(api, { status: 'ok', flagged: r.flagged, checked: r.checked, updatedAt: Date.now(), msg: '', truncated: json.crimes.length >= 100, demand: computeDemand(json.crimes), pageData: dataFromApi(json.crimes) });
        await fetchNames(key);
      } else {
        api.status = 'error'; api.demand = null; api.pageData = null;
        api.msg = 'Unexpected response from the Torn API.';
        console.warn('[OC Spawn Helper] unexpected API response', json);
      }
    } catch (e) {
      api.status = 'error'; api.demand = null; api.pageData = null;
      api.msg = 'Could not reach the Torn API; will retry.';
      console.warn('[OC Spawn Helper] API request failed', e);
    } finally {
      api.inflight = false;
      redraw();
    }
  }

  // Looks for a numeric "trains" in a company profile response (shape not guaranteed, so search a few levels; fail closed).
  function findTrains(o, d) {
    if (!o || typeof o !== 'object' || d > 3) return null;
    if (typeof o.trains === 'number') return o.trains;
    if (typeof o.trains_available === 'number') return o.trains_available;
    if (typeof o.available_trains === 'number') return o.available_trains;
    for (const k of Object.keys(o)) { const v = findTrains(o[k], d + 1); if (v !== null) return v; }
    return null;
  }

  // Home page only. Two read-only calls to api.torn.com at most once per EXTRA_REFRESH_MS:
  //  - /faction/members -> how many members have last_action 1 day or older
  //  - /company/profile -> trains (only a director's own profile contains it; anyone else simply gets no trains alert)
  async function fetchExtras() {
    const key = getKey();
    if (!validKey(key) || extra.inflight || extra.blocked || api.blocked) return;
    const now = Date.now();
    if (now < extra.backoffUntil || now - extra.lastTry < EXTRA_REFRESH_MS) return;
    extra.inflight = true; extra.lastTry = now;
    const stopOn = (err) => {
      const code = err && err.code;
      console.warn('[OC Spawn Helper] extras API error', code, err && err.error);
      if ([2, 10, 13, 18].includes(code)) extra.blocked = true;
      if (code === 5) extra.backoffUntil = (Math.floor(Date.now() / 60000) + 1) * 60000 + 1000;
    };
    try {
      try {
        const res = await fetch('https://api.torn.com/v2/faction/members?striptags=true&key=' + encodeURIComponent(key));
        const json = await res.json();
        if (json && json.error) stopOn(json.error);
        else if (json && Array.isArray(json.members)) {
          const t = Math.floor(Date.now() / 1000);
          const list = json.members
            .filter((m) => m && m.id !== undefined && m.last_action && typeof m.last_action.timestamp === 'number' && t - m.last_action.timestamp >= INACTIVE_SECONDS)
            .map((m) => ({ id: m.id, name: typeof m.name === 'string' ? m.name : '', days: Math.floor((t - m.last_action.timestamp) / 86400) }))
            .sort((a, b) => b.days - a.days); // longest inactive first
          extra.inactiveList = list;
          extra.inactive = list.length;
        }
      } catch (e) { console.warn('[OC Spawn Helper] members request failed', e); }
      if (!extra.blocked && !extra.refillOff && Date.now() >= extra.backoffUntil) {
        try {
          const res = await fetch('https://api.torn.com/v2/user/refills?key=' + encodeURIComponent(key));
          const json = await res.json();
          if (json && json.error) {
            stopOn(json.error);
            if (![5, 2, 10, 13, 18].includes(json.error.code)) extra.refillOff = true; // no access: skip quietly
          } else if (json && json.refills && typeof json.refills.energy === 'boolean') { // fail closed on unexpected shape
            extra.refillUnused = REFILL_TRUE_MEANS_USED ? !json.refills.energy : json.refills.energy;
          }
        } catch (e) { console.warn('[OC Spawn Helper] refills request failed', e); }
      }
      // Private Island: not rented out, or rent ending within PI_EXPIRY_DAYS (/v2/user/properties, Limited key for "status").
      if (!extra.blocked && !extra.propsOff && Date.now() >= extra.backoffUntil) {
        try {
          const res = await fetch('https://api.torn.com/v2/user/properties?striptags=true&key=' + encodeURIComponent(key));
          const json = await res.json();
          if (json && json.error) {
            stopOn(json.error);
            if (![5, 2, 10, 13, 18].includes(json.error.code)) extra.propsOff = true; // e.g. key level too low: skip quietly
          } else if (json && Array.isArray(json.properties)) {
            const pis = json.properties.filter((p) => p && /private island/i.test(JSON.stringify(p.property || '')));
            extra.piUnrented = pis.filter((p) => p.status === 'for_rent').length;
            extra.piExpiring = pis.filter((p) => p.status === 'rented' && typeof p.rental_period_remaining === 'number' && p.rental_period_remaining <= PI_EXPIRY_DAYS).length;
          }
        } catch (e) { console.warn('[Ita Manager] properties request failed', e); }
      }
      // Stock dividends ready to collect (/v2/user/stocks -> stocks[].bonus.available), except EVL.
      if (!extra.blocked && !extra.divOff && Date.now() >= extra.backoffUntil) {
        try {
          if (!extra.acr) {
            const rt = await fetch('https://api.torn.com/v2/torn/stocks?key=' + encodeURIComponent(key));
            const jt = await rt.json();
            if (jt && jt.error) stopOn(jt.error);
            else { const m = stockAcrMap(jt, {}, 0); if (Object.keys(m).length > 10) extra.acr = m; }
          }
          if (extra.acr && !extra.blocked && Date.now() >= extra.backoffUntil) {
            const res = await fetch('https://api.torn.com/v2/user/stocks?key=' + encodeURIComponent(key));
            const json = await res.json();
            if (json && json.error) {
              stopOn(json.error);
              if (![5, 2, 10, 13, 18].includes(json.error.code)) extra.divOff = true;
            } else if (json && Array.isArray(json.stocks)) {
              const ready = json.stocks.filter((s2) => s2 && s2.bonus && s2.bonus.available === true && NO_DIVIDEND_ACRS.indexOf(extra.acr[s2.id]) === -1).map((s2) => extra.acr[s2.id] || s2.id);
              extra.divCount = ready.length;
              console.log('[Ita Manager] dividends ready:', ready.join(',') || '-');
            }
          }
        } catch (e) { console.warn('[Ita Manager] stocks request failed', e); }
      }
      if (!extra.blocked && !extra.trainsOff && Date.now() >= extra.backoffUntil) {
        try {
          const res = await fetch('https://api.torn.com/v2/company/profile?striptags=true&key=' + encodeURIComponent(key));
          const json = await res.json();
          if (json && json.error) {
            stopOn(json.error);
            if (![5, 2, 10, 13, 18].includes(json.error.code)) extra.trainsOff = true; // no company / not a director / no access: skip quietly
          } else {
            let tr = findTrains(json, 0);
            if (tr === null) {
              // Fallback: older company endpoint ("detailed" carries trains_available for the director).
              const r1 = await fetch('https://api.torn.com/company/?selections=detailed&key=' + encodeURIComponent(key));
              const j1 = await r1.json();
              if (j1 && j1.error) { console.warn('[Ita Manager] company detailed error', j1.error.code); if ([5, 2, 10, 13, 18].includes(j1.error.code)) stopOn(j1.error); }
              else tr = findTrains(j1, 0);
              console.log('[Ita Manager] trains:', tr === null ? 'no trains field found' : tr);
            }
            extra.trains = tr;                 // null when neither endpoint has trains (not a director)
            if (tr === null) extra.trainsOff = true;
          }
          // Director only: is the company's total stock 0? (/company/stock -> { stock: [ { in_stock, ... } ] })
          if (extra.trains !== null && !extra.blocked && Date.now() >= extra.backoffUntil) {
            const res2 = await fetch('https://api.torn.com/v2/company/stock?striptags=true&key=' + encodeURIComponent(key));
            const j2 = await res2.json();
            if (j2 && j2.error) stopOn(j2.error);
            else if (j2 && Array.isArray(j2.stock) && j2.stock.length && j2.stock.every((it) => it && typeof it.in_stock === 'number')) {
              extra.stockEmpty = j2.stock.reduce((a, it) => a + it.in_stock, 0) === 0;
            }
          }
        } catch (e) { console.warn('[OC Spawn Helper] company request failed', e); }
      }
    } finally {
      extra.inflight = false;
      redraw();
    }
  }

  function keyForm() {
    const rows = [
      ['Data Storage', 'Only locally (the key, last scope count, box position, activity averages cached up to 12 hours). Other API data: not stored.'],
      ['Data Sharing', 'Nobody'],
      ['Purpose of Use', 'Other: OC spawn suggestions, faction/company alerts and average activity on the userlist'],
      ['Key Storage & Sharing', 'Stored locally in your browser / Not shared'],
      ['Key Access Level', 'Minimal (faction API access). Home alerts also read faction members, your own daily refill status, your own properties (Private Island rent status), your own stocks (dividend ready) and, for a director, your own company profile (trains) and stock. Properties/stocks need a Limited key; without it those two alerts stay off. Userlist averages only need public data.'],
    ];
    const table = el('table', { className: 'ocsh-tos' }, rows.map((r) => el('tr', {}, [el('td', { textContent: r[0] }), el('td', { textContent: r[1] })])));
    const input = el('input', { type: 'password', className: 'ocsh-key', placeholder: '16-character API key', autocomplete: 'off' });
    const err = el('div', { className: 'ocsh-bad', style: { padding: '2px 0' } });
    const save = el('button', { type: 'button', className: 'torn-btn ocsh-alt', textContent: 'Save key' });
    save.addEventListener('click', () => {
      const k = input.value.trim();
      if (!validKey(k)) { err.textContent = 'A Torn API key has exactly 16 letters/numbers.'; return; }
      if (!saveKey(k)) { err.textContent = 'Could not store the key in this browser.'; return; }
      Object.assign(api, { blocked: false, backoffUntil: 0, lastTry: 0, status: 'loading', msg: '' });
      Object.assign(extra, { trainsOff: false, lastTry: 0, backoffUntil: 0, blocked: false });
      fetchMembers(true);
    });
    const det = el('details', { className: 'ocsh-members', open: api.keyOpen }, [
      el('summary', { textContent: 'Member requirement alerts (optional, needs API key)' }),
      el('div', { className: 'ocsh-meta', textContent: 'Requests go only to api.torn.com (read-only: your faction\'s organized crimes).' }),
      table, input, err, save,
    ]);
    det.addEventListener('toggle', () => { api.keyOpen = det.open; });
    return det;
  }

  function flaggedListEl() {
    return el('div', {}, api.flagged.map((f) => {
      const li = el('div', { className: 'ocsh-li' });
      li.append(`${f.rate}% (min ${f.req}%) · `);
      const name = api.names[f.userId];
      li.append(el('a', { href: 'https://www.torn.com/profiles.php?XID=' + encodeURIComponent(f.userId), target: '_blank', rel: 'noopener', textContent: (name ? name + ' ' : '') + '[' + f.userId + ']' }));
      li.append(' · ');
      li.append(el('a', { href: 'https://www.torn.com/factions.php?step=your&type=1#/tab=crimes&crimeId=' + encodeURIComponent(f.crimeId), textContent: 'Open OC' }));
      return li;
    }));
  }

  function membersBlock() {
    if (!validKey(getKey())) return keyForm();
    const wrap = el('div', { className: 'ocsh-members' });
    const link = (text, fn) => { const b = el('button', { type: 'button', className: 'ocsh-link', textContent: text }); b.addEventListener('click', fn); return b; };
    const footer = el('div', { className: 'ocsh-meta' }, []);
    const addFooter = () => {
      if (api.updatedAt) footer.append('Updated ' + new Date(api.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' · ');
      footer.append(link('Refresh', () => fetchMembers(true)));
      footer.append(link('Remove key', () => {
        removeKey();
        Object.assign(api, { status: 'nokey', flagged: [], checked: 0, updatedAt: 0, msg: '', blocked: false, backoffUntil: 0, lastTry: 0, names: {}, namesAt: 0, demand: null, pageData: null });
        Object.assign(extra, { trains: null, trainsOff: false, inactive: null, inactiveList: [], stockEmpty: null, refillUnused: null, refillOff: false, piUnrented: null, piExpiring: null, propsOff: false, divCount: null, divOff: false, lastTry: 0, backoffUntil: 0, blocked: false });
        redraw();
      }));
      wrap.append(footer);
    };

    if (api.status === 'ok') {
      if (api.flagged.length) {
        const list = flaggedListEl();
        const det = el('details', { open: api.warnOpen }, [
          el('summary', { className: 'ocsh-warn', textContent: `⚠ ${api.flagged.length} member${api.flagged.length === 1 ? '' : 's'} below requirements` }),
          list,
        ]);
        det.addEventListener('toggle', () => { api.warnOpen = det.open; });
        wrap.append(det);
      } else {
        wrap.append(el('div', { className: 'ocsh-done', style: { padding: '2px 0' }, textContent: `✓ All ${api.checked} assigned members meet the requirements` }));
      }
      if (api.truncated) wrap.append(el('div', { className: 'ocsh-meta', textContent: 'Only the first 100 crimes were checked.' }));
    } else if (api.status === 'error') {
      wrap.append(el('div', { className: 'ocsh-bad', style: { padding: '2px 0' }, textContent: api.msg }));
      if (api.blocked) {
        wrap.append(link('Retry', () => { Object.assign(api, { blocked: false, backoffUntil: 0, lastTry: 0 }); fetchMembers(true); }));
      }
    } else {
      wrap.append(el('div', { className: 'ocsh-hint', textContent: 'Checking members…' }));
    }
    addFooter();
    return wrap;
  }

  // ----- Update notice (external GET to the script's own host; sends nothing) -----
  const upd = { latest: '', checking: false, lastTry: 0 };
  const newer = (a, b) => { // is version a newer than b?
    const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0; }
    return false;
  };
  function readUpdateCache() {
    try { return JSON.parse(localStorage.getItem(UPDATE_STORAGE) || 'null'); } catch (e) { return null; }
  }
  async function checkUpdate() {
    if (upd.checking || Date.now() - upd.lastTry < 60000) return; // hard in-memory cooldown
    const cache = readUpdateCache();
    if (cache && /^[0-9.]+$/.test(cache.latest || '')) upd.latest = cache.latest;
    if (cache && Date.now() - cache.at < UPDATE_CHECK_MS) return;
    upd.checking = true;
    upd.lastTry = Date.now();
    try {
      const res = await fetch(UPDATE_URL, { cache: 'no-store' });
      const m = /@version\s+([0-9][0-9.]*)/.exec(await res.text());
      if (m) upd.latest = m[1];
      // always remember WHEN we checked (even if the answer was odd), so we never re-ask before UPDATE_CHECK_MS
      try { localStorage.setItem(UPDATE_STORAGE, JSON.stringify({ at: Date.now(), latest: upd.latest })); } catch (e) { /* ignore */ }
    } catch (e) {
      console.warn('[OC Spawn Helper] update check failed', e);
      try { localStorage.setItem(UPDATE_STORAGE, JSON.stringify({ at: Date.now(), latest: upd.latest })); } catch (e2) { /* ignore */ }
    } finally {
      upd.checking = false;
      redraw();
    }
  }
  function updateBanner() {
    if (!upd.latest || !newer(upd.latest, SCRIPT_VERSION)) return null;
    return el('a', { className: 'ocsh-update', href: UPDATE_URL, textContent: `⬆ Update available: v${upd.latest} (you have v${SCRIPT_VERSION}) — tap to update` });
  }

  // ----- Home page (index.php): floating, draggable alert box ----------------------
  // Uses ONLY the API data (nothing is read from other Torn pages). Never clicks anything.
  const HOME = /^\/(index\.php)?$/.test(location.pathname);
  const HOME_ID = 'oc-spawn-helper-home';
  const OC_PAGE_URL = 'https://www.torn.com/factions.php?step=your&type=1#/tab=crimes';
  const home = { collapsed: false, pos: null, sig: '', inactiveOpen: false };
  let lastSavedScopes = null;
  let lastSavedScopesAt = 0;

  function readStoredScopes() {
    try {
      const o = JSON.parse(localStorage.getItem(SCOPES_STORAGE) || 'null');
      if (o && typeof o.n === 'number' && typeof o.at === 'number') return o;
    } catch (e) { /* ignore */ }
    return null;
  }
  // On the OC page: remember the scope count so the home-page box can use it (refreshed at most every 10 min).
  function rememberScopes(n) {
    if (n === null || (n === lastSavedScopes && Date.now() - lastSavedScopesAt < 600000)) return;
    lastSavedScopes = n;
    lastSavedScopesAt = Date.now();
    try { localStorage.setItem(SCOPES_STORAGE, JSON.stringify({ n, at: Date.now() })); } catch (e) { /* ignore */ }
  }
  const ago = (ms) => {
    const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (m < 60) return `${m}m`;
    const h = Math.round(m / 60);
    return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
  };

  function loadHomePrefs() {
    try {
      const p = JSON.parse(localStorage.getItem(HOME_STORAGE) || 'null');
      if (p) { home.pos = p.pos && typeof p.pos.x === 'number' && typeof p.pos.y === 'number' ? p.pos : null; home.collapsed = !!p.collapsed; }
    } catch (e) { /* ignore */ }
  }
  function saveHomePrefs() {
    try { localStorage.setItem(HOME_STORAGE, JSON.stringify({ pos: home.pos, collapsed: home.collapsed })); } catch (e) { /* ignore */ }
  }

  function placeHome(root, x, y) {
    const maxX = Math.max(0, window.innerWidth - root.offsetWidth);
    const maxY = Math.max(0, window.innerHeight - 40);
    root.style.left = Math.min(Math.max(0, x), maxX) + 'px';
    root.style.top = Math.min(Math.max(0, y), maxY) + 'px';
    root.style.right = 'auto';
  }

  function buildHomeRoot() {
    const root = el('div', { id: HOME_ID });
    const title = el('span', { className: 'ocsh-h-title' });
    const toggle = el('button', { type: 'button', className: 'ocsh-h-toggle', textContent: home.collapsed ? '+' : '–' });
    toggle.addEventListener('click', () => {
      home.collapsed = !home.collapsed;
      root.classList.toggle('ocsh-h-collapsed', home.collapsed);
      toggle.textContent = home.collapsed ? '+' : '–';
      saveHomePrefs();
    });
    const head = el('div', { className: 'ocsh-h-head' }, [title, toggle]);
    // drag by the header (mouse or touch)
    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest && e.target.closest('button')) return;
      const r = root.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      if (head.setPointerCapture && e.pointerId !== undefined) { try { head.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ } }
      const move = (ev) => placeHome(root, ev.clientX - dx, ev.clientY - dy);
      const up = () => {
        head.removeEventListener('pointermove', move);
        head.removeEventListener('pointerup', up);
        head.removeEventListener('pointercancel', up);
        const rr = root.getBoundingClientRect();
        const px = parseInt(root.style.left, 10);
        const py = parseInt(root.style.top, 10);
        home.pos = { x: Number.isFinite(px) ? px : Math.round(rr.left), y: Number.isFinite(py) ? py : Math.round(rr.top) };
        saveHomePrefs();
      };
      head.addEventListener('pointermove', move);
      head.addEventListener('pointerup', up);
      head.addEventListener('pointercancel', up);
      e.preventDefault();
    });
    root.append(head, el('div', { className: 'ocsh-h-body' }));
    document.body.appendChild(root);
    if (home.pos) placeHome(root, home.pos.x, home.pos.y);
    return root;
  }

  // What to show on the home page: only YES/NO signals (details are on the OC page).
  function homeAlerts() {
    const out = { spawn: false, flagged: api.status === 'ok' ? api.flagged.length : 0,
                  inactive: extra.inactive || 0, stockEmpty: extra.stockEmpty === true, refill: extra.refillUnused === true, piUnrented: extra.piUnrented || 0, piExpiring: extra.piExpiring || 0, div: extra.divCount || 0, trains: (typeof extra.trains === 'number' && extra.trains >= TRAINS_ALERT) ? extra.trains : 0 };
    if (api.status !== 'ok' || !api.pageData || !api.demand) return applySnooze(out);
    const st = readStoredScopes();
    const ev = evaluateDemand(api.pageData, st ? st.n : null);
    out.spawn = !!(ev.next || ev.blocked) && !(st && st.n < 40); // known scope under 40: nothing to spawn yet
    return applySnooze(out);
  }
  function applySnooze(out) {
    const z = readSnooze();
    Object.keys(z).forEach((k) => { if (k in out) out[k] = (typeof out[k] === 'boolean') ? false : 0; });
    return out;
  }

  function homeShouldShow() {
    if (!validKey(getKey())) return false;                 // opt-in: nothing on the home page without a key
    if (api.status === 'error' && api.blocked) return true; // key problem the user must fix
    const a = homeAlerts();
    return a.spawn || a.flagged > 0 || a.inactive > 0 || a.trains > 0 || a.stockEmpty || a.refill || a.piUnrented > 0 || a.piExpiring > 0 || a.div > 0;
  }

  // One alert line with a small x: hides that alert for 24h (only writes localStorage and redraws this box; no network).
  function alertRow(k, text, node) {
    const x = el('button', { type: 'button', className: 'ocsh-h-x', textContent: '✕', title: 'Hide for 24h' });
    x.addEventListener('click', () => { snoozeAlert(k); home.sig = ''; updateHome(); });
    return el('div', { className: 'ocsh-h-row' }, [node || el('div', { className: 'ocsh-warn ocsh-h-line', textContent: text }), x]);
  }

  function renderHome() {
    const existing = q('#' + HOME_ID);
    if (!homeShouldShow()) { if (existing) existing.remove(); return; }
    injectStyle();
    const root = existing || buildHomeRoot();
    root.classList.toggle('ocsh-h-collapsed', home.collapsed);
    const a = homeAlerts();
    const parts = [];
    const banner = updateBanner();
    if (banner) parts.push(banner);
    if (api.status === 'error' && api.blocked) {
      parts.push(el('div', { className: 'ocsh-bad', textContent: api.msg }));
      const retry = el('button', { type: 'button', className: 'ocsh-link', textContent: 'Retry' });
      retry.addEventListener('click', () => { Object.assign(api, { blocked: false, backoffUntil: 0, lastTry: 0 }); Object.assign(extra, { blocked: false, lastTry: 0, backoffUntil: 0 }); fetchMembers(true); });
      parts.push(retry);
    } else {
      if (a.spawn) parts.push(alertRow('spawn', '⚠ Spawn needed'));
      if (a.flagged > 0) parts.push(alertRow('flagged', `⚠ ${a.flagged} member${a.flagged === 1 ? '' : 's'} under reqs`));
      if (a.trains > 0) parts.push(alertRow('trains', `⚠ ${a.trains} trains (use them)`));
      if (a.refill) parts.push(alertRow('refill', '⚠ Energy refill not used today'));
      if (a.piUnrented > 0) parts.push(alertRow('piUnrented', '⚠ Private Island not rented'));
      if (a.piExpiring > 0) parts.push(alertRow('piExpiring', `⚠ Private Island rent ends in ${PI_EXPIRY_DAYS}d or less`));
      if (a.div > 0) parts.push(alertRow('div', '', el('a', { className: 'ocsh-warn ocsh-h-line', href: STOCKS_URL, textContent: '⚠ Stock dividends to collect ›', style: { textDecoration: 'none' } })));
      if (a.stockEmpty) parts.push(alertRow('stockEmpty', '⚠ Company stock is 0'));
      if (a.inactive > 0) {
        const tog = el('button', { type: 'button', className: 'ocsh-warn ocsh-h-tog', textContent: `⚠ ${a.inactive} member${a.inactive === 1 ? '' : 's'} inactive 1d+ ${home.inactiveOpen ? '▾' : '▸'}` });
        tog.addEventListener('click', () => { home.inactiveOpen = !home.inactiveOpen; home.sig = ''; renderHome(); }); // only redraws this box
        parts.push(alertRow('inactive', '', tog));
        if (home.inactiveOpen) {
          const ul = el('ul', { className: 'ocsh-h-list' });
          extra.inactiveList.forEach((m) => {
            const li = el('li');
            li.append(el('a', { href: 'https://www.torn.com/profiles.php?XID=' + encodeURIComponent(m.id), target: '_blank', rel: 'noopener', textContent: (m.name ? m.name + ' ' : '') + '[' + m.id + ']' }));
            li.append(document.createTextNode(' · ' + m.days + 'd'));
            ul.append(li);
          });
          parts.push(ul);
        }
      }
    }
    parts.push(el('a', { className: 'ocsh-h-go', href: OC_PAGE_URL, textContent: 'Open OC page' }));
    root.querySelector('.ocsh-h-title').textContent = 'OC ⚠';
    const body = root.querySelector('.ocsh-h-body');
    body.textContent = '';
    body.append(el('div', { id: PANEL_ID }, parts));
  }

  function updateHome() {
    checkUpdate();       // gated: at most once per UPDATE_CHECK_MS
    fetchMembers(false); // gated: valid key only, at most once per API_REFRESH_MS (api.torn.com only)
    fetchExtras();       // gated: home only, at most once per EXTRA_REFRESH_MS (api.torn.com only)
    const sc = readStoredScopes();
    const sig = JSON.stringify([api.status, api.updatedAt, api.msg, api.blocked, api.flagged.length, extra.inactive, extra.trains, extra.stockEmpty, extra.refillUnused, extra.piUnrented, extra.piExpiring, extra.divCount, home.inactiveOpen, Object.keys(api.names).length, upd.latest, sc && sc.n, validKey(getKey()), Object.keys(readSnooze()).sort().join()]);
    if (sig === home.sig) return;
    home.sig = sig;
    renderHome();
  }

  if (HOME) {
    loadHomePrefs();
    window.addEventListener('resize', () => { const r = q('#' + HOME_ID); if (r && home.pos) placeHome(r, home.pos.x, home.pos.y); });
  }

  // Timer: re-checks members (API call to api.torn.com only; gated by API_REFRESH_MS and by a valid key).
  setInterval(() => { if ((HOME || q('#' + PANEL_ID)) && !document.hidden) { fetchMembers(false); if (HOME) fetchExtras(); } }, 30000);

  // ----- Update cycle (only redraws THIS panel; never clicks anything) -------

  function update() {
    if (HOME) { updateHome(); return; }
    if (!q('#faction-crimes') || !recruitingTabActive()) {
      q('#' + PANEL_ID)?.remove();
      lastSignature = '';
      manualTarget = null;
      return;
    }
    if (!q('[class*="manualSpawnerContainer"]')) return;
    // avoid showing "everything missing" while the list is still loading
    if (!(q('[data-oc-id]') || q('[class*="notInvolvedMembers"]'))) return;

    if (noticeOkayButton()) manualTarget = null; // a spawn just happened: back to the suggestion

    const data = readData();
    const scopes = readScopes();
    rememberScopes(scopes); // keeps the last scope count for the home-page box
    const step = computeStep(data, scopes);

    if (step.type === 'missing') {
      if (!missingSince) missingSince = Date.now();
      const waited = Date.now() - missingSince;
      step.phase = waited < MISSING_GRACE_MS ? 'wait' : 'fail';
      if (step.phase === 'wait') {
        // one-shot re-check that only REDRAWS this panel (it never clicks or sends anything)
        clearTimeout(missingTimer);
        missingTimer = setTimeout(() => { lastSignature = ''; update(); }, MISSING_GRACE_MS - waited + 100);
      }
    } else {
      missingSince = 0;
    }

    // Torn re-creates its spawner bar after a spawn, which can leave it BELOW our panel: keep the panel right under it.
    const existing = q('#' + PANEL_ID);
    const spawner = q('[class*="manualSpawnerContainer"]');
    if (existing && spawner && existing.previousElementSibling !== spawner) {
      spawner.insertAdjacentElement('afterend', existing);
    }

    checkUpdate(); // gated: at most once per UPDATE_CHECK_MS
    fetchMembers(false); // gated: only with a valid key, at most once per API_REFRESH_MS (api.torn.com only)

    const sig = JSON.stringify([data, scopes, step.type, step.label || '', step.blocked ? step.blocked.key : '', manualTarget, step.phase || '', api.status, api.updatedAt, api.msg, api.blocked, validKey(getKey()), api.demand, upd.latest]);
    if (sig === lastSignature && q('#' + PANEL_ID)) return;
    lastSignature = sig;
    render(data, scopes, step);
  }

  let timer = null;
  const observer = new MutationObserver((mutations) => {
    if (mutations.every((m) => m.target instanceof Element && (m.target.closest('#' + PANEL_ID) || m.target.closest('#' + HOME_ID)))) return;
    clearTimeout(timer);
    timer = setTimeout(update, 300);
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-label', 'disabled'] });

  update();
})();

// ===== Userlist: average daily activity (page.php?sid=UserList) ================
(function () {
  'use strict';
  if (!/^\/page\.php/.test(location.pathname)) return; // only runs on page.php (userlist); the OC module above handles factions.php / index.php

  // ===== Configuration =====================================================
  const KEY_STORAGE = 'ocsh_api_key';          // same key as the rest of Torn Manager
  const CACHE_STORAGE = 'ocsh_activity_cache4';
  const WINDOWS = [30, 7, 3, 1];
  const DAYS = 30;                       // averaging window
  const CACHE_TTL_MS = 12 * 3600 * 1000;
  const REQUEST_GAP_MS = 1000;           // at most one API call per second
  const LOW_MIN = 30;                    // minutes/day: below -> red
  const OK_MIN = 60;                     // below -> amber, otherwise green
  const MAX_CACHE = 3000;
  const BOX_ID = 'tac-box';

  const validKey = (k) => /^[A-Za-z0-9]{16}$/.test(k);
  const isUserList = () => /[?&]sid=UserList/i.test(location.search);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ===== Storage ===========================================================
  const getKey = () => { try { return localStorage.getItem(KEY_STORAGE) || ''; } catch (e) { return ''; } };
  const saveKey = (k) => { try { localStorage.setItem(KEY_STORAGE, k); return true; } catch (e) { return false; } };
  function loadCache() { try { return JSON.parse(localStorage.getItem(CACHE_STORAGE) || '{}') || {}; } catch (e) { return {}; } }
  function saveCache() {
    try {
      const ids = Object.keys(cache);
      if (ids.length > MAX_CACHE) ids.sort((a, b) => cache[a].t - cache[b].t).slice(0, ids.length - MAX_CACHE).forEach((i) => delete cache[i]);
      localStorage.setItem(CACHE_STORAGE, JSON.stringify(cache));
    } catch (e) { /* ignore */ }
  }
  const cache = loadCache(); // { id: { m: minutesPerDay | null, t: timestampMs } }
  const fresh = (id) => cache[id] && Date.now() - cache[id].t < CACHE_TTL_MS;

  // ===== State =============================================================
  const st = { blocked: false, msg: '', running: false, backoffUntil: 0, done: 0, total: 0, rows: 0, links: 0, excluded: 0 };
  const queue = [];                      // player ids waiting for an API answer
  const queued = new Set();
  const visIds = new Set();              // ids currently visible on the page

  function el(tag, props, kids) {
    const n = document.createElement(tag);
    if (props) Object.keys(props).forEach((k) => { if (k === 'style') Object.assign(n.style, props[k]); else n[k] = props[k]; });
    (kids || []).forEach((c) => n.append(c));
    return n;
  }

  function injectStyle() {
    if (document.getElementById('tac-style')) return;
    document.head.append(el('style', { id: 'tac-style', textContent: `
      .tac-badge{display:inline-block;min-width:34px;margin-right:4px;padding:0 3px;border-radius:3px;background:#2b2b2b;color:#bbb;font:bold 11px/16px Arial,sans-serif;text-align:center;vertical-align:middle}
      .tac-badge{position:absolute;font-size:13px;line-height:20px;padding:0 6px;margin:0}
      .tac-badge.low{color:#ff7a7a}.tac-badge.mid{color:#ffb454}.tac-badge.ok{color:#8fd36f}
      #${BOX_ID}{position:fixed;bottom:120px;left:6px;z-index:99999;max-width:190px;background:#222;border:1px solid #444;border-radius:6px;padding:6px 8px;color:#ddd;font:12px/1.35 Arial,sans-serif}
      #${BOX_ID} .tac-bad{color:#ff7a7a;font-weight:bold}
      #${BOX_ID} table{border-collapse:collapse;margin:4px 0;width:100%}
      #${BOX_ID} td{border:1px solid #444;padding:2px 4px;font-size:11px;vertical-align:top}
      #${BOX_ID} input{width:100%;box-sizing:border-box;margin:3px 0;padding:4px;font-size:12px}
      #${BOX_ID} button{background:#2c5a2c;color:#fff;border:0;border-radius:4px;padding:5px 9px;font-size:12px;cursor:pointer}
    ` }));
  }

  // ===== Page: find the rows being viewed ==================================
  // NOTE: no [class*="sidebar"] here: Torn's own main content wrapper has "responsive-sidebar-container" in its class.
  const EXCLUDE = '#' + BOX_ID + ', #chatRoot, #sidebarroot, #topHeaderBanner, header';

  // One entry per player ID found in the page's profile links (rows are not assumed to be <li>).
  function rows() {
    const byId = new Map();
    st.excluded = 0;
    document.querySelectorAll('a[href*="XID="]').forEach((a) => {
      if (a.closest(EXCLUDE)) { st.excluded++; return; }
      const m = /[?&]XID=(\d+)/.exec(a.getAttribute('href') || '');
      if (!m) return;
      if (!byId.has(m[1])) byId.set(m[1], []);
      byId.get(m[1]).push(a);
    });
    const out = [];
    visIds.clear();
    byId.forEach((as, id) => {
      // Only players you can actually see: rows hidden by a filter (e.g. TornTools donator filter) are skipped.
      if (!document.hidden && !as.some((x) => x.getClientRects().length > 0)) return;
      visIds.add(id);
      // prefer the link that carries the name / honor banner
      const a = as.find((x) => x.matches('a.user.name, [class*="name"]') || x.querySelector('[class*="honor"], img')) || as[0];
      out.push({ id, a });
    });
    return out;
  }

  // Badges live in our own overlay layer (never inside Torn's list), so they cannot alter Torn's layout.
  const badgeRows = new Map();
  function overlay() {
    let o = document.getElementById('tac-overlay');
    if (!o) {
      o = el('div', { id: 'tac-overlay' });
      o.style.cssText = 'position:absolute;top:0;left:0;width:0;height:0;z-index:99998;pointer-events:none';
      document.body.appendChild(o);
    }
    return o;
  }
  function rowBox(a) {
    let n = a;
    for (let i = 0; n && n !== document.body && i < 8; i++, n = n.parentNode) {
      const r = n.getBoundingClientRect();
      if (r.width >= window.innerWidth * 0.7 && r.height > 0 && r.height < 260) return r;
    }
    return a.getBoundingClientRect();
  }
  function place(b, row) {
    if (!row.a.isConnected) { b.style.display = 'none'; return; }
    const r = rowBox(row.a);
    if (!r.width && !r.height) { b.style.display = 'none'; return; }
    b.style.display = '';
    b.style.left = Math.round(r.left + window.scrollX + 6) + 'px';   // under the status dot: free space, never covers names
    b.style.top = Math.round(r.bottom + window.scrollY - 24) + 'px';
  }
  function reposition() {
    badgeRows.forEach((row, id) => {
      const b = document.querySelector('.tac-badge[data-id="' + id + '"]');
      if (b) place(b, row);
    });
  }
  function badgeFor(row) {
    let b = document.querySelector('.tac-badge[data-id="' + row.id + '"]');
    if (!b || !b.isConnected) {
      b = el('span', { className: 'tac-badge', textContent: '…' });
      b.dataset.id = row.id;
      overlay().appendChild(b);
    }
    badgeRows.set(row.id, row);
    place(b, row);
    return b;
  }

  function paint(row) {
    const b = badgeFor(row);
    const c = cache[row.id];
    b.classList.remove('low', 'mid', 'ok');
    if (!c) { b.textContent = '…'; return; }
    if (c.m === null) { b.textContent = '—' + (c.why || ''); return; }
    b.textContent = Math.round(c.m) + 'm';
    b.classList.add(c.m < LOW_MIN ? 'low' : c.m < OK_MIN ? 'mid' : 'ok');
  }

  // ===== API ===============================================================
  // Finds "timeplayed" (seconds) in a personalstats response without relying on one exact shape; fails closed (null).
  function pickTime(j, d) {
    if (!j || typeof j !== 'object' || (d || 0) > 5) return null;
    if (j.name === 'timeplayed' && typeof j.value === 'number') return { v: j.value, t: typeof j.timestamp === 'number' ? j.timestamp : null };
    if (typeof j.timeplayed === 'number') return { v: j.timeplayed, t: null };
    for (const k of Object.keys(j)) { const r = pickTime(j[k], (d || 0) + 1); if (r !== null) return r; }
    return null;
  }

  class ApiStop extends Error { constructor(code) { super('api ' + code); this.code = code; } }

  async function stat(id, ts, key) {
    const url = 'https://api.torn.com/v2/user/' + encodeURIComponent(id) + '/personalstats?stat=timeplayed&timestamp=' + ts + '&key=' + encodeURIComponent(key);
    const res = await fetch(url);
    const json = await res.json();
    if (json && json.error) throw new ApiStop(json.error.code);
    return pickTime(json, 0);
  }

  function onApiError(code) {
    console.warn('[Activity Average] Torn API error', code);
    if ([2, 10, 13, 16, 18].includes(code)) {
      st.blocked = true;
      st.msg = ({ 2: 'The API key is not valid.', 10: 'The key owner is in federal jail.', 13: 'The key is disabled (owner inactive 7+ days).', 16: 'This key has no access to personal stats (use a public key).', 18: 'This API key is paused.' })[code];
    } else if (code === 5) {
      st.backoffUntil = (Math.floor(Date.now() / 60000) + 1) * 60000 + 1000; // next minute window
    } else if (code === 6 || code === 7) {
      return 'skip'; // this player cannot be read: show a dash
    }
    return 'retry';
  }

  async function worker() {
    if (st.running) return;
    st.running = true;
    try {
      while (queue.length && !st.blocked) {
        if (document.hidden) { await sleep(2000); continue; }
        const wait = st.backoffUntil - Date.now();
        if (wait > 0) { await sleep(wait); continue; }
        const key = getKey();
        if (!validKey(key)) break;
        const id = queue[0];
        if (!visIds.has(id)) { queue.shift(); queued.delete(id); st.total = Math.max(0, st.total - 1); continue; } // hidden by a filter meanwhile
        try {
          const now = Math.floor(Date.now() / 1000);
          const nowR = await stat(id, now, key);
          const nowV = nowR ? nowR.v : null;
          await sleep(REQUEST_GAP_MS);
          // New accounts have no history 30 days back: fall back to shorter windows (7d, 3d, 1d), only for those players.
          let pastV = null, days = DAYS, pastR = null;
          if (typeof nowV === 'number') {
            for (const d of WINDOWS) {
              await sleep(REQUEST_GAP_MS);
              const r = await stat(id, now - d * 86400, key);
              if (r && r.v > 0) { pastV = r.v; pastR = r; days = d; break; }
            }
          }
          // Torn's history is made of snapshots: use the snapshots' own timestamps for the real elapsed time, not the requested window.
          if (pastR && nowR && typeof pastR.t === 'number' && typeof nowR.t === 'number' && nowR.t > pastR.t) days = (nowR.t - pastR.t) / 86400;
          const ok = typeof nowV === 'number' && typeof pastV === 'number' && nowV >= pastV && days >= 0.4;
          cache[id] = { m: ok ? (nowV - pastV) / days / 60 : null, d: days, t: Date.now() };
          if (!ok) cache[id].why = typeof nowV !== 'number' ? 'n' : 'p'; // debug: now missing / past missing / past zero / reversed
          queue.shift(); queued.delete(id); st.done++;
          saveCache();
        } catch (e) {
          if (e instanceof ApiStop) {
            const r = onApiError(e.code);
            if (r === 'skip') { cache[id] = { m: null, t: Date.now(), why: 'e' + e.code }; queue.shift(); queued.delete(id); st.done++; saveCache(); }
          } else {
            console.warn('[Activity Average] request failed', e);
            await sleep(5000); // network problem: try again later
          }
        }
        scan(false);
        await sleep(REQUEST_GAP_MS);
      }
    } finally { st.running = false; box(); }
  }

  // ===== UI ================================================================
  function box() {
    let b = document.getElementById(BOX_ID);
    if (!isUserList()) { if (b) b.remove(); return; }
    injectStyle();
    if (!b) { b = el('div', { id: BOX_ID }); document.body.append(b); }
    b.textContent = '';
    const key = getKey();
    if (!validKey(key) || st.blocked) {
      if (st.blocked) b.append(el('div', { className: 'tac-bad', textContent: st.msg }));
      b.append(el('div', { textContent: 'Torn Manager API key (the same one used on the faction page; public access is enough here):' }));
      const table = el('table', {}, [
        ['Data Storage', 'Only locally (key, box position, cached averages up to 12 hours)'],
        ['Data Sharing', 'Nobody'],
        ['Purpose of Use', 'Other: OC helper, alerts and average activity on the userlist'],
        ['Key Storage & Sharing', 'Stored locally in your browser / Not shared'],
        ['Key Access Level', 'Public for this feature (Minimal for the OC/faction features)'],
      ].map((r) => el('tr', {}, [el('td', { textContent: r[0] }), el('td', { textContent: r[1] })])));
      const input = el('input', { type: 'password', placeholder: '16-character API key', autocomplete: 'off' });
      const err = el('div', { className: 'tac-bad' });
      const save = el('button', { type: 'button', textContent: 'Save key' });
      save.addEventListener('click', () => {
        const k = input.value.trim();
        if (!validKey(k)) { err.textContent = 'A Torn API key has exactly 16 letters/numbers.'; return; }
        if (!saveKey(k)) { err.textContent = 'Could not store the key in this browser.'; return; }
        st.blocked = false; st.msg = ''; st.backoffUntil = 0;
        scan(true); box();
      });
      b.append(table, input, err, save);
    } else {
      if (!st.rows) b.append(el('div', { className: 'tac-bad', textContent: `No players found on this page (profile links: ${st.links || 0}, excluded: ${st.excluded || 0}). Send a screenshot to the developer.` }));
      else b.append(el('div', { textContent: st.total ? `Avg activity: ${st.done}/${st.total} players` : `Avg activity (min/day, ${DAYS}d): ${st.rows} players` }));
    }
  }

  // ===== Main ==============================================================
  function scan(startWorker) {
    if (!isUserList()) return;
    const rs = rows();
    st.rows = rs.length;
    st.links = document.querySelectorAll('a[href*="XID="]').length;
    const key = validKey(getKey());
    rs.forEach((r) => {
      paint(r);
      if (key && !st.blocked && !fresh(r.id) && !queued.has(r.id)) { queued.add(r.id); queue.push(r.id); st.total++; }
    });
    if (startWorker && key && !st.blocked && queue.length) worker();
    else if (key && !st.blocked && queue.length && !st.running) worker();
  }

  let timer = null;
  const mo = new MutationObserver((muts) => {
    if (muts.every((m) => m.target instanceof Element && (m.target.closest('#' + BOX_ID) || m.target.closest('#tac-overlay')))) return;
    clearTimeout(timer);
    timer = setTimeout(() => { scan(true); box(); }, 500); // redraws badges and queues API calls only; never clicks, never touches torn.com
  });
  mo.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', reposition);
  let tick = 0;
  setInterval(() => { reposition(); if (++tick % 3 === 0 && !document.hidden) { scan(true); box(); } }, 1000); // moves our overlay and notices filter changes; API calls only

  scan(true);
  box();
})();
