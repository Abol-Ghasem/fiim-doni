import { fetchHomeFeed, fetchNetwork, fetchProviders, searchProvider } from './api.js';
import {
  applyPosterSources,
  closeTitleModal,
  createCarouselRow,
  createPosterCard,
  escapeHtml,
  getContinueWatching,
  getMyList,
  isInMyList,
  openTitleModal,
  toggleMyList,
} from './ui.js';

const appRoot = document.getElementById('appRoot');
const header = document.getElementById('nfHeader');
const searchBox = document.getElementById('headerSearchForm');
const searchInput = document.getElementById('headerSearchInput');
const searchToggleBtn = document.getElementById('searchToggleBtn');
const searchClearBtn = document.getElementById('searchClearBtn');

const HOME_CACHE_KEY = 'fiim-doni:home:v1';
const HOME_CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

let providersCache = [];
let networkCache = null;
let networkKey = '';
let homeDataCache = readCachedHomeFeed();
let homeRefreshTask = null;
let forceHomeRefresh = false;
let activeRoute = 'home';
let lastSearchQuery = '';

function readCachedHomeFeed() {
  try {
    const cached = JSON.parse(localStorage.getItem(HOME_CACHE_KEY) || 'null');
    if (!cached?.data || !Array.isArray(cached.data.rows)) return null;
    if (Date.now() - Number(cached.savedAt || 0) > HOME_CACHE_MAX_AGE) return null;
    return cached.data;
  } catch {
    return null;
  }
}

function saveHomeFeed(data) {
  if (!data || !Array.isArray(data.rows)) return;
  homeDataCache = data;
  try {
    // Persist only what the UI needs; do not store network/IP metadata.
    const cachedData = {
      hero: data.hero || null,
      rows: data.rows,
      updatedAt: Number(data.updatedAt) || 0,
    };
    localStorage.setItem(HOME_CACHE_KEY, JSON.stringify({ savedAt: Date.now(), data: cachedData }));
  } catch {}
}

function isBrowseRoute(route) {
  return route === 'home' || route === 'series' || route === 'movies' || route === 'latest';
}

function startHomeRefreshPoll() {
  if (homeRefreshTask || !homeDataCache) return;
  const startingVersion = Number(homeDataCache.updatedAt) || 0;

  homeRefreshTask = (async () => {
    for (let attempt = 0; attempt < 15; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 900 : 1800));
      if (document.visibilityState === 'hidden') return;

      let fresh;
      try {
        fresh = await fetchHomeFeed();
      } catch {
        return;
      }

      if (fresh.network) {
        networkCache = fresh.network;
        networkKey = networkStateKey(fresh.network);
      }
      if (Number(fresh.updatedAt) > startingVersion && Number(fresh.updatedAt) > 0) {
        saveHomeFeed(fresh);
        if (isBrowseRoute(activeRoute) && document.getElementById('detailModal').hidden && document.getElementById('playerOverlay').hidden) {
          await renderBrowsePage(activeRoute, { preserveScroll: true });
        }
        return;
      }
      if (!fresh.refreshing) return;
    }
  })()
    .catch(() => {})
    .finally(() => { homeRefreshTask = null; });
}

function updateHeaderScrolled() {
  const solid = window.location.hash.startsWith('#search') || window.location.hash.startsWith('#mylist');
  header.classList.toggle('solid', solid);
  header.classList.toggle('scrolled', window.scrollY > 30);
}
window.addEventListener('scroll', updateHeaderScrolled, { passive: true });

// Mobile Drawer
const mobileDrawer = document.getElementById('mobileDrawer');
document.getElementById('mobileMenuBtn').addEventListener('click', () => { mobileDrawer.hidden = false; });
document.getElementById('closeDrawerBtn').addEventListener('click', () => { mobileDrawer.hidden = true; });
document.getElementById('drawerBackdrop').addEventListener('click', () => { mobileDrawer.hidden = true; });
mobileDrawer.querySelectorAll('.nf-drawer-link[data-route]').forEach((el) => {
  el.addEventListener('click', () => { mobileDrawer.hidden = true; });
});

