// Manages cookie-backed + in-memory session state (never written to localStorage or sessionStorage).

let inMemoryAuthToken: string | null = null;
let inMemoryUsername: string | null = null;
let isAuthenticatedSession = false;
let unauthorizedHandler: (() => void) | null = null;

export function setAuthSession(
  token: string | null,
  username: string | null,
  authenticated = Boolean(token)
): void {
  inMemoryAuthToken = token;
  inMemoryUsername = username;
  isAuthenticatedSession = authenticated;
}

export function getAuthToken(): string | null {
  return inMemoryAuthToken;
}

export function getAuthUsername(): string | null {
  return inMemoryUsername;
}

export function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Requested-With": "SnapTax",
  };
  if (inMemoryAuthToken) {
    headers.Authorization = `Bearer ${inMemoryAuthToken}`;
  }
  return headers;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export async function authorizedFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const headers = new Headers(init?.headers || {});
  if (!headers.has("X-Requested-With")) {
    headers.set("X-Requested-With", "SnapTax");
  }
  if (inMemoryAuthToken && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${inMemoryAuthToken}`);
  }
  const response = await fetch(input, {
    ...init,
    credentials: init?.credentials ?? "include",
    headers,
  });
  if (response.status === 401 && isAuthenticatedSession) {
    inMemoryAuthToken = null;
    inMemoryUsername = null;
    isAuthenticatedSession = false;
    unauthorizedHandler?.();
  }
  return response;
}
