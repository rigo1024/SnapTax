// Holds the server-issued Bearer session token strictly in JS memory
// (never written to localStorage or sessionStorage).

let inMemoryAuthToken: string | null = null;
let inMemoryUsername: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setAuthSession(token: string | null, username: string | null): void {
  inMemoryAuthToken = token;
  inMemoryUsername = username;
}

export function getAuthToken(): string | null {
  return inMemoryAuthToken;
}

export function getAuthUsername(): string | null {
  return inMemoryUsername;
}

export function getAuthHeaders(): Record<string, string> {
  if (!inMemoryAuthToken) return {};
  return {
    Authorization: `Bearer ${inMemoryAuthToken}`,
  };
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export async function authorizedFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const headers = new Headers(init?.headers || {});
  if (inMemoryAuthToken && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${inMemoryAuthToken}`);
  }
  const response = await fetch(input, {
    ...init,
    headers,
  });
  if (response.status === 401 && inMemoryAuthToken) {
    inMemoryAuthToken = null;
    inMemoryUsername = null;
    unauthorizedHandler?.();
  }
  return response;
}
