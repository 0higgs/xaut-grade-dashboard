const DEFAULT_UPSTREAM = 'https://jwgl.xaut.edu.cn';
const SESSION_COOKIE = 'xaut_grade_session';
const SESSION_TTL_SECONDS = 15 * 60;
const MAX_TERMS = 30;
const MAX_UPSTREAM_BYTES = 2 * 1024 * 1024;
const SESSION_AAD = new TextEncoder().encode('xaut-grade-session-v1');
const REMINDER_SESSION_AAD = new TextEncoder().encode('xaut-exam-reminder-session-v1');

export async function onRequest(context) {
  const { request, env, params } = context;
  const pathParts = Array.isArray(params.path) ? params.path : [params.path].filter(Boolean);
  const action = pathParts.join('/');

  try {
    if (action === 'reminders/config' && request.method === 'GET') {
      return jsonResponse({ ok: true, configured: Boolean(env.REMINDERS_DB && env.RESEND_API_KEY && env.REMINDER_FROM && env.SYNC_SESSION_SECRET) });
    }
    if (action === 'reminders/subscribe' && request.method === 'POST') {
      assertSameOrigin(request);
      return await handleReminderSubscribe(request, env);
    }
    if (action === 'reminders/confirm' && request.method === 'GET') {
      return await handleReminderConfirm(request, env);
    }
    if (action === 'reminders/status' && request.method === 'GET') {
      return await handleReminderStatus(request, env);
    }
    if (action === 'reminders/disable' && request.method === 'POST') {
      assertSameOrigin(request);
      return await handleReminderMutation(request, env, 'disabled');
    }
    if (action === 'reminders/delete' && request.method === 'POST') {
      assertSameOrigin(request);
      return await handleReminderMutation(request, env, 'deleted');
    }

    if (!env.SESSION_SECRET) {
      throw httpError(500, '服务尚未配置 SESSION_SECRET');
    }

    if (action === 'captcha' && request.method === 'GET') {
      return await handleCaptcha(request, env);
    }
    if (action === 'login' && request.method === 'POST') {
      assertSameOrigin(request);
      return await handleLogin(request, env);
    }
    if (action === 'grades' && request.method === 'GET') {
      return await handleGrades(request, env);
    }
    if (action === 'schedule' && request.method === 'GET') {
      return await handleSchedule(request, env);
    }
    if (action === 'week-schedule' && request.method === 'GET') {
      return await handleWeekSchedule(request, env);
    }
    if (action === 'plan' && request.method === 'GET') {
      return await handlePlan(request, env);
    }
    if (action === 'exams' && request.method === 'GET') {
      return await handleExams(request, env);
    }
    if (action === 'logout' && request.method === 'POST') {
      assertSameOrigin(request);
      return jsonResponse({ ok: true }, 200, {
        'Set-Cookie': clearSessionCookie(request)
      });
    }

    return jsonResponse({ ok: false, error: '接口不存在' }, 404);
  } catch (error) {
    const status = Number(error?.status) || 500;
    const safeMessage = status >= 500 && !error?.expose
      ? '服务暂时不可用，请稍后重试'
      : String(error?.message || '请求失败');
    return jsonResponse({ ok: false, error: safeMessage }, status);
  }
}

