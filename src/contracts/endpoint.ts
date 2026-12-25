export class EndpointUrlError extends Error {
  constructor(readonly code: 'invalid_base_url' | 'https_required') {
    super(code === 'https_required' ? '非本机地址请使用 HTTPS' : '请输入有效的模型服务地址');
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return (
    host === 'localhost' ||
    host === '[::1]' ||
    host === '::1' ||
    (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) &&
      host.split('.').every((part) => Number(part) <= 255))
  );
}

/** One canonical provider scope for discovery, requests and credential binding. */
export function normalizeEndpointUrl(raw: string): string {
  const text = raw.trim();
  if (!/^https?:\/\//i.test(text) || /[\s\\?#]/u.test(text)) {
    throw new EndpointUrlError('invalid_base_url');
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new EndpointUrlError('invalid_base_url');
  }
  if (url.username || url.password || !url.hostname) throw new EndpointUrlError('invalid_base_url');
  if (url.protocol === 'http:' && !isLoopbackHostname(url.hostname)) {
    throw new EndpointUrlError('https_required');
  }
  const base = url.pathname
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '')
    .replace(/(?:\/(?:models|chat\/completions|completions|responses))+$/i, '');
  return url.origin + base.replace(/\/+$/, '');
}
