import { streamProxyUrl } from './api.js';

let hlsInstance = null;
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
  if (hlsInstance) {
    hlsInstance.destroy();
    hlsInstance = null;
  }
  video.pause();
  video.removeAttribute('src');
  video.load();
  noticeEl.hidden = true;
}

function loadSource() {
  const linkObj = currentState.links[currentState.activeIndex];
  if (!linkObj) return;

  if (hlsInstance) {
    hlsInstance.destroy();
    hlsInstance = null;
  }

  noticeEl.hidden = true;
  const rawUrl = linkObj.url;
  const ref = linkObj.referer || '';
  const playUrl = currentState.useProxy ? streamProxyUrl(rawUrl, ref) : rawUrl;
  const isM3u8 = /\.m3u8(\?|$)/i.test(rawUrl);

  subtitleEl.textContent = linkObj.label || '';
  externalBtn.href = rawUrl;
  proxyToggleBtn.textContent = currentState.useProxy ? 'حالت پخش: بهینه' : 'حالت پخش: مستقیم';

  if (isM3u8 && window.Hls && window.Hls.isSupported()) {
    hlsInstance = new window.Hls();
    hlsInstance.loadSource(playUrl);
    hlsInstance.attachMedia(video);
    hlsInstance.on(window.Hls.Events.MANIFEST_PARSED, () => {
      video.play().catch(() => {});
    });
    hlsInstance.on(window.Hls.Events.ERROR, (_, data) => {
      if (data.fatal) {
        noticeEl.innerHTML = 'پخش این استریم با خطا مواجه شد. حالت پخش را تغییر دهید یا لینک را در VLC باز کنید.';
        noticeEl.hidden = false;
      }
    });
  } else {
    video.src = playUrl;
    video.play().catch(() => {});
  }
}

video.addEventListener('error', () => {
  const linkObj = currentState.links[currentState.activeIndex];
  if (!linkObj) return;
  const isMkv = /\.mkv(\?|$)/i.test(linkObj.url);
  noticeEl.innerHTML = isMkv
    ? 'مرورگر از فرمت MKV پشتیبانی کامل ندارد. لینک را کپی و در VLC یا MX Player پخش کنید.'
    : 'پخش در مرورگر ممکن نشد. لینک را کپی و در VLC یا MX Player باز کنید.';
  noticeEl.hidden = false;
});

qualitySelect.addEventListener('change', () => {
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
