// The app API as the gallery and the viewer use it: same-origin JSON, failures thrown with the
// server's own message and status.

// `detail` is the server's whole error object, extra fields included.
export class ApiError extends Error {
  constructor(status, code, message, detail = { code, message }) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

// When the sign-in runs out, the gateway answers an API call with a redirect to the login page (on
// another origin, so a followed fetch would only say "Failed to fetch") or a 401. Pages register
// here to show one clear state; a redirect is never followed, since the API itself never sends one.
let onSignedOut = () => {};
export function whenSignedOut(fn) {
  onSignedOut = fn;
}

export const SESSION_EXPIRED = "session_expired";

// A link back to this same page: loading it goes through the login and returns here.
export function signInAgainLink() {
  const link = document.createElement("a");
  link.href = location.href;
  link.textContent = "Sign in again";
  return link;
}

function signedOut() {
  onSignedOut();
  return new ApiError(401, SESSION_EXPIRED, "Your sign-in expired");
}

export function notifySignedOut() {
  onSignedOut();
}

// Returns the parsed body and the response, so a caller can read a header such as Date.
// A FormData body goes as multipart, as the browser encodes it; a Blob goes as it is, under the
// `headers` given (its Content-Type among them); any other body as JSON.
export async function apiResponse(path, { method = "GET", body, headers = {}, signal } = {}) {
  const init = { method, credentials: "same-origin", redirect: "manual", headers: { Accept: "application/json" } };
  if (signal) init.signal = signal;
  if (body instanceof FormData) {
    init.body = body;
  } else if (body instanceof Blob) {
    init.body = body;
    Object.assign(init.headers, headers);
  } else if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (res.type === "opaqueredirect" || res.status === 401) throw signedOut();
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const error = data && data.error ? data.error : { code: "http_" + res.status, message: res.statusText || "request failed" };
    throw new ApiError(res.status, error.code, error.message, error);
  }
  return { data, res };
}

export async function api(path, options) {
  return (await apiResponse(path, options)).data;
}
