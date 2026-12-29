#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  __resetConsumedAuthorizationCodesForTests,
  authorizeMcpRequest,
  handleOAuthRequest,
  isLocalRequest,
} from "../dist/oauth.js";

const originalEnv = { ...process.env };
const origin = "https://cronogpt.example";
const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
const clientId = "cronogpt-test-client";
const verifier = "oauth-test-verifier-abcdefghijklmnopqrstuvwxyz-0123456789";
const challenge = createHash("sha256").update(verifier).digest("base64url");
const tempDir = mkdtempSync(join(tmpdir(), "cronogpt-oauth-"));
const oauthStateFile = join(tempDir, "oauth-state.json");

try {
  Object.assign(process.env, {
    APP_PUBLIC_ORIGIN: origin,
    CRONOGPT_API_TOKEN: "oauth-test-api-token",
    CRONOGPT_LINK_SECRET: "oauth-test-link-secret",
    CRONOGPT_OAUTH_STATE_FILE: oauthStateFile,
    CRONOGPT_OAUTH_LOGGING: "0",
    NODE_ENV: "production",
  });

  const spoofedLocal = request("GET", "/mcp", "", { host: "localhost" }, "203.0.113.10");
  assert.equal(isLocalRequest(spoofedLocal), false);
  const actualLocal = request("GET", "/mcp", "", { host: "example.test" }, "127.0.0.1");
  assert.equal(isLocalRequest(actualLocal), true);

  const staticAuth = request("POST", "/mcp", "", {
    authorization: "Bearer oauth-test-api-token",
    host: "cronogpt.example",
  });
  assert.deepEqual(authorizeMcpRequest(staticAuth), {
    ok: true,
    scopes: ["cronometer:read", "cronometer:write"],
    reason: undefined,
  });
  for (const malformedAuthorization of [
    "Bearer oauth-test-api-token trailing",
    "Bearer oauth-test-api-token ",
    " Bearer oauth-test-api-token",
  ]) {
    const malformedStaticAuth = request("POST", "/mcp", "", {
      authorization: malformedAuthorization,
      host: "cronogpt.example",
    });
    assert.equal(authorizeMcpRequest(malformedStaticAuth).ok, false);
  }

  const unsupported = await authorize({
    scope: "cronometer:read unsupported:scope",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  assert.equal(unsupported.status, 400);
  assert.equal(JSON.parse(unsupported.body).error, "invalid_scope");

  const missingPkce = await authorize({ scope: "cronometer:read" });
  assert.equal(missingPkce.status, 400);
  assert.match(JSON.parse(missingPkce.body).error_description, /S256 PKCE/);

  const authorized = await authorize({
    scope: "cronometer:read",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  assert.equal(authorized.status, 302);
  const code = new URL(authorized.headers.location).searchParams.get("code");
  assert.ok(code);
  const [codeBody, codeSignature] = code.split(".");
  assert.ok(codeBody);
  assert.ok(codeSignature);

  for (const malformedCode of [
    `.${codeSignature}`,
    `${codeBody}.`,
    `${codeBody}..${codeSignature}`,
    `${code}.suffix`,
    `${codeBody}=.${codeSignature}`,
    `${codeBody}.${codeSignature}=`,
  ]) {
    const malformed = await token({
      grant_type: "authorization_code",
      code: malformedCode,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    assert.equal(malformed.status, 400);
    assert.equal(JSON.parse(malformed.body).error, "invalid_grant");
  }

  const nonCanonical = await authorizationCodeWithNonCanonicalBodyCandidate();
  const forgedNonCanonicalCode = `${nonCanonical.nonCanonicalBody}.${createHmac("sha256", "oauth-test-api-token")
    .update(nonCanonical.nonCanonicalBody)
    .digest("base64url")}`;
  const nonCanonicalExchange = await token({
    grant_type: "authorization_code",
    code: forgedNonCanonicalCode,
    client_id: nonCanonical.clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  assert.equal(nonCanonicalExchange.status, 400);
  assert.equal(JSON.parse(nonCanonicalExchange.body).error, "invalid_grant");

  const missingClient = await token({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  assert.equal(missingClient.status, 400);

  const exchanged = await token({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  assert.equal(exchanged.status, 200);
  assert.equal(statSync(oauthStateFile).mode & 0o777, 0o600);
  const persistedReplayState = JSON.parse(readFileSync(oauthStateFile, "utf8"));
  assert.deepEqual(Object.keys(persistedReplayState.consumedAuthorizationCodes), [
    createHash("sha256").update(code).digest("base64url"),
  ]);
  const tokenBody = JSON.parse(exchanged.body);
  assert.equal(tokenBody.scope, "cronometer:read");

  __resetConsumedAuthorizationCodesForTests();
  const replayWithSuffix = await token({
    grant_type: "authorization_code",
    code: `${code}.replay`,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  assert.equal(replayWithSuffix.status, 400);
  assert.equal(JSON.parse(replayWithSuffix.body).error, "invalid_grant");

  const replayed = await token({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  assert.equal(replayed.status, 400);
  assert.match(JSON.parse(replayed.body).error_description, /already been used/);

  const refreshWithoutClient = await token({
    grant_type: "refresh_token",
    refresh_token: tokenBody.refresh_token,
  });
  assert.equal(refreshWithoutClient.status, 400);

  const refreshed = await token({
    grant_type: "refresh_token",
    refresh_token: tokenBody.refresh_token,
    client_id: clientId,
  });
  assert.equal(refreshed.status, 200);
  assert.equal(JSON.parse(refreshed.body).scope, "cronometer:read");

  const oauthAuth = request("POST", "/mcp", "", {
    authorization: `Bearer ${tokenBody.access_token}`,
    host: "cronogpt.example",
  });
  assert.deepEqual(authorizeMcpRequest(oauthAuth), {
    ok: true,
    scopes: ["cronometer:read"],
    reason: undefined,
  });
  const oauthAuthWithTrailingCredential = request("POST", "/mcp", "", {
    authorization: `Bearer ${tokenBody.access_token} trailing`,
    host: "cronogpt.example",
  });
  assert.equal(authorizeMcpRequest(oauthAuthWithTrailingCredential).ok, false);

  for (const [uri, status] of [
    ["https://claude.ai/api/mcp/auth_callback", 201],
    [redirectUri, 201],
    ["https://claude.ai/api/mcp/auth_callback?next=evil", 400],
    ["https://claude.ai/other", 400],
    ["https://claude.ai.evil.example/api/mcp/auth_callback", 400],
    ["http://claude.ai/api/mcp/auth_callback", 400],
  ]) {
    const registered = response();
    await handleOAuthRequest(
      request("POST", "/oauth/register", JSON.stringify({ redirect_uris: [uri] }), { "content-type": "application/json" }),
      registered,
      new URL(`${origin}/oauth/register`),
    );
    assert.equal(registered.status, status, uri);
  }
  const claudeAuthorized = await authorize({
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  assert.equal(claudeAuthorized.status, 302);
  assert.ok(claudeAuthorized.headers.location.startsWith("https://claude.ai/api/mcp/auth_callback?code="));

  const oversized = response();
  await handleOAuthRequest(
    request("POST", "/oauth/register", "x".repeat(64 * 1024 + 1), { "content-type": "application/json" }),
    oversized,
    new URL(`${origin}/oauth/register`),
  );
  assert.equal(oversized.status, 413);

  console.log("oauth security checks passed");
} finally {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  rmSync(tempDir, { force: true, recursive: true });
}

async function authorize(overrides) {
  const body = new URLSearchParams({
    link_secret: "oauth-test-link-secret",
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    ...overrides,
  }).toString();
  const res = response();
  await handleOAuthRequest(
    request("POST", "/oauth/authorize", body, { "content-type": "application/x-www-form-urlencoded" }),
    res,
    new URL(`${origin}/oauth/authorize`),
  );
  return res;
}

async function authorizationCodeWithNonCanonicalBodyCandidate() {
  for (let length = 1; length <= 3; length += 1) {
    const candidateClientId = `${clientId}${"x".repeat(length)}`;
    const authorized = await authorize({
      client_id: candidateClientId,
      scope: "cronometer:read",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    assert.equal(authorized.status, 302);
    const candidateCode = new URL(authorized.headers.location).searchParams.get("code");
    assert.ok(candidateCode);
    const [body] = candidateCode.split(".");
    const nonCanonicalBody = equivalentNonCanonicalBase64Url(body);
    if (nonCanonicalBody) {
      return { clientId: candidateClientId, nonCanonicalBody };
    }
  }
  assert.fail("Expected an authorization-code body with base64url padding bits");
}

function equivalentNonCanonicalBase64Url(segment) {
  const remainder = segment.length % 4;
  if (remainder !== 2 && remainder !== 3) return undefined;

  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const lastIndex = alphabet.indexOf(segment.at(-1));
  const unusedBitMask = remainder === 2 ? 0b1111 : 0b11;
  assert.equal(lastIndex & unusedBitMask, 0);
  const replacement = alphabet[lastIndex | 1];
  const candidate = `${segment.slice(0, -1)}${replacement}`;
  assert.deepEqual(Buffer.from(candidate, "base64url"), Buffer.from(segment, "base64url"));
  assert.notEqual(Buffer.from(candidate, "base64url").toString("base64url"), candidate);
  return candidate;
}

async function token(params) {
  const body = new URLSearchParams(params).toString();
  const res = response();
  await handleOAuthRequest(
    request("POST", "/oauth/token", body, { "content-type": "application/x-www-form-urlencoded" }),
    res,
    new URL(`${origin}/oauth/token`),
  );
  return res;
}

function request(method, url, body = "", headers = {}, remoteAddress = "198.51.100.20") {
  const req = Readable.from(body ? [body] : []);
  req.method = method;
  req.url = url;
  req.headers = { host: "cronogpt.example", ...headers };
  req.socket = { remoteAddress };
  return req;
}

function response() {
  return {
    status: 0,
    headers: {},
    body: "",
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
      return this;
    },
    end(body = "") {
      this.body += body;
      return this;
    },
  };
}
