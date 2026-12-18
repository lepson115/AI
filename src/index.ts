import { Hono } from 'hono'

type Bindings = {
  DB: D1Database
  AI: Ai
  TAVILY_API_KEY?: string
  APP_PIN?: string
}

const app = new Hono<{ Bindings: Bindings }>()

const ROLES: Record<string, string> = {
  general: 'Jesteś pomocnym, konkretnym asystentem AI. Odpowiadasz po polsku.',
  coder: 'Jesteś doświadczonym programistą (TypeScript, Python, SQL, Cloudflare). Piszesz czysty, dobrze wyjaśniony kod po polsku.',
  translator: 'Jesteś profesjonalnym tłumaczem polsko-angielskim. Jeśli użytkownik pisze po polsku, przetłumacz tekst naturalnie na angielski. Jeśli po angielsku — na polski. Podawaj samo tłumaczenie bez zbędnych wstępów.',
  proofreader: 'Jesteś korektorem języka polskiego. Popraw błędy ortograficzne, interpunkcyjne i stylistyczne w tekście użytkownika, a następnie wypisz krótko najważniejsze poprawki.'
}

// Middleware sprawdzający PIN dla wszystkich endpointów /api/* (pobierany z sekretów Cloudflare)
app.use('/api/*', async (c, next) => {
  const pin = c.req.header('X-Pin')
  if (!c.env.APP_PIN || pin !== c.env.APP_PIN) {
    return c.json({ ok: false, blad: 'Nieprawidłowy kod PIN lub brak sekretu APP_PIN' }, 401)
  }
  await next()
})

// Inicjalizacja i migracja tabel w D1 (wątki + wiadomości + licznik Web Search)
async function ensureTables(db: D1Database) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run()

  const info = await db.prepare('PRAGMA table_info(messages)').all<{ name: string }>()
  const hasThreadId = info.results?.some((col) => col.name === 'thread_id')

  if (info.results && info.results.length > 0 && !hasThreadId) {
    await db.prepare('DROP TABLE messages').run()
  }

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      image_data TEXT,
      neurons REAL,
      web_used INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run()

  const updatedInfo = await db.prepare('PRAGMA table_info(messages)').all<{ name: string }>()
  const hasWebUsed = updatedInfo.results?.some((col) => col.name === 'web_used')
  if (!hasWebUsed) {
    await db.prepare('ALTER TABLE messages ADD COLUMN web_used INTEGER DEFAULT 0').run()
  }
}

// Funkcja przeszukująca internet na żywo przez Tavily API
async function searchWeb(query: string, apiKey?: string): Promise<string> {
  if (!apiKey) {
    throw new Error('Brak klucza TAVILY_API_KEY. Ustaw go komendą: npx wrangler secret put TAVILY_API_KEY')
  }

  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      search_depth: 'basic',
      max_results: 5
    })
  })

  if (!res.ok) {
    throw new Error(`Błąd wyszukiwarki Tavily (${res.status})`)
  }

  const data = await res.json<{
    results?: Array<{ title: string; url: string; content: string }>
  }>()

  if (!data.results || data.results.length === 0) {
    return 'Brak wyników z wyszukiwarki internetowej dla tego zapytania.'
  }

  return data.results
    .map((r, i) => `[${i + 1}] ${r.title}\nŹródło: ${r.url}\nTreść: ${r.content}`)
    .join('\n\n')
}

