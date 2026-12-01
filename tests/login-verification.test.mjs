import assert from 'node:assert/strict';
import { onRequest } from '../functions/api/[[path]].js';

const env = { SESSION_SECRET: 'ab'.repeat(32), UPSTREAM_ORIGIN: 'https://upstream.example' };
const portal = '<iframe id="mainIframe" src="/jsxsd/framework/xsdPerson_10700.htmlx"></iframe><li data-src="/jsxsd/kscj/cjcx_frm">课程成绩查询</li>';
const emptyWeek = '<span id="showzc">第1周</span><select name="xkzc"></select>';
const hiddenAccounts = '<form name="loginForm1"><input type="hidden" name="useraccount"></form>';
const url = (action) => 'https://app.example/api/' + action;
const mockCredentials = { account: 'sample-private', password: 'test-only', captcha: 'TEST' };

async function check({ afterPost, probe, status, error }) {
  let probes = 0;
  let posts = 0;
  globalThis.fetch = async (input, options) => {
    const requestUrl = new URL(input);
    assert.equal(requestUrl.origin, env.UPSTREAM_ORIGIN);
    switch (requestUrl.pathname) {
      case '/jsxsd/': return new Response('<form id="loginForm"></form>', { headers: { 'Set-Cookie': 'test=preauth; Path=/' } });
      case '/jsxsd/verifycode.servlet': return new Response(new Uint8Array(1), { headers: { 'Content-Type': 'image/jpeg' } });
      case '/jsxsd/xk/LoginToXk':
        assert.equal(options.method, 'POST');
        posts++;
        return new Response(afterPost, { headers: { 'Set-Cookie': 'test=fresh; Path=/' } });
      case '/jsxsd/framework/xsdPerson_10700.htmlx':
        probes++;
        assert.ok(probe !== undefined, 'unexpected verification probe');
        assert.equal(options.method, 'GET');
        assert.equal(options.body, undefined);
        assert.equal(requestUrl.search, '');
        assert.match(options.headers.get('Cookie'), /test=fresh/);
        return new Response(probe);
      default: throw new Error('unexpected mock path');
    }
  };
  const captcha = await onRequest({ env, params: { path: ['captcha'] }, request: new Request(url('captcha')) });
  const result = await onRequest({
    env, params: { path: ['login'] },
    request: new Request(url('login'), {
      method: 'POST', headers: { Cookie: captcha.headers.get('Set-Cookie').split(';')[0] },
      body: JSON.stringify(mockCredentials)
    })
  });
  assert.equal(posts, 1);
  assert.equal(probes, probe === undefined ? 0 : 1);
  assert.equal(result.status, status);
  const payload = await result.json();
  if (error) {
    assert.equal(payload.ok, false);
    assert.match(payload.error, error);
    assert.doesNotMatch(JSON.stringify(payload), /sample-private|test-only|RAW_CONTENT/);
    assert.equal(result.headers.has('Set-Cookie'), false);
  } else {
    assert.deepEqual(payload, { ok: true });
    assert.ok(result.headers.has('Set-Cookie'));
  }
}

await check({ afterPost: portal + hiddenAccounts, status: 200 });
await check({ afterPost: '<script>window.location.href="/jsxsd/framework/"</script>', probe: emptyWeek, status: 200 });
await check({ afterPost: '<div>账号 sample-private 验证码错误</div>', status: 401, error: /验证码/ });
await check({ afterPost: '<form name="newlogin"><input type="password"><input name="RANDOMCODE"></form>', status: 401, error: /登录未通过/ });
await check({ afterPost: '<title>个人中心</title>', probe: '<form id="loginForm">请先登录</form>', status: 401, error: /登录未通过/ });
await check({ afterPost: '<script>' + portal + '</script>', probe: '<main>RAW_CONTENT</main>', status: 502, error: /AUTH_PAGE_UNKNOWN/ });
console.log('Login verification tests passed');
