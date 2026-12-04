const loginUrl = "https://main.i3alumba.ru/login";

function getCookie(name: string) {
  const prefix = `${name}=`;
  return document.cookie
    .split(";")
    .map((value) => value.trim())
    .find((value) => value.startsWith(prefix))
    ?.slice(prefix.length);
}

function authenticationRequired(): never {
  window.location.href = loginUrl;
  throw new Error("Authentication required");
}

function setCookie(name: string, value: string) {
  const domain = window.location.hostname.endsWith("i3alumba.ru")
    ? "; Domain=.i3alumba.ru"
    : "";
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; SameSite=Strict${domain}${secure}`;
}

export class AuthenticationUnavailableError extends Error {
  constructor() {
    super("Authentication temporarily unavailable");
  }
}

let pendingRefresh: Promise<string> | null = null;
async function refreshAccessToken(staleToken: string | undefined) {
  const refresh = async () => {
    const current = getCookie("access_token");
    if (current && current !== staleToken) return current;
    const token = getCookie("refresh_token");
    if (!token) return authenticationRequired();
    const response = await fetch(
      "https://auth.i3alumba.ru/api/token/refresh/",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh: decodeURIComponent(token) }),
      },
    ).catch(() => {
      throw new AuthenticationUnavailableError();
    });
    if ([400, 401, 403].includes(response.status))
      return authenticationRequired();
    if (!response.ok) throw new AuthenticationUnavailableError();
    const data = await response.json();
    if (
      typeof data.access !== "string" ||
      (data.refresh !== undefined && typeof data.refresh !== "string")
    )
      throw new Error("Invalid authentication response");
    setCookie("access_token", data.access);
    if (data.refresh) setCookie("refresh_token", data.refresh);
    return encodeURIComponent(data.access);
  };
  if (!pendingRefresh) {
    pendingRefresh = (
      navigator.locks
        ? navigator.locks.request("drive-token-refresh", refresh)
        : refresh()
    ).finally(() => {
      pendingRefresh = null;
    });
  }
  return pendingRefresh;
}

async function accessToken() {
  const token = getCookie("access_token");
  if (token) {
    try {
      const payload = JSON.parse(
        atob(
          decodeURIComponent(token)
            .split(".")[1]
            .replace(/-/g, "+")
            .replace(/_/g, "/"),
        ),
      );
      if (
        typeof payload.exp === "number" &&
        payload.exp * 1000 <= Date.now() + 30000
      )
        return refreshAccessToken(token);
    } catch {
      /* Non-JWT fixtures and malformed tokens are validated by the API. */
    }
  }
  return token;
}

export class AccessDeniedError extends Error {
  constructor() {
    super("Access to Drive is not granted to this account.");
  }
}

export async function apiUpload(
  input: string,
  data: FormData,
  signal: AbortSignal,
  progress: (fraction: number | null) => void,
  retried = false,
) {
  const token = await accessToken();
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", input);
    if (token)
      xhr.setRequestHeader(
        "Authorization",
        `Bearer ${decodeURIComponent(token)}`,
      );
    const abort = () => xhr.abort();
    signal.addEventListener("abort", abort, { once: true });
    const finish = (error?: Error) => {
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    xhr.upload.onprogress = (event) =>
      progress(
        event.lengthComputable && event.total > 0
          ? event.loaded / event.total
          : null,
      );
    xhr.upload.onload = () => progress(1);
    xhr.onerror = () =>
      finish(new Error("Upload interrupted. Check your connection and retry."));
    xhr.onabort = () =>
      finish(new DOMException("Upload cancelled", "AbortError"));
    xhr.onload = () => {
      if (xhr.status === 401) {
        signal.removeEventListener("abort", abort);
        if (retried) {
          try {
            authenticationRequired();
          } catch (error) {
            reject(error);
          }
        } else {
          refreshAccessToken(token)
            .then(() => apiUpload(input, data, signal, progress, true))
            .then(resolve, reject);
        }
      } else if (xhr.status === 403) finish(new AccessDeniedError());
      else if (xhr.status < 200 || xhr.status >= 300)
        finish(new Error(`Upload failed (HTTP ${xhr.status}).`));
      else finish();
    };
    if (signal.aborted) {
      finish(new DOMException("Upload cancelled", "AbortError"));
      return;
    }
    xhr.send(data);
  });
}

export async function apiFetch(input: string, init: RequestInit = {}) {
  let token = await accessToken();
  const headers = new Headers(init.headers);
  if (token) {
    headers.set("Authorization", `Bearer ${decodeURIComponent(token)}`);
  }
  let response = await fetch(input, { ...init, headers });
  if (response.status === 401) {
    token = await refreshAccessToken(token);
    headers.set("Authorization", `Bearer ${decodeURIComponent(token)}`);
    response = await fetch(input, { ...init, headers });
    if (response.status === 401) authenticationRequired();
  }
  if (response.status === 403) throw new AccessDeniedError();
  return response;
}
