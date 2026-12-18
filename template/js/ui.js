import { externalImageProxyUrl, fetchDetails, imgProxyUrl, placeholderUrl } from './api.js';
import { copyLink, openPlayer, showToast } from './player.js';

let cachedMyList = null;
let cachedMyListKeys = null;

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === 'nf_mylist') {
      cachedMyList = null;
      cachedMyListKeys = null;
    }
  });
}

export function escapeHtml(s = '') {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function getMyList() {
  if (cachedMyList) return cachedMyList;
  try {
    const parsed = JSON.parse(localStorage.getItem('nf_mylist') || '[]');
    cachedMyList = Array.isArray(parsed) ? parsed : [];
  } catch {
    cachedMyList = [];
  }
  return cachedMyList;
}

function getMyListKeys() {
  if (!cachedMyListKeys) {
    cachedMyListKeys = new Set(getMyList().map((item) => `${item.provider || ''}\u0000${item.url || ''}`));
  }
  return cachedMyListKeys;
}

export function isInMyList(item) {
  return getMyListKeys().has(`${item.provider || ''}\u0000${item.url || ''}`);
}

export function toggleMyList(item, onUpdate) {
  const list = getMyList();
  const idx = list.findIndex((x) => x.url === item.url && x.provider === item.provider);
  if (idx >= 0) {
    list.splice(idx, 1);
    showToast('از لیست من حذف شد');
  } else {
    list.unshift(item);
    showToast('به لیست من اضافه شد');
  }
  cachedMyList = list.slice(0, 80);
  cachedMyListKeys = null;
  localStorage.setItem('nf_mylist', JSON.stringify(cachedMyList));
  if (onUpdate) onUpdate();
}

export function saveContinueWatching(item) {
  try {
    const list = JSON.parse(localStorage.getItem('nf_continue') || '[]').filter(
      (x) => !(x.url === item.url && x.provider === item.provider)
    );
    list.unshift(item);
    localStorage.setItem('nf_continue', JSON.stringify(list.slice(0, 20)));
  } catch {}
}

export function getContinueWatching() {
  try {
    return JSON.parse(localStorage.getItem('nf_continue') || '[]');
  } catch {
    return [];
  }
}

const lazyPosterObserver = typeof IntersectionObserver === 'undefined'
  ? null
  : new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        lazyPosterObserver.unobserve(entry.target);
        entry.target._startPosterLoad?.();
      }
    }, { rootMargin: '320px 420px' });

// Try the source URL, the same-origin server proxy, then a browser-side image
// proxy. The latter is useful when the app host cannot reach the poster host.
export function applyPosterSources(imgEl, rawUrl, title = '', { priority = false, fallbackUrls = [] } = {}) {
  if (!imgEl) return;

  const token = Symbol('poster-load');
  const alternatives = Array.isArray(fallbackUrls) ? fallbackUrls : [fallbackUrls];
  const imageUrls = [...new Set([rawUrl, ...alternatives]
    .filter((url) => typeof url === 'string' && url.trim())
    .map((url) => url.trim()))];
  const sources = [...new Set([
    ...imageUrls,
    ...imageUrls.map(imgProxyUrl),
    ...imageUrls.map(externalImageProxyUrl),
  ].filter(Boolean))];
  const placeholder = placeholderUrl(title);
  imgEl._posterLoadToken = token;
  imgEl.decoding = 'async';
  imgEl.loading = priority ? 'eager' : 'lazy';
  imgEl.fetchPriority = priority ? 'high' : 'auto';
  imgEl.classList.add('is-loading');

  let finished = false;
  let sourceIndex = 0;
  let sourceTimer = 0;
  let hardTimer = 0;

  const isActive = () => !finished && imgEl._posterLoadToken === token;
  const clearTimers = () => {
    clearTimeout(sourceTimer);
    clearTimeout(hardTimer);
  };
  const finish = () => {
    if (!isActive()) return;
    finished = true;
    clearTimers();
    imgEl.classList.remove('is-loading');
  };
  const showPlaceholder = () => {
    if (!isActive()) return;
    finished = true;
    clearTimers();
    imgEl.onload = () => imgEl.classList.remove('is-loading');
    imgEl.onerror = () => imgEl.classList.remove('is-loading');
    imgEl.src = placeholder;
  };
  const tryNextSource = () => {
    if (!isActive()) return;
    clearTimeout(sourceTimer);
    if (sourceIndex >= sources.length) {
      showPlaceholder();
      return;
    }

    const source = sources[sourceIndex++];
    const isExternalProxy = source.startsWith('https://images.weserv.nl/');
    const isServerProxy = source.startsWith('/api/img?');
    const timeoutMs = isExternalProxy ? 10000 : (isServerProxy ? 4500 : 5000);
    imgEl.onload = () => {
      if (!isActive()) return;
      finish();
    };
    imgEl.onerror = () => {
      if (isActive()) tryNextSource();
    };
    sourceTimer = setTimeout(() => {
      if (isActive()) tryNextSource();
    }, timeoutMs);
    imgEl.src = source;
  };
  const start = () => {
    if (!isActive()) return;
    lazyPosterObserver?.unobserve(imgEl);
    imgEl.loading = 'eager';
    if (!sources.length) {
      showPlaceholder();
      return;
    }
    // Don't let a stalled remote host keep a card in shimmer state forever.
    hardTimer = setTimeout(showPlaceholder, 25000);
    tryNextSource();
  };

  imgEl._startPosterLoad = start;
  if (priority || !lazyPosterObserver) start();
  else lazyPosterObserver.observe(imgEl);
}

