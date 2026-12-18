export async function fetchProviders(refresh = false) {
  const res = await fetch(`/api/providers${refresh ? '?refresh=1' : ''}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return { providers: data.providers || [], network: data.network || null };
}

export async function fetchNetwork(refresh = false) {
  const res = await fetch(`/api/network${refresh ? '?refresh=1' : ''}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchHomeFeed({ refresh = false, signal } = {}) {
  const res = await fetch(`/api/home${refresh ? '?refresh=1' : ''}`, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function searchProvider(providerKey, query) {
  const res = await fetch(`/api/search?provider=${encodeURIComponent(providerKey)}&q=${encodeURIComponent(query)}`);
  return res.json();
}

export async function fetchDetails(providerKey, url) {
  const res = await fetch(`/api/details?provider=${encodeURIComponent(providerKey)}&url=${encodeURIComponent(url)}`);
  return res.json();
}

export function imgProxyUrl(rawUrl) {
  // Keep the URL stable so the browser and server can share cached posters.
  return `/api/img?url=${encodeURIComponent(rawUrl || '')}`;
}

export function externalImageProxyUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const base = typeof window !== 'undefined' ? window.location.href : 'https://localhost/';
    const source = new URL(rawUrl, base).href;
    const params = new URLSearchParams({
      url: source,
      w: '420',
      h: '630',
      fit: 'cover',
      output: 'webp',
      q: '78',
    });
    return `https://images.weserv.nl/?${params}`;
  } catch {
    return '';
  }
}

export function placeholderUrl(title = '') {
  return `/api/img?url=&title=${encodeURIComponent(title || '')}`;
}

export function streamProxyUrl(rawUrl, ref = '') {
  const u = `/api/stream?url=${encodeURIComponent(rawUrl)}`;
  return ref ? `${u}&ref=${encodeURIComponent(ref)}` : u;
}
