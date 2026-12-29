'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
const defaults = {
  INPUT_PROJECT_SLUG: 'project',
  INPUT_ENV_SLUG: 'prod',
  INPUT_DYNAMIC_SECRET_NAME: 'secret',
  INPUT_DOMAIN: 'https://infisical.example',
  INPUT_TTL: '15m',
  GITHUB_ENV: 'env',
  GITHUB_OUTPUT: 'out',
};
const oidc = {
  INPUT_METHOD: 'oidc',
  INPUT_IDENTITY_ID: 'identity',
  INPUT_OIDC_AUDIENCE: 'https://gitea.example/owner/repo',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gitea.example/token?existing=abc',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runner-token',
};
const universal = {
  INFISICAL_CLIENT_ID: 'legacy-client',
  INFISICAL_CLIENT_SECRET: 'legacy-secret',
};

function reply(data, status = 200) {
  return { status, ok: status < 400, json: async () => data };
}

async function run(extra, scenario = 'success') {
  const calls = [], writes = {};
  const p = { env: { ...defaults, ...extra }, stdout: '', stderr: '', exitCode: 0 };
  const process = {
    env: p.env,
    stdout: { write: s => { p.stdout += s; } },
    stderr: { write: s => { p.stderr += s; } },
    set exitCode(n) { p.exitCode = n; },
  };
  const capture = {
    appendFileSync(file, value) { writes[file] = (writes[file] || '') + value; },
  };
  const fetch = async (url, options) => {
    const u = new URL(url);
    calls.push({ url: u, ...options });
    if (u.pathname === '/token') {
      return scenario === 'token-denied' ? reply({ message: 'runner-token' }, 403) :
        scenario === 'no-token' ? reply({}) : reply({ value: 'signed-jwt' });
    }
    if (u.pathname.endsWith('/login')) {
      return scenario === 'login-denied' ? reply({ message: 'signed-jwt' }, 403) :
        reply({ accessToken: 'infisical-access' });
    }
    if (u.pathname === '/api/v1/dynamic-secrets/leases') {
      return reply({ data: { AUTH_KEY: 'leased-key' }, lease: { id: 'lease-1', expireAt: 'soon' } });
    }
    throw Error('Unexpected request');
  };
  await vm.runInNewContext(source, {
    require(name) { return name === 'node:fs' ? capture : require(name); },
    process, fetch, URL, URLSearchParams,
  });
  return { ...p, calls, writes };
}

function assertLease(r) {
  assert.equal(r.exitCode, 0, r.stderr);
  const lease = r.calls.at(-1);
  assert.equal(lease.url.pathname, '/api/v1/dynamic-secrets/leases');
  assert.equal(lease.headers.authorization, 'Bearer infisical-access');
  assert.deepEqual(JSON.parse(lease.body), {
    dynamicSecretName: 'secret', projectSlug: 'project', environmentSlug: 'prod',
    path: '/', ttl: '15m',
  });
  assert.match(r.writes.env, /AUTH_KEY<<INFISICAL_[a-f0-9]+\nleased-key\n/);
  assert.match(r.writes.out, /lease-id<<INFISICAL_[a-f0-9]+\nlease-1\n/);
  assert.match(r.writes.out, /expires-at<<INFISICAL_[a-f0-9]+\nsoon\n/);
  assert.match(r.stdout, /::add-mask::infisical-access/);
  assert.match(r.stdout, /::add-mask::leased-key/);
}

test('OIDC token exchange and lease preserve existing query and contract', async () => {
  const r = await run({ ...oidc, ...universal });
  assertLease(r);
  assert.equal(r.calls.length, 3);
  const [jwt, login] = r.calls;
  assert.equal(jwt.method, 'GET');
  assert.equal(jwt.url.searchParams.get('existing'), 'abc');
  assert.equal(jwt.url.searchParams.get('audience'), oidc.INPUT_OIDC_AUDIENCE);
  assert.equal(jwt.headers.authorization, 'Bearer runner-token');
  assert.equal(jwt.redirect, 'error');
  assert.equal(login.url.pathname, '/api/v1/auth/oidc-auth/login');
  assert.equal(login.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(login.redirect, 'error');
  assert.deepEqual(Object.fromEntries(login.body), { identityId: 'identity', jwt: 'signed-jwt' });
  assert.match(r.stdout, /::add-mask::signed-jwt/);
  assert.match(r.stdout, /::add-mask::runner-token/);
});

test('Universal Auth remains the default and uses the original JSON contract', async () => {
  const r = await run(universal);
  assertLease(r);
  assert.equal(r.calls.length, 2);
  const [login] = r.calls;
  assert.equal(login.url.pathname, '/api/v1/auth/universal-auth/login');
  assert.deepEqual(JSON.parse(login.body), { clientId: 'legacy-client', clientSecret: 'legacy-secret' });
});

for (const [field, error] of [
  ['INPUT_IDENTITY_ID', /identity-id/],
  ['INPUT_OIDC_AUDIENCE', /oidc-audience/],
  ['ACTIONS_ID_TOKEN_REQUEST_TOKEN', /id-token: write/],
  ['ACTIONS_ID_TOKEN_REQUEST_URL', /id-token: write/],
]) {
  test('OIDC fails closed when ' + field + ' is missing', async () => {
    const r = await run({ ...universal, ...oidc, [field]: '' });
    assert.notEqual(r.exitCode, 0);
    assert.match(r.stderr, error);
    assert.equal(r.calls.length, 0);
    assert.deepEqual(r.writes, {});
  });
}

for (const [scenario, count, error] of [
  ['token-denied', 1, /HTTP 403/],
  ['no-token', 1, /no token/],
  ['login-denied', 2, /authentication request rejected/],
]) {
  test('OIDC ' + scenario + ' never falls back or creates a lease', async () => {
    const r = await run({ ...oidc, ...universal }, scenario);
    assert.notEqual(r.exitCode, 0);
    assert.equal(r.calls.length, count);
    assert.match(r.stderr, error);
    assert.doesNotMatch(r.stderr, /signed-jwt|runner-token/);
    assert.deepEqual(r.writes, {});
  });
}
test('Invalid auth method fails closed', async () => {
  const r = await run({ ...universal, INPUT_METHOD: 'typo' });
  assert.notEqual(r.exitCode, 0);
  assert.equal(r.calls.length, 0);
  assert.match(r.stderr, /method must be universal or oidc/);
});
