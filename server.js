const { chromium } = require('playwright-core');
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

function resolveChromePath(configuredPath) {
  if (configuredPath && configuredPath !== 'auto' && fs.existsSync(configuredPath)) {
    return configuredPath;
  }
  const candidates = [
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  for (const regKey of [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe'
  ]) {
    try {
      const out = execFileSync('reg.exe', ['query', regKey, '/ve'], { encoding: 'utf8', windowsHide: true });
      const m = out.match(/REG_SZ\s+(.+\.exe)/i);
      if (m && fs.existsSync(m[1].trim())) return m[1].trim();
    } catch {}
  }
  try {
    const found = execFileSync('where.exe', ['chrome.exe'], { encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/)
      .map(s => s.trim())
      .find(s => s && fs.existsSync(s));
    if (found) return found;
  } catch {}
  throw new Error('Google Chrome was not found. Please install Chrome or set chromePath in config.json.');
}

function resolveProfileDir(rawDir) {
  if (!rawDir || typeof rawDir !== 'string') return path.join(__dirname, 'chrome-profile');
  if (!path.isAbsolute(rawDir)) return path.resolve(__dirname, rawDir);
  if (!fs.existsSync(path.dirname(rawDir))) {
    return path.join(__dirname, path.basename(rawDir) || 'chrome-profile');
  }
  return rawDir;
}

const rawConfig = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
})();

const config = {
  debugPort: rawConfig.debugPort || 9222,
  geminiUrl: rawConfig.geminiUrl || 'https://gemini.google.com/app',
  chromePath: resolveChromePath(rawConfig.chromePath),
  profileDir: resolveProfileDir(rawConfig.profileDir)
};

const ACCOUNTS_PATH = path.join(__dirname, 'accounts.json');
const LIVE_LOG_PATH = path.join(__dirname, 'live-run.log');
const LIVE_LOCK_PATH = path.join(__dirname, 'live-run.lock');

const STARTUP_LOG_PATH = path.join(__dirname, 'startup.log');
try { fs.writeFileSync(STARTUP_LOG_PATH, `[${new Date().toISOString()}] Starting PC Helper...\n`, 'utf8'); } catch {}

process.on('uncaughtException', (err) => {
  try { fs.appendFileSync(STARTUP_LOG_PATH, `[uncaughtException] ${err.stack || err}\n`, 'utf8'); } catch {}
});
process.on('unhandledRejection', (reason) => {
  try { fs.appendFileSync(STARTUP_LOG_PATH, `[unhandledRejection] ${reason && reason.stack ? reason.stack : reason}\n`, 'utf8'); } catch {}
});
const APP_PORT = 3737;
const MAIN_PORT = config.debugPort || 9222;
const APP_URL = `http://127.0.0.1:${APP_PORT}`;
const GEMINI_URL = config.geminiUrl || 'https://gemini.google.com/app';
const GEMINI_USAGE_URL = 'https://gemini.google.com/usage';
const GEMINI_LOGIN_URL = 'https://accounts.google.com/ServiceLogin?continue=' + encodeURIComponent(GEMINI_URL);
const CHATGPT_URL = 'https://chatgpt.com/';
const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage?tab=overview';

const MAX_STEPS = 6;
const CMD_TIMEOUT_MS = 180000;
const MAX_OUTPUT_CHARS = 5000;

// Account #1 (Gemini #1 & ChatGPT #1) share the main Chrome profile; Account #2 each get an isolated Chrome profile.
const SLOTS = {
  gemini1: {
    id: 'gemini1',
    provider: 'gemini',
    label: 'Gemini #1',
    port: MAIN_PORT,
    profileDir: config.profileDir,
    isBackupProfile: false,
    url: GEMINI_URL
  },
  gemini2: {
    id: 'gemini2',
    provider: 'gemini',
    label: 'Gemini #2',
    port: MAIN_PORT + 1,
    profileDir: path.join(__dirname, 'chrome-profile-gemini-2'),
    isBackupProfile: true,
    url: GEMINI_URL
  },
  chatgpt1: {
    id: 'chatgpt1',
    provider: 'chatgpt',
    label: 'ChatGPT #1',
    port: MAIN_PORT,
    profileDir: config.profileDir,
    isBackupProfile: false,
    url: CHATGPT_URL
  },
  chatgpt2: {
    id: 'chatgpt2',
    provider: 'chatgpt',
    label: 'ChatGPT #2',
    port: MAIN_PORT + 3,
    profileDir: path.join(__dirname, 'chrome-profile-chatgpt-2'),
    isBackupProfile: true,
    url: CHATGPT_URL
  }
};

function loadAccountPrefs() {
  const defaults = {
    hasGemini2: null,   // null = not asked yet, true = yes, false = no
    hasChatGPT2: null,  // null = not asked yet, true = yes, false = no
    thinkingLevel: 'high', // 'high' | 'medium' (never low)
    slotMeta: {
      gemini1: { signedIn: false, email: null },
      gemini2: { signedIn: false, email: null },
      chatgpt1: { signedIn: false, email: null },
      chatgpt2: { signedIn: false, email: null }
    }
  };
  try {
    if (fs.existsSync(ACCOUNTS_PATH)) {
      const saved = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, 'utf8').replace(/^\uFEFF/, ''));
      const merged = {
        ...defaults,
        ...saved,
        slotMeta: { ...defaults.slotMeta, ...(saved.slotMeta || {}) }
      };
      if (merged.thinkingLevel !== 'medium' && merged.thinkingLevel !== 'high') {
        merged.thinkingLevel = 'high';
      }
      return merged;
    }
  } catch {}
  return defaults;
}

function saveAccountPrefs() {
  try {
    fs.writeFileSync(ACCOUNTS_PATH, JSON.stringify(accountPrefs, null, 2), 'utf8');
  } catch {}
}

let accountPrefs = loadAccountPrefs();

// Live runtime state per slot
const slotState = {};
for (const id of Object.keys(SLOTS)) {
  slotState[id] = {
    browser: null,
    context: null,
    page: null,
    usagePage: null,
    ready: false,
    limited: false,
    limitedAt: null,
    accountEmail: accountPrefs.slotMeta?.[id]?.email || null,
    thinkingApplied: false,
    usage: { loading: false, current: null, weekly: null, updatedAt: null, error: null }
  };
}

let mainBrowser = null;
let mainContext = null;
let activeSlotId = 'gemini1';
let uiPage = null;
let appReady = false;
let busy = false;
let pendingApproval = null;
let pendingQuestion = null;
let pendingQuestionPayload = null;
let activeChild = null;
let cancelRequested = false;
let usageFetching = false;
let conversationHistory = [];
const slotSyncedIndex = {};
const MAX_HANDOFF_CHARS = 10000;

function resetConversationHistory() {
  conversationHistory = [];
  for (const id of Object.keys(SLOTS)) slotSyncedIndex[id] = 0;
}

function recordHistory(role, text, syncedSlotId = null) {
  const clean = String(text || '').trim();
  if (!clean) return;
  conversationHistory.push({ role, text: clean.slice(0, 3500) });
  if (conversationHistory.length > 30) {
    const drop = conversationHistory.length - 30;
    conversationHistory.splice(0, drop);
    for (const id of Object.keys(slotSyncedIndex)) {
      slotSyncedIndex[id] = Math.max(0, (slotSyncedIndex[id] || 0) - drop);
    }
  }
  if (syncedSlotId) {
    slotSyncedIndex[syncedSlotId] = conversationHistory.length;
  }
}

function buildHandoffPrompt(slotId, promptText) {
  const synced = slotSyncedIndex[slotId] || 0;
  if (conversationHistory.length === 0 || synced >= conversationHistory.length) {
    return promptText;
  }
  const missing = conversationHistory.slice(synced);
  const chunks = [];
  let total = 0;
  for (let i = missing.length - 1; i >= 0; i--) {
    const line = `${missing[i].role}: ${missing[i].text}`;
    if (total + line.length > MAX_HANDOFF_CHARS && chunks.length > 0) break;
    chunks.unshift(line);
    total += line.length;
  }
  return [
    '[CONVERSATION CONTEXT SO FAR — continuing seamlessly from previous AI account]',
    chunks.join('\n\n'),
    '[/CONVERSATION CONTEXT]',
    '',
    'Continue helping with the latest message below using the context above:',
    promptText
  ].join('\n');
}

const sseClients = new Set();

function isSlotSignedInPref(slotId) {
  return Boolean(slotState[slotId]?.ready || accountPrefs.slotMeta?.[slotId]?.signedIn);
}

function setSlotMeta(slotId, signedIn, email = null) {
  if (!accountPrefs.slotMeta) accountPrefs.slotMeta = {};
  accountPrefs.slotMeta[slotId] = { signedIn: Boolean(signedIn), email: email || null };
  slotState[slotId].accountEmail = email || null;
  saveAccountPrefs();
}

function getSiblingSlotId(slotId) {
  if (slotId === 'gemini1') return 'gemini2';
  if (slotId === 'gemini2') return 'gemini1';
  if (slotId === 'chatgpt1') return 'chatgpt2';
  if (slotId === 'chatgpt2') return 'chatgpt1';
  return null;
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch {}
  }
}

function broadcastAccountState() {
  const activeSlot = SLOTS[activeSlotId];
  const st = slotState[activeSlotId];
  broadcast('account_state', {
    activeSlotId,
    activeLabel: activeSlot.label,
    activeProvider: activeSlot.provider,
    thinkingLevel: accountPrefs.thinkingLevel,
    hasGemini2: accountPrefs.hasGemini2,
    hasChatGPT2: accountPrefs.hasChatGPT2,
    slots: Object.values(SLOTS).map(s => ({
      id: s.id,
      label: s.label,
      provider: s.provider,
      ready: isSlotSignedInPref(s.id),
      limited: slotState[s.id].limited,
      email: slotState[s.id].accountEmail || accountPrefs.slotMeta?.[s.id]?.email || null,
      currentPct: slotState[s.id].usage?.current?.percent ?? null
    }))
  });
  broadcast('usage', {
    ...st.usage,
    slotId: activeSlotId,
    slotLabel: activeSlot.label,
    provider: activeSlot.provider,
    limited: st.limited
  });
}