export function createPosterCard(item, { onOpen, onListChange, priority = false } = {}) {
  const card = document.createElement('div');
  card.className = 'nf-card';
  card.tabIndex = 0;

  const inList = isInMyList(item);

  card.innerHTML = `
    <div class="nf-card-poster">
      <img alt="${escapeHtml(item.title)}" loading="lazy" />
      <div class="nf-card-badges">
        <span class="nf-badge-n">N</span>
      </div>
      <div class="nf-card-hover-overlay">
        <div class="nf-card-quick-actions">
          <button type="button" class="nf-circle-btn play" title="پخش / لینک‌ها">▶</button>
          <button type="button" class="nf-circle-btn list-toggle" title="لیست من">${inList ? '✓' : '+'}</button>
        </div>
        <div style="font-size:12px; font-weight:700;">${escapeHtml(item.title)}</div>
      </div>
    </div>
    <div class="nf-card-body">
      <div class="nf-card-title">${escapeHtml(item.title)}</div>
      <div class="nf-card-sub">
        <span>${escapeHtml(item.type || 'محتوا')}</span>
        ${item.meta ? `<span>${escapeHtml(item.meta)}</span>` : ''}
      </div>
    </div>
  `;

  applyPosterSources(card.querySelector('img'), item.poster || '', item.title, {
    priority,
    fallbackUrls: item.posterFallback ? [item.posterFallback] : [],
  });

  const openFn = () => (onOpen ? onOpen(item) : openTitleModal(item, onListChange));
  card.addEventListener('click', (e) => {
    if (e.target.closest('.list-toggle')) return;
    openFn();
  });
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') openFn();
  });

  const listBtn = card.querySelector('.list-toggle');
  listBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleMyList(item, () => {
      listBtn.textContent = isInMyList(item) ? '✓' : '+';
      if (onListChange) onListChange();
    });
  });

  return card;
}

export function createCarouselRow(row, options = {}) {
  const sec = document.createElement('section');
  sec.className = 'nf-row';

  sec.innerHTML = `
    <div class="nf-row-head">
      <h2 class="nf-row-title">${escapeHtml(row.title)}</h2>
    </div>
    <div class="nf-carousel-shell">
      <button type="button" class="nf-slider-arrow prev" aria-label="قبلی">‹</button>
      <div class="nf-carousel-track"></div>
      <button type="button" class="nf-slider-arrow next" aria-label="بعدی">›</button>
    </div>
  `;

  const track = sec.querySelector('.nf-carousel-track');
  const items = row.items || [];
  const priorityCount = Number(options.priorityCount) || 0;
  items.forEach((item, index) => {
    track.appendChild(createPosterCard(item, { ...options, priority: index < priorityCount }));
  });

  sec.querySelector('.nf-slider-arrow.next').addEventListener('click', () => {
    track.scrollBy({ left: -track.clientWidth * 0.78, behavior: 'smooth' });
  });
  sec.querySelector('.nf-slider-arrow.prev').addEventListener('click', () => {
    track.scrollBy({ left: track.clientWidth * 0.78, behavior: 'smooth' });
  });

  return sec;
}

