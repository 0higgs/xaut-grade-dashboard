import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Create a local test session. No credentials or network access are needed.
const source = readFileSync(new URL('../functions/api/[[path]].js', import.meta.url), 'utf8');
const { onRequest, encryptSession } = await import('data:text/javascript;base64,' +
  Buffer.from(source + '\nexport { encryptSession };').toString('base64'));
const env = { SESSION_SECRET: 'abcdef01'.repeat(8) };
const token = await encryptSession({ cookies: { sample: 'mock' }, exp: Date.now() + 60000 }, env);
const terms = '<form action="cjcx_list" method="get"><input name="testField" type="hidden" value="default-value">' +
  '<select name = xnxqid><option value="termA">2026-2027-1</option><option value="termB">2026-2027-2</option></select>' +
  '<select name="xsfs"><option value="passed" selected>合格</option><option value="every">全部</option></select></form>';
const head = '<table><tr><td>科目名称</td><td>综<span>合</span>成绩</td></tr>';
const data = head + '<tr><td><a href="secret-url">示例课</a></td><td>88</td></tr></table>';
const empty = head + '<tr><td colspan="2">暂无成绩记录</td></tr></table>';
const login = '<form id="loginForm"></form>';
const unknown = '<p>private-marker</p><script>let empty="暂无数据";</script>';
async function run(form, responder) {
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/jsxsd/kscj/cjcx_frm') return new Response(form);
    assert.equal(u.pathname, '/jsxsd/kscj/cjcx_list');
    const params = init.method === 'GET' ? u.searchParams : new URLSearchParams(init.body);
    return new Response(responder(params, init.method));
  };
  const response = await onRequest({
    request: new Request('https://grades.test/api/grades', { headers: { Cookie: 'xaut_grade_session=' + token } }),
    env, params: { path: ['grades'] }
  });
  return { status: response.status, result: await response.json() };
}

const mixed = await run(terms, (params, method) => {
  assert.equal(method, 'GET');
  assert.equal(params.get('testField'), 'default-value');
  assert.equal(params.get('xsfs'), 'every');
  return params.get('xnxqid') === 'termA' ? data : empty;
});
assert.equal(mixed.status, 200);
assert.deepEqual(mixed.result.terms, ['2026-2027-1', '2026-2027-2']);
assert.equal(mixed.result.pages.length, 1);
assert.equal(mixed.result.empty, false);
assert.match(mixed.result.pages[0].table, /课程名称.*成绩.*示例课.*88/);
assert.doesNotMatch(mixed.result.pages[0].table, /secret-url|<a /);
assert.equal((await run(terms, () => empty)).result.empty, true);
const partial = await run(terms, p => p.get('xnxqid') === 'termA' ? data : unknown);
assert.equal(partial.status, 502);
assert.match(partial.result.error, /学期选项 2，未识别结果 1/);
assert.doesNotMatch(JSON.stringify(partial.result), /private-marker|示例课/);
const historical = await run(terms, p => p.get('xnxqid') === 'termA' ? data : head + '</table>');
assert.equal(historical.status, 200);
assert.equal(historical.result.pages.length, 1);
assert.equal((await run(terms, () => head.replace('<table>', '<table data-url="list">') + '</table>')).status, 502);
assert.equal((await run(terms, () => head + '<tr><td>上游返回了无法识别的行</td></tr></table>')).status, 502);
const evaluation = await run(terms, () => '<p>private-marker 请先完成教学评教，然后查询成绩</p>');
assert.equal(evaluation.status, 502);
assert.match(evaluation.result.error, /先完成评教/);
assert.doesNotMatch(evaluation.result.error, /private-marker/);
const closed = await run('<p>成绩查询暂未开放。private-marker</p>', () => unknown);
assert.equal(closed.status, 502);
assert.match(closed.result.error, /暂未开放成绩查询/);
assert.doesNotMatch(closed.result.error, /private-marker/);
assert.equal((await run('<div></div>', (_, method) => method === 'GET' ? login : unknown)).status, 401);
assert.equal((await run('<div></div>', (_, method) => method === 'GET' ? data : unknown)).status, 200);
assert.equal((await run(terms, () => login)).status, 401);
console.log('Grade sync tests passed: official form defaults, alternate headers, explicit empty, unknown, partial, fallback, expired session');
