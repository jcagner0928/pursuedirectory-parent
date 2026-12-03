const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createServer } = require('../server');

const root = path.resolve(__dirname, '..');
const edgeFunction = fs.readFileSync(path.join(root, 'supabase', 'functions', 'pursue-directory', 'index.ts'), 'utf8');
const appSource = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const sessionSecret = 'test-session-secret-that-is-long-enough-123456';

async function postPasswordLogin(env, body) {
  const previous = {
    LEADERS_PASSWORD: process.env.LEADERS_PASSWORD,
    SESSION_SECRET: process.env.SESSION_SECRET,
  };
  if (env.LEADERS_PASSWORD === undefined) delete process.env.LEADERS_PASSWORD;
  else process.env.LEADERS_PASSWORD = env.LEADERS_PASSWORD;
  if (env.SESSION_SECRET === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = env.SESSION_SECRET;

  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { response, body: await response.json() };
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (previous.LEADERS_PASSWORD === undefined) delete process.env.LEADERS_PASSWORD;
    else process.env.LEADERS_PASSWORD = previous.LEADERS_PASSWORD;
    if (previous.SESSION_SECRET === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = previous.SESSION_SECRET;
  }
}

test('valid leaders password returns a signed proof, not a directory session token', async () => {
  const { response, body } = await postPasswordLogin({
    LEADERS_PASSWORD: 'correct horse battery staple',
    SESSION_SECRET: sessionSecret,
  }, { email: 'Member@Example.com', password: 'correct horse battery staple' });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(typeof body.password_assertion, 'string');
  assert.equal('session_token' in body, false);
  assert.equal(JSON.stringify(body).includes('correct horse battery staple'), false);

  const { verifyPasswordAssertion } = await import('../supabase/functions/pursue-directory/password-assertion.mjs');
  assert.equal(await verifyPasswordAssertion(body.password_assertion, 'member@example.com', sessionSecret), true);
});

test('invalid leaders password is rejected', async () => {
  const { response, body } = await postPasswordLogin({
    LEADERS_PASSWORD: 'expected password',
    SESSION_SECRET: sessionSecret,
  }, { email: 'member@example.com', password: 'wrong password' });

  assert.equal(response.status, 401);
  assert.equal(body.error, 'Incorrect password.');
});

test('invalid, expired, and email-mismatched password assertions are rejected', async () => {
  const { createPasswordAssertion, verifyPasswordAssertion } = await import('../supabase/functions/pursue-directory/password-assertion.mjs');
  const validAssertion = await createPasswordAssertion('member@example.com', sessionSecret, 1000);
  const [header, payload, signature] = validAssertion.split('.');
  const tamperedAssertion = `${header}.${payload}.${signature.slice(0, -1)}${signature.endsWith('a') ? 'b' : 'a'}`;

  assert.equal(await verifyPasswordAssertion(tamperedAssertion, 'member@example.com', sessionSecret, 1001), false);
  assert.equal(await verifyPasswordAssertion(validAssertion, 'other@example.com', sessionSecret, 1001), false);
  assert.equal(await verifyPasswordAssertion(validAssertion, 'member@example.com', sessionSecret, 1301), false);
  assert.equal(await verifyPasswordAssertion(validAssertion, 'member@example.com', '', 1001), false);
});

test('missing server configuration fails explicitly', async (t) => {
  await t.test('missing password', async () => {
    const { response } = await postPasswordLogin({ SESSION_SECRET: sessionSecret }, {
      email: 'member@example.com',
      password: 'any password',
    });
    assert.equal(response.status, 503);
  });
  await t.test('missing signing secret', async () => {
    const { response } = await postPasswordLogin({ LEADERS_PASSWORD: 'any password' }, {
      email: 'member@example.com',
      password: 'any password',
    });
    assert.equal(response.status, 503);
  });
});

test('directory actions remain unauthorized without an active directory session', () => {
  const activeSessionGate = edgeFunction.indexOf('const activeSession = await getActiveDirectorySession(getValue("session_token"));');
  const deniedSessionResponse = edgeFunction.indexOf('if (!activeSession || (action === "check-session"', activeSessionGate);
  const listAction = edgeFunction.indexOf('if (action === "list")', deniedSessionResponse);

  assert.notEqual(activeSessionGate, -1);
  assert.notEqual(deniedSessionResponse, -1);
  assert.notEqual(listAction, -1);
  assert.match(edgeFunction.slice(deniedSessionResponse, listAction), /return jsonResponse\(\{ error: "Your sign-in expired[\s\S]*?401/);
});

test('editor verification reports missing Supabase configuration instead of a generic server error', () => {
  assert.match(edgeFunction, /editorPasswordError\.code === "PGRST202"/);
  assert.match(edgeFunction, /Editor access is not configured\. An administrator must run supabase-setup\.sql and set the editor password in Supabase\./);
  assert.match(edgeFunction, /503, requestOrigin/);
});

test('passkey sign-in uses server password proofs and preserves directory-issued sessions', () => {
  const verifyStart = edgeFunction.indexOf('if (action === "passkey-auth-verify")');
  const verifyEnd = edgeFunction.indexOf('if (action === "passkey-registration-options"', verifyStart);
  const passkeyVerify = edgeFunction.slice(verifyStart, verifyEnd);

  assert.equal(edgeFunction.includes('verify_directory_password'), false);
  assert.match(edgeFunction, /passwordAssertionError\(getValue\("password_assertion"\), email, requestOrigin\)/);
  assert.match(edgeFunction, /PRODUCTION_ORIGIN = "https:\/\/pursuedirectory-leaders-991f\.onrender\.com"/);
  assert.match(edgeFunction, /PRODUCTION_ORIGINS\.has\(requestOrigin\)/);
  assert.match(passkeyVerify, /if \(!verification\.verified\)/);
  assert.match(passkeyVerify, /const sessionToken = encodeBase64Url\(crypto\.getRandomValues\(new Uint8Array\(32\)\)\)/);
  assert.match(passkeyVerify, /from\("directory_sessions"\)\.insert/);
  assert.match(passkeyVerify, /return jsonResponse\(\{ session_token: sessionToken \}/);
  assert.match(appSource, /const DIRECTORY_FUNCTION_URL = "\/functions\/v1\/pursue-directory"/);
  assert.equal(/\bSESSION_SECRET\b|\bLEADERS_PASSWORD\b/.test(appSource), false);
});
