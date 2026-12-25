import { parseJson } from "./parsers.js";
import { buildHappJsonSubscription } from "./json-subscription.js";

const RAW_JSON_CONFIG_PREFIX = "#x-raw-json-config-b64:";
const SUPPORTED_URI = /^(?:vless|vmess|trojan|ss|hysteria2|hy2|tuic|wireguard|wg):\/\/\S+$/i;

function decodeBase64Utf8(value) {
  const normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function stripLeadingPayloadHeaders(value) {
  const lines = String(value || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  let first = 0;
  while (first < lines.length) {
    const line = lines[first].trim();
    if (!line || line.startsWith("#")) first++;
    else break;
  }
  return lines.slice(first).join("\n").trim();
}

function splitJsonDocuments(value) {
  const input = String(value || "").replace(/^\uFEFF/, "").trim();
  if (!input) return null;

  const documents = [];
  let index = 0;
  while (index < input.length) {
    while (index < input.length && /\s/.test(input[index])) index++;
    if (index >= input.length) break;

    const start = index;
    const first = input[index];
    if (first !== "{" && first !== "[") return null;
    const stack = [first === "{" ? "}" : "]"];
    let inString = false;
    let escaped = false;
    index++;

    while (index < input.length && stack.length) {
      const ch = input[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        stack.push("}");
      } else if (ch === "[") {
        stack.push("]");
      } else if (ch === "}" || ch === "]") {
        if (stack.pop() !== ch) return null;
      }
      index++;
    }

    if (stack.length || inString) return null;
    const document = input.slice(start, index).trim();
    try {
      JSON.parse(document);
    } catch {
      return null;
    }
    documents.push(document);
    while (index < input.length && /\s/.test(input[index])) index++;
    if (input[index] === ",") index++;
  }

  return documents.length ? documents : null;
}

function isSupportedUri(value) {
  return SUPPORTED_URI.test(String(value || "").trim());
}

function unique(values) {
  const seen = new Set();
  return values.filter(value => {
    const normalized = String(value || "").trim();
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

/**
 * Builds both representations for a personal subscription or decoded profile.
 * Raw JSON is retained as JSON; recognised server entries are also exposed as URIs.
 */
export function buildProfileExport(content) {
  const source = String(content || "").replace(/^\uFEFF/, "");
  const lines = source.split(/\r?\n/);
  const rawDocuments = [];

  for (const line of lines) {
    if (!line.startsWith(RAW_JSON_CONFIG_PREFIX)) continue;
    const encoded = line.slice(RAW_JSON_CONFIG_PREFIX.length).trim();
    if (!encoded) continue;
    try {
      rawDocuments.push(JSON.parse(decodeBase64Utf8(encoded)));
    } catch {
      // Ignore a malformed internal marker; regular URI entries stay exportable.
    }
  }

  const body = stripLeadingPayloadHeaders(source);
  if (/^[\[{]/.test(body)) {
    const documents = splitJsonDocuments(body);
    if (documents) {
      for (const document of documents) {
        try {
          rawDocuments.push(JSON.parse(document));
        } catch {
          // The splitter already validates JSON; keep this defensive guard.
        }
      }
    }
  }

  const plainUris = unique(lines
    .map(line => line.trim())
    .filter(line => isSupportedUri(line) && !line.startsWith("#")));

  const jsonDerivedUris = [];
  for (const document of rawDocuments) {
    const parsed = parseJson(JSON.stringify(document));
    if (parsed.ok && Array.isArray(parsed.uris)) {
      jsonDerivedUris.push(...parsed.uris.filter(isSupportedUri));
    }
  }

  const uris = unique([...plainUris, ...jsonDerivedUris]);
  const generated = plainUris.length
    ? buildHappJsonSubscription(plainUris.join("\n"))
    : { configs: [], unsupported: [], errors: [] };
  const needsUriWrapper = plainUris.length > 0 && generated.configs.length !== plainUris.length;
  const wrapperUris = unique([...plainUris, ...jsonDerivedUris]);

  let jsonValue = null;
  if (rawDocuments.length && plainUris.length && needsUriWrapper) {
    // Preserve the original JSON and put every recognised URI in a parser-supported wrapper.
    jsonValue = {
      source: rawDocuments.length === 1 ? rawDocuments[0] : rawDocuments,
      configs: wrapperUris.map(url => ({ url })),
    };
  } else if (rawDocuments.length && generated.configs.length) {
    const preserved = rawDocuments.flatMap(document => Array.isArray(document) ? document : [document]);
    jsonValue = [...preserved, ...generated.configs];
  } else if (rawDocuments.length) {
    jsonValue = rawDocuments.length === 1 ? rawDocuments[0] : rawDocuments;
  } else if (needsUriWrapper) {
    jsonValue = { configs: wrapperUris.map(url => ({ url })) };
  } else if (generated.configs.length) {
    jsonValue = generated.configs;
  }

  const json = jsonValue === null ? "" : JSON.stringify(jsonValue, null, 2);
  const rawJsonCount = rawDocuments.reduce(
    (count, document) => count + (Array.isArray(document) ? document.length : 1),
    0
  );
  const generatedJsonCount = generated.configs.length || (needsUriWrapper ? wrapperUris.length : 0);

  return {
    json,
    uri: uris.join("\n"),
    jsonCount: rawJsonCount + generatedJsonCount,
    rawJsonCount,
    generatedJsonCount,
    uriCount: uris.length,
    unsupported: generated.unsupported || [],
    errors: generated.errors || [],
  };
}
