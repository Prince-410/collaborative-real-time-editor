/**
 * Where the sync server lives. By default the page's own origin (Vite proxies /api and /ws in
 * development). `?server=localhost:4002` points this tab at a specific instance, which is how the
 * multi-server demo opens two tabs against two different servers. The choice sticks for the tab.
 */
const STORAGE_KEY = 'collab:server';

function resolveServerHost(): string | null {
  const fromUrl = new URLSearchParams(window.location.search).get('server');
  if (fromUrl) {
    sessionStorage.setItem(STORAGE_KEY, fromUrl);
    return fromUrl;
  }
  return sessionStorage.getItem(STORAGE_KEY);
}

const serverHost = resolveServerHost();
const secure = window.location.protocol === 'https:';

export const serverOverride = serverHost;
export const httpBase = serverHost ? `${secure ? 'https' : 'http'}://${serverHost}` : '';
export const wsUrl = `${secure ? 'wss' : 'ws'}://${serverHost ?? window.location.host}/ws`;
