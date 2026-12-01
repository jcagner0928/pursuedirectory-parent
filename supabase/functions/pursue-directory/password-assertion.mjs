const ASSERTION_ISSUER = "pursuedirectory-leaders";
const ASSERTION_AUDIENCE = "pursue-directory";
const ASSERTION_PURPOSE = "password-verification";
const MAX_ASSERTION_AGE_SECONDS = 300;

function encodeBase64Url(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function getHmacKey(secret, usages) {
  return await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    usages,
  );
}

export async function createPasswordAssertion(email, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = encodeBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = encodeBase64Url(JSON.stringify({
    iss: ASSERTION_ISSUER,
    aud: ASSERTION_AUDIENCE,
    purpose: ASSERTION_PURPOSE,
    email,
    iat: nowSeconds,
    exp: nowSeconds + MAX_ASSERTION_AGE_SECONDS,
    jti: crypto.randomUUID(),
  }));
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    "HMAC",
    await getHmacKey(secret, ["sign"]),
    new TextEncoder().encode(signingInput),
  );
  const signatureBytes = new Uint8Array(signature);
  let binary = "";
  for (const byte of signatureBytes) binary += String.fromCharCode(byte);
  return `${signingInput}.${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")}`;
}

export async function verifyPasswordAssertion(assertion, expectedEmail, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof assertion !== "string" || assertion.length > 4096
    || typeof expectedEmail !== "string" || typeof secret !== "string" || secret.length < 32) {
    return false;
  }

  const parts = assertion.split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) return false;
  const [encodedHeader, encodedPayload, encodedSignature] = parts;

  try {
    const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedHeader)));
    if (!header || header.alg !== "HS256" || header.typ !== "JWT") return false;

    const key = await getHmacKey(secret, ["verify"]);
    const validSignature = await crypto.subtle.verify(
      "HMAC",
      key,
      decodeBase64Url(encodedSignature),
      new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
    );
    if (!validSignature) return false;

    const claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedPayload)));
    return Boolean(claims)
      && claims.iss === ASSERTION_ISSUER
      && claims.aud === ASSERTION_AUDIENCE
      && claims.purpose === ASSERTION_PURPOSE
      && typeof claims.email === "string"
      && claims.email === expectedEmail.trim().toLowerCase()
      && Number.isSafeInteger(claims.iat)
      && Number.isSafeInteger(claims.exp)
      && claims.iat <= nowSeconds + 30
      && claims.exp > nowSeconds
      && claims.exp > claims.iat
      && claims.exp - claims.iat <= MAX_ASSERTION_AGE_SECONDS
      && typeof claims.jti === "string"
      && claims.jti.length > 0;
  } catch {
    return false;
  }
}
