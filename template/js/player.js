import { streamProxyUrl } from './api.js';

let hlsInstance = null;
let hlsLoaderPromise = null;
let playbackRequestId = 0;
let expectedMediaUrl = '';
let attemptedPlaybackModes = new Set();
let currentState = {
  title: '',
  subtitle: '',
  links: [],
  activeIndex: 0,
  useProxy: true,
};

const overlay = document.getElementById('playerOverlay');
const video = document.getElementById('nfVideo');
const titleEl = document.getElementById('playerTitle');
const subtitleEl = document.getElementById('playerSubtitle');
const noticeEl = document.getElementById('playerNotice');
const qualitySelect = document.getElementById('playerQualitySelect');
const proxyToggleBtn = document.getElementById('playerProxyToggleBtn');
const copyBtn = document.getElementById('playerCopyUrlBtn');
const externalBtn = document.getElementById('playerOpenExternalBtn');
const closeBtn = document.getElementById('closePlayerBtn');

export function showToast(msg) {
  const toast = document.getElementById('nfToast');
  if (!toast) return;
  toast.textContent = msg;
  toast.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    toast.hidden = true;
  }, 2000);
}

export async function copyLink(url) {
  try {
    await navigator.clipboard.writeText(url);
    showToast('لینک دانلود کپی شد');
  } catch {
    prompt('لینک را کپی کنید:', url);
  }
}

function destroyPlayer() {
  playbackRequestId++;
  expectedMediaUrl = '';
  if (hlsInstance) {
    hlsInstance.destroy();
    hlsInstance = null;
  }
  video.pause();
  video.removeAttribute('src');
  video.load();
  noticeEl.hidden = true;
}

function loadHlsScript(url) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        script.remove();
        reject(error);
      } else if (window.Hls) {
        resolve(window.Hls);
      } else {
        script.remove();
        reject(new Error('HLS library did not initialize'));
      }
    };
    const timer = setTimeout(() => finish(new Error('HLS script timed out')), 6500);
    script.src = url;
    script.async = true;
    script.onload = () => finish();
    script.onerror = () => finish(new Error('HLS script failed to load'));
    document.head.appendChild(script);
  });
}

function ensureHlsLoaded() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (hlsLoaderPromise) return hlsLoaderPromise;

  const sources = [
    'https://cdn.jsdelivr.net/npm/hls.js@1.5.18/dist/hls.min.js',
    'https://unpkg.com/hls.js@1.5.18/dist/hls.min.js',
  ];
  hlsLoaderPromise = (async () => {
    for (const source of sources) {
      try {
        return await loadHlsScript(source);
      } catch {}
    }
    throw new Error('Could not load the HLS playback library');
  })();
  hlsLoaderPromise.catch(() => { hlsLoaderPromise = null; });
  return hlsLoaderPromise;
}

function playbackModeKey(linkObj, useProxy) {
  return JSON.stringify([linkObj.url, useProxy ? 'proxy' : 'direct']);
}

function tryAlternatePlaybackMode(requestId) {
  if (requestId !== playbackRequestId) return false;
  const linkObj = currentState.links[currentState.activeIndex];
  if (!linkObj) return false;

  const alternateMode = !currentState.useProxy;
  if (attemptedPlaybackModes.has(playbackModeKey(linkObj, alternateMode))) return false;
  currentState.useProxy = alternateMode;
  loadSource();
  return true;
}