async function handleReminderSubscribe(request, env) {
  requireReminderService(env);
  const loginState = await requireSession(request, env);
  const input = await readJson(request, 128 * 1024);
  const email = String(input.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) {
    throw httpError(400, '邮箱格式无效');
  }
  const leads = [...new Set((Array.isArray(input.leads) ? input.leads : []).map(Number))]
    .filter(value => [120, 1440, 4320].includes(value));
  if (!leads.length) throw httpError(400, '请至少选择一个提醒时间');
  const now = Date.now();
  const exams = (Array.isArray(input.exams) ? input.exams : []).slice(0, 50).map((item, index) => {
    const startAt = Number(item.startAt);
    const endAt = Number(item.endAt) || null;
    if (!Number.isFinite(startAt) || startAt <= now || startAt > now + 2 * 366 * 86400000) return null;
    return {
      id: crypto.randomUUID(), fingerprint: safeReminderText(item.fingerprint || `${item.term}|${item.code}|${item.name}|${startAt}`, 300),
      term: safeReminderText(item.term, 32), code: safeReminderText(item.code, 64),
      name: safeReminderText(item.name || `考试 ${index + 1}`, 160), startAt, endAt,
      room: safeReminderText(item.room, 160), campus: safeReminderText(item.campus, 160), seat: safeReminderText(item.seat, 64),
      sourceKey: reminderSourceKey(item)
    };
  }).filter(Boolean);
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const subscriptionId = crypto.randomUUID();
  const expiresAt = exams.length
    ? Math.max(...exams.map(item => item.endAt || item.startAt)) + 30 * 86400000
    : now + 30 * 86400000;
  const encryptedSession = await encryptReminderSession({ cookies: loginState.cookies, capturedAt: now }, env);
  const sessionExpiresAt = now + 30 * 86400000;
  const existing = await env.REMINDERS_DB.prepare('SELECT id, created_at FROM reminder_subscriptions WHERE email = ?').bind(email).first();
  if (existing?.created_at && now - Number(existing.created_at) < 5 * 60 * 1000) {
    throw httpError(429, '验证邮件刚刚已发送，请五分钟后再试');
  }
  const statements = [];
  if (existing?.id) statements.push(env.REMINDERS_DB.prepare('DELETE FROM reminder_subscriptions WHERE id = ?').bind(existing.id));
  statements.push(env.REMINDERS_DB.prepare(`INSERT INTO reminder_subscriptions
    (id,email,token_hash,status,created_at,updated_at,expires_at,encrypted_session,session_expires_at,sync_status,next_sync_at,lead_minutes)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(subscriptionId, email, tokenHash, 'pending', now, now, expiresAt, encryptedSession, sessionExpiresAt, 'ready', now + 5 * 60000, JSON.stringify(leads)));
  for (const exam of exams) {
    statements.push(env.REMINDERS_DB.prepare(`INSERT INTO reminder_exams
      (id,subscription_id,fingerprint,term,code,name,start_at,end_at,room,campus,seat,source_key,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(exam.id, subscriptionId, exam.fingerprint, exam.term, exam.code, exam.name, exam.startAt, exam.endAt, exam.room, exam.campus, exam.seat, exam.sourceKey, now));
    for (const lead of leads) {
      statements.push(env.REMINDERS_DB.prepare(`INSERT INTO reminder_jobs
        (id,subscription_id,exam_id,lead_minutes,due_at,status,attempts,created_at,updated_at) VALUES (?,?,?,?,?,'pending',0,?,?)`)
        .bind(crypto.randomUUID(), subscriptionId, exam.id, lead, exam.startAt - lead * 60000, now, now));
    }
  }
  await env.REMINDERS_DB.batch(statements);

  const appUrl = publicAppUrl(request, env);
  const confirmUrl = `${appUrl}/api/reminders/confirm?token=${encodeURIComponent(token)}`;
  try {
    await sendResendEmail(env, {
      to: email,
      subject: '确认开启考试邮件提醒',
      html: `<div style="font-family:system-ui,sans-serif;line-height:1.7;color:#172033"><h2>确认开启考试提醒</h2><p>当前已同步 ${exams.length} 门未来考试。确认后，系统会每天自动检查新增或变更的考试安排。</p><p><a href="${escapeHtmlServer(confirmUrl)}" style="display:inline-block;padding:12px 18px;border-radius:9px;background:#2458e6;color:#fff;text-decoration:none">确认开启提醒</a></p><p style="color:#68738a">提醒服务只临时保存加密后的教务会话，不保存账号、密码或验证码。如果不是你本人操作，请忽略此邮件。</p></div>`,
      text: `确认开启考试提醒\n\n当前已同步 ${exams.length} 门未来考试。确认后，系统会每天自动检查新增或变更的考试安排。\n\n确认链接：${confirmUrl}\n\n提醒服务不保存账号、密码或验证码。`
    }, `verify-${subscriptionId}`);
  } catch (error) {
    await env.REMINDERS_DB.prepare('DELETE FROM reminder_subscriptions WHERE id = ?').bind(subscriptionId).run();
    console.error(JSON.stringify({ event: 'verification_email_failed', subscriptionId, message: String(error?.message || error) }));
    throw httpError(502, '验证邮件发送失败，请稍后重试', false);
  }
  return jsonResponse({ ok: true, status: 'pending', token, examCount: exams.length });
}

async function handleReminderConfirm(request, env) {
  requireReminderDatabase(env);
  const token = new URL(request.url).searchParams.get('token') || '';
  const tokenHash = await sha256Hex(validateReminderToken(token));
  const now = Date.now();
  const result = await env.REMINDERS_DB.prepare(`UPDATE reminder_subscriptions
    SET status='active', confirmed_at=COALESCE(confirmed_at,?), updated_at=? WHERE token_hash=? AND status IN ('pending','active') AND expires_at>?`)
    .bind(now, now, tokenHash, now).run();
  const confirmed = Number(result?.meta?.changes || 0) > 0;
  const title = confirmed ? '考试提醒已开启' : '确认链接无效或已过期';
  const detail = confirmed ? '之后会按你选择的时间发送提醒，并每天自动检查新增或变更的考试安排。你可以回到工具中查看、停用或删除提醒。' : '请回到考试安排页面重新提交。';
  return htmlResponse(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${title}</title><body style="margin:0;background:#f4f6fb;font:16px/1.7 system-ui,sans-serif;color:#172033"><main style="max-width:620px;margin:12vh auto;background:#fff;padding:36px;border-radius:18px"><h1>${title}</h1><p>${detail}</p><p><a href="${escapeHtmlServer(publicAppUrl(request, env))}">返回成绩速查</a></p></main></body></html>`, confirmed ? 200 : 400);
}

async function handleReminderStatus(request, env) {
  requireReminderDatabase(env);
  const token = new URL(request.url).searchParams.get('token') || '';
  const tokenHash = await sha256Hex(validateReminderToken(token));
  const row = await env.REMINDERS_DB.prepare(`SELECT status, expires_at, sync_status, last_sync_at, next_sync_at,
    (SELECT COUNT(*) FROM reminder_exams WHERE subscription_id=reminder_subscriptions.id) AS exam_count
    FROM reminder_subscriptions WHERE token_hash=?`).bind(tokenHash).first();
  if (!row) throw httpError(404, '未找到提醒订阅');
  return jsonResponse({ ok: true, status: row.status, syncStatus: row.sync_status, lastSyncAt: Number(row.last_sync_at) || null,
    nextSyncAt: Number(row.next_sync_at) || null, expiresAt: Number(row.expires_at), examCount: Number(row.exam_count) });
}

async function handleReminderMutation(request, env, mode) {
  requireReminderDatabase(env);
  const input = await readJson(request);
  const tokenHash = await sha256Hex(validateReminderToken(input.token));
  if (mode === 'deleted') {
    const result = await env.REMINDERS_DB.prepare('DELETE FROM reminder_subscriptions WHERE token_hash=?').bind(tokenHash).run();
    if (!Number(result?.meta?.changes || 0)) throw httpError(404, '未找到提醒订阅');
    return jsonResponse({ ok: true, status: 'deleted' });
  }
  const now = Date.now();
  const result = await env.REMINDERS_DB.prepare("UPDATE reminder_subscriptions SET status='disabled', sync_status='disabled', encrypted_session=NULL, pending_notice=NULL, next_sync_at=NULL, updated_at=? WHERE token_hash=?")
    .bind(now, tokenHash).run();
  if (!Number(result?.meta?.changes || 0)) throw httpError(404, '未找到提醒订阅');
  return jsonResponse({ ok: true, status: 'disabled' });
}

function requireReminderDatabase(env) {
  if (!env.REMINDERS_DB) throw httpError(503, '考试提醒服务尚未配置');
}

function requireReminderService(env) {
  requireReminderDatabase(env);
  if (!env.RESEND_API_KEY || !env.REMINDER_FROM || !env.SYNC_SESSION_SECRET) throw httpError(503, '考试提醒邮件服务尚未配置');
}

async function encryptReminderSession(value, env) {
  const key = await reminderSessionKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: REMINDER_SESSION_AAD }, key, plaintext);
  const combined = new Uint8Array(iv.length + encrypted.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(encrypted), iv.length);
  return bytesToBase64Url(combined);
}

async function reminderSessionKey(env) {
  const hex = String(env.SYNC_SESSION_SECRET || '').trim();
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw httpError(500, 'SYNC_SESSION_SECRET 必须是 64 位十六进制密钥');
  const bytes = new Uint8Array(hex.match(/../g).map(value => parseInt(value, 16)));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function safeReminderText(value, max) {
  return String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function reminderSourceKey(item) {
  return [item?.term, item?.code, item?.name].map(value => safeReminderText(value, 160).toLowerCase()).join('|').slice(0, 300);
}

function randomToken() {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

function validateReminderToken(value) {
  const token = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) throw httpError(400, '提醒凭证无效');
  return token;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function publicAppUrl(request, env) {
  const configured = String(env.PUBLIC_APP_URL || '').replace(/\/$/, '');
  if (configured) return configured;
  return new URL(request.url).origin;
}

async function sendResendEmail(env, message, idempotencyKey) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify({ from: env.REMINDER_FROM, to: [message.to], subject: message.subject, html: message.html, text: message.text })
  });
  if (!response.ok) throw new Error(`Resend ${response.status}`);
  return response.json();
}

function escapeHtmlServer(value) {
  return String(value || '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function htmlResponse(html, status = 200) {
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } });
}

async function handleCaptcha(request, env) {
  const jar = {};
  await upstreamRequest('/jsxsd/', { method: 'GET' }, jar, env);
  const captcha = await upstreamRequest(
    `/jsxsd/verifycode.servlet?t=${Date.now()}`,
    { method: 'GET', headers: { Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' } },
    jar,
    env
  );
  const token = await encryptSession({ cookies: jar, exp: Date.now() + SESSION_TTL_SECONDS * 1000 }, env);
  const headers = new Headers();
  headers.set('Content-Type', captcha.response.headers.get('content-type') || 'image/jpeg');
  headers.set('Cache-Control', 'no-store, max-age=0');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Set-Cookie', sessionCookie(token, request));
  return new Response(captcha.body, { status: 200, headers });
}

async function handleLogin(request, env) {
  const state = await requireSession(request, env);
  const input = await readJson(request);
  const account = validateText(input.account, '账号', 1, 64);
  const password = validateText(input.password, '密码', 1, 128);
  const captcha = validateText(input.captcha, '验证码', 1, 12);
  const encoded = `${officialBase64(account)}%%%${officialBase64(password)}`;
  const body = new URLSearchParams({
    userAccount: account,
    userPassword: password,
    RANDOMCODE: captcha,
    encoded
  });

  const result = await upstreamRequest('/jsxsd/xk/LoginToXk', {
    method: 'POST',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      Referer: `${upstreamOrigin(env)}/jsxsd/`
    },
    body: body.toString()
  }, state.cookies, env);

  const html = await result.text();
  if (!confirmedStudentLogin(html)) {
    // Some versions return a redirect script or a generic shell after the POST.
    // Only probe a known same-origin, read-only student page; never replay the password.
    const home = await upstreamRequest('/jsxsd/framework/xsdPerson_10700.htmlx', {
      method: 'GET', headers: { Accept: 'text/html,application/xhtml+xml' }
    }, state.cookies, env);
    const homeHtml = await home.text();
    if (!confirmedStudentLogin(homeHtml)) {
      throw httpError(502, '无法确认教务登录状态：未识别到个人中心，请先在学校官网确认能否登录（AUTH_PAGE_UNKNOWN）');
    }
  }

  const token = await encryptSession({
    cookies: state.cookies,
    exp: Date.now() + SESSION_TTL_SECONDS * 1000
  }, env);
  return jsonResponse({ ok: true }, 200, {
    'Set-Cookie': sessionCookie(token, request)
  });
}

async function handleGrades(request, env) {
  const state = await requireSession(request, env);
  const formResult = await upstreamRequest('/jsxsd/kscj/cjcx_frm', {
    method: 'GET',
    headers: { Accept: 'text/html,application/xhtml+xml' }
  }, state.cookies, env);
  const formHtml = await formResult.text();
  if (isLoginPage(formHtml)) throw httpError(401, '登录会话已失效，请重新登录');

  const form = parseGradeForm(formHtml);
  if (!form.terms.length) checkGradeNotice(formHtml);
  if (form.terms.length > MAX_TERMS) throw httpError(502, '成绩查询返回的学期数超过支持范围，未覆盖原成绩');
  const discoveredTerms = form.terms.map(term => term.label);
  const targets = form.terms.length ? form.terms : [{ value: '', label: '' }];
  const pages = [];
  let unknown = 0;

  for (let index = 0; index < targets.length; index += 3) {
    const batch = targets.slice(index, index + 3);
    const results = await Promise.all(batch.map(async term => {
      const body = new URLSearchParams(form.defaults);
      body.set(form.termField, term.value);
      const isGet = form.method === 'GET';
      const result = await upstreamRequest('/jsxsd/kscj/cjcx_list' + (isGet ? '?' + body : ''), {
        method: form.method,
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          Referer: `${upstreamOrigin(env)}/jsxsd/kscj/cjcx_frm`
        },
        body: isGet ? undefined : body.toString()
      }, state.cookies, env);
      return { term: term.label, ...parseGradeResult(await result.text()) };
    }));
    for (const result of results) {
      if (result.table) pages.push({ term: result.term, table: result.table });
      else if (!result.empty) unknown++;
    }
  }

  if (unknown && !discoveredTerms.length) {
    // Some versions expose the all-terms table directly on the list URL.
    const fallback = await upstreamRequest('/jsxsd/kscj/cjcx_list', {
      method: 'GET', headers: { Accept: 'text/html,application/xhtml+xml' }
    }, state.cookies, env);
    const result = parseGradeResult(await fallback.text());
    if (result.table) pages.push({ term: '', table: result.table });
    if (result.table || result.empty) unknown = 0;
  }
  if (unknown) {
    throw httpError(502, `教务成绩页格式未识别（学期选项 ${discoveredTerms.length}，未识别结果 ${unknown}）；未覆盖原成绩`);
  }

  const token = await encryptSession({
    cookies: state.cookies,
    exp: Date.now() + SESSION_TTL_SECONDS * 1000
  }, env);
  return jsonResponse({ ok: true, terms: discoveredTerms, pages, empty: !pages.length }, 200, {
    'Set-Cookie': sessionCookie(token, request)
  });
}

async function handleSchedule(request, env) {
  const state = await requireSession(request, env);
  const requestedTerm = new URL(request.url).searchParams.get('term')?.trim() || '';
  if (requestedTerm && !/^20\d{2}-20\d{2}-[123]$/.test(requestedTerm)) {
    throw httpError(400, '学期格式无效');
  }

  const schedulePath = '/jsxsd/xskb/xskb_list.do';
  const firstResult = await upstreamRequest(schedulePath, {
    method: 'GET',
    headers: { Accept: 'text/html,application/xhtml+xml' }
  }, state.cookies, env);
  let html = await firstResult.text();
  if (isLoginPage(html)) throw httpError(401, '登录会话已失效，请重新登录');

  const terms = parseScheduleTerms(html).slice(0, MAX_TERMS);
  if (requestedTerm && terms.length && !terms.includes(requestedTerm)) {
    throw httpError(400, '所选学期不在教务系统可用范围内');
  }
  const selectedFromPage = parseSelectedScheduleTerm(html);
  const selectedTerm = requestedTerm || selectedFromPage || terms[0] || '';

  if (selectedTerm && selectedTerm !== selectedFromPage) {
    const body = new URLSearchParams({ xnxq01id: selectedTerm });
    const result = await upstreamRequest(schedulePath, {
      method: 'POST',
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Referer: `${upstreamOrigin(env)}${schedulePath}`
      },
      body: body.toString()
    }, state.cookies, env);
    html = await result.text();
    if (isLoginPage(html)) throw httpError(401, '登录会话已失效，请重新登录');
  }

  const tables = findScheduleTables(html);
  const token = await encryptSession({
    cookies: state.cookies,
    exp: Date.now() + SESSION_TTL_SECONDS * 1000
  }, env);
  return jsonResponse({ ok: true, terms, selectedTerm, tables, page: html }, 200, {
    'Set-Cookie': sessionCookie(token, request)
  });
}

async function handleWeekSchedule(request, env) {
  const state = await requireSession(request, env);
  const result = await upstreamRequest('/jsxsd/framework/xsdPerson_10700.htmlx', {
    method: 'GET',
    headers: { Accept: 'text/html,application/xhtml+xml' }
  }, state.cookies, env);
  const html = await result.text();
  if (isLoginPage(html)) throw httpError(401, '登录会话已失效，请重新登录');

  const schedule = parseWeekSchedule(html);
  if (!schedule.selectedDate) {
    throw httpError(502, '教务系统没有返回可识别的本周课表');
  }
  const token = await encryptSession({
    cookies: state.cookies,
    exp: Date.now() + SESSION_TTL_SECONDS * 1000
  }, env);
  return jsonResponse({ ok: true, ...schedule }, 200, {
    'Set-Cookie': sessionCookie(token, request)
  });
}

async function handlePlan(request, env) {
  const state = await requireSession(request, env);
  const result = await upstreamRequest('/jsxsd/pyfa/pyfa_query', {
    method: 'GET',
    headers: { Accept: 'text/html,application/xhtml+xml' }
  }, state.cookies, env);
  const html = await result.text();
  if (isLoginPage(html)) throw httpError(401, '登录会话已失效，请重新登录');

  const items = parseTrainingPlan(html);
  if (!items.length) {
    throw httpError(502, '教务系统没有返回可识别的执行计划');
  }
  const token = await encryptSession({
    cookies: state.cookies,
    exp: Date.now() + SESSION_TTL_SECONDS * 1000
  }, env);
  return jsonResponse({ ok: true, items }, 200, {
    'Set-Cookie': sessionCookie(token, request)
  });
}

async function handleExams(request, env) {
  const state = await requireSession(request, env);
  const requestedTerm = new URL(request.url).searchParams.get('term')?.trim() || '';
  if (requestedTerm && !/^20\d{2}-20\d{2}-[123]$/.test(requestedTerm)) {
    throw httpError(400, '学期格式无效');
  }

  const pagePath = '/jsxsd/xsks/xsksap_query';
  const pageResult = await upstreamRequest(pagePath, {
    method: 'GET',
    headers: { Accept: 'text/html,application/xhtml+xml' }
  }, state.cookies, env);
  const pageHtml = await pageResult.text();
  if (isLoginPage(pageHtml)) throw httpError(401, '登录会话已失效，请重新登录');

  const terms = parseExamTerms(pageHtml).slice(0, MAX_TERMS);
  if (requestedTerm && terms.length && !terms.includes(requestedTerm)) {
    throw httpError(400, '所选学期不在教务系统可用范围内');
  }
  const selectedTerm = requestedTerm || parseSelectedExamTerm(pageHtml) || terms[0] || '';
  const items = [];
  let total = 0;
  const pageSize = 200;
  for (let pageNum = 1; pageNum <= 3; pageNum++) {
    const query = new URLSearchParams({
      xnxqid: selectedTerm,
      xqlb: '',
      pageNum: String(pageNum),
      pageSize: String(pageSize)
    });
    const result = await upstreamRequest(`/jsxsd/xsks/xsksap_list?${query}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json,text/plain,*/*',
        Referer: `${upstreamOrigin(env)}${pagePath}`
      }
    }, state.cookies, env);
    const text = await result.text();
    if (isLoginPage(text)) throw httpError(401, '登录会话已失效，请重新登录');
    const payload = parseExamPayload(text, selectedTerm);
    total = Math.max(total, payload.count);
    items.push(...payload.items);
    if (items.length >= total || payload.items.length < pageSize) break;
  }

  const token = await encryptSession({
    cookies: state.cookies,
    exp: Date.now() + SESSION_TTL_SECONDS * 1000
  }, env);
  return jsonResponse({ ok: true, terms, selectedTerm, count: total, items: items.slice(0, 600) }, 200, {
    'Set-Cookie': sessionCookie(token, request)
  });
}

async function upstreamRequest(path, options, jar, env) {
  let url = new URL(path, upstreamOrigin(env));
  let method = options.method || 'GET';
  let body = options.body;
  let headers = new Headers(options.headers || {});

  for (let redirects = 0; redirects <= 5; redirects++) {
    headers.set('User-Agent', 'Mozilla/5.0 (compatible; XAUT-Grade-Dashboard/1.0)');
    headers.set('Cookie', serializeCookieJar(jar));
    const response = await fetch(url.toString(), {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : body,
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(20000)
    });
    mergeResponseCookies(jar, response.headers);

    if (![301, 302, 303, 307, 308].includes(response.status)) {
      const responseBody = await readResponseBody(response);
      if (!response.ok) throw httpError(502, `教务系统返回 HTTP ${response.status}`, false);
      return {
        response,
        body: responseBody,
        text: () => new TextDecoder('utf-8').decode(responseBody)
      };
    }

    const location = response.headers.get('location');
    if (!location) throw httpError(502, '教务系统返回了无效跳转', false);
    const next = new URL(location, url);
    if (next.origin !== upstreamOrigin(env)) throw httpError(502, '教务系统跳转到了非预期域名', false);
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
      headers = new Headers({ Accept: headers.get('Accept') || 'text/html' });
    }
    url = next;
  }
  throw httpError(502, '教务系统跳转次数过多', false);
}

async function readResponseBody(response) {
  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > MAX_UPSTREAM_BYTES) {
    throw httpError(502, '教务系统返回内容过大', false);
  }
  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_UPSTREAM_BYTES) {
      await reader.cancel();
      throw httpError(502, '教务系统返回内容过大', false);
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function gradeAttributes(raw) {
  const attrs = Object.create(null);
  for (const m of raw.matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g)) {
    attrs[m[1].toLowerCase()] = decodeHtml(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function parseGradeForm(html) {
  const defaults = new URLSearchParams({ kcxz: '', kcmc: '', xsfs: 'all' });
  const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)];
  const form = forms.find(m => /(?:^|\/)cjcx_list(?:[?#].*)?$/i.test(gradeAttributes(m[1]).action || ''))
    || forms.find(m => /\bkksj\b/i.test(m[2]));
  const content = form?.[2] ?? html;
  const method = form && /^get$/i.test(gradeAttributes(form[1]).method || '') ? 'GET' : 'POST';
  // Carry hidden search fields from the official results form, never submit to an HTML-supplied URL.
  if (form) for (const m of content.matchAll(/<input\b([^>]*)>/gi)) {
    const a = gradeAttributes(m[1]);
    if (a.type?.toLowerCase() === 'hidden' && a.name && !('disabled' in a)) defaults.set(a.name, a.value || '');
  }
  const selects = [...content.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)].map(m => {
    const a = gradeAttributes(m[1]);
    const options = [...m[2].matchAll(/<option\b([^>]*)>([\s\S]*?)(?=<option\b|<\/option>|$)/gi)].flatMap(o => {
      const attr = gradeAttributes(o[1]), text = stripHtml(o[2]);
      return 'disabled' in attr ? [] : [{ value: attr.value ?? text, text, selected: 'selected' in attr }];
    });
    return { name: a.name || a.id, disabled: 'disabled' in a, options };
  }).filter(s => s.name && !s.disabled);
  const termPattern = /^(20\d{2})\s*[-–/]\s*(20\d{2})\s*(?:[-–/]|学年\s*第?)\s*([123])(?:学期)?$/;
  const termLabel = o => (termPattern.exec(o.value.trim()) || termPattern.exec(o.text.trim()))?.slice(1).join('-');
  const termSelect = selects.find(s => /^(?:kksj|xnxq01id|xnxqid)$/i.test(s.name))
    || selects.find(s => s.options.some(o => termLabel(o)));
  for (const s of selects) {
    if (s === termSelect) continue;
    const all = s.options.find(o => o.value === 'all' || /^(?:全部|所有)$/.test(o.text));
    const chosen = all || s.options.find(o => o.selected) || s.options[0];
    if (chosen) defaults.set(s.name, chosen.value);
  }
  const terms = [];
  for (const o of termSelect?.options || []) {
    const label = termLabel(o);
    if (label && o.value && !terms.some(t => t.value === o.value)) terms.push({ label, value: o.value });
  }
  return { termField: termSelect?.name || 'kksj', terms, defaults, method };
}

function parseScheduleTerms(html) {
  const select = html.match(/<select\b[^>]*(?:name|id)=["']xnxq01id["'][^>]*>[\s\S]*?<\/select>/i)?.[0] || '';
  const terms = [];
  for (const match of select.matchAll(/<option\b[^>]*value=["']([^"']*)["'][^>]*>/gi)) {
    const value = decodeHtml(match[1]).trim();
    if (/^20\d{2}-20\d{2}-[123]$/.test(value) && !terms.includes(value)) terms.push(value);
  }
  return terms;
}

function parseSelectedScheduleTerm(html) {
  const select = html.match(/<select\b[^>]*(?:name|id)=["']xnxq01id["'][^>]*>[\s\S]*?<\/select>/i)?.[0] || '';
  const selected = select.match(/<option\b[^>]*value=["']([^"']+)["'][^>]*\bselected(?:=["'][^"']*["'])?[^>]*>/i)?.[1]
    || select.match(/<option\b[^>]*\bselected(?:=["'][^"']*["'])?[^>]*value=["']([^"']+)["'][^>]*>/i)?.[1]
    || '';
  return decodeHtml(selected).trim();
}

function parseWeekSchedule(html) {
  const dateTag = html.match(/<input\b[^>]*\bid=["']xzrq["'][^>]*>/i)?.[0] || '';
  const selectedDate = decodeHtml(dateTag.match(/\bvalue=["']([^"']+)["']/i)?.[1] || '').trim();
  const currentWeek = Number(html.match(/\bvar\s+dqzc\s*=\s*["'](\d+)["']/i)?.[1]
    || html.match(/id=["']showzc["'][^>]*>[\s\S]*?第\s*(\d+)\s*周/i)?.[1]
    || 0);
  const totalWeeks = Number(html.match(/第\s*\d+\s*周\s*\/\s*(\d+)\s*周/i)?.[1]
    || Math.max(0, ...[...html.matchAll(/<option\b[^>]*value=["'](\d+)["'][^>]*>\s*第\s*\d+\s*周/gi)].map(match => Number(match[1]))));
  const dates = weekDatesFrom(selectedDate);
  const slots = [];
  for (const match of html.matchAll(/<li\b[^>]*class=["'][^"']*\brow-one\b[^"']*["'][^>]*>[\s\S]*?<h5[^>]*>([\s\S]*?)<\/h5>[\s\S]*?(\d{2}:\d{2})\s*[～~—-]\s*(\d{2}:\d{2})[\s\S]*?<\/li>/gi)) {
    slots.push({
      label: stripHtml(match[1]),
      startTime: match[2],
      endTime: match[3]
    });
  }

  const starts = [];
  for (const match of html.matchAll(/<div\b[^>]*class=["']([^"']*)["'][^>]*>/gi)) {
    const classes = match[1].split(/\s+/);
    if (classes.includes('table-class')) starts.push({ index: match.index, tag: match[0], classes });
  }
  const events = [];
  for (let index = 0; index < starts.length && events.length < 100; index++) {
    const entry = starts[index];
    const block = html.slice(entry.index, starts[index + 1]?.index || html.length);
    const dayIndex = Number(entry.classes.find(value => /^day[0-6]$/.test(value))?.slice(3));
    const slotIndex = Number(entry.tag.match(/top\s*:\s*calc\s*\(\(\s*(\d+)\s*\*\s*95px/i)?.[1]);
    const slotSpan = Math.max(1, Number(entry.tag.match(/height\s*:\s*calc\s*\(\s*(\d+)\s*\*\s*95px/i)?.[1]) || 1);
    const name = stripHtml(block.match(/<h4[^>]*>([\s\S]*?)<\/h4>/i)?.[1] || '');
    const slot = slots[slotIndex];
    const lastSlot = slots[Math.min(slotIndex + slotSpan - 1, slots.length - 1)] || slot;
    if (!name || !Number.isInteger(dayIndex) || !slot) continue;
    events.push({
      name,
      teacher: labeledHtmlText(block, '教师'),
      room: labeledHtmlText(block, '地点') || labeledHtmlText(block, '教室'),
      weeks: labeledHtmlText(block, '周次'),
      sections: labeledHtmlText(block, '节次'),
      className: labeledHtmlText(block, '班级'),
      nature: labeledHtmlText(block, '课程性质'),
      credit: labeledHtmlText(block, '学分'),
      dayIndex,
      date: dates[dayIndex] || '',
      slotLabel: slot.label,
      startTime: slot.startTime,
      endTime: lastSlot?.endTime || slot.endTime
    });
  }

  const noteBlock = html.match(/课表备注[\s\S]*?<ul[^>]*>[\s\S]*?<h5[^>]*>\s*备注\s*<\/h5>[\s\S]*?<li[^>]*>([\s\S]*?)<\/li>/i)?.[1] || '';
  return {
    selectedDate,
    currentWeek,
    totalWeeks,
    dates,
    events,
    note: stripHtml(noteBlock)
  };
}

function parseTrainingPlan(html) {
  const table = html.match(/<table\b[^>]*\bid=["']dataList["'][^>]*>[\s\S]*?<\/table>/i)?.[0] || '';
  if (!table || !/开课学期/.test(table) || !/课程名称/.test(table)) return [];
  const items = [];
  for (const rowMatch of table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...rowMatch[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)]
      .map(match => stripHtml(match[1]));
    if (cells.length < 11 || !/^\d+$/.test(cells[0]) || !/^20\d{2}-20\d{2}-[123]$/.test(cells[1])) continue;
    const numeric = value => {
      const match = String(value || '').replace(',', '.').match(/-?\d+(?:\.\d+)?/);
      return match ? Number(match[0]) : null;
    };
    items.push({
      index: Number(cells[0]),
      term: cells[1],
      code: cells[2],
      name: cells[3],
      department: cells[4],
      credit: numeric(cells[5]),
      hours: numeric(cells[6]),
      assessment: cells[7],
      attribute: cells[8],
      nature: cells[9],
      exam: cells[10]
    });
    if (items.length >= 300) break;
  }
  return items;
}

function parseExamTerms(html) {
  const select = html.match(/<select\b[^>]*(?:name|id)=["']xnxqid["'][^>]*>[\s\S]*?<\/select>/i)?.[0] || '';
  const terms = [];
  for (const match of select.matchAll(/<option\b[^>]*value=["']([^"']*)["'][^>]*>/gi)) {
    const value = decodeHtml(match[1]).trim();
    if (/^20\d{2}-20\d{2}-[123]$/.test(value) && !terms.includes(value)) terms.push(value);
  }
  return terms;
}

function parseSelectedExamTerm(html) {
  const select = html.match(/<select\b[^>]*(?:name|id)=["']xnxqid["'][^>]*>[\s\S]*?<\/select>/i)?.[0] || '';
  const selected = select.match(/<option\b[^>]*value=["']([^"']+)["'][^>]*\bselected(?:=["'][^"']*["'])?[^>]*>/i)?.[1]
    || select.match(/<option\b[^>]*\bselected(?:=["'][^"']*["'])?[^>]*value=["']([^"']+)["'][^>]*>/i)?.[1]
    || '';
  return decodeHtml(selected).trim();
}

function parseExamPayload(text, selectedTerm) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  if (payload !== null) {
    if (payload?.code !== undefined && String(payload.code) !== '0') {
      throw httpError(502, '教务系统考试安排接口返回异常', false);
    }
    const data = Array.isArray(payload?.data) ? payload.data : [];
    const count = Math.max(0, Number(payload?.count) || data.length);
    const items = data.map((row, index) => normalizeExamItem(row, selectedTerm, index)).filter(item => item.name);
    return { count, items };
  }

  const table = parseExamTable(text, selectedTerm);
  if (table) return table;
  if (/暂无(?:数据|记录|考试)|没有(?:数据|记录)|未查询到/.test(stripHtml(text))) {
    return { count: 0, items: [] };
  }
  throw httpError(502, '教务系统没有返回可识别的考试安排', false);
}

function normalizeExamItem(row, selectedTerm, index) {
  const value = (...keys) => {
    for (const key of keys) {
      const candidate = row?.[key];
      if (candidate !== undefined && candidate !== null && String(candidate).trim()) return stripHtml(candidate);
    }
    return '';
  };
  const timeText = value('kssj', 'kssjmc', 'examTime');
  const time = parseExamTime(timeText);
  return {
    index: index + 1,
    term: value('xnxqid', 'xnxq01id') || selectedTerm,
    code: value('kch', 'kcdm', 'courseCode'),
    name: value('kskcmc', 'kcmc', 'kc_mc', 'courseName'),
    timeText,
    ...time,
    room: value('js_mc', 'ksdd', 'ksjc', 'jsmc', 'room'),
    campus: value('ksxq', 'xqmc', 'campus'),
    teacher: value('jsxm', 'xm', 'teacher'),
    seat: value('zwh', 'seat'),
    admissionNo: value('zkzh', 'admissionNo'),
    session: value('ksccmc', 'kscc', 'session'),
    type: value('kslbmc', 'kslb', 'kslx', 'ksxz', 'type'),
    note: value('bz', 'bzxx', 'remark'),
    detailId: value('kw0410id')
  };
}

function parseExamTable(html, selectedTerm) {
  const tables = Array.from(String(html).matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi), match => match[0]);
  const table = tables.find(candidate => /\bid=["']dataList["']/i.test(candidate)
    && /课程名称/.test(candidate) && /考试时间/.test(candidate));
  if (!table) return null;

  const rows = Array.from(table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi), match => match[1]);
  const headerRow = rows.find(row => /<th\b/i.test(row)) || '';
  const headers = Array.from(headerRow.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi), match => stripHtml(match[1]));
  if (!headers.includes('课程名称') || !headers.includes('考试时间')) return null;
  const column = (cells, label) => {
    const index = headers.indexOf(label);
    return index >= 0 ? cells[index] || '' : '';
  };
  const items = [];
  for (const row of rows) {
    const cells = Array.from(row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi), match => stripHtml(match[1]));
    if (!cells.length) continue;
    const name = column(cells, '课程名称');
    if (!name) continue;
    const timeText = column(cells, '考试时间');
    items.push({
      index: Number(column(cells, '序号')) || items.length + 1,
      term: selectedTerm,
      code: column(cells, '课程编号'),
      name,
      timeText,
      ...parseExamTime(timeText),
      room: column(cells, '考场'),
      campus: column(cells, '考试校区') || column(cells, '校区'),
      teacher: column(cells, '授课教师'),
      seat: column(cells, '座位号'),
      admissionNo: column(cells, '准考证号'),
      session: column(cells, '考试场次'),
      type: '',
      note: column(cells, '备注'),
      detailId: ''
    });
    if (items.length >= 600) break;
  }
  return { count: items.length, items };
}

function parseExamTime(timeText) {
  const match = String(timeText || '').match(/(20\d{2}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})\s*[~～—–-]\s*(\d{1,2}:\d{2})/);
  return {
    date: match?.[1] || '',
    startTime: match?.[2]?.padStart(5, '0') || '',
    endTime: match?.[3]?.padStart(5, '0') || ''
  };
}

function weekDatesFrom(value) {
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(value)) return [];
  const [year, month, day] = value.split('-').map(Number);
  const selected = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(selected.getTime())) return [];
  const mondayOffset = (selected.getUTCDay() + 6) % 7;
  selected.setUTCDate(selected.getUTCDate() - mondayOffset);
  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(selected);
    date.setUTCDate(selected.getUTCDate() + index);
    return date.toISOString().slice(0, 10);
  });
}

function labeledHtmlText(html, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<(?:li|p)[^>]*>\\s*${escaped}\\s*[:：]\\s*([\\s\\S]*?)<\\/(?:li|p)>`, 'i'));
  return stripHtml(match?.[1] || '');
}

function stripHtml(value) {
  return decodeHtml(String(value || '').replace(/<br\s*\/?\s*>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function findScheduleTables(html) {
  const matches = [];
  for (const match of html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)) {
    const table = match[0];
    const text = decodeHtml(table.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    const isTimetable = /星期[一二三四五六日天]|周[一二三四五六日天]/.test(text)
      && /节次|上午|下午|晚上|课程/.test(text);
    const isNoteTable = /备注/.test(text) && /课程|教学班|上课/.test(text);
    if ((isTimetable || isNoteTable) && table.length <= MAX_UPSTREAM_BYTES / 2) matches.push(table);
    if (matches.length >= 5) break;
  }
  return matches;
}

function checkGradeNotice(html) {
  const text = stripHtml(html.replace(/<!--[\s\S]*?-->|<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '')).replace(/\s/g, '');
  if (/(?:请先|须先|必须先)(?:完成|进行)?(?:网上|教学|学生)?评教|(?:尚未|还未|未完成)(?:教学|网上|学生)?评教.{0,16}(?:不能|无法|不允许|不可)(?:查看|查询)成绩/.test(text)) {
    throw httpError(502, '教务系统要求先完成评教，暂时不能查询成绩');
  }
  if (/成绩查询(?:功能|服务)?(?:尚未开放|暂未开放|暂不开放|暂未开启|已关闭)|(?:当前|现在)?不在成绩查询(?:开放)?时间(?:段|范围)?(?:内)?/.test(text)) {
    throw httpError(502, '教务系统暂未开放成绩查询，请在开放后重试');
  }
}

function parseGradeResult(html) {
  if (isLoginPage(html)) throw httpError(401, '登录会话已失效，请重新登录');
  // Don't read strings in scripts as either a grade or an explicit "no records" message.
  const body = html.replace(/<!--[\s\S]*?-->|<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  const noData = /^(?:暂无(?:成绩(?:数据|记录)?|数据|记录)|无(?:成绩|数据|记录)|未查询到(?:相关|符合条件的)?(?:成绩|数据|记录)|没有(?:查询到)?(?:相关|符合条件的)?(?:成绩|数据|记录)|共0条(?:记录)?)[。！!]?$/;
  const compact = s => s.replace(/\s+/g, '');
  const nameHeading = /^(?:课程(?:中文)?名(?:称)?|课程|科目(?:名称)?)$/;
  const scoreHeading = /^(?:(?:课程|总评|综合|最终|总)成绩|总评|成绩|分数)$/;
  let explicitEmpty = noData.test(compact(stripHtml(body)));
  for (const candidate of body.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const rows = [...candidate[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
      .map(r => [...r[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => stripHtml(c[1])));
    const h = rows.findIndex(row => row.some(s => nameHeading.test(compact(s))) && row.some(s => scoreHeading.test(compact(s))));
    if (h < 0) continue;
    const headers = rows[h].map(compact);
    const name = headers.findIndex(s => nameHeading.test(s));
    const score = headers.findIndex(s => scoreHeading.test(s));
    const data = rows.slice(h + 1).filter(row => row.length > Math.max(name, score) && row[name] && !nameHeading.test(compact(row[name])));
    if (data.length) {
      headers[name] = '课程名称';
      headers[score] = '成绩';
      // Only return cells as escaped text. Never return scripts, links, event handlers or hidden form values.
      const tr = (row, cell) => '<tr>' + row.map(v => '<' + cell + '>' + escapeHtmlServer(v) + '</' + cell + '>').join('') + '</tr>';
      return { table: '<table>' + tr(headers, 'th') + data.map(row => tr(row, 'td')).join('') + '</table>' };
    }
    const trailing = rows.slice(h + 1).map(row => compact(row.join(''))).filter(Boolean);
    if (trailing.length && trailing.every(value => noData.test(value))) explicitEmpty = true;
    // A known static result table may have only headings when a term has no published grades.
    // An AJAX placeholder, however, is not a result; it must not erase the last sync.
    if (!trailing.length && !/\bdata-(?:url|ajax|source)\s*=|(?:\bfetch\s*\(|\$\s*\.\s*ajax\s*\(|\bajax\s*:)|(?:正在|等待)加载/.test(html)) explicitEmpty = true;
  }
  checkGradeNotice(html);
  return { empty: explicitEmpty };
}

function isLoginPage(html) {
  return hasLoginForm(visibleMarkup(html));
}

function hasLoginForm(markup) {
  return /<form\b[^>]*\s(?:id|name)\s*=\s*["']?loginForm(?=["'\s>])/i.test(markup)
    || /<form\b[^>]*\saction\s*=\s*["']?[^\s"'>]*\bLoginToXk(?=["'\s>])/i.test(markup)
    || (/<input\b[^>]*\stype\s*=\s*["']?password(?=["'\s>])/i.test(markup)
      && /<input\b[^>]*\s(?:name|id)\s*=\s*["']?(?:RANDOMCODE|userAccount)(?=["'\s>])/i.test(markup));
}

function visibleMarkup(html) {
  return html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
}

function isStudentPortal(markup) {
  // The portal shell embeds the private home page and links to academic modules.
  // Alternatively the home page itself has the week selector and teaching-week label,
  // even when no classes have been scheduled.
  return (/<(?:iframe|span|li)\b[^>]*\s(?:data-)?src\s*=\s*["']\/jsxsd\/framework\/xsdPerson_10700\.htmlx(?:[?"'#])/i.test(markup)
      && /\s(?:data-src|href)\s*=\s*["']\/jsxsd\/(?:kscj|xskb|xsks)\//i.test(markup))
    || (/<select\b[^>]*\s(?:name|id)\s*=\s*["']?xkzc(?=["'\s>])/i.test(markup)
      && /<span\b[^>]*\sid\s*=\s*["']?showzc(?=["'\s>])/i.test(markup));
}

function confirmedStudentLogin(html) {
  const markup = visibleMarkup(html);
  const loginForm = hasLoginForm(markup);
  if (!loginForm && isStudentPortal(markup)) return true;
  // Never echo upstream text: a rejected page may contain an account identifier.
  const text = decodeHtml(markup.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  if (/验证码(?:输入)?(?:不正确|错误|不匹配|已过期)/.test(text)) throw httpError(401, '验证码错误或已过期，请重新输入');
  if (/请先登[录陆]|未登[录陆]|(?:账号|用户名|密码)(?:或密码)?(?:不正确|错误)|登录失败/.test(text) || loginForm) {
    throw httpError(401, '登录未通过，请检查账号、密码和验证码');
  }
  return false;
}

function decodeHtml(value) {
  return String(value)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function officialBase64(input) {
  const key = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
  const text = String(input);
  const output = [];
  let index = 0;
  do {
    const first = text.charCodeAt(index++);
    const second = text.charCodeAt(index++);
    const third = text.charCodeAt(index++);
    const enc1 = first >> 2;
    const enc2 = ((first & 3) << 4) | (second >> 4);
    let enc3 = ((second & 15) << 2) | (third >> 6);
    let enc4 = third & 63;
    if (Number.isNaN(second)) enc3 = enc4 = 64;
    else if (Number.isNaN(third)) enc4 = 64;
    output.push(key.charAt(enc1), key.charAt(enc2), key.charAt(enc3), key.charAt(enc4));
  } while (index < text.length);
  return output.join('');
}

async function requireSession(request, env) {
  const token = parseCookies(request.headers.get('cookie') || '')[SESSION_COOKIE];
  if (!token) throw httpError(401, '会话不存在，请刷新验证码后重新登录');
  try {
    const state = await decryptSession(token, env);
    if (!state?.exp || state.exp < Date.now() || !state.cookies) throw new Error('expired');
    return state;
  } catch {
    throw httpError(401, '会话已过期，请重新登录');
  }
}

async function encryptSession(value, env) {
  const key = await sessionKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: SESSION_AAD }, key, plaintext);
  const combined = new Uint8Array(iv.length + encrypted.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(encrypted), iv.length);
  return bytesToBase64Url(combined);
}

async function decryptSession(token, env) {
  const bytes = base64UrlToBytes(token);
  if (bytes.length < 29) throw new Error('invalid session');
  const iv = bytes.slice(0, 12);
  const ciphertext = bytes.slice(12);
  const key = await sessionKey(env);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: SESSION_AAD }, key, ciphertext);
  return JSON.parse(new TextDecoder().decode(decrypted));
}

async function sessionKey(env) {
  const hex = String(env.SESSION_SECRET || '').trim();
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw httpError(500, 'SESSION_SECRET 必须是 64 位十六进制密钥');
  const bytes = new Uint8Array(hex.match(/../g).map(value => parseInt(value, 16)));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function getSetCookieValues(headers) {
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const raw = headers.get('set-cookie');
  return raw ? raw.split(/,(?=\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+=)/) : [];
}

function mergeResponseCookies(jar, headers) {
  for (const cookie of getSetCookieValues(headers)) {
    const pair = cookie.split(';', 1)[0];
    const separator = pair.indexOf('=');
    if (separator <= 0) continue;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (/max-age=0|expires=Thu, 01 Jan 1970/i.test(cookie)) delete jar[name];
    else jar[name] = value;
  }
}

function serializeCookieJar(jar) {
  return Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; ');
}

function parseCookies(header) {
  const out = {};
  for (const pair of header.split(';')) {
    const separator = pair.indexOf('=');
    if (separator > 0) out[pair.slice(0, separator).trim()] = pair.slice(separator + 1).trim();
  }
  return out;
}

function sessionCookie(token, request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/api; HttpOnly${secure}; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}`;
}

function clearSessionCookie(request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=; Path=/api; HttpOnly${secure}; SameSite=Strict; Max-Age=0`;
}

function upstreamOrigin(env) {
  const origin = String(env.UPSTREAM_ORIGIN || DEFAULT_UPSTREAM).replace(/\/$/, '');
  const parsed = new URL(origin);
  if (parsed.protocol !== 'https:') throw httpError(500, 'UPSTREAM_ORIGIN 必须使用 HTTPS');
  return parsed.origin;
}

function assertSameOrigin(request) {
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) throw httpError(403, '请求来源无效');
}

async function readJson(request, maxBytes = 4096) {
  try {
    const length = Number(request.headers.get('content-length') || 0);
    if (length > maxBytes) throw httpError(413, '请求内容过大');
    return await request.json();
  } catch (error) {
    if (error?.status) throw error;
    throw httpError(400, '请求格式无效');
  }
}

function validateText(value, label, min, max) {
  const text = String(value || '').trim();
  if (text.length < min || text.length > max) throw httpError(400, `${label}格式无效`);
  return text;
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  const headers = new Headers(extraHeaders);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store, max-age=0');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(JSON.stringify(data), { status, headers });
}

function httpError(status, message, expose = true) {
  const error = new Error(message);
  error.status = status;
  error.expose = expose;
  return error;
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}