function killProcessTree(pid) {
  if (!pid) return;
  try {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  } catch {}
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/json/version`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => { req.destroy(); resolve(false); });
  });
}

function providerDomainRegex(provider) {
  if (provider === 'gemini') {
    return /(^|\.)(google\.com|google\.[a-z]{2,3}(\.[a-z]{2})?|googleusercontent\.com|gstatic\.com|googleapis\.com)$/i;
  }
  return /(^|\.)(chatgpt\.com|openai\.com|oaistatic\.com|oaiusercontent\.com)$/i;
}

function isProviderUrl(url, provider) {
  if (!url) return false;
  if (provider === 'gemini') return /gemini\.google\.com|accounts\.google\.com|myaccount\.google\.com/i.test(url);
  return /chatgpt\.com|chat\.openai\.com|auth\.openai\.com/i.test(url);
}

function getUsageUrl(provider) {
  return provider === 'chatgpt' ? CHATGPT_USAGE_URL : GEMINI_USAGE_URL;
}

function isUsagePageUrl(url, provider) {
  if (!url) return false;
  if (provider === 'chatgpt') return /chatgpt\.com\/settings\/usage/i.test(url);
  return /gemini\.google\.com\/usage/i.test(url);
}

function isAnyUsageUrl(url) {
  return /gemini\.google\.com\/usage|chatgpt\.com\/settings\/usage/i.test(url || '');
}

function isModelOrAuthUrl(url) {
  if (!url) return false;
  return (
    url === 'about:blank' ||
    /gemini\.google\.com|accounts\.google\.com|myaccount\.google\.com|chatgpt\.com|chat\.openai\.com|auth\.openai\.com/i.test(url)
  );
}

const HELPER_CHROME_FLAGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--disable-sync',
  '--disable-component-extensions-with-background-pages',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--window-size=1040,780'
];

const hardenedContexts = new WeakSet();

function cleanHelperProfileExtensions(profileDir) {
  try {
    const resolvedDir = path.resolve(profileDir);
    const resolvedRoot = path.resolve(__dirname);
    if (!resolvedDir.startsWith(resolvedRoot + path.sep)) return;
    if (!fs.existsSync(resolvedDir)) return;

    const subdirs = fs.readdirSync(resolvedDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && (d.name === 'Default' || /^Profile \d+$/i.test(d.name)))
      .map(d => path.join(resolvedDir, d.name));

    for (const prof of subdirs) {
      for (const extDir of ['Extensions', 'Sync Extension Settings', 'Extension State', 'Extension Rules', 'Extension Cookies']) {
        fs.rmSync(path.join(prof, extDir), { recursive: true, force: true });
      }
    }
  } catch {}
}

async function blockExtensionInstalls(ctx) {
  if (!ctx || hardenedContexts.has(ctx)) return;
  hardenedContexts.add(ctx);
  const abortRoute = (route) => route.abort().catch(() => {});
  await ctx.route('https://chromewebstore.google.com/**', abortRoute).catch(() => {});
  await ctx.route('https://chrome.google.com/webstore/**', abortRoute).catch(() => {});
  await ctx.route('https://clients2.google.com/service/update2/crx*', abortRoute).catch(() => {});
  await ctx.route('**/*.crx*', abortRoute).catch(() => {});
}

async function setWindowState(p, windowState) {
  if (!p || p.isClosed()) return;
  try {
    const cdp = await p.context().newCDPSession(p);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
    await cdp.detach().catch(() => {});
  } catch {}
}

async function ensureMainChrome(initialModelUrl = GEMINI_URL) {
  fs.mkdirSync(config.profileDir, { recursive: true });
  if (!(await isPortOpen(MAIN_PORT))) {
    cleanHelperProfileExtensions(config.profileDir);
    const args = [
      `--remote-debugging-port=${MAIN_PORT}`,
      `--user-data-dir=${config.profileDir}`,
      ...HELPER_CHROME_FLAGS,
      APP_URL
    ];
    if (initialModelUrl) args.push(initialModelUrl);

    const child = spawn(config.chromePath, args, { detached: true, stdio: 'ignore' });
    child.unref();

    let opened = false;
    for (let i = 0; i < 30; i++) {
      if (await isPortOpen(MAIN_PORT)) {
        opened = true;
        break;
      }
      await new Promise(r => setTimeout(r, 500));
    }
    if (!opened) {
      throw new Error(`Timed out starting Chrome on port ${MAIN_PORT}`);
    }
  }

  if (!mainBrowser || !mainBrowser.isConnected()) {
    mainBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${MAIN_PORT}`);
    mainBrowser.on('disconnected', async () => {
      try { fs.unlinkSync(LIVE_LOCK_PATH); } catch {}
      for (const id of Object.keys(SLOTS)) {
        if (SLOTS[id].isBackupProfile) await closeBackupChrome(id).catch(() => {});
      }
      process.exit(0);
    });
  }

  mainContext = mainBrowser.contexts()[0];
  await blockExtensionInstalls(mainContext);
  const pages = mainContext.pages();
  uiPage = pages.find(p => p.url().startsWith(APP_URL)) || null;
  if (!uiPage || uiPage.isClosed()) {
    uiPage = await mainContext.newPage();
    await uiPage.goto(APP_URL, { waitUntil: 'domcontentloaded' });
  }
}

async function ensureBackupChrome(slotId, initialUrl) {
  const slot = SLOTS[slotId];
  const st = slotState[slotId];
  fs.mkdirSync(slot.profileDir, { recursive: true });

  if (!(await isPortOpen(slot.port))) {
    cleanHelperProfileExtensions(slot.profileDir);
    const args = [
      `--remote-debugging-port=${slot.port}`,
      `--user-data-dir=${slot.profileDir}`,
      ...HELPER_CHROME_FLAGS,
      initialUrl
    ];
    const child = spawn(config.chromePath, args, { detached: true, stdio: 'ignore' });
    child.unref();

    let opened = false;
    for (let i = 0; i < 30; i++) {
      if (await isPortOpen(slot.port)) {
        opened = true;
        break;
      }
      await new Promise(r => setTimeout(r, 500));
    }
    if (!opened) {
      throw new Error(`Timed out starting Chrome for ${slot.label} on port ${slot.port}`);
    }
  }

  if (!st.browser || !st.browser.isConnected()) {
    st.browser = await chromium.connectOverCDP(`http://127.0.0.1:${slot.port}`);
    st.browser.on('disconnected', () => {
      st.browser = null;
      st.context = null;
      st.page = null;
      st.usagePage = null;
      st.ready = false;
    });
  }

  st.context = st.browser.contexts()[0];
  await blockExtensionInstalls(st.context);
}

async function closeBackupChrome(slotId) {
  const slot = SLOTS[slotId];
  const st = slotState[slotId];
  if (!slot || !slot.isBackupProfile) return;

  try {
    if (!st.browser || !st.browser.isConnected()) {
      if (await isPortOpen(slot.port)) {
        st.browser = await chromium.connectOverCDP(`http://127.0.0.1:${slot.port}`).catch(() => null);
      }
    }
    if (st.browser && st.browser.isConnected()) {
      const cdp = await st.browser.newBrowserCDPSession().catch(() => null);
      if (cdp) {
        await cdp.send('Browser.close').catch(() => {});
      } else if (st.context) {
        for (const p of st.context.pages()) {
          await p.close().catch(() => {});
        }
      }
    }
  } catch {}

  for (let i = 0; i < 12; i++) {
    if (!(await isPortOpen(slot.port))) break;
    await new Promise(r => setTimeout(r, 250));
  }

  st.browser = null;
  st.context = null;
  st.page = null;
  st.usagePage = null;
}

async function closeExtraModelTabs(ctx, keepPages = []) {
  if (!ctx) return;
  const keep = new Set(keepPages.filter(Boolean));
  if (uiPage) keep.add(uiPage);

  for (const p of ctx.pages()) {
    if (keep.has(p) || p.isClosed()) continue;
    if (isModelOrAuthUrl(p.url())) {
      await p.close().catch(() => {});
    }
  }
}

async function clearContextProviderState(ctx, activePage, provider) {
  if (!ctx) return;
  if (activePage && !activePage.isClosed()) {
    if (isProviderUrl(activePage.url(), provider)) {
      await activePage.evaluate(() => {
        try { localStorage.clear(); } catch {}
        try { sessionStorage.clear(); } catch {}
      }).catch(() => {});
    }
    await activePage.goto('about:blank', { waitUntil: 'domcontentloaded' }).catch(() => {});
  }
  for (const p of ctx.pages()) {
    if (p === uiPage || p === activePage || p.isClosed()) continue;
    if (isProviderUrl(p.url(), provider) || isAnyUsageUrl(p.url())) {
      await p.close().catch(() => {});
    }
  }
  await ctx.clearCookies({ domain: providerDomainRegex(provider) }).catch(() => {});
}

async function findInputBox(p, provider) {
  const selectors = provider === 'chatgpt'
    ? [
        '#prompt-textarea',
        'div[contenteditable="true"][id="prompt-textarea"]',
        'div[role="textbox"][contenteditable="true"]',
        'textarea[data-id="root"]',
        'textarea'
      ]
    : [
        'rich-textarea div[contenteditable="true"]',
        'div[role="textbox"][contenteditable="true"]',
        'div[contenteditable="true"][aria-label*="prompt" i]',
        'div[contenteditable="true"][aria-label*="Gemini" i]',
        'textarea'
      ];

  for (const sel of selectors) {
    const loc = p.locator(sel).last();
    if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) return loc;
  }

  const handle = await p.evaluateHandle(() => {
    const vh = window.innerHeight;
    const candidates = [...document.querySelectorAll('[contenteditable="true"], textarea')]
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 120 && r.height >= 20 && r.bottom > vh * 0.55;
      })
      .sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return (rb.width * rb.height) - (ra.width * ra.height);
      });
    return candidates[0] || null;
  });

  return handle.asElement() || null;
}

async function isLoggedInGemini(p) {
  const url = p.url();
  if (/accounts\.google\.com|myaccount\.google\.com/i.test(url)) return false;

  const status = await p.evaluate(() => {
    const els = [...document.querySelectorAll('a, button, [role="button"]')];
    const hasSignInCta = els.some(el => {
      if (el.closest('model-response, [data-message-author-role]')) return false;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const href = (el.getAttribute('href') || '').toLowerCase();
      if (href.includes('accounts.google.com/servicelogin') ||
          href.includes('accounts.google.com/v3/signin') ||
          href.includes('accounts.google.com/interactivelogin')) {
        return true;
      }
      const txt = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return /^(sign in|sign in to gemini|log in)$/i.test(txt);
    });

    const hasAccountBadge = Boolean(
      document.querySelector('a[aria-label*="Google Account" i], button[aria-label*="Google Account" i], a[href*="SignOutOptions"]')
    );

    let hasWizEmail = false;
    try {
      const wiz = window.WIZ_global_data;
      if (wiz && typeof wiz.oPEP7c === 'string' && wiz.oPEP7c.includes('@')) {
        hasWizEmail = true;
      }
    } catch {}

    return { hasSignInCta, hasAccountBadge, hasWizEmail };
  }).catch(() => ({ hasSignInCta: false, hasAccountBadge: false, hasWizEmail: false }));

  if (status.hasSignInCta) return false;
  if (!status.hasAccountBadge && !status.hasWizEmail) return false;
  return Boolean(await findInputBox(p, 'gemini'));
}

