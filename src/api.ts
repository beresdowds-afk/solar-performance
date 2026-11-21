export interface ApiSessionContext {
  tenantId: string;
  userId: string;
}

let currentSession: ApiSessionContext = {
  tenantId: 'tenant-helios-ng',
  userId: 'usr-helios-principal',
};

let currentCsrfToken = '';

export function setApiSession(next: ApiSessionContext): void {
  currentSession = next;
}

export function getApiSession(): ApiSessionContext {
  return currentSession;
}

export function setCsrfToken(token: string): void {
  currentCsrfToken = token;
}

export function getCsrfToken(): string {
  return currentCsrfToken;
}

export async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (currentSession.tenantId) {
    headers.set('x-tenant-id', currentSession.tenantId);
  }
  if (currentSession.userId) {
    headers.set('x-user-id', currentSession.userId);
  }
  if (currentCsrfToken && ['POST', 'PATCH', 'PUT', 'DELETE'].includes((options.method || 'GET').toUpperCase())) {
    headers.set('X-CSRF-Token', currentCsrfToken);
  }
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { ...options, headers, credentials: 'include' });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(`Unexpected response from ${url}`);
    }
  }

  if (!res.ok) {
    const errField = data.error;
    if (errField && typeof errField === 'object' && 'message' in errField) {
      throw new Error(String((errField as { message: unknown }).message));
    }
    throw new Error(String(errField || `Request failed (${res.status})`));
  }

  return data as T;
}