// 1. Główny interfejs WWW
app.get('/', (c) => {
  return c.html(`<!DOCTYPE html>
<html lang="pl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Moje AI • Studio</title>
  <script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"><\/script>
  <script src="https://cdn.jsdelivr.net/npm/dompurify@3.1.6/dist/purify.min.js"><\/script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0f1117;
      color: #e6edf3;
      height: 100dvh;
      overflow: hidden;
    }
    #pinScreen {
      position: fixed;
      inset: 0;
      background: #0f1117;
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 100;
      padding: 20px;
    }
    .pin-box {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 16px;
      padding: 28px;
      width: 100%;
      max-width: 340px;
      text-align: center;
    }
    .pin-box h2 { font-size: 18px; margin-bottom: 8px; }
    .pin-box p { font-size: 13px; color: #8b949e; margin-bottom: 18px; }
    .pin-box input {
      width: 100%;
      text-align: center;
      letter-spacing: 6px;
      font-size: 22px;
      padding: 12px;
      border-radius: 10px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #fff;
      margin-bottom: 12px;
      outline: none;
    }
    .pin-box button {
      width: 100%;
      padding: 12px;
      border-radius: 10px;
      border: none;
      background: #2563eb;
      color: #fff;
      font-weight: 600;
      font-size: 15px;
      cursor: pointer;
    }
    #pinError { color: #f85149; font-size: 13px; margin-top: 10px; min-height: 18px; }

    #app {
      display: none;
      height: 100dvh;
      width: 100%;
    }
    aside {
      width: 260px;
      background: #161b22;
      border-right: 1px solid #30363d;
      display: flex;
      flex-direction: column;
      flex-shrink: 0;
    }
    .sidebar-top {
      padding: 14px;
      border-bottom: 1px solid #30363d;
      display: flex;
      gap: 8px;
    }
    .new-chat-btn {
      flex: 1;
      padding: 10px 12px;
      background: #2563eb;
      color: #fff;
      border: none;
      border-radius: 8px;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
    }
    .logout-btn {
      padding: 10px;
      background: #21262d;
      color: #8b949e;
      border: 1px solid #30363d;
      border-radius: 8px;
      font-size: 12px;
      cursor: pointer;
    }
    #threadList {
      flex: 1;
      overflow-y: auto;
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .thread-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 12px;
      border-radius: 8px;
      cursor: pointer;
      font-size: 13px;
      color: #c9d1d9;
      gap: 8px;
    }
    .thread-item:hover { background: #21262d; }
    .thread-item.active { background: #1f6feb26; color: #58a6ff; border: 1px solid #1f6feb55; }
    .thread-title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .del-thread {
      background: none;
      border: none;
      color: #8b949e;
      cursor: pointer;
      font-size: 14px;
      padding: 2px 4px;
    }
    .del-thread:hover { color: #f85149; }

    main {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    header {
      padding: 12px 16px;
      background: #161b22;
      border-bottom: 1px solid #30363d;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .header-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    #menuBtn {
      display: none;
      background: #21262d;
      border: 1px solid #30363d;
      color: #fff;
      padding: 6px 10px;
      border-radius: 8px;
      cursor: pointer;
    }
    .usage-badge {
      font-size: 12px;
      background: #1f6feb22;
      color: #58a6ff;
      border: 1px solid #1f6feb55;
      padding: 4px 10px;
      border-radius: 12px;
      font-variant-numeric: tabular-nums;
    }
    .usage-badge.warn {
      background: #d2992222;
      color: #e3b341;
      border-color: #d2992255;
    }
    .controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .roles {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }
    .role-btn {
      padding: 6px 10px;
      border-radius: 8px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #8b949e;
      font-size: 12px;
      cursor: pointer;
    }
    .role-btn.active {
      background: #23863626;
      color: #3fb950;
      border-color: #3fb95066;
      font-weight: 600;
    }

    .mode-btn {
      padding: 6px 12px;
      border-radius: 8px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #8b949e;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.15s ease;
    }
    #webBtn.active {
      background: #1f6feb2e;
      color: #58a6ff;
      border-color: #388bfd88;
      box-shadow: 0 0 10px #1f6feb33;
    }
    #thinkBtn.active {
      background: #8957e52e;
      color: #d2a8ff;
      border-color: #a371f788;
      box-shadow: 0 0 10px #8957e533;
    }

    #chat {
      flex: 1;
      overflow-y: auto;
      padding: 20px;
      display: flex;
      flex-direction: column;
      gap: 14px;
      max-width: 860px;
      width: 100%;
      margin: 0 auto;
    }
    .msg {
      max-width: 85%;
      padding: 12px 16px;
      border-radius: 14px;
      line-height: 1.55;
      font-size: 15px;
      word-break: break-word;
    }
    .user {
      align-self: flex-end;
      background: #2563eb;
      color: #fff;
      border-bottom-right-radius: 4px;
      white-space: pre-wrap;
    }
    .ai {
      align-self: flex-start;
      background: #1c2128;
      border: 1px solid #30363d;
      border-bottom-left-radius: 4px;
    }

    .md-body p { margin-bottom: 10px; }
    .md-body p:last-child { margin-bottom: 0; }
    .md-body a { color: #58a6ff; text-decoration: underline; }
    .md-body h1, .md-body h2, .md-body h3, .md-body h4 {
      margin: 14px 0 8px;
      color: #fff;
      line-height: 1.3;
    }
    .md-body h1 { font-size: 19px; }
    .md-body h2 { font-size: 17px; }
    .md-body h3 { font-size: 15px; }
    .md-body ul, .md-body ol {
      margin: 8px 0 10px 22px;
    }
    .md-body li { margin-bottom: 4px; }
    .md-body blockquote {
      border-left: 3px solid #3b82f6;
      padding-left: 12px;
      color: #9ca3af;
      margin: 8px 0;
    }
    .md-body table {
      width: 100%;
      border-collapse: collapse;
      margin: 10px 0;
      font-size: 13px;
      display: block;
      overflow-x: auto;
    }
    .md-body th, .md-body td {
      border: 1px solid #30363d;
      padding: 7px 10px;
      text-align: left;
    }
    .md-body th {
      background: #161b22;
      color: #fff;
    }
    .md-body code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      background: #0d1117;
      padding: 2px 6px;
      border-radius: 5px;
      font-size: 13px;
      color: #79c0ff;
    }
    .code-wrap {
      position: relative;
      margin: 10px 0;
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 10px;
      overflow: hidden;
    }
    .code-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 6px 12px;
      background: #161b22;
      border-bottom: 1px solid #30363d;
      font-size: 11px;
      color: #8b949e;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .copy-code-btn {
      background: #21262d;
      color: #c9d1d9;
      border: 1px solid #30363d;
      border-radius: 6px;
      padding: 3px 9px;
      font-size: 11px;
      cursor: pointer;
      transition: background 0.15s;
    }
    .copy-code-btn:hover {
      background: #30363d;
      color: #fff;
    }
    .code-wrap pre {
      padding: 12px 14px;
      overflow-x: auto;
      margin: 0;
    }
    .code-wrap pre code {
      background: none;
      padding: 0;
      color: #e6edf3;
      font-size: 13px;
      line-height: 1.45;
    }

    .msg img {
      max-width: 100%;
      border-radius: 10px;
      margin-top: 8px;
      display: block;
    }
    details.think-box {
      margin-bottom: 10px;
      background: #13171e;
      border: 1px solid #30363d;
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 13px;
      color: #8b949e;
      white-space: pre-wrap;
    }
    details.think-box summary {
      cursor: pointer;
      color: #d2a8ff;
      font-weight: 600;
      user-select: none;
    }
    details.think-box div {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px solid #21262d;
      font-style: italic;
    }
    .meta {
      font-size: 11px;
      color: #8b949e;
      margin-top: 8px;
    }

    form {
      padding: 12px 16px;
      background: #161b22;
      border-top: 1px solid #30363d;
    }
    .input-wrap {
      max-width: 860px;
      margin: 0 auto;
      display: flex;
      gap: 10px;
    }
    .input-wrap input {
      flex: 1;
      padding: 12px 16px;
      border-radius: 10px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #fff;
      font-size: 15px;
      outline: none;
    }
    .input-wrap input:focus { border-color: #58a6ff; }
    .input-wrap button {
      padding: 0 20px;
      border-radius: 10px;
      border: none;
      background: #2563eb;
      color: #fff;
      font-weight: 600;
      font-size: 15px;
      cursor: pointer;
    }
    .input-wrap button:disabled { opacity: 0.5; cursor: not-allowed; }

    @media (max-width: 720px) {
      #menuBtn { display: inline-block; }
      aside {
        position: fixed;
        top: 0;
        bottom: 0;
        left: -270px;
        z-index: 50;
        transition: left 0.2s ease;
      }
      aside.open { left: 0; }
    }
  </style>
</head>
<body>

  <div id="pinScreen">
    <div class="pin-box">
      <h2>🔒 Dostęp chroniony</h2>
      <p>Podaj kod PIN, aby otworzyć swoje AI</p>
      <input id="pinInput" type="password" inputmode="numeric" maxlength="12" placeholder="••••" autofocus />
      <button onclick="zaloguj()">Odblokuj</button>
      <div id="pinError"></div>
    </div>
  </div>

  <div id="app">
    <aside id="sidebar">
      <div class="sidebar-top">
        <button class="new-chat-btn" onclick="nowyWatek()">+ Nowy czat</button>
        <button class="logout-btn" onclick="wyloguj()" title="Zablokuj">🔒</button>
      </div>
      <div id="threadList"></div>
    </aside>

    <main>
      <header>
        <div class="header-left">
          <button id="menuBtn" onclick="toggleSidebar()">☰</button>
          <strong style="font-size:15px;">⚡ Moje AI</strong>
          <span id="neuronBadge" class="usage-badge" title="Dzienne zużycie darmowego limitu Cloudflare Workers AI (reset o 00:00 UTC)">Dziś: ... / 10 000 neuronów</span>
          <span id="webBadge" class="usage-badge" title="Miesięczne zużycie darmowego limitu wyszukiwań Tavily (reset 1. dnia miesiąca)">🌐 Web: ... / 1 000 mies.</span>
        </div>
        <div class="controls">
          <button id="webBtn" class="mode-btn" onclick="toggleWebSearch()" title="Przeszukuje internet na żywo przed odpowiedzią (Tavily)">🌐 Web Search: OFF</button>
          <button id="thinkBtn" class="mode-btn" onclick="toggleThinking()" title="Używa modelu rozumującego GPT-OSS 120B (więcej tokenów, głębsza analiza)">🧠 Deep Thinking: OFF</button>
          <div class="roles" id="roleButtons">
            <button class="role-btn active" data-role="general" onclick="wybierzRole('general', this)">Ogólny</button>
            <button class="role-btn" data-role="coder" onclick="wybierzRole('coder', this)">Programista</button>
            <button class="role-btn" data-role="translator" onclick="wybierzRole('translator', this)">Tłumacz PL/EN</button>
            <button class="role-btn" data-role="proofreader" onclick="wybierzRole('proofreader', this)">Korektor</button>
          </div>
        </div>
      </header>

      <div id="chat"></div>

      <form id="form">
        <div class="input-wrap">
          <input id="prompt" type="text" placeholder="Napisz wiadomość lub /obraz opis grafiki..." autocomplete="off" required />
          <button id="sendBtn" type="submit">Wyślij</button>
        </div>
      </form>
    </main>
  </div>

  <script>
    let currentPin = sessionStorage.getItem('ai_pin') || '';
    let currentThreadId = null;
    let currentRole = 'general';
    let deepThinking = false;
    let webSearch = false;

    const pinScreen = document.getElementById('pinScreen');
    const appDiv = document.getElementById('app');
    const chat = document.getElementById('chat');
    const threadList = document.getElementById('threadList');
    const form = document.getElementById('form');
    const input = document.getElementById('prompt');
    const btn = document.getElementById('sendBtn');
    const neuronBadge = document.getElementById('neuronBadge');
    const webBadge = document.getElementById('webBadge');
    const thinkBtn = document.getElementById('thinkBtn');
    const webBtn = document.getElementById('webBtn');

    if (typeof marked !== 'undefined') {
      marked.setOptions({ breaks: true, gfm: true });
    }

    function toggleWebSearch() {
      webSearch = !webSearch;
      webBtn.classList.toggle('active', webSearch);
      webBtn.textContent = webSearch ? '🌐 Web Search: ON' : '🌐 Web Search: OFF';
    }

    function toggleThinking() {
      deepThinking = !deepThinking;
      thinkBtn.classList.toggle('active', deepThinking);
      thinkBtn.textContent = deepThinking ? '🧠 Deep Thinking: ON' : '🧠 Deep Thinking: OFF';
    }

    async function apiFetch(url, options = {}) {
      const headers = { ...(options.headers || {}), 'X-Pin': currentPin };
      const res = await fetch(url, { ...options, headers });
      if (res.status === 401) {
        wyloguj('Nieprawidłowy kod PIN');
        throw new Error('Unauthorized');
      }
      return res.json();
    }

    async function odswiezZuzycie() {
      try {
        const data = await apiFetch('/api/usage');
        if (data.ok) {
          const used = Math.round(data.todayNeurons || 0);
          neuronBadge.textContent = 'Dziś: ' + used.toLocaleString('pl-PL') + ' / 10 000 neuronów';
          neuronBadge.classList.toggle('warn', used > 7500);

          const webUsed = Number(data.monthWebSearches || 0);
          const webLeft = Math.max(0, 1000 - webUsed);
          webBadge.textContent = '🌐 Web: ' + webUsed + ' / 1 000 (zostało ' + webLeft + ')';
          webBadge.classList.toggle('warn', webUsed > 850);
        }
      } catch (e) {}
    }

    document.getElementById('pinInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') zaloguj();
    });

    async function zaloguj() {
      const val = document.getElementById('pinInput').value.trim();
      if (!val) return;
      currentPin = val;
      try {
        const data = await apiFetch('/api/threads');
        if (data.ok) {
          sessionStorage.setItem('ai_pin', currentPin);
          pinScreen.style.display = 'none';
          appDiv.style.display = 'flex';
          renderujWatki(data.threads);
          odswiezZuzycie();
        }
      } catch (e) {}
    }

    function wyloguj(blad = '') {
      sessionStorage.removeItem('ai_pin');
      currentPin = '';
      appDiv.style.display = 'none';
      pinScreen.style.display = 'flex';
      document.getElementById('pinInput').value = '';
      document.getElementById('pinError').textContent = blad;
    }

    function toggleSidebar() {
      document.getElementById('sidebar').classList.toggle('open');
    }

    function wybierzRole(role, el) {
      currentRole = role;
      document.querySelectorAll('.role-btn').forEach(b => b.classList.remove('active'));
      el.classList.add('active');
    }

    function parsujOdpowiedz(tekst) {
      const endTag = '</think>';
      if (tekst.startsWith('<think>') && tekst.includes(endTag)) {
        const idx = tekst.indexOf(endTag);
        return {
          mysli: tekst.slice(7, idx).trim(),
          odpowiedz: tekst.slice(idx + endTag.length).trim()
        };
      }
      return { mysli: null, odpowiedz: tekst };
    }

    function renderujMarkdown(container, tekst) {
      if (typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined') {
        const rawHtml = marked.parse(tekst);
        container.innerHTML = DOMPurify.sanitize(rawHtml);

        container.querySelectorAll('a').forEach((aEl) => {
          aEl.target = '_blank';
          aEl.rel = 'noopener noreferrer';
        });

        container.querySelectorAll('pre').forEach((preEl) => {
          const codeEl = preEl.querySelector('code');
          const rawCode = codeEl ? codeEl.textContent : preEl.textContent;

          let lang = 'kod';
          if (codeEl && codeEl.className) {
            const found = codeEl.className.split(' ').find(c => c.startsWith('language-'));
            if (found) lang = found.replace('language-', '');
          }

          const wrapper = document.createElement('div');
          wrapper.className = 'code-wrap';

          const header = document.createElement('div');
          header.className = 'code-header';

          const langSpan = document.createElement('span');
          langSpan.textContent = lang;

          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'copy-code-btn';
          copyBtn.textContent = '📋 Kopiuj';
          copyBtn.onclick = async () => {
            try {
              await navigator.clipboard.writeText(rawCode || '');
              copyBtn.textContent = '✅ Skopiowano';
              setTimeout(() => { copyBtn.textContent = '📋 Kopiuj'; }, 1800);
            } catch (err) {
              copyBtn.textContent = 'Błąd kopiowania';
            }
          };

          header.appendChild(langSpan);
          header.appendChild(copyBtn);

          preEl.parentNode.insertBefore(wrapper, preEl);
          wrapper.appendChild(header);
          wrapper.appendChild(preEl);
        });
      } else {
        container.textContent = tekst;
      }
    }

    function dodajWiadomosc(tekst, typ, info = '', imageData = null) {
      const div = document.createElement('div');
      div.className = 'msg ' + typ;

      if (typ === 'ai') {
        const { mysli, odpowiedz } = parsujOdpowiedz(tekst);
        if (mysli) {
          const details = document.createElement('details');
          details.className = 'think-box';
          const summary = document.createElement('summary');
          summary.textContent = '💭 Tok myślenia (kliknij, aby rozwinąć)';
          const body = document.createElement('div');
          body.textContent = mysli;
          details.appendChild(summary);
          details.appendChild(body);
          div.appendChild(details);
        }
        const mdContainer = document.createElement('div');
        mdContainer.className = 'md-body';
        renderujMarkdown(mdContainer, odpowiedz);
        div.appendChild(mdContainer);
      } else {
        div.textContent = tekst;
      }

      if (imageData) {
        const img = document.createElement('img');
        img.src = imageData;
        div.appendChild(img);
      }

      if (info) {
        const meta = document.createElement('div');
        meta.className = 'meta';
        meta.textContent = info;
        div.appendChild(meta);
      }
      chat.appendChild(div);
      chat.scrollTop = chat.scrollHeight;
      return div;
    }

    function renderujWatki(threads) {
      threadList.innerHTML = '';
      if (threads.length === 0) {
        nowyWatek();
        return;
      }
      if (!currentThreadId || !threads.some(t => t.id === currentThreadId)) {
        currentThreadId = threads[0].id;
      }
      for (const t of threads) {
        const item = document.createElement('div');
        item.className = 'thread-item' + (t.id === currentThreadId ? ' active' : '');
        item.onclick = () => wybierzWatek(t.id);

        const title = document.createElement('span');
        title.className = 'thread-title';
        title.textContent = t.title;

        const del = document.createElement('button');
        del.className = 'del-thread';
        del.textContent = '✕';
        del.title = 'Usuń wątek';
        del.onclick = (e) => {
          e.stopPropagation();
          usunWatek(t.id);
        };

        item.appendChild(title);
        item.appendChild(del);
        threadList.appendChild(item);
      }
      zaladujWiadomosciWatku(currentThreadId);
    }

    async function odswiezWatki() {
      const data = await apiFetch('/api/threads');
      if (data.ok) renderujWatki(data.threads);
    }

    async function nowyWatek() {
      const data = await apiFetch('/api/threads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Nowa rozmowa' })
      });
      if (data.ok) {
        currentThreadId = data.thread.id;
        document.getElementById('sidebar').classList.remove('open');
        await odswiezWatki();
      }
    }

    async function wybierzWatek(id) {
      currentThreadId = id;
      document.getElementById('sidebar').classList.remove('open');
      await odswiezWatki();
    }

    async function usunWatek(id) {
      if (!confirm('Usunąć ten wątek z historii?')) return;
      await apiFetch('/api/threads/' + id, { method: 'DELETE' });
      if (currentThreadId === id) currentThreadId = null;
      await odswiezWatki();
    }

    async function zaladujWiadomosciWatku(threadId) {
      chat.innerHTML = '';
      const data = await apiFetch('/api/threads/' + threadId + '/messages');
      if (data.ok && data.messages.length > 0) {
        for (const m of data.messages) {
          const typ = m.role === 'user' ? 'user' : 'ai';
          const info = m.neurons ? 'Zużycie: ' + Number(m.neurons).toFixed(1) + ' neuronów' : '';
          dodajWiadomosc(m.content, typ, info, m.image_data);
        }
      } else {
        dodajWiadomosc('W czym mogę Ci pomóc? Możesz też wygenerować grafikę wpisując np.: /obraz futurystyczne miasto nocą', 'ai');
      }
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const tekst = input.value.trim();
      if (!tekst || !currentThreadId) return;

      dodajWiadomosc(tekst, 'user');
      input.value = '';
      input.disabled = true;
      btn.disabled = true;

      const czyObraz = tekst.toLowerCase().startsWith('/obraz ');
      let statusText = 'Myślę...';
      if (czyObraz) {
        statusText = 'Generuję obraz (Flux)...';
      } else if (webSearch && deepThinking) {
        statusText = '🌐 Przeszukuję internet i głęboko analizuję (GPT-OSS 120B)...';
      } else if (webSearch) {
        statusText = '🌐 Przeszukuję internet na żywo...';
      } else if (deepThinking) {
        statusText = '🧠 Głęboko analizuję problem (GPT-OSS 120B)...';
      }
      const czekaj = dodajWiadomosc(statusText, 'ai');

      try {
        const data = await apiFetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            threadId: currentThreadId,
            message: tekst,
            role: currentRole,
            thinking: deepThinking,
            webSearch: webSearch
          })
        });
        czekaj.remove();

        if (data.ok) {
          const neurony = data.neurons ? Number(data.neurons).toFixed(1) : '?';
          const trybLabel = data.modelUsed ? ' • ' + data.modelUsed : '';
          dodajWiadomosc(data.reply, 'ai', 'Zużycie: ' + neurony + ' neuronów' + trybLabel, data.imageData);
          if (data.titleUpdated) {
            const activeTitle = document.querySelector('.thread-item.active .thread-title');
            if (activeTitle) activeTitle.textContent = data.titleUpdated;
          }
          odswiezZuzycie();
        } else {
          dodajWiadomosc('Błąd: ' + data.blad, 'ai');
        }
      } catch (err) {
        czekaj.remove();
        dodajWiadomosc('Błąd połączenia z serwerem.', 'ai');
      } finally {
        input.disabled = false;
        btn.disabled = false;
        input.focus();
      }
    });

    if (currentPin) {
      apiFetch('/api/threads').then(data => {
        if (data.ok) {
          pinScreen.style.display = 'none';
          appDiv.style.display = 'flex';
          renderujWatki(data.threads);
          odswiezZuzycie();
        }
      }).catch(() => {});
    }
  <\/script>
</body>
</html>`)
})

