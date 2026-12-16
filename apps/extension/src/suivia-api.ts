import { isSuiviaWebOrigin } from "@okauto/shared/src/extension";

export const DEFAULT_API_URL = "https://suivia.ca";

export interface Settings {
  apiKey: string;
  apiUrl: string;
}

export function apiOrigin(value: string): string {
  const invalid = "Adresse de Suivia invalide. Utilisez https://suivia.ca ou l’adresse Suivia de votre concession.";
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(invalid);
  }
  if (
    !isSuiviaWebOrigin(url.origin) || url.username || url.password ||
    url.pathname !== "/" || url.search || url.hash
  ) throw new Error(invalid);
  return url.origin;
}

export async function getSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(["apiKey", "apiUrl"]);
  return {
    apiKey: String(stored.apiKey ?? "").trim(),
    apiUrl: String(stored.apiUrl ?? DEFAULT_API_URL),
  };
}

export const sessionKeys = [
  "apiKey", "pendingPublication", "pendingVehicle", "pendingStartedAt", "pendingRelier",
];

export async function apiFetch(
  path: string,
  settings: Settings,
  options: RequestInit = {},
) {
  const origin = apiOrigin(settings.apiUrl);
  const target = new URL(path, origin);
  if (target.origin !== origin || !/^\/api\/v1\/extension(?:\/|$)/.test(target.pathname)) {
    throw new Error("Adresse de service non autorisée.");
  }
  if (!settings.apiKey.trim()) throw new Error("Connectez l’extension dans Réglages.");
  const headers = new Headers(options.headers);
  headers.set("X-API-Key", settings.apiKey);
  if (options.body) headers.set("Content-Type", "application/json");
  const response = await fetch(target.href, {
    ...options,
    headers,
    credentials: "omit",
    redirect: "error",
    signal: options.signal ?? AbortSignal.timeout(30000),
  });
  // A slow request with a previous key must never log out a new session.
  if (response.status === 401) {
    const current = await getSettings();
    if (current.apiKey === settings.apiKey && apiOrigin(current.apiUrl) === origin) {
      await chrome.storage.local.remove(sessionKeys);
    }
  }
  return response;
}