async function loadSource() {
  const linkObj = currentState.links[currentState.activeIndex];
  if (!linkObj) return;
  const requestId = ++playbackRequestId;
  expectedMediaUrl = '';
  attemptedPlaybackModes.add(playbackModeKey(linkObj, currentState.useProxy));

  if (hlsInstance) {
    hlsInstance.destroy();
    hlsInstance = null;
  }

  // Replacing src or attaching Hls.js resets the media element; calling
  // video.load() on an empty source can itself emit an error event.
  video.pause();
  noticeEl.hidden = true;
  const rawUrl = linkObj.url;
  const ref = linkObj.referer || '';
  const playUrl = currentState.useProxy ? streamProxyUrl(rawUrl, ref) : rawUrl;
  const isM3u8 = /\.m3u8(\?|$)/i.test(rawUrl);

  subtitleEl.textContent = linkObj.label || '';
  externalBtn.href = rawUrl;
  proxyToggleBtn.textContent = currentState.useProxy ? 'حالت پخش: بهینه' : 'حالت پخش: مستقیم';

  const playNativeSource = () => {
    video.src = playUrl;
    expectedMediaUrl = video.src;
    video.play().catch(() => {});
  };

  if (!isM3u8 || video.canPlayType('application/vnd.apple.mpegurl')) {
    playNativeSource();
    return;
  }

  try {
    const Hls = await ensureHlsLoaded();
    if (requestId !== playbackRequestId || overlay.hidden) return;
    if (!Hls?.isSupported()) {
      noticeEl.textContent = 'این مرورگر از پخش HLS پشتیبانی نمی‌کند. لینک را در مرورگر سازگار یا VLC باز کنید.';
      noticeEl.hidden = false;
      return;
    }

    hlsInstance = new Hls();
    expectedMediaUrl = 'hls';
    hlsInstance.loadSource(playUrl);
    hlsInstance.attachMedia(video);
    hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
      video.play().catch(() => {});
    });
    hlsInstance.on(Hls.Events.ERROR, (_, data) => {
      if (data.fatal && requestId === playbackRequestId) {
        if (tryAlternatePlaybackMode(requestId)) return;
        noticeEl.textContent = 'استریم با حالت پروکسی و مستقیم پخش نشد. کیفیت دیگری را امتحان کنید یا لینک را در VLC باز کنید.';
        noticeEl.hidden = false;
      }
    });
  } catch {
    if (requestId !== playbackRequestId || overlay.hidden) return;
    noticeEl.textContent = 'بارگیری پخش‌کننده HLS ناموفق بود. اتصال اینترنت را بررسی کنید یا لینک را با VLC باز کنید.';
    noticeEl.hidden = false;
  }
}

video.addEventListener('error', () => {
  if (overlay.hidden || !expectedMediaUrl) return;
  if (expectedMediaUrl === 'hls' && hlsInstance) return;
  if (expectedMediaUrl !== 'hls' && video.currentSrc !== expectedMediaUrl) return;
  const requestId = playbackRequestId;
  if (tryAlternatePlaybackMode(requestId)) return;

  const linkObj = currentState.links[currentState.activeIndex];
  if (!linkObj) return;
  const isMkv = /\.mkv(\?|$)/i.test(linkObj.url);
  const mediaErrorCode = video.error?.code;
  if (isMkv) {
    noticeEl.textContent = 'مرورگر از فرمت MKV پشتیبانی کامل ندارد. لینک را کپی و در VLC یا MX Player پخش کنید.';
  } else if (mediaErrorCode === 3 || mediaErrorCode === 4) {
    noticeEl.textContent = 'مرورگر نتوانست کدک یا فرمت این فایل را باز کند. کیفیت دیگری را امتحان کنید یا لینک را در VLC باز کنید.';
  } else {
    noticeEl.textContent = 'منبع ویدئو در حالت پروکسی و مستقیم پاسخ قابل پخش نداد. لینک را کپی و در VLC یا MX Player باز کنید.';
  }
  noticeEl.hidden = false;
});

qualitySelect.addEventListener('change', () => {
  attemptedPlaybackModes.clear();
  currentState.activeIndex = Number(qualitySelect.value) || 0;
  loadSource();
});

proxyToggleBtn.addEventListener('click', () => {
  currentState.useProxy = !currentState.useProxy;
  loadSource();
});

copyBtn.addEventListener('click', () => {
  const linkObj = currentState.links[currentState.activeIndex];
  if (linkObj) copyLink(linkObj.url);
});

closeBtn.addEventListener('click', closePlayer);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !overlay.hidden) closePlayer();
});

export function openPlayer({ title, links = [], startIndex = 0 }) {
  const playable = links.filter((l) => l && l.url && !l.locked);
  if (!playable.length) {
    showToast('لینک قابل پخشی برای این عنوان یافت نشد');
    return;
  }

  attemptedPlaybackModes.clear();
  currentState = {
    title,
    links: playable,
    activeIndex: Math.min(startIndex, playable.length - 1),
    useProxy: true,
  };

  titleEl.textContent = title || 'پخش آنلاین';

  if (playable.length > 1) {
    qualitySelect.innerHTML = playable
      .map((l, i) => `<option value="${i}">${l.label || l.filename || `کیفیت ${i + 1}`}</option>`)
      .join('');
    qualitySelect.value = String(currentState.activeIndex);
    qualitySelect.hidden = false;
  } else {
    qualitySelect.hidden = true;
  }

  overlay.hidden = false;
  document.body.style.overflow = 'hidden';
  loadSource();
}

export function closePlayer() {
  destroyPlayer();
  overlay.hidden = true;
  document.body.style.overflow = '';
}