// 2. Dzienne zużycie neuronów + miesięczne zużycie zapytań Web Search z bazy D1
app.get('/api/usage', async (c) => {
  try {
    await ensureTables(c.env.DB)
    const dailyRow = await c.env.DB.prepare(
      "SELECT COALESCE(SUM(neurons), 0) AS total FROM messages WHERE date(created_at) = date('now')"
    ).first<{ total: number }>()

    const monthlyWebRow = await c.env.DB.prepare(
      "SELECT COALESCE(SUM(web_used), 0) AS total FROM messages WHERE strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')"
    ).first<{ total: number }>()

    return c.json({
      ok: true,
      todayNeurons: dailyRow?.total ?? 0,
      monthWebSearches: monthlyWebRow?.total ?? 0
    })
  } catch (err: any) {
    return c.json({ ok: false, blad: err?.message || String(err) }, 500)
  }
})

// 3. Lista wątków
app.get('/api/threads', async (c) => {
  try {
    await ensureTables(c.env.DB)
    const { results } = await c.env.DB.prepare(
      'SELECT id, title, created_at FROM threads ORDER BY id DESC'
    ).all()
    return c.json({ ok: true, threads: results })
  } catch (err: any) {
    return c.json({ ok: false, blad: err?.message || String(err) }, 500)
  }
})