// Modal Close
document.getElementById('closeDetailModal').addEventListener('click', closeTitleModal);
document.getElementById('detailModal').addEventListener('click', (e) => {
  if (e.target.id === 'detailModal') closeTitleModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !document.getElementById('detailModal').hidden) closeTitleModal();
});

// Search Box Interaction
searchToggleBtn.addEventListener('click', () => {
  searchBox.classList.toggle('open');
  if (searchBox.classList.contains('open')) searchInput.focus();
});
searchInput.addEventListener('input', () => {
  searchClearBtn.hidden = !searchInput.value;
});
searchClearBtn.addEventListener('click', () => {
  searchInput.value = '';
  searchClearBtn.hidden = true;
  searchInput.focus();
});
searchBox.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = searchInput.value.trim();
  if (!q) return;
  window.location.hash = `#search?q=${encodeURIComponent(q)}`;
});

function setActiveNav(route) {
  document.querySelectorAll('.nf-nav-link, .nf-drawer-link[data-route]').forEach((el) => {
    el.classList.toggle('active', el.dataset.route === route);
  });
}

// --- Automatic connection detection ------------------------------------------
// Every minute the client quietly asks the server for the current outbound IP
// state. If the user turns the VPN on/off, rows and search results adapt on
// their own; nothing about this is exposed in the UI.

function networkStateKey(net) {
  if (!net || net.ok === false) return 'unknown';
  return net.isIran ? 'iran' : 'world';
}

async function refreshProviders() {
  const { providers, network } = await fetchProviders();
  providersCache = providers;
  networkCache = network;
  networkKey = networkStateKey(network);
}

async function checkNetworkChange() {
  try {
    const net = await fetchNetwork();
    const newKey = networkStateKey(net);
    if (newKey !== networkKey) {
      networkCache = net;
      networkKey = newKey;
      homeDataCache = null;
      forceHomeRefresh = true;
      await refreshProviders();
      await handleRoute();
    }
  } catch {}
}

setInterval(checkNetworkChange, 60 * 1000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    checkNetworkChange();
    startHomeRefreshPoll();
  }
});

// --- Pages -------------------------------------------------------------------

function renderBillboard(hero) {
  if (!hero) return document.createElement('div');
  const sec = document.createElement('section');
  sec.className = 'nf-billboard';
  sec.innerHTML = `
    <img class="nf-billboard-bg" alt="${escapeHtml(hero.title)}" />
    <div class="nf-billboard-vignette"></div>
    <div class="nf-billboard-content">
      <div class="nf-n-badge">
        <span class="nf-n-mark">N</span>
        <span>${escapeHtml(hero.type || 'پیشنهاد ویژه')}</span>
      </div>
      <h1 class="nf-billboard-title">${escapeHtml(hero.title)}</h1>
      <div class="nf-billboard-meta">
        <span class="nf-match-score">پیشنهاد ویژه</span>
        ${hero.meta ? `<span>${escapeHtml(hero.meta)}</span>` : ''}
      </div>
      ${hero.synopsis ? `<p class="nf-billboard-desc">${escapeHtml(hero.synopsis)}</p>` : ''}
      <div class="nf-billboard-actions">
        <button type="button" class="nf-btn-play" id="heroPlayBtn">▶ پخش / دانلود</button>
        <button type="button" class="nf-btn-info" id="heroInfoBtn">ⓘ اطلاعات بیشتر</button>
        <button type="button" class="nf-btn-list" id="heroListBtn">${isInMyList(hero) ? '✓ در لیست من' : '+ لیست من'}</button>
      </div>
    </div>
  `;

  applyPosterSources(sec.querySelector('.nf-billboard-bg'), hero.poster || '', hero.title, {
    priority: true,
    fallbackUrls: hero.posterFallback ? [hero.posterFallback] : [],
  });
  sec.querySelector('#heroPlayBtn').addEventListener('click', () => openTitleModal(hero));
  sec.querySelector('#heroInfoBtn').addEventListener('click', () => openTitleModal(hero));
  const listBtn = sec.querySelector('#heroListBtn');
  listBtn.addEventListener('click', () => {
    toggleMyList(hero, () => {
      listBtn.textContent = isInMyList(hero) ? '✓ در لیست من' : '+ لیست من';
    });
  });

  return sec;
}