function renderLinksMarkup(links = []) {
  if (!links.length) return '<div style="color:var(--nf-text-muted); font-size:13px;">لینک مستقیمی در این بخش یافت نشد.</div>';
  return `
    <div class="nf-links-list">
      ${links.map((l, idx) => `
        <div class="nf-link-item">
          <div class="nf-link-info">
            <div class="nf-link-label">${escapeHtml(l.label || `لینک ${idx + 1}`)}</div>
            <div class="nf-link-file">${escapeHtml(l.filename || l.url)}</div>
          </div>
          <div class="nf-link-btns">
            ${!l.locked ? `<button type="button" class="nf-btn-sm play" data-play-idx="${idx}">▶ پخش آنلاین</button>` : ''}
            <button type="button" class="nf-btn-sm copy-link" data-copy-url="${escapeHtml(l.url)}">کپی لینک</button>
            <a class="nf-btn-sm ${l.locked ? 'red' : ''}" href="${escapeHtml(l.url)}" target="_blank" rel="noreferrer">${l.locked ? 'صفحه اشتراک' : 'دانلود'}</a>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

export async function openTitleModal(item, onListChange) {
  const backdrop = document.getElementById('detailModal');
  const content = document.getElementById('detailModalContent');

  content.innerHTML = `
    <div class="nf-modal-hero">
      <img alt="${escapeHtml(item.title)}" />
      <div class="nf-modal-hero-grad"></div>
      <div class="nf-modal-hero-inner">
        <div class="nf-n-badge"><span class="nf-n-mark">N</span> ${escapeHtml(item.type || 'محتوا')}</div>
        <h2>${escapeHtml(item.title)}</h2>
        <div class="nf-billboard-actions">
          <button type="button" class="nf-btn-play" id="modalHeroPlayBtn" disabled>▶ در حال آماده‌سازی...</button>
          <button type="button" class="nf-btn-list" id="modalHeroListBtn">${isInMyList(item) ? '✓ در لیست من' : '+ لیست من'}</button>
        </div>
      </div>
    </div>
    <div class="nf-modal-body" id="modalDynamicBody">
      <div style="color:var(--nf-text-muted); font-size:14px;">در حال دریافت اطلاعات پخش...</div>
    </div>
  `;

  backdrop.hidden = false;
  document.body.style.overflow = 'hidden';

  const heroImg = content.querySelector('.nf-modal-hero img');
  applyPosterSources(heroImg, item.poster || '', item.title, {
    priority: true,
    fallbackUrls: item.posterFallback ? [item.posterFallback] : [],
  });

  const listBtn = document.getElementById('modalHeroListBtn');
  listBtn.addEventListener('click', () => {
    toggleMyList(item, () => {
      listBtn.textContent = isInMyList(item) ? '✓ در لیست من' : '+ لیست من';
      if (onListChange) onListChange();
    });
  });

  const data = await fetchDetails(item.provider, item.url);
  const body = document.getElementById('modalDynamicBody');
  const heroPlayBtn = document.getElementById('modalHeroPlayBtn');
  const meta = data.meta || {};
  const links = data.links || [];
  const seasons = data.seasons || [];

  if (heroImg && !item.poster && meta.poster) {
    applyPosterSources(heroImg, meta.poster, item.title, {
      priority: true,
      fallbackUrls: meta.posterFallback ? [meta.posterFallback] : [],
    });
  }

  // Find first playable links for hero Play button
  const firstEpisodeLinks = seasons[0]?.episodes?.[0]?.links || [];
  const quickPlayLinks = links.some((l) => !l.locked) ? links : firstEpisodeLinks;
  if (quickPlayLinks.some((l) => !l.locked)) {
    heroPlayBtn.disabled = false;
    heroPlayBtn.textContent = seasons.length ? '▶ پخش قسمت ۱' : '▶ پخش آنلاین';
    heroPlayBtn.addEventListener('click', () => {
      saveContinueWatching(item);
      openPlayer({ title: item.title, links: quickPlayLinks });
    });
  } else if (seasons[0]?.episodes?.[0]?.lazy) {
    heroPlayBtn.disabled = false;
    heroPlayBtn.textContent = '▶ بارگذاری و پخش قسمت ۱';
    heroPlayBtn.addEventListener('click', async () => {
      heroPlayBtn.disabled = true;
      heroPlayBtn.textContent = 'در حال دریافت...';
      const ep = seasons[0].episodes[0];
      const epData = await fetchDetails(item.provider, ep.url);
      heroPlayBtn.disabled = false;
      heroPlayBtn.textContent = '▶ پخش قسمت ۱';
      if (epData.links?.length) {
        saveContinueWatching(item);
        openPlayer({ title: `${item.title} — ${ep.title}`, links: epData.links });
      } else {
        showToast('لینک قابل پخشی برای قسمت ۱ یافت نشد');
      }
    });
  } else {
    heroPlayBtn.textContent = 'لینک قابل پخش موجود نیست';
  }

  if (!data.ok) {
    body.innerHTML = `<div class="nf-link-item" style="border-color:rgba(239,68,68,0.4); color:#fca5a5;">خطا: ${escapeHtml(data.error || 'نامشخص')}</div>`;
    return;
  }

  const synopsis = item.synopsis || meta.synopsis || '';
  let html = `
    <div class="nf-modal-info-grid">
      <p class="nf-modal-synopsis">${escapeHtml(synopsis || 'برای این عنوان توضیحی موجود نیست.')}</p>
      <div class="nf-modal-meta-list">
        <div>نوع: <strong>${escapeHtml(item.type || (seasons.length ? 'سریال' : 'فیلم'))}</strong></div>
        ${item.meta ? `<div><strong>${escapeHtml(item.meta)}</strong></div>` : ''}
        ${meta.imdb ? `<div>IMDb: <strong>${escapeHtml(meta.imdb)}</strong></div>` : ''}
      </div>
    </div>
  `;

  if (links.length > 0) {
    html += `
      <div>
        <h3 style="margin:0 0 10px; font-size:17px;">کیفیت‌های موجود (${links.length})</h3>
        <div id="directLinksContainer">${renderLinksMarkup(links)}</div>
      </div>
    `;
  }

  if (seasons.length > 0) {
    html += `
      <div>
        <div class="nf-episodes-head">
          <h3>قسمت‌ها</h3>
          <select id="seasonSelect" class="nf-select">
            ${seasons.map((s, i) => `<option value="${i}">${escapeHtml(s.label)} (${s.episodes.length} قسمت)</option>`).join('')}
          </select>
        </div>
        <div class="nf-episodes-list" id="episodesListContainer"></div>
      </div>
    `;
  } else if (links.length === 0) {
    html += `<div style="color:var(--nf-text-muted); font-size:14px;">لینک دانلودی برای این عنوان یافت نشد.</div>`;
  }

  body.innerHTML = html;

  const directBox = document.getElementById('directLinksContainer');
  if (directBox) {
    directBox.addEventListener('click', (e) => {
      const playBtn = e.target.closest('[data-play-idx]');
      if (playBtn) {
        saveContinueWatching(item);
        openPlayer({ title: item.title, links, startIndex: Number(playBtn.dataset.playIdx) });
        return;
      }
      const copyBtn = e.target.closest('[data-copy-url]');
      if (copyBtn) copyLink(copyBtn.dataset.copyUrl);
    });
  }

  const seasonSelect = document.getElementById('seasonSelect');
  const epContainer = document.getElementById('episodesListContainer');
  if (seasonSelect && epContainer) {
    const renderSeason = (seasonIndex) => {
      const seasonObj = seasons[seasonIndex];
      if (!seasonObj) return;
      epContainer.innerHTML = '';

      seasonObj.episodes.forEach((ep) => {
        const row = document.createElement('div');
        row.className = 'nf-ep-row';
        const epLinks = ep.links || [];
        const thumbRaw = ep.thumb || item.poster || '';

        row.innerHTML = `
          <div class="nf-ep-top">
            <div class="nf-ep-main">
              <div class="nf-ep-num">${escapeHtml(String(ep.episode))}</div>
              ${thumbRaw ? `<img class="nf-ep-thumb" alt="" loading="lazy" />` : ''}
              <div>
                <div class="nf-ep-title">${escapeHtml(ep.title)}</div>
                ${epLinks.length ? `<div style="font-size:11px; color:var(--nf-text-muted);">${epLinks.length} کیفیت موجود</div>` : ''}
              </div>
            </div>
            <div class="nf-ep-actions">
              ${ep.lazy
                ? `<button type="button" class="nf-btn-sm play lazy-load-btn">▶ پخش / لینک‌ها</button>`
                : `
                  <button type="button" class="nf-btn-sm play ep-play-first">▶ پخش آنلاین</button>
                  <button type="button" class="nf-btn-sm ep-copy-first">کپی لینک</button>
                  ${epLinks.length > 1 ? `<button type="button" class="nf-btn-sm ep-toggle-all">همه کیفیت‌ها (${epLinks.length})</button>` : ''}
                `}
            </div>
          </div>
          <div class="nf-ep-links-drawer" hidden></div>
        `;

        const epThumbImg = row.querySelector('.nf-ep-thumb');
        if (epThumbImg) applyPosterSources(epThumbImg, thumbRaw, ep.title);

        const drawer = row.querySelector('.nf-ep-links-drawer');

        if (ep.lazy) {
          const lazyBtn = row.querySelector('.lazy-load-btn');
          lazyBtn.addEventListener('click', async () => {
            if (!drawer.hidden) {
              drawer.hidden = true;
              return;
            }
            lazyBtn.disabled = true;
            lazyBtn.textContent = 'در حال دریافت...';
            const epRes = await fetchDetails(item.provider, ep.url);
            lazyBtn.disabled = false;
            lazyBtn.textContent = '▶ پخش / لینک‌ها';
            const resolvedLinks = epRes.links || [];
            drawer.innerHTML = renderLinksMarkup(resolvedLinks);
            drawer.hidden = false;

            drawer.addEventListener('click', (e) => {
              const pBtn = e.target.closest('[data-play-idx]');
              if (pBtn) {
                saveContinueWatching(item);
                openPlayer({ title: `${item.title} — ${ep.title}`, links: resolvedLinks, startIndex: Number(pBtn.dataset.playIdx) });
                return;
              }
              const cBtn = e.target.closest('[data-copy-url]');
              if (cBtn) copyLink(cBtn.dataset.copyUrl);
            });
          });
        } else {
          row.querySelector('.ep-play-first')?.addEventListener('click', () => {
            saveContinueWatching(item);
            openPlayer({ title: `${item.title} — ${ep.title}`, links: epLinks, startIndex: 0 });
          });
          row.querySelector('.ep-copy-first')?.addEventListener('click', () => {
            if (epLinks[0]) copyLink(epLinks[0].url);
          });
          row.querySelector('.ep-toggle-all')?.addEventListener('click', () => {
            if (drawer.hidden) {
              drawer.innerHTML = renderLinksMarkup(epLinks);
              drawer.hidden = false;
              drawer.addEventListener('click', (e) => {
                const pBtn = e.target.closest('[data-play-idx]');
                if (pBtn) {
                  saveContinueWatching(item);
                  openPlayer({ title: `${item.title} — ${ep.title}`, links: epLinks, startIndex: Number(pBtn.dataset.playIdx) });
                  return;
                }
                const cBtn = e.target.closest('[data-copy-url]');
                if (cBtn) copyLink(cBtn.dataset.copyUrl);
              });
            } else {
              drawer.hidden = true;
            }
          });
        }

        epContainer.appendChild(row);
      });
    };

    renderSeason(0);
    seasonSelect.addEventListener('change', () => renderSeason(Number(seasonSelect.value)));
  }
}

export function closeTitleModal() {
  const backdrop = document.getElementById('detailModal');
  backdrop.hidden = true;
  document.body.style.overflow = '';
}