async function isLoggedInChatGPT(p) {
  const url = p.url();
  if (/auth\.openai\.com|auth0\.openai\.com|\/auth\/login|challenges\.cloudflare\.com/i.test(url)) return false;

  const status = await p.evaluate(async () => {
    const loginSel = '[data-testid="login-button"], [data-testid="mobile-login-button"], [data-testid="signup-button"], a[href*="/auth/login"]';
    for (const el of document.querySelectorAll(loginSel)) {
      if (el.closest('model-response, [data-message-author-role]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return { hasLoginBtn: true, hasSession: false };
    }
    const hasTextLogin = [...document.querySelectorAll('button, a, [role="button"]')].some(el => {
      if (el.closest('model-response, [data-message-author-role]')) return false;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const t = (el.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return /^(log in|sign in|sign up|sign up for free|log in or sign up)$/i.test(t);
    });
    if (hasTextLogin) return { hasLoginBtn: true, hasSession: false };

    const hasProfile = Boolean(
      document.querySelector('[data-testid="profile-button"], [data-testid="accounts-profile-button"], nav[aria-label*="Chat history" i]')
    );
    let hasApiUser = false;
    try {
      const resp = await fetch('/api/auth/session', { credentials: 'include' });
      if (resp.ok) {
        const data = await resp.json();
        hasApiUser = Boolean(data?.user?.email || data?.user?.id);
      }
    } catch {}
    return { hasLoginBtn: false, hasSession: hasProfile || hasApiUser };
  }).catch(() => ({ hasLoginBtn: false, hasSession: false }));

  if (status.hasLoginBtn || !status.hasSession) return false;
  return Boolean(await findInputBox(p, 'chatgpt'));
}

async function isSlotLoggedIn(p, provider) {
  return provider === 'chatgpt' ? await isLoggedInChatGPT(p) : await isLoggedInGemini(p);
}

async function getSignedInAccountId(p, provider) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const found = await p.evaluate(async (prov) => {
      const emailRx = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
      if (prov === 'gemini') {
        const candidates = [
          ...document.querySelectorAll('[aria-label*="Google Account" i], a[href*="SignOutOptions"], [aria-label*="@" i], [title*="@" i]')
        ];
        for (const el of candidates) {
          if (el.closest('model-response, [data-message-author-role]')) continue;
          const str = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.innerText || ''}`;
          const m = str.match(emailRx);
          if (m) return m[0].toLowerCase();
        }
        try {
          const wiz = window.WIZ_global_data;
          if (wiz && typeof wiz === 'object') {
            if (typeof wiz.oPEP7c === 'string' && emailRx.test(wiz.oPEP7c)) {
              return wiz.oPEP7c.match(emailRx)[0].toLowerCase();
            }
            for (const val of Object.values(wiz)) {
              if (typeof val === 'string' && val.length < 120 && emailRx.test(val)) {
                return val.match(emailRx)[0].toLowerCase();
              }
            }
          }
        } catch {}
        return null;
      }

      // ChatGPT
      try {
        const resp = await fetch('/api/auth/session', { credentials: 'include' });
        if (resp.ok) {
          const data = await resp.json();
          const id = data?.user?.email || data?.user?.id;
          if (id) return String(id).trim().toLowerCase();
        }
      } catch {}
      const profileEls = [
        ...document.querySelectorAll('[data-testid="profile-button"], [data-testid="accounts-profile-button"], button[aria-label*="profile" i]')
      ];
      for (const el of profileEls) {
        const str = `${el.getAttribute('aria-label') || ''} ${el.innerText || ''}`;
        const m = str.match(emailRx);
        if (m) return m[0].toLowerCase();
      }
      return null;
    }, provider).catch(() => null);

    if (found) return found;
    await p.waitForTimeout(450).catch(() => {});
  }
  return null;
}

// Wait briefly after navigation so SPA auth buttons / account UI finish mounting
async function waitForInitialPageRender(p, provider) {
  const start = Date.now();
  while (Date.now() - start < 3500) {
    const url = p.url();
    if (/accounts\.google\.com|auth\.openai\.com|\/auth\/login/i.test(url)) return;

    const state = await p.evaluate((prov) => {
      const hasAuthBtn = [...document.querySelectorAll('a, button, [role="button"]')].some(el => {
        if (el.closest('model-response, [data-message-author-role]')) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const tid = (el.getAttribute('data-testid') || '').toLowerCase();
        if (prov === 'chatgpt') {
          return tid === 'login-button' || tid === 'mobile-login-button' || /^(log in|sign in|sign up|sign up for free|log in or sign up)$/i.test(t);
        }
        const href = (el.getAttribute('href') || '').toLowerCase();
        return href.includes('accounts.google.com/servicelogin') || href.includes('accounts.google.com/v3/signin') || /^(sign in|sign in to gemini)$/i.test(t);
      });
      const hasSignedInHint = prov === 'chatgpt'
        ? Boolean(document.querySelector('[data-testid="profile-button"], [data-testid="accounts-profile-button"], nav[aria-label*="Chat history" i]'))
        : Boolean(document.querySelector('a[aria-label*="Google Account" i], button[aria-label*="Google Account" i], a[href*="SignOutOptions"]'));
      return { hasAuthBtn, hasSignedInHint };
    }, provider).catch(() => ({ hasAuthBtn: false, hasSignedInHint: false }));

    if (state.hasAuthBtn || state.hasSignedInHint) return;
    if (Date.now() - start >= 1400 && await findInputBox(p, provider)) return;
    await p.waitForTimeout(250);
  }
}

async function triggerAutoLogin(p, provider) {
  try {
    const url = p.url();
    if (provider === 'gemini') {
      if (/accounts\.google\.com/i.test(url)) return;
      const clicked = await p.evaluate(() => {
        const btn = [...document.querySelectorAll('a, button, [role="button"]')].find(el => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const href = (el.getAttribute('href') || '').toLowerCase();
          const t = (el.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
          return href.includes('accounts.google.com/servicelogin') ||
            href.includes('accounts.google.com/v3/signin') ||
            /^(sign in|sign in to gemini)$/i.test(t);
        });
        if (btn) { btn.click(); return true; }
        return false;
      }).catch(() => false);

      if (clicked) await p.waitForTimeout(1500);
      if (!/accounts\.google\.com/i.test(p.url())) {
        await p.goto(GEMINI_LOGIN_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
      }
      return;
    }

    // ChatGPT: click the visible Log in button so the login flow opens automatically
    if (/auth\.openai\.com|\/auth\/login/i.test(url)) return;
    const loginLoc = p.locator(
      '[data-testid="login-button"], [data-testid="mobile-login-button"], a[href*="/auth/login"], button:has-text("Log in"), a:has-text("Log in")'
    ).first();
    if (await loginLoc.count() > 0 && await loginLoc.isVisible().catch(() => false)) {
      await loginLoc.click({ timeout: 2500 }).catch(() => {});
      await p.waitForTimeout(1500);
    }
    if (!/auth\.openai\.com|\/auth\/login/i.test(p.url())) {
      const stillHasBtn = await p.evaluate(() => {
        return [...document.querySelectorAll('button, a')].some(el => {
          const r = el.getBoundingClientRect();
          const t = (el.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
          return r.width > 0 && /^(log in|sign in)$/i.test(t);
        });
      }).catch(() => false);
      if (stillHasBtn) {
        await p.goto('https://chatgpt.com/auth/login', { waitUntil: 'domcontentloaded' }).catch(() => {});
      }
    }
  } catch {}
}

// Enforce Thinking Level: ALWAYS Medium or High, NEVER Low (for both Gemini & ChatGPT)
async function enforceThinkingLevel(p, provider, preferred = 'high') {
  const pref = preferred === 'medium' ? 'medium' : 'high';
  const order = pref === 'high'
    ? ['high', 'extended', 'heavy', 'pro', 'thinking', 'medium', 'standard']
    : ['medium', 'standard', 'thinking', 'high', 'extended', 'pro'];

  try {
    // 1. Look for a visible thinking/effort/model selector button
    const triggerInfo = await p.evaluate((prov) => {
      const buttons = [...document.querySelectorAll('button, [role="button"]')].filter(b => {
        const r = b.getBoundingClientRect();
        return r.width > 10 && r.height > 10 && r.width < 340;
      });

      const scoreBtn = (b) => {
        const text = (b.innerText || '').replace(/\s+/g, ' ').trim();
        const aria = (b.getAttribute('aria-label') || '').trim();
        const testid = (b.getAttribute('data-testid') || '').trim();
        const combined = `${text} ${aria} ${testid}`.toLowerCase();

        // Strong match: explicit thinking/reasoning effort control
        if (/\b(thinking|reasoning|effort)\b/i.test(combined) && /\b(low|medium|high|light|standard|extended|heavy|auto)\b/i.test(combined)) {
          return 100;
        }
        if (prov === 'chatgpt' && testid === 'model-switcher-dropdown-button') return 70;
        if (prov === 'gemini' && /\b(fast|flash|thinking|pro)\b/i.test(text) && text.length < 40) return 80;
        if (/\b(low|medium|high)\b/i.test(text) && /\b(think|reason|effort)\b/i.test(aria)) return 95;
        return 0;
      };

      const ranked = buttons
        .map((b, idx) => ({ idx, score: scoreBtn(b), text: (b.innerText || '').trim(), aria: b.getAttribute('aria-label') || '' }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score);

      if (ranked.length === 0) return null;
      const top = ranked[0];
      // Mark the winning button temporarily so Playwright can click it reliably
      buttons[top.idx].setAttribute('data-pc-helper-think-btn', '1');
      return top;
    }, provider);

    if (!triggerInfo) return;

    const currentLabel = `${triggerInfo.text} ${triggerInfo.aria}`.toLowerCase();
    // Already at desired Medium/High (and definitely not Low/Fast)
    if (currentLabel.includes(pref) && !/\b(low|light|fast)\b/i.test(currentLabel)) {
      return;
    }

    const btn = p.locator('[data-pc-helper-think-btn="1"]').first();
    if (await btn.count() === 0) return;
    await btn.click({ timeout: 2500 }).catch(() => {});
    await p.waitForTimeout(350);

    // Scan open menu items and choose preferred Medium/High (never Low/Light/Fast)
    const picked = await p.evaluate((priorityList) => {
      const items = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], [data-radix-collection-item], mat-option, button')]
        .filter(el => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          if (el.getAttribute('data-pc-helper-think-btn') === '1') return false;
          return true;
        });

      for (const kw of priorityList) {
        const match = items.find(el => {
          const txt = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (!txt || txt.length > 100) return false;
          if (/\b(low|light|fast|instant|mini)\b/i.test(txt) && kw !== 'thinking') return false;
          return new RegExp(`\\b${kw}\\b`, 'i').test(txt);
        });
        if (match) {
          match.click();
          return (match.innerText || '').trim();
        }
      }
      return null;
    }, order);

    if (!picked) {
      await p.keyboard.press('Escape').catch(() => {});
    }
    await p.evaluate(() => {
      document.querySelectorAll('[data-pc-helper-think-btn]').forEach(el => el.removeAttribute('data-pc-helper-think-btn'));
    }).catch(() => {});
  } catch {}
}

async function connectSlot(slotId) {
  const slot = SLOTS[slotId];
  const st = slotState[slotId];
  const firstTimeSignIn = !isSlotSignedInPref(slotId);
  const targetUrl = (slot.provider === 'gemini' && firstTimeSignIn) ? GEMINI_LOGIN_URL : slot.url;

  broadcast('status', { state: 'connecting', text: `Switching to ${slot.label}...` });

  // Ensure main Chrome (with PC Helper UI) is always up
  await ensureMainChrome(slot.isBackupProfile ? null : targetUrl);

  // Close any other #2 Chrome window so we never leave extra windows open
  for (const id of Object.keys(SLOTS)) {
    if (SLOTS[id].isBackupProfile && id !== slotId) {
      await closeBackupChrome(id);
    }
  }

  let ctx;
  if (slot.isBackupProfile) {
    // Switching to #2 isolated profile: close #1 model tabs in main window (keep PC Helper)
    await closeExtraModelTabs(mainContext, []);
    slotState.gemini1.page = null;
    slotState.gemini1.usagePage = null;
    slotState.chatgpt1.page = null;

    await ensureBackupChrome(slotId, targetUrl);
    ctx = st.context;
  } else {
    // Switching to #1 (Gemini #1 or ChatGPT #1) inside the main Chrome window
    st.browser = mainBrowser;
    st.context = mainContext;
    ctx = mainContext;
  }

  // Find or reuse the active chat tab in this slot's Chrome window
  const pages = ctx.pages();
  const matchChat = slot.provider === 'gemini'
    ? (u) => /gemini\.google\.com/i.test(u) && !isAnyUsageUrl(u)
    : (u) => (/chatgpt\.com|chat\.openai\.com/i.test(u) && !isAnyUsageUrl(u));

  let chatPage = st.page && !st.page.isClosed() ? st.page : null;
  if (!chatPage) {
    chatPage = pages.find(p => p !== uiPage && matchChat(p.url())) || null;
  }
  if (!chatPage && !slot.isBackupProfile) {
    // Replace the other #1 model's tab in-place in the main window
    chatPage = pages.find(p => p !== uiPage && isModelOrAuthUrl(p.url()) && !isAnyUsageUrl(p.url())) || null;
  }
  if (!chatPage && slot.isBackupProfile) {
    chatPage = pages.find(p => !isAnyUsageUrl(p.url())) || null;
  }
  if (!chatPage || chatPage.isClosed()) {
    chatPage = await ctx.newPage();
  }

  // Close any other model/usage tabs in this context until login is verified
  await closeExtraModelTabs(ctx, [chatPage]);
  st.usagePage = null;
  st.page = chatPage;

  if (!matchChat(chatPage.url()) && !/accounts\.google\.com|auth\.openai\.com/i.test(chatPage.url())) {
    await chatPage.goto(targetUrl, { waitUntil: 'domcontentloaded' });
  }

  await waitForInitialPageRender(chatPage, slot.provider);
  let loggedIn = await isSlotLoggedIn(chatPage, slot.provider);
  let detectedEmail = null;
  let dupPromptMsg = null;
  const siblingId = getSiblingSlotId(slotId);

  while (true) {
    if (!loggedIn) {
      if (slot.isBackupProfile) await setWindowState(chatPage, 'normal');
      await chatPage.bringToFront().catch(() => {});
      const statusMsg = dupPromptMsg || `Sign into ${slot.label} in the Chrome tab to continue...`;
      const actMsg = dupPromptMsg || `Waiting for sign-in on ${slot.label}...`;
      broadcast('status', { state: 'login', text: statusMsg });
      broadcast('activity', { text: actMsg });
      broadcast('toast', { text: dupPromptMsg || `Please sign into ${slot.label} in the browser tab` });
      dupPromptMsg = null;

      await triggerAutoLogin(chatPage, slot.provider);

      while (!loggedIn) {
        if (cancelRequested) throw new Error('Canceled while waiting for sign-in.');
        if (chatPage.isClosed()) throw new Error('Browser tab was closed before sign-in completed.');
        await chatPage.waitForTimeout(1200);
        loggedIn = await isSlotLoggedIn(chatPage, slot.provider);
        if (loggedIn) {
          await chatPage.waitForTimeout(900);
          loggedIn = await isSlotLoggedIn(chatPage, slot.provider);
        }
      }
    }

    detectedEmail = await getSignedInAccountId(chatPage, slot.provider);
    const siblingEmail = siblingId
      ? (slotState[siblingId]?.accountEmail || accountPrefs.slotMeta?.[siblingId]?.email || null)
      : null;

    if (detectedEmail && siblingEmail && detectedEmail === siblingEmail) {
      setSlotMeta(slotId, false, null);
      st.ready = false;
      broadcastAccountState();

      await clearContextProviderState(ctx, chatPage, slot.provider);
      await chatPage.bringToFront().catch(() => {});
      dupPromptMsg = `Same account as ${SLOTS[siblingId].label} (${detectedEmail}). Sign into a DIFFERENT account for ${slot.label}.`;

      const retryUrl = slot.provider === 'gemini' ? GEMINI_LOGIN_URL : CHATGPT_URL;
      await chatPage.goto(retryUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await waitForInitialPageRender(chatPage, slot.provider);
      loggedIn = false;
      continue;
    }

    break;
  }

  broadcast('activity', { text: '' });
  const finalEmail = detectedEmail || st.accountEmail || accountPrefs.slotMeta?.[slotId]?.email || null;
  setSlotMeta(slotId, true, finalEmail);

  // Open or reuse the usage tab for the active model (Gemini & ChatGPT)
  let createdUsageTab = false;
  const usageUrl = getUsageUrl(slot.provider);
  st.usagePage = ctx.pages().find(p => p !== uiPage && p !== chatPage && isUsagePageUrl(p.url(), slot.provider)) || null;
  if (!st.usagePage || st.usagePage.isClosed()) {
    st.usagePage = await ctx.newPage();
    createdUsageTab = true;
    await st.usagePage.goto(usageUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
  }

  if (slot.isBackupProfile) {
    await setWindowState(chatPage, 'minimized');
  }
  if (uiPage && !uiPage.isClosed()) {
    await uiPage.bringToFront().catch(() => {});
  }

  st.ready = true;
  st.thinkingApplied = false;
  await enforceThinkingLevel(st.page, slot.provider, accountPrefs.thinkingLevel);
  st.thinkingApplied = true;
  st._justCreatedUsage = createdUsageTab;

  return st;
}

function parseUsageText(raw, provider = 'gemini') {
  const lines = (raw || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  const findSection = (startRx, stopRx, invertLeft = false) => {
    const idx = lines.findIndex(l => startRx.test(l));
    if (idx === -1) return null;
    const slice = [];
    for (let i = idx + 1; i < lines.length && i <= idx + 6; i++) {
      if (stopRx && stopRx.test(lines[i])) break;
      slice.push(lines[i]);
    }
    const joined = slice.join('\n');
    const leftMatch = joined.match(/(\d{1,3})\s*%\s*left\b/i);
    const usedMatch = joined.match(/(\d{1,3})\s*%\s*used\b/i);
    const bareMatch = joined.match(/(\d{1,3})\s*%/);

    let percent = null;
    if (leftMatch) {
      percent = Math.max(0, Math.min(100, 100 - parseInt(leftMatch[1], 10)));
    } else if (usedMatch) {
      percent = Math.min(100, parseInt(usedMatch[1], 10));
    } else if (bareMatch) {
      const val = Math.min(100, parseInt(bareMatch[1], 10));
      percent = invertLeft ? (100 - val) : val;
    }

    const rawReset = slice.find(l => /\bresets?\b/i.test(l)) || '';
    const resetLine = rawReset.replace(/\d{1,3}\s*%\s*(left|used)?/gi, '').trim();
    if (percent === null && !resetLine) return null;
    return { percent, reset: resetLine };
  };

  if (provider === 'chatgpt') {
    const current = findSection(/^5-hour limit$/i, /^weekly limit$/i, true);
    const weekly = findSection(/^weekly limit$/i, /^(usage limit resets|use a reset|full reset|learn more|manage|upgrade|plan)/i, true);
    return { current, weekly };
  }

  const current = findSection(/^current usage$/i, /^weekly limit$/i, false);
  const weekly = findSection(/^weekly limit$/i, /^(learn more|manage|upgrade|plan)/i, false);
  return { current, weekly };
}

function isUsageExhausted(usage) {
  if (!usage) return false;
  if (usage.current && usage.current.percent !== null && usage.current.percent >= 100) return true;
  if (usage.weekly && usage.weekly.percent !== null && usage.weekly.percent >= 100) return true;
  return false;
}

async function refreshUsageForSlot(slotId, forceReload = true) {
  const slot = SLOTS[slotId];
  const st = slotState[slotId];
  if (!slot || !st.ready || !st.context || slotId !== activeSlotId) return st.usage;
  if (usageFetching) return st.usage;
  usageFetching = true;

  broadcast('usage', { ...st.usage, loading: true, slotId, slotLabel: slot.label, provider: slot.provider, limited: st.limited });

  try {
    let created = false;
    const usageUrl = getUsageUrl(slot.provider);
    if (!st.usagePage || st.usagePage.isClosed()) {
      st.usagePage = st.context.pages().find(p => p !== uiPage && isUsagePageUrl(p.url(), slot.provider)) || null;
    }
    if (!st.usagePage || st.usagePage.isClosed()) {
      st.usagePage = await st.context.newPage();
      created = true;
      await st.usagePage.goto(usageUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    } else if (forceReload) {
      await st.usagePage.reload({ waitUntil: 'domcontentloaded', timeout: 20000 });
    }

    if (created && uiPage && !uiPage.isClosed()) {
      await uiPage.bringToFront().catch(() => {});
    }

    let parsed = { current: null, weekly: null };
    for (let i = 0; i < 20; i++) {
      const text = await st.usagePage.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
      parsed = parseUsageText(text, slot.provider);
      if (parsed.current || parsed.weekly) break;
      await new Promise(r => setTimeout(r, 500));
    }

    st.usage = {
      loading: false,
      current: parsed.current,
      weekly: parsed.weekly,
      updatedAt: Date.now(),
      error: (!parsed.current && !parsed.weekly) ? 'Could not read usage limits' : null
    };
    st.limited = isUsageExhausted(st.usage);
    if (st.limited && !st.limitedAt) st.limitedAt = Date.now();
    if (!st.limited) st.limitedAt = null;
  } catch {
    st.usage = { ...st.usage, loading: false, error: 'Unable to refresh usage' };
  } finally {
    usageFetching = false;
    broadcastAccountState();
  }
  return st.usage;
}

async function checkPageForLimitBanner(p, provider) {
  return await p.evaluate((prov) => {
    const text = (document.body ? document.body.innerText : '').slice(-4000);
    if (prov === 'chatgpt') {
      return /(you['’]ve reached (your |the )?(free plan |plus |usage |message |current )?limit|limit resets|try again after \d|too many requests|out of messages|usage cap)/i.test(text);
    }
    return /(you['’]ve reached your (usage |message )?limit|reached the limit for|100% used)/i.test(text);
  }, provider).catch(() => false);
}

// Ask the user a clean Yes/No onboarding question in the UI (e.g., "Do you have a 2nd account?")
function askUserQuestion(payload) {
  return new Promise((resolve) => {
    pendingQuestionPayload = payload;
    pendingQuestion = (ans) => { pendingQuestionPayload = null; resolve(ans); };
    broadcast('question_needed', payload);
  });
}

async function activateBackupSlot(slotId, toastText) {
  await connectSlot(slotId);
  activeSlotId = slotId;
  slotState[slotId].limited = false;
  slotState[slotId].limitedAt = null;
  await refreshUsageForSlot(slotId, !slotState[slotId]._justCreatedUsage);
  if (!slotState[slotId].limited) {
    broadcast('status', { state: 'ready', text: 'Ready' });
    broadcast('activity', { text: '' });
    broadcastAccountState();
    if (toastText) broadcast('toast', { text: toastText });
    return true;
  }
  return false;
}

// Smart Failover Resolver: picks the best available slot, asking the user before creating slot #2
async function ensureAvailableSlot() {
  // 1. If on a backup slot and Gemini #1 has been limited for 15+ min, check if Gemini #1 reset
  if (
    activeSlotId !== 'gemini1' &&
    slotState.gemini1.limited &&
    slotState.gemini1.limitedAt &&
    (Date.now() - slotState.gemini1.limitedAt >= 15 * 60 * 1000)
  ) {
    const prevBackup = activeSlotId;
    await connectSlot('gemini1');
    activeSlotId = 'gemini1';
    await refreshUsageForSlot('gemini1', !slotState.gemini1._justCreatedUsage);
    if (!slotState.gemini1.limited) {
      broadcast('status', { state: 'ready', text: 'Ready' });
      broadcast('activity', { text: '' });
      broadcastAccountState();
      broadcast('toast', { text: 'Gemini #1 limit reset — switched back to Gemini #1' });
      return activeSlotId;
    }
    slotState.gemini1.limitedAt = Date.now();
    await connectSlot(prevBackup);
    activeSlotId = prevBackup;
    broadcast('status', { state: 'ready', text: 'Ready' });
    broadcastAccountState();
  }

  // 2. Check current active slot
  const curState = slotState[activeSlotId];
  if (curState.ready) {
    await refreshUsageForSlot(activeSlotId, true);
  }
  if (!curState.ready || !curState.page || curState.page.isClosed()) {
    await connectSlot(activeSlotId);
  }
  if (curState.ready && !curState.limited) {
    return activeSlotId;
  }

  // 3. Failover sequence: Gemini #1 -> Gemini #2 -> ChatGPT #1 -> ChatGPT #2
  if (activeSlotId === 'gemini1' && slotState.gemini1.limited) {
    if (accountPrefs.hasGemini2 === null) {
      broadcast('activity', { text: '' });
      const ans = await askUserQuestion({
        title: 'Gemini Account #1 reached 100% usage',
        message: 'Do you have a second Google/Gemini account you want to sign into? If not, I will switch to ChatGPT instead.',
        yesLabel: 'Yes, sign into Gemini #2',
        noLabel: 'No, use ChatGPT instead'
      });
      accountPrefs.hasGemini2 = Boolean(ans);
      saveAccountPrefs();
    }

    if (accountPrefs.hasGemini2) {
      if (await activateBackupSlot('gemini2', 'Switched to Gemini #2')) {
        return activeSlotId;
      }
    }

    // Gemini #2 declined or also at 100% -> move to ChatGPT #1
    if (await activateBackupSlot('chatgpt1', 'Switched to ChatGPT #1')) {
      return activeSlotId;
    }
  }

  if (activeSlotId === 'gemini2' && slotState.gemini2.limited) {
    if (await activateBackupSlot('chatgpt1', 'Gemini #2 reached 100% — switched to ChatGPT #1')) {
      return activeSlotId;
    }
  }

  if (activeSlotId === 'chatgpt1' && slotState.chatgpt1.limited) {
    if (accountPrefs.hasChatGPT2 === null) {
      broadcast('activity', { text: '' });
      const ans = await askUserQuestion({
        title: 'ChatGPT Account #1 reached its usage limit',
        message: 'Do you have a second ChatGPT account you want to sign into?',
        yesLabel: 'Yes, sign into ChatGPT #2',
        noLabel: 'No, I only have one'
      });
      accountPrefs.hasChatGPT2 = Boolean(ans);
      saveAccountPrefs();
    }

    if (accountPrefs.hasChatGPT2) {
      if (await activateBackupSlot('chatgpt2', 'Switched to ChatGPT #2')) {
        return activeSlotId;
      }
    }
  }

  if (slotState[activeSlotId].limited) {
    throw new Error('All configured AI accounts have reached their usage limits. Please wait for a limit to reset or add another account under Advanced.');
  }
  return activeSlotId;
}

async function getResponses(p, provider) {
  return await p.evaluate((prov) => {
    const cleanCodeText = (raw) => {
      if (!raw) return '';
      const lines = raw.replace(/\u200B/g, '').replace(/\r\n/g, '\n').trim().split('\n');
      while (lines.length > 1 && /^(powershell|ps1|pwsh|bash|sh|cmd|copy|copy code|edit|run)$/i.test(lines[0].trim())) {
        lines.shift();
      }
      return lines.join('\n').trim();
    };

    const extractCodeBlocks = (root) => {
      const blocks = [];
      const seen = new Set();
      const add = (txt) => {
        const cleaned = cleanCodeText(txt);
        if (cleaned && !seen.has(cleaned)) {
          seen.add(cleaned);
          blocks.push(cleaned);
        }
      };

      root.querySelectorAll('.cm-content').forEach(cm => {
        const lineEls = cm.querySelectorAll('.cm-line');
        if (lineEls.length > 0) {
          add([...lineEls].map(l => l.innerText || l.textContent || '').join('\n'));
        } else {
          add(cm.innerText || cm.textContent || '');
        }
      });

      root.querySelectorAll('pre code, code-block code').forEach(code => {
        if (code.closest('.cm-content')) return;
        add(code.innerText || code.textContent || '');
      });

      root.querySelectorAll('pre').forEach(pre => {
        if (pre.querySelector('.cm-content, code')) return;
        const clone = pre.cloneNode(true);
        clone.querySelectorAll('button, [role="button"], svg').forEach(b => b.remove());
        add(clone.innerText || clone.textContent || '');
      });

      return blocks;
    };

    let nodes = [];
    if (prov === 'chatgpt') {
      nodes = [...document.querySelectorAll('[data-message-author-role="assistant"]')];
      if (nodes.length === 0) {
        nodes = [...document.querySelectorAll('[data-turn="assistant"]')];
      }
      if (nodes.length === 0) {
        nodes = [...document.querySelectorAll('[data-testid^="conversation-turn-"]')]
          .filter(el =>
            !el.querySelector('[data-message-author-role="user"], [data-turn="user"]') &&
            !/^you said:/i.test((el.innerText || '').trim())
          );
      }
      if (nodes.length === 0) {
        nodes = [...document.querySelectorAll('main .markdown, main .prose, main [class*="markdown"]')]
          .filter(el => !el.closest('[data-message-author-role="user"], [data-turn="user"]'));
      }
      if (nodes.length === 0) {
        const pres = [...document.querySelectorAll('main pre')];
        if (pres.length > 0) {
          nodes = pres.map(pre =>
            pre.closest('article, [class*="turn"], [class*="message"], [class*="response"]') ||
            pre.parentElement ||
            pre
          );
        }
      }
      if (nodes.length === 0) {
        const mainEl = document.querySelector('main');
        const allCode = extractCodeBlocks(mainEl || document);
        if (allCode.length > 0) {
          return {
            items: [{
              text: allCode.join('\n\n'),
              html: '',
              codeBlocks: allCode,
              suggestions: []
            }]
          };
        }
      }
    } else {
      nodes = [...document.querySelectorAll('model-response')];
      if (nodes.length === 0) {
        nodes = [...document.querySelectorAll('message-content, .model-response-text')];
      }
    }

    const items = nodes.map(el => {
      const contentEl = prov === 'chatgpt'
        ? (el.querySelector('.markdown, .prose, [class*="markdown"]') || el)
        : (el.querySelector('message-content, .markdown') || el);

      const codeBlocks = extractCodeBlocks(el);
      const rawText = (contentEl.innerText || '').trim();
      const text = rawText || codeBlocks.join('\n');
      const html = contentEl.innerHTML || '';
      const suggestions = [...el.querySelectorAll('button.suggestion-chip, [data-test-id="suggestion-chip"]')]
        .map(b => (b.innerText || '').trim())
        .filter(Boolean);

      return { text, html, codeBlocks, suggestions };
    }).filter(item => item.text.length > 0 || item.codeBlocks.length > 0);

    return { items };
  }, provider);
}

async function isGenerating(p, provider) {
  return await p.evaluate((prov) => {
    const isVisibleBtn = (b) => {
      if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
      const rect = b.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = window.getComputedStyle(b);
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') < 0.05) return false;
      return true;
    };

    if (prov === 'chatgpt') {
      const stop = document.querySelector('button[data-testid="stop-button"]');
      if (isVisibleBtn(stop)) return true;
    }
    const stopBtn = [...document.querySelectorAll('button')].find(b => {
      if (!isVisibleBtn(b)) return false;
      const label = (b.getAttribute('aria-label') || b.innerText || '').trim().toLowerCase();
      return (
        label.includes('stop response') ||
        label.includes('stop generating') ||
        label.includes('stop streaming') ||
        label === 'stop'
      );
    });
    return Boolean(stopBtn);
  }, provider);
}

async function sendPromptToSlot(slotId, promptText) {
  const slot = SLOTS[slotId];
  const st = slotState[slotId];
  const p = st.page;

  if (!st.thinkingApplied) {
    await enforceThinkingLevel(p, slot.provider, accountPrefs.thinkingLevel);
    st.thinkingApplied = true;
  }

  const makeSig = (item) => item
    ? `${item.text || ''}\n---CODE---\n${(item.codeBlocks || []).join('\n')}`
    : '';

  const before = await getResponses(p, slot.provider);
  const beforeCount = before.items.length;
  const beforeSig = makeSig(before.items[beforeCount - 1]);

  const input = await findInputBox(p, slot.provider);
  if (!input) throw new Error(`Could not locate input box on ${slot.label}.`);

  await input.click();
  await p.keyboard.press('Control+A');
  await p.keyboard.press('Backspace');
  await p.keyboard.insertText(promptText.replace(/\r\n/g, '\n'));
  await p.waitForTimeout(200);
  await p.keyboard.press('Enter');
  await p.waitForTimeout(450);

  const stillHasText = await p.evaluate(() => {
    const active = document.activeElement;
    return active && (active.innerText || active.value || '').trim().length > 0;
  });

  if (stillHasText) {
    const sendSel = slot.provider === 'chatgpt'
      ? 'button[data-testid="send-button"]:not([disabled]), button[aria-label*="Send" i]:not([disabled])'
      : 'button[aria-label*="Send" i]:not([disabled]), button[aria-label*="Submit" i]:not([disabled])';
    const sendBtn = p.locator(sendSel).last();
    if (await sendBtn.count() > 0 && await sendBtn.isVisible().catch(() => false)) {
      await sendBtn.click();
    }
  }

  let latestItem = { text: '', html: '', codeBlocks: [], suggestions: [] };
  let latestSig = '';
  let stableTicks = 0;
  const start = Date.now();
  let lastActivityAt = Date.now();

  while (true) {
    if (cancelRequested) return latestItem;
    if (p.isClosed()) throw new Error(`${slot.label} tab was closed before the response finished.`);

    await p.waitForTimeout(400);
    const current = await getResponses(p, slot.provider);
    const generating = await isGenerating(p, slot.provider);
    const candidate = current.items[current.items.length - 1];
    const candSig = makeSig(candidate);

    const newItemArrived =
      current.items.length > beforeCount ||
      (candidate && candSig !== beforeSig);

    if (newItemArrived && candidate) {
      if (candSig !== latestSig) {
        latestItem = candidate;
        latestSig = candSig;
        stableTicks = 0;
        lastActivityAt = Date.now();
      } else if (candidate.text.length > 0 || (candidate.codeBlocks && candidate.codeBlocks.length > 0)) {
        stableTicks++;
        // Finish quickly once Stop button is gone, or after ~15s of zero changes if Stop button is stuck
        if (!generating && stableTicks >= 4) return candidate;
        if (generating && stableTicks >= 38) return candidate;
      }
    } else {
      if (generating) lastActivityAt = Date.now();
      if (!generating && (Date.now() - start > 5000)) {
        if (await checkPageForLimitBanner(p, slot.provider)) {
          st.limited = true;
          return { text: '', html: '', codeBlocks: [], suggestions: [], hitLimit: true };
        }
        if (Date.now() - lastActivityAt > 90000) break;
      }
    }
  }

  if (!latestItem.text && await checkPageForLimitBanner(p, slot.provider)) {
    st.limited = true;
    return { text: '', html: '', codeBlocks: [], suggestions: [], hitLimit: true };
  }

  return latestItem.text
    ? latestItem
    : { text: `[Timed out waiting for ${slot.label} response]`, html: '', codeBlocks: [], suggestions: [] };
}

// Sends prompt with automatic mid-flight failover if the active account hits 100% / rate limit
async function sendPromptWithFailover(promptText) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const slotId = await ensureAvailableSlot();
    const promptWithContext = buildHandoffPrompt(slotId, promptText);
    const reply = await sendPromptToSlot(slotId, promptWithContext);
    if (cancelRequested) return reply;

    const hitLimit = reply.hitLimit ||
      /(you['’]ve reached (your |the )?(free plan |plus |usage |message |current )?limit|usage cap|limit resets at)/i.test(reply.text || '');

    if (!hitLimit) {
      slotSyncedIndex[slotId] = conversationHistory.length;
      return reply;
    }

    slotState[slotId].limited = true;
    slotState[slotId].limitedAt = Date.now();
    broadcastAccountState();
    // Loop retries seamlessly on the next available account
  }
  throw new Error('All configured AI accounts reached their usage limits.');
}

function extractPickers(replyObj) {
  const pickers = [];
  const rx = /\[PICK_(FOLDER|FILE):([^\]]+)\]/gi;
  let m;
  while ((m = rx.exec(replyObj.text || '')) !== null) {
    pickers.push({ type: m[1].toLowerCase(), label: m[2].trim() });
  }
  const cleanText = (replyObj.text || '').replace(rx, '').trim();
  const cleanHtml = (replyObj.html || '').replace(/\[PICK_(FOLDER|FILE):[^\]]+\]/gi, '').trim();
  return { cleanText, cleanHtml, pickers };
}

function openNativePicker(type, title) {
  return new Promise((resolve) => {
    const safeTitle = String(title || (type === 'file' ? 'Select a file' : 'Select a folder')).replace(/'/g, "''");
    const script = type === 'file'
      ? [
          'Add-Type -AssemblyName System.Windows.Forms',
          '$f = New-Object System.Windows.Forms.Form',
          '$f.TopMost = $true; $f.StartPosition = "CenterScreen"; $f.ShowInTaskbar = $false; $f.Opacity = 0',
          '$f.Show(); $f.Activate()',
          '$d = New-Object System.Windows.Forms.OpenFileDialog',
          `$d.Title = '${safeTitle}'`,
          '$d.Filter = "All files (*.*)|*.*"',
          'if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }',
          '$f.Close(); $f.Dispose()'
        ].join('\n')
      : [
          'Add-Type -AssemblyName System.Windows.Forms',
          '$f = New-Object System.Windows.Forms.Form',
          '$f.TopMost = $true; $f.StartPosition = "CenterScreen"; $f.ShowInTaskbar = $false; $f.Opacity = 0',
          '$f.Show(); $f.Activate()',
          '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
          `$d.Description = '${safeTitle}'`,
          '$d.UseDescriptionForTitle = $true',
          '$d.ShowNewFolderButton = $true',
          'if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
          '$f.Close(); $f.Dispose()'
        ].join('\n');

    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-STA', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true }
    );

    let out = '';
    child.stdout.on('data', d => { out += d.toString(); });
    child.on('close', () => resolve(out.trim() || null));
    child.on('error', () => resolve(null));
  });
}

function looksLikePowerShell(block) {
  const code = (block.code || '').trim();
  const lang = (block.lang || '').trim().toLowerCase();
  if (!code) return false;

  if (/\b(powershell|ps1|pwsh)\b/i.test(lang)) return true;
  if (/\b(python|py|json|html|css|javascript|js|ts|sql|yaml|xml|bash|sh|cmd|batch)\b/i.test(lang)) return false;

  return /\b(Get|Set|New|Remove|Start|Stop|Restart|Clear|Test|Invoke|Resolve|Enable|Disable|Format|Select|Where|Sort|Measure|Out|Export|Import|Write|ForEach-Object|Where-Object)-[A-Za-z]+\b/i.test(code)
    || /\$env:|\[math\]|\[PSCustomObject\]|\[System\.IO\.|\|\s*(Select|Where|Sort|Format)/i.test(code)
    || /\b(ipconfig|netsh|sfc|dism|chkdsk|winget|cleanmgr|tasklist|taskkill)\b/i.test(code);
}

function isValidPowerShell(scriptText) {
  return new Promise((resolve) => {
    const tmpFile = path.join(os.tmpdir(), `pchelper-val-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
    try {
      fs.writeFileSync(tmpFile, '\uFEFF' + scriptText, 'utf8');
    } catch {
      return resolve(false);
    }

    const validator = [
      '$tokens = $null; $errors = $null',
      '$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:PS_VAL_FILE, [ref]$tokens, [ref]$errors)',
      '$cmds = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.CommandAst] }, $true)',
      'if ($errors.Count -eq 0 -and $cmds.Count -gt 0) { Write-Output "VALID" } else { Write-Output "INVALID" }'
    ].join('\n');

    const encoded = Buffer.from(validator, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, env: { ...process.env, PS_VAL_FILE: tmpFile } }
    );

    const cleanup = () => { try { fs.unlinkSync(tmpFile); } catch {} };
    let out = '';
    child.stdout.on('data', d => { out += d.toString(); });
    child.on('close', () => { cleanup(); resolve(out.trim() === 'VALID'); });
    child.on('error', () => { cleanup(); resolve(false); });
  });
}

async function findBestPowerShellScript(replyObj) {
  const candidates = [];
  const seen = new Set();
  const pushCandidate = (raw) => {
    let txt = typeof raw === 'string' ? raw : (raw && (raw.code || raw.text) ? String(raw.code || raw.text) : '');
    txt = txt.replace(/\u200B/g, '').replace(/\r\n/g, '\n').trim();
    const lines = txt.split('\n');
    while (lines.length > 1 && /^(powershell|ps1|pwsh|copy|copy code)$/i.test(lines[0].trim())) {
      lines.shift();
    }
    const clean = lines.join('\n').trim();
    if (clean.length >= 4 && !seen.has(clean)) {
      seen.add(clean);
      candidates.push(clean);
    }
  };

  if (replyObj && Array.isArray(replyObj.codeBlocks)) {
    for (const cb of replyObj.codeBlocks) pushCandidate(cb);
  }

  // Fallback: extract fenced ```powershell ... ``` blocks from plain text if DOM missed them
  if (replyObj && typeof replyObj.text === 'string') {
    const fenceRe = /```(?:powershell|ps1|pwsh)?\s*\n([\s\S]*?)```/gi;
    let m;
    while ((m = fenceRe.exec(replyObj.text)) !== null) {
      pushCandidate(m[1]);
    }
  }

  // Prefer the longest valid PowerShell script first
  candidates.sort((a, b) => b.length - a.length);
  for (const script of candidates) {
    if (await isValidPowerShell(script)) return script;
  }
  return null;
}

function isRiskyScript(scriptText) {
  const riskyPatterns = [
    /\bRemove-Item\b/i, /\bClear-RecycleBin\b/i, /\bFormat-Volume\b/i,
    /\bClear-Disk\b/i, /\bStop-Computer\b/i, /\bRestart-Computer\b/i,
    /\breg\s+(delete|add)\b/i, /\bSet-ItemProperty\b/i, /\bRemove-ItemProperty\b/i,
    /\bStop-Service\b/i, /\bDisable-/i, /\bUninstall-/i,
    /\bdel\s+/i, /\brmdir\b/i, /\bdiskpart\b/i, /\bbcdedit\b/i, /\bnetsh\b.*\breset\b/i
  ];
  return riskyPatterns.some(rx => rx.test(scriptText));
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function getPowerShellExe() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell\\7\\pwsh.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'PowerShell\\7\\pwsh.exe')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'powershell.exe';
}

function openDebugPowerShellWindow() {
  const logEscaped = LIVE_LOG_PATH.replace(/'/g, "''");
  const lockEscaped = LIVE_LOCK_PATH.replace(/'/g, "''");

  const viewerScript = [
    "$Host.UI.RawUI.WindowTitle = 'PC Helper - Live PowerShell Debug'",
    `$log = '${logEscaped}'`,
    `$lock = '${lockEscaped}'`,
    "Write-Host '=== PC Helper - Live PowerShell Debug ===' -ForegroundColor Cyan",
    "if (-not (Test-Path $log)) {",
    "  Write-Host 'No script has run yet. Ask a question in PC Helper first.' -ForegroundColor Yellow",
    "} else {",
    "  $pos = 0",
    "  while ($true) {",
    "    try {",
    "      $fs = [System.IO.File]::Open($log, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)",
    "      if ($fs.Length -gt $pos) {",
    "        $fs.Seek($pos, [System.IO.SeekOrigin]::Begin) | Out-Null",
    "        $sr = New-Object System.IO.StreamReader($fs)",
    "        $chunk = $sr.ReadToEnd()",
    "        $pos = $fs.Position",
    "        if ($chunk) { Write-Host -NoNewline $chunk }",
    "        $sr.Close()",
    "      }",
    "      $fs.Close()",
    "    } catch {}",
    "    if (-not (Test-Path $lock)) { break }",
    "    Start-Sleep -Milliseconds 250",
    "  }",
    "  Write-Host ''",
    "  Write-Host '=== Script finished. Interactive PowerShell ready below. ===' -ForegroundColor Green",
    "}"
  ].join('\n');

  const encoded = Buffer.from(viewerScript, 'utf16le').toString('base64');
  const psExe = getPowerShellExe();
  const child = spawn(
    'cmd.exe',
    ['/c', 'start', '""', psExe, '-NoExit', '-NoProfile', '-EncodedCommand', encoded],
    { detached: true, stdio: 'ignore', windowsHide: true }
  );
  child.unref();
}

function runPowerShell(scriptText, risky) {
  return new Promise((resolve) => {
    const wrappedScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$OutputEncoding = [System.Text.Encoding]::UTF8',
      scriptText
    ].join('\n');

    try {
      fs.writeFileSync(LIVE_LOCK_PATH, String(Date.now()), 'utf8');
      fs.writeFileSync(
        LIVE_LOG_PATH,
        `--- RUNNING SCRIPT (${new Date().toLocaleTimeString()}) ---\n${scriptText}\n\n--- LIVE OUTPUT ---\n`,
        'utf8'
      );
    } catch {}

    const tmpScriptPath = path.join(os.tmpdir(), `pchelper-run-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
    try {
      fs.writeFileSync(tmpScriptPath, '\uFEFF' + wrappedScript, 'utf8');
    } catch (err) {
      try { fs.unlinkSync(LIVE_LOCK_PATH); } catch {}
      return resolve({ exitCode: -1, canceled: false, stdout: '', stderr: `Failed to write temp script: ${err.message}` });
    }
    const cleanupScript = () => { try { fs.unlinkSync(tmpScriptPath); } catch {} };

    const child = spawn(
      getPowerShellExe(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmpScriptPath],
      { windowsHide: true }
    );
    activeChild = child;
    try { fs.appendFileSync(LIVE_LOG_PATH, `PID: ${child.pid}\n`, 'utf8'); } catch {}

    let stdoutBuffer = '';
    const cleanStdoutLines = [];
    let rawStderr = '';
    let currentDetail = risky ? 'Applying fix on your PC...' : 'Checking your PC...';
    let percent = null;
    const startTime = Date.now();

    const emitProgress = () => {
      const elapsed = Math.floor((Date.now() - startTime) / 1000);
      broadcast('progress', { active: true, elapsed, detail: currentDetail, percent, pid: child.pid });
    };

    emitProgress();
    const ticker = setInterval(emitProgress, 1000);

    function handleStdoutLine(line) {
      const trimmed = line.trim();
      const progMatch = trimmed.match(/^PROGRESS\|(\d{1,3})\|(.*)$/i);
      if (progMatch) {
        const pVal = Math.max(0, Math.min(100, parseInt(progMatch[1], 10)));
        percent = pVal;
        if (progMatch[2].trim()) currentDetail = progMatch[2].trim();
        emitProgress();
        return;
      }

      const nativePct = trimmed.match(/\b(\d{1,3})(?:\.\d+)?%/);
      if (nativePct && trimmed.length < 120) {
        const pVal = parseInt(nativePct[1], 10);
        if (pVal >= 0 && pVal <= 100) {
          percent = pVal;
          currentDetail = trimmed;
          emitProgress();
        }
      }

      cleanStdoutLines.push(line);
    }

    child.stdout.on('data', d => {
      const chunk = d.toString();
      try { fs.appendFileSync(LIVE_LOG_PATH, chunk, 'utf8'); } catch {}

      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop();
      for (const l of lines) handleStdoutLine(l);
    });

    child.stderr.on('data', d => {
      const chunk = d.toString();
      rawStderr += chunk;

      const actMatch = chunk.match(/<S N="Activity">([\s\S]*?)<\/S>/);
      const statMatch = chunk.match(/<S N="Status">([\s\S]*?)<\/S>/);
      const pctMatch = chunk.match(/<I32 N="PercentComplete">(\d+)<\/I32>/);

      if (statMatch || actMatch) {
        const act = actMatch ? decodeXmlEntities(actMatch[1]).trim() : '';
        const stat = statMatch ? decodeXmlEntities(statMatch[1]).trim() : '';
        const combined = [act, stat].filter(Boolean).join(' — ');
        if (combined && combined !== 'Preparing modules for first use.') {
          currentDetail = combined;
        }
      }
      if (pctMatch) {
        const pVal = parseInt(pctMatch[1], 10);
        if (pVal >= 0 && pVal <= 100) percent = pVal;
      }

      const readableErr = chunk.replace(/#< CLIXML[\s\S]*?<\/Objs>/g, '').replace(/#< CLIXML/g, '').trim();
      if (readableErr) {
        try { fs.appendFileSync(LIVE_LOG_PATH, `\n[STDERR] ${readableErr}\n`, 'utf8'); } catch {}
      }
      emitProgress();
    });

    child.on('error', (err) => {
      clearInterval(ticker);
      cleanupScript();
      if (activeChild === child) activeChild = null;
      try { fs.unlinkSync(LIVE_LOCK_PATH); } catch {}
      broadcast('progress', { active: false });
      resolve({ exitCode: -1, canceled: false, stdout: '', stderr: `Failed to start PowerShell: ${err.message}` });
    });

    child.on('close', (code) => {
      clearInterval(ticker);
      cleanupScript();
      if (activeChild === child) activeChild = null;
      if (stdoutBuffer) handleStdoutLine(stdoutBuffer);

      const canceled = cancelRequested;
      const exitCode = canceled ? -2 : (code ?? 0);
      try {
        fs.appendFileSync(LIVE_LOG_PATH, canceled ? '\n--- STOPPED BY USER ---\n' : `\n--- FINISHED (Exit Code: ${exitCode}) ---\n`, 'utf8');
        fs.unlinkSync(LIVE_LOCK_PATH);
      } catch {}

      broadcast('progress', { active: false });

      const cleanStdout = cleanStdoutLines.join('\n').trim();
      const cleanStderr = rawStderr
        .replace(/#< CLIXML[\s\S]*?<\/Objs>/g, '')
        .replace(/#< CLIXML/g, '')
        .trim();

      const trimOut = (s) => s.length > MAX_OUTPUT_CHARS
        ? s.slice(0, MAX_OUTPUT_CHARS) + '\n...[output truncated]'
        : s;

      resolve({
        exitCode,
        canceled,
        stdout: trimOut(cleanStdout),
        stderr: trimOut((canceled ? '[Stopped by user]\n' : '') + cleanStderr)
      });
    });
  });
}

function requestUserApproval(script) {
  return new Promise((resolve) => {
    pendingApproval = resolve;
    broadcast('approval_needed', { script });
  });
}

async function handleUserMessage(userText, mode, autoRunAll) {
  busy = true;
  cancelRequested = false;
  try {
    let outgoing = mode === 'fix'
      ? [
          userText,
          '',
          'Act as a fast, practical Windows helper for a non-technical user.',
          'Respond with ONLY a single, fast, non-interactive Windows PowerShell 5.1 (.NET 4.8) script in a ```powershell code block to check or do this.',
          'Do NOT use .NET 5+ APIs like [System.IO.EnumerationOptions]. Safely skip ReparsePoints/access-denied folders.',
          'For multi-step loops, emit progress lines: Write-Output "PROGRESS|<0-100>|<short status>" (once per top-level item). Do not use Write-Progress.',
          'Only run read-only checks unless I explicitly asked to move, install, delete, or change something.',
          'If you need the user to select a folder or file before acting, do NOT output a script; instead ask briefly and include [PICK_FOLDER:Clear button label] or [PICK_FILE:Clear button label].',
          'Never include "How to run" instructions or manual PowerShell steps.'
        ].join('\n')
      : userText;

    let step = 0;
    let pendingPcRecord = null;
    while (step < MAX_STEPS) {
      step++;
      broadcast('activity', { text: step === 1 ? `Working with ${SLOTS[activeSlotId].label}...` : 'Reviewing results...' });
      const replyObj = await sendPromptWithFailover(outgoing);
      if (cancelRequested) {
        broadcast('assistant_message', { text: 'Stopped the task.', html: '', pickers: [], suggestions: [] });
        break;
      }

      if (step === 1) {
        recordHistory('User', userText, activeSlotId);
      } else if (pendingPcRecord) {
        recordHistory('PC Check Output', pendingPcRecord, activeSlotId);
        pendingPcRecord = null;
      }

      if (mode !== 'fix') {
        const parsed = extractPickers(replyObj);
        recordHistory('Assistant', parsed.cleanText, activeSlotId);
        broadcast('assistant_message', {
          text: parsed.cleanText,
          html: parsed.cleanHtml,
          pickers: parsed.pickers,
          suggestions: replyObj.suggestions || []
        });
        break;
      }

      const psScript = await findBestPowerShellScript(replyObj);
      if (!psScript) {
        const parsed = extractPickers(replyObj);
        recordHistory('Assistant', parsed.cleanText, activeSlotId);
        broadcast('assistant_message', {
          text: parsed.cleanText,
          html: parsed.cleanHtml,
          pickers: parsed.pickers,
          suggestions: replyObj.suggestions || []
        });
        break;
      }

      const risky = isRiskyScript(psScript);
      if (risky && !autoRunAll) {
        broadcast('activity', { text: 'Waiting for your permission...' });
        const approved = await requestUserApproval(psScript);
        if (!approved) {
          broadcast('assistant_message', {
            text: 'Skipped making changes to your PC.',
            html: '',
            pickers: [],
            suggestions: []
          });
          break;
        }
      }

      broadcast('activity', { text: '' });
      const result = await runPowerShell(psScript, risky);
      broadcast('script_ran', { script: psScript, risky, result });
      pendingPcRecord = `Exit Code ${result.exitCode}\nSTDOUT:\n${(result.stdout || '(empty)').slice(0, 1500)}` + (result.stderr ? `\nSTDERR:\n${result.stderr.slice(0, 500)}` : '');
      if (result.canceled || cancelRequested) {
        broadcast('assistant_message', { text: 'Stopped the running task and closed any background processes it started.', html: '', pickers: [], suggestions: [] });
        break;
      }

      outgoing = [
        `I ran that PowerShell script on my PC (Exit Code: ${result.exitCode}).`,
        'STDOUT:',
        result.stdout || '(empty)',
        'STDERR:',
        result.stderr || '(empty)',
        '',
        'Reply concisely and practically for a non-technical user (short bullets, no fluff, no walls of text, no "No extra PowerShell command is needed").',
        'If an expected game, app, or file was NOT found and you need the user to point to it, say so in 1-2 short sentences and include [PICK_FOLDER:Select your <name> folder] or [PICK_FILE:Select <name> file] so the app shows a one-click Windows picker button.',
        'Only output another ```powershell code block if another command is strictly needed right now to finish the task.'
      ].join('\n');
    }
  } catch (err) {
    broadcast('error_msg', { text: err.message });
  } finally {
    busy = false;
    broadcast('progress', { active: false });
    broadcast('done', {});
    refreshUsageForSlot(activeSlotId, true);
  }
}

async function initApp() {
  await connectSlot('gemini1');
  appReady = true;
  broadcast('status', { state: 'ready', text: 'Ready' });
  broadcastAccountState();

  await refreshUsageForSlot('gemini1', !slotState.gemini1._justCreatedUsage);

  if (slotState.gemini1.limited) {
    broadcast('status', { state: 'connecting', text: 'Gemini #1 is at 100% — switching account...' });
    await ensureAvailableSlot();
    broadcast('status', { state: 'ready', text: 'Ready' });
    broadcastAccountState();
  }

  setInterval(async () => {
    if (appReady && !busy) {
      await refreshUsageForSlot(activeSlotId, true);
      if (slotState[activeSlotId].limited && !busy) {
        await ensureAvailableSlot().catch(() => {});
        broadcastAccountState();
      }
    }
  }, 5 * 60 * 1000);
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(path.join(__dirname, 'ui.html')).pipe(res);
    return;
  }

  if (req.method === 'GET' && req.url === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });
    sseClients.add(res);
    res.write(`event: status\ndata: ${JSON.stringify({
      state: appReady ? 'ready' : 'connecting',
      text: appReady ? 'Ready' : 'Connecting...'
    })}\n\n`);
    broadcastAccountState();
    if (pendingQuestionPayload) {
      res.write(`event: question_needed\ndata: ${JSON.stringify(pendingQuestionPayload)}\n\n`);
    }
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'POST' && req.url === '/api/usage/refresh') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    refreshUsageForSlot(activeSlotId, true);
    return;
  }

  if (req.method === 'POST' && req.url === '/api/thinking') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      const { level } = JSON.parse(body || '{}');
      accountPrefs.thinkingLevel = level === 'medium' ? 'medium' : 'high';
      saveAccountPrefs();
      const st = slotState[activeSlotId];
      if (st.ready && st.page) {
        await enforceThinkingLevel(st.page, SLOTS[activeSlotId].provider, accountPrefs.thinkingLevel);
        st.thinkingApplied = true;
      }
      broadcastAccountState();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, thinkingLevel: accountPrefs.thinkingLevel }));
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/api/switch-slot') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      if (busy) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Wait for the current task to finish before switching accounts.' }));
        return;
      }
      const { slotId } = JSON.parse(body || '{}');
      if (!SLOTS[slotId]) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unknown account slot.' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));

      try {
        cancelRequested = false;
        if (slotId === 'gemini2') { accountPrefs.hasGemini2 = true; saveAccountPrefs(); }
        if (slotId === 'chatgpt2') { accountPrefs.hasChatGPT2 = true; saveAccountPrefs(); }
        await connectSlot(slotId);
        activeSlotId = slotId;
        slotState[slotId].limited = false;
        slotState[slotId].limitedAt = null;
        broadcast('status', { state: 'ready', text: 'Ready' });
        broadcast('activity', { text: '' });
        broadcastAccountState();
        refreshUsageForSlot(slotId, !slotState[slotId]._justCreatedUsage);
        broadcast('toast', { text: `Switched to ${SLOTS[slotId].label}` });
      } catch (err) {
        cancelRequested = false;
        if (activeSlotId !== slotId && slotState[activeSlotId]?.ready) {
          await connectSlot(activeSlotId).catch(() => {});
        }
        broadcast('activity', { text: '' });
        broadcast('status', { state: appReady ? 'ready' : 'error', text: appReady ? 'Ready' : err.message });
        broadcastAccountState();
        broadcast('error_msg', { text: err.message });
      }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/api/signout-slot') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      if (busy) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Wait for the current task to finish before signing out.' }));
        return;
      }
      const { slotId } = JSON.parse(body || '{}');
      const slot = SLOTS[slotId];
      if (!slot) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unknown account slot.' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));

      try {
        cancelRequested = false;
        setSlotMeta(slotId, false, null);
        slotState[slotId].ready = false;
        slotState[slotId].limited = false;
        slotState[slotId].limitedAt = null;
        slotState[slotId].thinkingApplied = false;
        slotState[slotId].usage = { loading: false, current: null, weekly: null, updatedAt: null, error: null };

        if (slot.isBackupProfile) {
          await closeBackupChrome(slotId);
          for (let i = 0; i < 4; i++) {
            try {
              fs.rmSync(slot.profileDir, { recursive: true, force: true });
              break;
            } catch {
              await new Promise(r => setTimeout(r, 350));
            }
          }
          // Fallback if Chrome hadn't released every file yet: clear cookies inside the profile
          if (fs.existsSync(slot.profileDir)) {
            await ensureBackupChrome(slotId, 'about:blank').catch(() => {});
            if (slotState[slotId].context) {
              await clearContextProviderState(slotState[slotId].context, slotState[slotId].context.pages()[0], slot.provider);
            }
            await closeBackupChrome(slotId);
          }
        } else {
          await clearContextProviderState(mainContext, slotState[slotId].page, slot.provider);
          slotState[slotId].page = null;
          slotState[slotId].usagePage = null;
        }

        if (slotId === activeSlotId) {
          const fallbackId = Object.keys(SLOTS).find(id => id !== slotId && isSlotSignedInPref(id));
          if (fallbackId) {
            await connectSlot(fallbackId);
            activeSlotId = fallbackId;
            broadcast('status', { state: 'ready', text: 'Ready' });
            broadcast('activity', { text: '' });
            broadcastAccountState();
            refreshUsageForSlot(fallbackId, !slotState[fallbackId]._justCreatedUsage);
            broadcast('toast', { text: `Signed out of ${slot.label} — switched to ${SLOTS[fallbackId].label}` });
          } else {
            broadcastAccountState();
            await connectSlot(slotId);
            activeSlotId = slotId;
            broadcast('status', { state: 'ready', text: 'Ready' });
            broadcast('activity', { text: '' });
            broadcastAccountState();
            refreshUsageForSlot(slotId, !slotState[slotId]._justCreatedUsage);
            broadcast('toast', { text: `Signed into ${slot.label}` });
          }
        } else {
          broadcastAccountState();
          broadcast('toast', { text: `Signed out of ${slot.label}` });
        }
      } catch (err) {
        cancelRequested = false;
        broadcast('activity', { text: '' });
        broadcast('status', { state: appReady ? 'ready' : 'error', text: appReady ? 'Ready' : err.message });
        broadcastAccountState();
        broadcast('error_msg', { text: err.message });
      }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/api/question') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const { answer } = JSON.parse(body || '{}');
      if (pendingQuestion) {
        const fn = pendingQuestion;
        pendingQuestion = null;
        fn(Boolean(answer));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/api/chat') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      if (!appReady || busy) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: busy ? 'Already working on a task.' : 'Still connecting.' }));
        return;
      }
      const { text, mode, autoRunAll } = JSON.parse(body || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      handleUserMessage(text, mode || 'fix', Boolean(autoRunAll));
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/api/pick') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      const { type, title } = JSON.parse(body || '{}');
      const selected = await openNativePicker(type === 'file' ? 'file' : 'folder', title);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: selected, canceled: !selected }));
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/api/approve') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const { approved } = JSON.parse(body || '{}');
      if (pendingApproval) {
        const fn = pendingApproval;
        pendingApproval = null;
        fn(Boolean(approved));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/api/stop') {
    cancelRequested = true;
    if (pendingApproval) { const fn = pendingApproval; pendingApproval = null; fn(false); }
    if (pendingQuestion) { const fn = pendingQuestion; pendingQuestion = null; fn(false); }
    const killedPid = activeChild ? activeChild.pid : null;
    if (killedPid) killProcessTree(killedPid);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, pid: killedPid }));
    return;
  }

  if (req.method === 'POST' && req.url === '/api/open-ps') {
    openDebugPowerShellWindow();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'POST' && req.url === '/api/new') {
    resetConversationHistory();
    (async () => {
      const st = slotState[activeSlotId];
      if (st && st.page && !busy) {
        await st.page.goto(SLOTS[activeSlotId].url, { waitUntil: 'domcontentloaded' });
        st.thinkingApplied = false;
        await enforceThinkingLevel(st.page, SLOTS[activeSlotId].provider, accountPrefs.thinkingLevel);
        st.thinkingApplied = true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    })();
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    const openExisting = spawn(config.chromePath, [
      `--user-data-dir=${config.profileDir}`,
      APP_URL
    ], { detached: true, stdio: 'ignore' });
    openExisting.unref();
    process.exit(0);
  }
  try { fs.appendFileSync(STARTUP_LOG_PATH, `[server.error] ${err.stack || err}\n`, 'utf8'); } catch {}
  process.exit(1);
});

server.listen(APP_PORT, '127.0.0.1', () => {
  try { fs.appendFileSync(STARTUP_LOG_PATH, `[${new Date().toISOString()}] Listening on ${APP_URL}\n`, 'utf8'); } catch {}
  initApp().catch(err => {
    try { fs.appendFileSync(STARTUP_LOG_PATH, `[initApp.error] ${err.stack || err}\n`, 'utf8'); } catch {}
    broadcast('status', { state: 'error', text: err.message });
  });
});