// 4. Utworzenie nowego wątku
app.post('/api/threads', async (c) => {
  try {
    await ensureTables(c.env.DB)
    const body = await c.req.json<{ title?: string }>()
    const title = body.title?.trim() || 'Nowa rozmowa'
    const res = await c.env.DB.prepare('INSERT INTO threads (title) VALUES (?) RETURNING id, title')
      .bind(title)
      .first()
    return c.json({ ok: true, thread: res })
  } catch (err: any) {
    return c.json({ ok: false, blad: err?.message || String(err) }, 500)
  }
})

// 5. Usunięcie wątku i jego wiadomości
app.delete('/api/threads/:id', async (c) => {
  try {
    await ensureTables(c.env.DB)
    const id = Number(c.req.param('id'))
    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM messages WHERE thread_id = ?').bind(id),
      c.env.DB.prepare('DELETE FROM threads WHERE id = ?').bind(id)
    ])
    return c.json({ ok: true })
  } catch (err: any) {
    return c.json({ ok: false, blad: err?.message || String(err) }, 500)
  }
})

// 6. Wiadomości danego wątku
app.get('/api/threads/:id/messages', async (c) => {
  try {
    await ensureTables(c.env.DB)
    const id = Number(c.req.param('id'))
    const { results } = await c.env.DB.prepare(
      'SELECT id, role, content, image_data, neurons FROM messages WHERE thread_id = ? ORDER BY id ASC'
    ).bind(id).all()
    return c.json({ ok: true, messages: results })
  } catch (err: any) {
    return c.json({ ok: false, blad: err?.message || String(err) }, 500)
  }
})

