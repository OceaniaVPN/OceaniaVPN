const ISSUER = "https://token.actions.githubusercontent.com";
const AUDIENCE = "steklo-http-proxy-collector";
const EXPECTED_REPOSITORY = "OceaniaVPN/OceaniaVPN";
const EXPECTED_REF = "refs/heads/main";
const EXPECTED_WORKFLOW = "OceaniaVPN/OceaniaVPN/.github/workflows/collect-http-proxies.yml@refs/heads/main";

let jwksCache = null;
let jwksCacheUntil = 0;

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function decodeJsonPart(value) {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value)));
}

async function getSigningKeys() {
  if (jwksCache && Date.now() < jwksCacheUntil) return jwksCache;
  const response = await fetch(ISSUER + "/.well-known/jwks", {
    headers: { Accept: "application/json" },
    cf: { cacheTtl: 300, cacheEverything: true },
  });
  if (!response.ok) throw new Error("Unable to load GitHub OIDC signing keys");
  const body = await response.json();
  if (!Array.isArray(body.keys) || !body.keys.length) throw new Error("GitHub OIDC signing keys are missing");
  jwksCache = body.keys;
  jwksCacheUntil = Date.now() + 5 * 60 * 1000;
  return jwksCache;
}

export async function verifyCollectorOidcRequest(request) {
  const fail = (reason) => { console.warn("[ProxyCollector] OIDC rejected:", reason); return { ok: false, reason }; };
  try {
    const authorization = request.headers.get("authorization") || "";
    const match = authorization.match(/^Bearer\s+([A-Za-z0-9._-]+)$/i);
    if (!match) return fail("missing-bearer");

    const token = match[1];
    if (token.length > 10000) return fail("token-too-large");
    const segments = token.split(".");
    if (segments.length !== 3) return fail("malformed-token");

    const header = decodeJsonPart(segments[0]);
    const claims = decodeJsonPart(segments[1]);
    if (header.alg !== "RS256" || typeof header.kid !== "string") return fail("unsupported-signature-header");

    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== ISSUER ||
        !(claims.aud === AUDIENCE || (Array.isArray(claims.aud) && claims.aud.includes(AUDIENCE))) ||
        claims.repository !== EXPECTED_REPOSITORY ||
        claims.ref !== EXPECTED_REF ||
        claims.workflow_ref !== EXPECTED_WORKFLOW ||
        claims.sub !== "repo:OceaniaVPN@317634267/OceaniaVPN@1336147241:ref:refs/heads/main" ||
        !Number.isFinite(claims.exp) || claims.exp <= now ||
        (Number.isFinite(claims.nbf) && claims.nbf > now + 30) ||
        (Number.isFinite(claims.iat) && claims.iat > now + 60)) {
      return fail("claims-mismatch");
    }

    const keys = await getSigningKeys();
    const jwk = keys.find((key) => key.kid === header.kid && key.kty === "RSA");
    if (!jwk) return fail("signing-key-not-found");

    const publicKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const signedContent = new TextEncoder().encode(segments[0] + "." + segments[1]);
    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      decodeBase64Url(segments[2]),
      signedContent,
    );
    if (!verified) return fail("signature-invalid");
    return { ok: true, reason: "ok" };
  } catch (error) {
    console.warn("[ProxyCollector] GitHub OIDC verification failed:", error?.message || error);
    return fail("verifier-error");
  }
}