function renderLoadingBrowse() {
  appRoot.innerHTML = `
    <div style="padding-top: calc(var(--nf-header-h) + 34px); display:flex; flex-direction:column; gap:26px; padding-bottom:60px;">
      <div style="padding:0 4%; font-size:18px; font-weight:700;">در حال بارگذاری...</div>
      <div class="nf-skeleton-row">${'<div class="nf-skeleton-card"></div>'.repeat(7)}</div>
      <div class="nf-skeleton-row">${'<div class="nf-skeleton-card"></div>'.repeat(7)}</div>
      <div class="nf-skeleton-row">${'<div class="nf-skeleton-card"></div>'.repeat(7)}</div>
    </div>
  `;
}

async function getHome() {
  if (!homeDataCache) {
    const data = await fetchHomeFeed({ refresh: forceHomeRefresh });
    forceHomeRefresh = false;
    saveHomeFeed(data);
    if (data.network) {
      networkCache = data.network;
      networkKey = networkStateKey(data.network);
    }
  }
  startHomeRefreshPoll();
  return homeDataCache;
}

async function renderBrowsePage(mode = 'home', { preserveScroll = false } = {}) {
  const restoreScrollY = preserveScroll ? window.scrollY : 0;
  setActiveNav(mode);
  if (!preserveScroll) renderLoadingBrowse();

  try {
    const feed = await getHome();
    let rows = feed.rows || [];
    let hero = feed.hero;

    if (mode === 'series') {
      rows = rows
        .map((r) => ({ ...r, items: r.items.filter((i) => i.mediaType === 'series' || /سریال/.test(i.type || '')) }))
        .filter((r) => r.items.length > 0);
      hero = rows[0]?.items?.[0] || hero;
    } else if (mode === 'movies') {
      rows = rows
        .map((r) => ({ ...r, items: r.items.filter((i) => i.mediaType !== 'series' && !/سریال/.test(i.type || '')) }))
        .filter((r) => r.items.length > 0);
      hero = rows[0]?.items?.[0] || hero;
    } else if (mode === 'latest') {
      rows = rows.slice(0, 4);
    }

    const cont = getContinueWatching();
    appRoot.innerHTML = '';

    if ((mode === 'home' || mode === 'series' || mode === 'movies' || mode === 'latest') && hero) {
      appRoot.appendChild(renderBillboard(hero));
    } else {
      const hdr = document.createElement('div');
      hdr.className = 'nf-page-header';
      hdr.innerHTML = `<h1 class="nf-page-title">تازه‌ها و پرطرفدار</h1>`;
      appRoot.appendChild(hdr);
    }

    const wrap = document.createElement('div');
    wrap.className = `nf-rows-wrap${mode !== 'home' ? ' no-overlap' : ''}`;

    let prioritizedRowAdded = false;
    if (mode === 'home' && cont.length > 0) {
      wrap.appendChild(createCarouselRow({ title: 'ادامه تماشا', items: cont }, { priorityCount: 4 }));
      prioritizedRowAdded = true;
    }

    if (rows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'nf-empty-state';
      empty.textContent = 'در حال آماده‌سازی محتوا...';
      wrap.appendChild(empty);
    } else {
      for (const row of rows) {
        wrap.appendChild(createCarouselRow(row, { priorityCount: prioritizedRowAdded ? 0 : 4 }));
        prioritizedRowAdded = true;
      }
    }

    appRoot.appendChild(wrap);
    if (preserveScroll) window.scrollTo(0, restoreScrollY);
  } catch (err) {
    appRoot.innerHTML = `<div class="nf-empty-state" style="margin-top:100px;">بارگذاری محتوا با خطا مواجه شد. دوباره تلاش کنید.</div>`;
  }
}

function renderMyListPage() {
  setActiveNav('mylist');
  const list = getMyList();
  appRoot.innerHTML = `
    <div class="nf-page-header">
      <h1 class="nf-page-title">لیست من (${list.length})</h1>
    </div>
  `;

  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'nf-empty-state';
    empty.textContent = 'لیست شما خالی است. روی دکمه «+» هر فیلم یا سریال بزنید تا اینجا ذخیره شود.';
    appRoot.appendChild(empty);
    return;
  }

  const grid = document.createElement('div');
  grid.className = 'nf-grid';
  for (const item of list) {
    grid.appendChild(createPosterCard(item, { onListChange: renderMyListPage }));
  }
  appRoot.appendChild(grid);
}

