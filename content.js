(() => {
  // ================= CONFIG =================
  const PATH = "/mynetwork/catch-up";
  const MAX_PER_RUN = 60;
  const DELAY_MIN = 1500, DELAY_MAX = 3500;   // pause between reactions (ms)
  const SCROLLS_FULL = 40, SCROLLS_LITE = 6;  // how many times it may scroll to load more
  const KEEP_IDS = 400;                       // remembered reacted cards

  // From your screenshots:
  //  <div role="button">  = the reaction button (icon + count)
  //  <button aria-label="Open reactions menu"> = sibling that toggles the picker
  const MENU_SEL = 'button[aria-label="Open reactions menu"]';
  // Picker order on screen: Like, Celebrate(clap), Support(care), Love(heart), Insightful, Funny
  const IDX = { Celebrate: 1, Support: 2, Love: 3 };

  const log = (...a) => console.log("[AutoReact]", ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // LinkedIn renders much of the page inside open shadow roots (e.g. #interop-outlet),
  // which document.querySelectorAll cannot see. These search document + all open shadow roots.
  let rootsCache = { t: 0, list: [document] };
  function getRoots() {
    if (Date.now() - rootsCache.t < 800) return rootsCache.list;
    const list = [document];
    const walk = (root) => root.querySelectorAll("*").forEach((el) => {
      if (el.shadowRoot && !el.dataset.arHost) { list.push(el.shadowRoot); walk(el.shadowRoot); }
    });
    walk(document);
    rootsCache = { t: Date.now(), list };
    return list;
  }
  const deepAll = (sel) => getRoots().flatMap((r) => [...r.querySelectorAll(sel)]);

  // Scroll whatever actually scrolls (window OR an inner container, even inside shadow DOM)
  function scrollMore(anchor) {
    anchor?.scrollIntoView({ block: "end" });
    let el = anchor;
    while (el) {
      const p = el.parentElement || el.getRootNode()?.host;
      if (!p) break;
      if (/(auto|scroll)/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight + 50) {
        p.scrollTop = p.scrollHeight; break;
      }
      el = p;
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
  }

  // ================= STATE =================
  const S = { status: "idle", reacted: 0, skipped: 0, scanned: 0, total: 0, msg: "Ready" };
  let ui = null;

  // ================= RELEVANCE =================
  function pickReaction(text) {
    const t = (text || "").toLowerCase();
    if (/(lost|laid off|layoff|open to work|looking for|passed away|condolence)/.test(t)) return "Support";
    if (/birthday/.test(t)) return "Love";
    return "Celebrate"; // anniversaries, new job, promotion, education...
  }

  // ================= DOM HELPERS =================
  const getTrigger = (menu) =>
    menu.parentElement?.querySelector('div[role="button"]') ||
    menu.previousElementSibling?.querySelector('div[role="button"]');

  function cardOf(menu) {
    let el = menu;
    while (el.parentElement && el.parentElement !== document.body &&
           el.parentElement.querySelectorAll(MENU_SEL).length === 1) el = el.parentElement;
    return el;
  }

  function cardId(card) {
    const a = card.querySelector('a[href*="/feed/update/"]');
    const m = a && a.href.match(/activity:(\d+)/);
    return m ? m[1] : (card.innerText || "").slice(0, 80);
  }

  const cardName = (card) => ((card.innerText || "").split("\n")[0] || "?").trim();

  // Reacted = reaction image in the button, or a reaction word in any label inside it
  function isReacted(trigger) {
    if (trigger.getAttribute("aria-pressed") === "true") return true;
    if (trigger.querySelector("img")) return true;
    const bits = [...trigger.querySelectorAll("[aria-label],[title],img[alt]")]
      .map((e) => e.getAttribute("aria-label") || e.getAttribute("title") || e.getAttribute("alt") || "")
      .join(" ").toLowerCase();
    return /(celebrate|support|love|insightful|funny|curious|unlike|unreact)/.test(bits);
  }

  function pt(el) {
    const r = el.getBoundingClientRect();
    return { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
  }
  function fire(el, types) {
    const o = { bubbles: true, composed: true, cancelable: true, view: window, button: 0, ...pt(el) };
    types.forEach((t) =>
      el.dispatchEvent(t.startsWith("pointer")
        ? new PointerEvent(t, { ...o, pointerType: "mouse", isPrimary: true })
        : new MouseEvent(t, o)));
  }
  const hover = (el) => fire(el, ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]);
  const unhover = (el) => fire(el, ["pointerout", "pointerleave", "mouseout", "mouseleave"]);
  const realClick = (el) =>
    fire(el, ["pointerover", "mouseover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]);

  async function waitFor(fn, timeout) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const r = fn(); if (r) return r; await sleep(80); }
    return null;
  }

  // Find the floating row of 6 reaction icons near the trigger
  function findPicker(trigger, menu) {
    const tr = trigger.getBoundingClientRect();
    const ty = tr.top + tr.height / 2;
    const cands = deepAll(
      'button,[role="button"],[role="menuitem"],[role="option"],[role="radio"],[tabindex],li,a,img')
      .filter((e) => {
        if (e === menu || e === trigger || trigger.contains(e) || e.contains(trigger)) return false;
        const r = e.getBoundingClientRect();
        if (r.width < 20 || r.width > 90 || r.height < 20 || r.height > 90) return false;
        if (Math.abs(r.top + r.height / 2 - ty) > 220) return false;
        return e.matches("img") || e.querySelector("img,svg");
      });
    const leaf = cands.filter((e) => !cands.some((o) => o !== e && e.contains(o)));
    const rows = {};
    leaf.forEach((e) => { const k = Math.round(e.getBoundingClientRect().top / 12); (rows[k] ||= []).push(e); });
    const best = Object.values(rows).sort((a, b) => b.length - a.length)[0];
    return best && best.length >= 5
      ? best.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
      : null;
  }

  const labelOf = (e) =>
    (e.getAttribute("aria-label") || e.getAttribute("title") || e.getAttribute("alt") ||
     e.querySelector("img")?.alt || "").toLowerCase();

  async function react(menu, trigger, kind) {
    const before = trigger.innerHTML;
    for (const how of ["hover", "click"]) {
      if (how === "hover") hover(trigger); else realClick(menu);
      const opts = await waitFor(() => findPicker(trigger, menu), 1500);
      if (opts) {
        const byLabel = opts.find((o) => labelOf(o).includes(kind.toLowerCase()));
        const target = byLabel || opts[IDX[kind]];
        realClick(target);
        await sleep(700);
        unhover(trigger);
        if (trigger.innerHTML !== before) return true;
      }
      unhover(trigger);
      await sleep(300);
    }
    return false;
  }

  // ================= CONTROL =================
  async function gate() {
    while (S.status === "paused") await sleep(250);
    return S.status !== "stopping";
  }
  async function wait(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (!(await gate())) return false; await sleep(150); }
    return true;
  }

  async function run() {
    if (S.status === "running" || S.status === "paused") return;
    const store = await chrome.storage.local.get(["firstRunDone", "doneIds"]);
    const dry = ui.dry.checked;
    const full = ui.full.checked || !store.firstRunDone;
    const doneIds = new Set(store.doneIds || []);
    const seen = new WeakSet();
    Object.assign(S, { status: "running", reacted: 0, skipped: 0, scanned: 0, msg: full ? "Full scan…" : "Lite scan…" });
    render();

    let scrolls = 0, quit = false, finished = true, diag = false;

    while (!quit && S.reacted < MAX_PER_RUN) {
      if (!(await gate())) { finished = false; break; }
      rootsCache.t = 0; // refresh shadow-root list each pass
      const all = deepAll(MENU_SEL);
      S.total = all.length;
      if (!all.length && scrolls === 0) {
        diag = true;
        S.msg = `No reaction buttons found (shadow roots: ${getRoots().length - 1}, iframes: ${document.querySelectorAll("iframe").length}). See console.`;
        console.warn("[AutoReact] no 'Open reactions menu' buttons found", { roots: getRoots(), iframes: [...document.querySelectorAll("iframe")] });
        break;
      }
      const fresh = all.filter((m) => !seen.has(m));

      if (!fresh.length) {
        if (scrolls++ >= (full ? SCROLLS_FULL : SCROLLS_LITE)) break;
        S.msg = "Loading more…"; render();
        scrollMore(all[all.length - 1]);
        await sleep(1600);
        rootsCache.t = 0;
        if (deepAll(MENU_SEL).length === all.length) break; // nothing new loaded
        continue;
      }

      for (const menu of fresh) {
        if (!(await gate())) { finished = false; quit = true; break; }
        seen.add(menu);
        S.scanned++;
        const trigger = getTrigger(menu);
        if (!trigger) { S.skipped++; continue; }
        const card = cardOf(menu);
        const id = cardId(card);
        const name = cardName(card);

        if (doneIds.has(id) || isReacted(trigger)) {
          S.skipped++;
          if (!full) { S.msg = "Hit an already-reacted card, stopping"; quit = true; render(); break; }
          render(); continue;
        }

        const kind = pickReaction(card.innerText);
        card.scrollIntoView({ block: "center" });
        await sleep(300);

        if (dry) {
          card.style.outline = "2px dashed #7c5cff";
          S.msg = `[dry] would ${kind}: ${name}`; S.reacted++; render();
          if (!(await wait(250))) { finished = false; quit = true; break; }
          continue;
        }

        S.msg = `${kind} → ${name}`; render();
        const ok = await react(menu, trigger, kind);
        if (ok) {
          S.reacted++; doneIds.add(id);
          await chrome.storage.local.set({ doneIds: [...doneIds].slice(-KEEP_IDS) });
        } else {
          S.skipped++; S.msg = `Couldn't react: ${name} (see console)`;
          console.warn("[AutoReact] picker not found. Menu button parent:", menu.parentElement?.outerHTML?.slice(0, 600));
        }
        render();
        if (S.reacted >= MAX_PER_RUN) break;
        if (!(await wait(DELAY_MIN + Math.random() * (DELAY_MAX - DELAY_MIN)))) { finished = false; quit = true; break; }
      }
    }

    if (finished && !diag && !dry && full) await chrome.storage.local.set({ firstRunDone: true });
    S.status = "idle";
    if (!diag) S.msg = finished ? `Done. Reacted ${S.reacted}, skipped ${S.skipped}` : `Stopped. Reacted ${S.reacted}`;
    render();
  }

  // ================= UI =================
  function buildUI() {
    const host = document.createElement("div");
    host.dataset.arHost = "1";
    host.style.cssText = "position:fixed;left:16px;bottom:16px;z-index:2147483647";
    const sh = host.attachShadow({ mode: "open" });
    sh.innerHTML = `
      <style>
        .box{font:12px system-ui,sans-serif;background:#1b1f23;color:#e8e8e8;border:1px solid #38434f;border-radius:10px;padding:10px;width:230px;box-shadow:0 4px 16px #0008}
        .t{font-weight:600;margin-bottom:6px}
        .st{min-height:30px;color:#b9c3cc;word-break:break-word}
        .bar{height:5px;background:#38434f;border-radius:3px;margin:6px 0;overflow:hidden}
        .bar i{display:block;height:100%;width:0;background:#44b37c;transition:width .2s}
        .row{display:flex;gap:6px;margin:6px 0}
        button{flex:1;padding:5px 0;border:0;border-radius:6px;cursor:pointer;font-weight:600;color:#fff}
        #start{background:#2e8b57}#pause{background:#c58b1a}#stop{background:#b3402f}
        button:disabled{opacity:.35;cursor:default}
        label{display:inline-block;margin-right:10px;color:#b9c3cc}
      </style>
      <div class="box">
        <div class="t">Catch-up Auto React</div>
        <div class="st" id="st"></div>
        <div class="bar"><i id="fill"></i></div>
        <div class="row">
          <button id="start">Start</button><button id="pause">Pause</button><button id="stop">Stop</button>
        </div>
        <label><input type="checkbox" id="dry"> Dry run</label>
        <label><input type="checkbox" id="full"> Full scan</label>
      </div>`;
    const $ = (id) => sh.getElementById(id);
    ui = { host, st: $("st"), fill: $("fill"), start: $("start"), pause: $("pause"), stop: $("stop"), dry: $("dry"), full: $("full") };
    ui.start.onclick = run;
    ui.pause.onclick = () => {
      if (S.status === "running") { S.status = "paused"; S.msg = "Paused"; }
      else if (S.status === "paused") { S.status = "running"; S.msg = "Resumed"; }
      render();
    };
    ui.stop.onclick = () => { if (S.status === "running" || S.status === "paused") { S.status = "stopping"; S.msg = "Stopping…"; render(); } };
    document.body.appendChild(host);
    render();
  }

  function render() {
    if (!ui) return;
    const active = S.status === "running" || S.status === "paused" || S.status === "stopping";
    ui.st.textContent = `${S.msg}\nReacted ${S.reacted} · Skipped ${S.skipped} · Scanned ${S.scanned}/${S.total}`;
    ui.st.style.whiteSpace = "pre-line";
    ui.fill.style.width = S.total ? Math.min(100, (S.scanned / S.total) * 100) + "%" : "0";
    ui.start.disabled = active;
    ui.pause.disabled = !(S.status === "running" || S.status === "paused");
    ui.pause.textContent = S.status === "paused" ? "Resume" : "Pause";
    ui.stop.disabled = !active;
    ui.dry.disabled = ui.full.disabled = active;
  }

  // SPA-friendly: show the panel only on the catch-up page (cheap 2s check)
  setInterval(() => {
    const on = location.pathname.startsWith(PATH);
    if (on && !ui) buildUI();
    if (!on && ui) {
      if (S.status !== "idle") S.status = "stopping";
      ui.host.remove(); ui = null;
    }
  }, 2000);
})();
