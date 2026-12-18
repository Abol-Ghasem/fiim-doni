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

export async function fetchHomeFeed() {
  const res = await fetch('/api/home');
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

export function imgProxyUrl(rawUrl, title = '') {
  const t = title ? `&title=${encodeURIComponent(title)}` : '';
  return `/api/img?url=${encodeURIComponent(rawUrl || '')}${t}`;
}

export function placeholderUrl(title = '') {
  return `/api/img?url=&title=${encodeURIComponent(title || '')}`;
}

export function streamProxyUrl(rawUrl, ref = '') {
  const u = `/api/stream?url=${encodeURIComponent(rawUrl)}`;
  return ref ? `${u}&ref=${encodeURIComponent(ref)}` : u;
}