async function renderSearchPage(initialQuery = '') {
  setActiveNav('search');
  if (providersCache.length === 0) await refreshProviders().catch(() => {});

  const usableProviders = providersCache.filter((p) => p.usable);

  appRoot.innerHTML = `
    <div class="nf-search-page">
      <form class="nf-search-bar-lg" id="pageSearchForm">
        <input type="search" id="pageSearchInput" value="${escapeHtml(initialQuery)}" placeholder="نام فیلم یا سریال را بنویسید..." />
        <button type="submit" class="nf-btn-red">جستجو</button>
      </form>
      <div id="searchResultsArea"></div>
    </div>
  `;

  const pageForm = document.getElementById('pageSearchForm');
  const pageInput = document.getElementById('pageSearchInput');
  const resultsArea = document.getElementById('searchResultsArea');

  pageForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = pageInput.value.trim();
    if (!q) return;
    searchInput.value = q;
    window.location.hash = `#search?q=${encodeURIComponent(q)}`;
  });

  if (!initialQuery) {
    resultsArea.innerHTML = `<div class="nf-empty-state">برای دیدن فیلم‌ها و سریال‌ها یک نام بنویسید.</div>`;
    return;
  }

  lastSearchQuery = initialQuery;
  searchBox.classList.add('open');
  searchInput.value = initialQuery;
  searchClearBtn.hidden = false;

  resultsArea.innerHTML = `
    <div class="nf-search-loading">در حال جستجو برای «${escapeHtml(initialQuery)}»...</div>
    <div class="nf-grid nf-search-grid"></div>
  `;

  const grid = resultsArea.querySelector('.nf-search-grid');
  const seen = new Set();
  const collected = [];
  let pending = usableProviders.length;
  let firstRenderDone = false;
  let flushQueued = false;

  const flush = () => {
    if (flushQueued) return;
    flushQueued = true;
    requestAnimationFrame(() => {
      flushQueued = false;
      if (lastSearchQuery !== initialQuery) return;

      const fragment = document.createDocumentFragment();
      for (const item of collected.splice(0)) {
        const key = `${(item.title || '').toLowerCase().trim()}::${item.type || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        fragment.appendChild(createPosterCard(item));
      }
      if (fragment.childNodes.length) {
        grid.hidden = false;
        grid.appendChild(fragment);
        firstRenderDone = true;
        const loading = resultsArea.querySelector('.nf-search-loading');
        if (loading) loading.remove();
      }
    });
  };

  usableProviders.forEach(async (p) => {
    try {
      const data = await searchProvider(p.key, initialQuery);
      if (lastSearchQuery !== initialQuery) return;
      if (data.ok && data.items?.length) {
        for (const it of data.items) {
          collected.push({
            ...it,
            provider: p.key,
            providerName: p.name,
            vpnRequired: p.vpnRequired,
          });
        }
        firstRenderDone = true;
        flush();
      }
    } catch {} finally {
      pending--;
      if (lastSearchQuery === initialQuery && pending === 0 && !firstRenderDone) {
        resultsArea.innerHTML = `<div class="nf-empty-state">نتیجه‌ای یافت نشد. اتصال اینترنت را بررسی کنید یا نام دیگری را امتحان کنید.</div>`;
      }
    }
  });
}

async function handleRoute() {
  updateHeaderScrolled();
  const rawHash = window.location.hash || '#home';
  const [routePart, queryPart] = rawHash.slice(1).split('?');
  const params = new URLSearchParams(queryPart || '');
  activeRoute = routePart || 'home';

  window.scrollTo({ top: 0, behavior: 'instant' });

  if (routePart === 'series' || routePart === 'movies' || routePart === 'latest' || routePart === 'home') {
    await renderBrowsePage(routePart);
  } else if (routePart === 'mylist') {
    renderMyListPage();
  } else if (routePart === 'search') {
    await renderSearchPage(params.get('q') || '');
  } else {
    await renderBrowsePage('home');
  }
}

window.addEventListener('hashchange', handleRoute);

refreshProviders().catch(() => {});
handleRoute();
