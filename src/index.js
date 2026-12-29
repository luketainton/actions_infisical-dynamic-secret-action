'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

function input(name, { required = false, fallback = '' } = {}) {
  const upperName = name.toUpperCase();
  const value = process.env[`INPUT_${upperName}`] ??
    process.env[`INPUT_${upperName.replace(/-/g, '_')}`] ?? fallback;
  const trimmed = value.trim();
  if (required && !trimmed) throw new Error(`Required input is missing: ${name}`);
  return trimmed;
}

async function postJson(url, body, accessToken, { form = false, redactError = false } = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: form ? new URLSearchParams(body) : JSON.stringify(body),
    ...(form ? { redirect: 'error' } : {}),
  });

  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error(`Infisical returned a non-JSON response (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    const detail = redactError ? 'authentication request rejected' :
      typeof result?.message === 'string' ? result.message :
        typeof result?.error === 'string' ? result.error : 'no error message returned';
    throw new Error(`Infisical POST ${new URL(url).pathname} failed (HTTP ${response.status}): ${detail}`);
  }
  return result;
}

function mask(value) {
  const escaped = value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  process.stdout.write(`::add-mask::${escaped}\n`);
}

function maskCredential(value) {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    mask(String(value));
  } else if (Array.isArray(value)) {
    for (const item of value) maskCredential(item);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) maskCredential(item);
  }
}

function appendEnv(name, value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Infisical returned an invalid environment variable name: ${name}`);
  }
  if (name.startsWith('GITHUB_') || name === 'RUNNER_DEBUG' || name === 'NODE_OPTIONS') {
    throw new Error(`Refusing to overwrite reserved runner environment variable: ${name}`);
  }
  const delimiter = `INFISICAL_${crypto.randomUUID().replace(/-/g, '')}`;
  const envPath = process.env.GITHUB_ENV;
  if (!envPath) throw new Error('GITHUB_ENV is unavailable; set export-env to false when running outside a workflow.');
  fs.appendFileSync(envPath, `${name}<<${delimiter}\n${value}\n${delimiter}\n`, { mode: 0o600 });
}

function writeOutput(name, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const delimiter = `INFISICAL_${crypto.randomUUID().replace(/-/g, '')}`;
  fs.appendFileSync(outputPath, `${name}<<${delimiter}\n${value}\n${delimiter}\n`, { mode: 0o600 });
}

async function authenticate(domain) {
  const method = input('method', { fallback: 'universal' }).toLowerCase();
  if (method === 'universal') {
    const clientId = (process.env.INFISICAL_CLIENT_ID || input('client-id')).trim();
    const clientSecret = (process.env.INFISICAL_CLIENT_SECRET || input('client-secret')).trim();
    if (!clientId) throw new Error('Supply INFISICAL_CLIENT_ID through env or the client-id input.');
    if (!clientSecret) throw new Error('Supply INFISICAL_CLIENT_SECRET through env or the client-secret input.');
    return postJson(`${domain}/api/v1/auth/universal-auth/login`, { clientId, clientSecret });
  }
  if (method !== 'oidc') throw new Error('method must be universal or oidc.');
  const identityId = input('identity-id', { required: true });
  const audience = input('oidc-audience', { required: true });
  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    throw new Error('Actions OIDC token endpoint is unavailable; grant id-token: write.');
  }

  const tokenUrl = new URL(requestUrl);
  if (!['https:', 'http:'].includes(tokenUrl.protocol)) {
    throw new Error('Actions OIDC token endpoint must use HTTP or HTTPS.');
  }
  tokenUrl.searchParams.set('audience', audience);
  mask(requestToken);
  const response = await fetch(tokenUrl, {
    method: 'GET',
    headers: { accept: 'application/json', authorization: `Bearer ${requestToken}` },
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Actions OIDC token request failed (HTTP ${response.status}).`);
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error('Actions OIDC token endpoint returned an invalid JSON response.');
  }
  if (typeof result?.value !== 'string' || !result.value) {
    throw new Error('Actions OIDC token endpoint returned no token.');
  }
  mask(result.value);
  return postJson(`${domain}/api/v1/auth/oidc-auth/login`, {
    identityId,
    jwt: result.value,
  }, undefined, { form: true, redactError: true });
}

async function main() {
  const domain = input('domain', { fallback: 'https://app.infisical.com' }).replace(/\/+$/, '');
  const projectSlug = input('project-slug', { required: true });
  const envSlug = input('env-slug', { required: true });
  const dynamicSecretName = input('dynamic-secret-name', { required: true });
  const secretPath = input('secret-path', { fallback: '/' });

  const auth = await authenticate(domain);
  if (typeof auth?.accessToken !== 'string' || !auth.accessToken) {
    throw new Error('Infisical authentication succeeded without returning an access token.');
  }
  mask(auth.accessToken);

  const leaseRequest = {
    dynamicSecretName,
    projectSlug,
    environmentSlug: envSlug,
    path: secretPath,
  };
  const ttl = input('ttl');
  if (ttl) leaseRequest.ttl = ttl;

  const response = await postJson(`${domain}/api/v1/dynamic-secrets/leases`, leaseRequest, auth.accessToken);
  const credentials = response.data;
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw new Error('Infisical created a lease but returned no credential fields.');
  }

  const exportEnv = input('export-env', { fallback: 'true' }).toLowerCase() === 'true';
  const entries = Object.entries(credentials);
  if (entries.length === 0) throw new Error('Infisical returned an empty credential set.');
  for (const [name, rawValue] of entries) {
    const value = typeof rawValue === 'string' || typeof rawValue === 'number' || typeof rawValue === 'boolean'
      ? String(rawValue)
      : JSON.stringify(rawValue);
    if (value === undefined) throw new Error(`Infisical returned an unsupported value for credential ${name}.`);
    maskCredential(rawValue);
    mask(value);
    if (exportEnv) appendEnv(name, value);
  }

  const leaseId = response.lease?.id ?? response.leaseId;
  const expiresAt = response.lease?.expireAt ?? response.expireAt;
  if (leaseId) writeOutput('lease-id', String(leaseId));
  if (expiresAt) writeOutput('expires-at', String(expiresAt));
  process.stdout.write(`Infisical lease created; exported ${entries.length} credential field(s).\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