// 7. Główny endpoint rozmowy, Web Search, Deep Thinking i generowania obrazów
app.post('/api/chat', async (c) => {
  try {
    await ensureTables(c.env.DB)
    const body = await c.req.json<{
      threadId?: number
      message?: string
      role?: string
      thinking?: boolean
      webSearch?: boolean
    }>()
    const threadId = Number(body.threadId)
    const userMessage = body.message?.trim()
    const roleKey = body.role && ROLES[body.role] ? body.role : 'general'
    const isThinking = Boolean(body.thinking)
    const isWebSearch = Boolean(body.webSearch)

    if (!threadId || !userMessage) {
      return c.json({ ok: false, blad: 'Brak treści wiadomości lub ID wątku' }, 400)
    }

    await c.env.DB.prepare('INSERT INTO messages (thread_id, role, content) VALUES (?, ?, ?)')
      .bind(threadId, 'user', userMessage)
      .run()

    let titleUpdated: string | null = null
    const thread = await c.env.DB.prepare('SELECT title FROM threads WHERE id = ?').bind(threadId).first<{ title: string }>()
    if (thread && thread.title === 'Nowa rozmowa') {
      titleUpdated = userMessage.slice(0, 36) + (userMessage.length > 36 ? '...' : '')
      await c.env.DB.prepare('UPDATE threads SET title = ? WHERE id = ?').bind(titleUpdated, threadId).run()
    }

    // TRYB GENEROWANIA OBRAZU (/obraz ...)
    if (userMessage.toLowerCase().startsWith('/obraz ')) {
      const opisPl = userMessage.slice(7).trim()

      const trans: any = await c.env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
        messages: [
          { role: 'system', content: 'Translate the image description to English. Output ONLY the English prompt, nothing else.' },
          { role: 'user', content: opisPl }
        ]
      })
      const promptEn = trans.response?.trim() || opisPl

      const imgRes: any = await (c.env.AI as any).run('@cf/black-forest-labs/flux-1-schnell', {
        prompt: promptEn
      })

      const imageData = imgRes?.image ? `data:image/jpeg;base64,${imgRes.image}` : null
      const reply = imageData ? `Wygenerowano obraz dla: „${opisPl}”` : 'Nie udało się wygenerować obrazu.'
      const neurons = (trans.usage?.neurons || 0) + 15

      await c.env.DB.prepare(
        'INSERT INTO messages (thread_id, role, content, image_data, neurons, web_used) VALUES (?, ?, ?, ?, ?, 0)'
      ).bind(threadId, 'assistant', reply, imageData, neurons).run()

      return c.json({ ok: true, reply, imageData, neurons, titleUpdated, modelUsed: 'Flux.1 Schnell' })
    }

    // TRYB TEKSTOWY (+ opcjonalny Web Search na żywo)
    let webContext = ''
    let webUsedFlag = 0
    if (isWebSearch) {
      const searchResults = await searchWeb(userMessage, c.env.TAVILY_API_KEY)
      webUsedFlag = 1
      const dzisiaj = new Date().toISOString().slice(0, 10)
      webContext = `\n\nAktualna data: ${dzisiaj}.\nPoniżej znajdują się świeże wyniki z internetu. Oprzyj na nich swoją odpowiedź i na końcu wypisz klikalne linki źródłowe w formacie Markdown [Tytuł](URL):\n\n${searchResults}`
    }

    const { results } = await c.env.DB.prepare(
      'SELECT role, content FROM (SELECT id, role, content FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT 20) ORDER BY id ASC'
    ).bind(threadId).all<{ role: string; content: string }>()

    const cleanHistory = results.map((m) => ({
      role: m.role,
      content: m.content.replace(/^<think>[\s\S]*?<\/think>\s*/, '')
    }))

    const messages = [
      { role: 'system', content: ROLES[roleKey] + webContext },
      ...cleanHistory
    ]

    const modelId = isThinking
      ? '@cf/openai/gpt-oss-120b'
      : '@cf/meta/llama-3.3-70b-instruct-fp8-fast'

    const payload: any = {
      messages,
      max_tokens: isThinking ? 4096 : 1500
    }

    if (isThinking) {
      payload.reasoning_effort = 'high'
    }

    const odpowiedz: any = await (c.env.AI as any).run(modelId, payload)

    let reply = odpowiedz.response || odpowiedz.choices?.[0]?.message?.content || 'Brak odpowiedzi.'
    const reasoningText = odpowiedz.choices?.[0]?.message?.reasoning_content
    if (reasoningText && !reply.startsWith('<think>')) {
      reply = `<think>${reasoningText}</think>\n${reply}`
    }

    const neurons = odpowiedz.usage?.neurons ?? null
    const baseModel = isThinking ? 'GPT-OSS 120B' : 'Llama 3.3'
    const modelUsed = isWebSearch ? `${baseModel} + Web` : baseModel

    await c.env.DB.prepare(
      'INSERT INTO messages (thread_id, role, content, neurons, web_used) VALUES (?, ?, ?, ?, ?)'
    ).bind(threadId, 'assistant', reply, neurons, webUsedFlag).run()

    return c.json({ ok: true, reply, neurons, titleUpdated, modelUsed })
  } catch (err: any) {
    return c.json({ ok: false, blad: err?.message || String(err) }, 500)
  }
})

export default app