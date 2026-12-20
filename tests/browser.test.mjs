import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('../public', import.meta.url)));
const port = 9877;
const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'grade-dump-test-'));

const tables = [
  ['2024-2025-1', '高等数学', '88', '3', '3.8'],
  ['2024-2025-2', '大学物理', '92', '4', '4.2']
].map(([term, name, score, credit, gpa]) => `<table id="dataList"><tr><th>开课学期</th><th>课程编号</th><th>课程名称</th><th>成绩</th><th>学分</th><th>绩点</th></tr><tr><td>${term}</td><td>C001</td><td>${name}</td><td>${score}</td><td>${credit}</td><td>${gpa}</td></tr></table>`);

// Reproduce the desktop case: one cached account, older local grades and no login.
const cachedDesktop = `<script>
  const scope='a'.repeat(64);
  localStorage.setItem('xaut-active-cache-scope',scope);
  localStorage.setItem('xaut-grade-dashboard-v2',JSON.stringify([{name:'旧版课程'}]));
  localStorage.setItem('xaut-dashboard-cache-v1:'+scope,JSON.stringify({
    expiresAt:Date.now()+86400000,grades:[
      {name:'缓存课程',year:'2025-2026',term:'1',credit:1,score:'88',nature:'必修'},
      {name:'大学物理',year:'2025-2026',term:'2',credit:2,score:'100',nature:'选修'}
    ]
  }));
</script>`;
const injectedTest = `<script>
(()=>{
  const RealDate=Date,fixedNow='2026-09-24T08:30:00+08:00';window.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[fixedNow]))}static now(){return new RealDate(fixedNow).getTime()}static parse(value){return RealDate.parse(value)}static UTC(...args){return RealDate.UTC(...args)}};
  const result=document.createElement('pre');result.id='browser-test-result';document.body.appendChild(result);
  const q=s=>document.querySelector(s),menu=q('#moreActions'),desktop=location.search==='?cached';
  const visible=s=>Boolean(q(s)?.getClientRects().length&&q(s).checkVisibility({visibilityProperty:true,opacityProperty:true}));
  const check=(ok,label)=>{if(!ok)throw new Error(label)};
  try{
    check((innerWidth>980)===desktop,'wrong viewport');
    check(!q('#heroSection')&&visible('#loginBtn')&&visible('#moreActions summary'),'compact header');
    check(!visible('#settingsBtn')&&!visible('#legacyButton')&&!visible('#logoutBtn')&&!visible('#retryGradesBtn'),'initial actions');
    q('#moreActions summary').click();
    check(visible('#settingsBtn')&&visible('#moreActions a[href="privacy.html"]')&&!visible('#logoutBtn'),'signed-out menu');
    check(visible('#legacyButton')===desktop&&visible('#importBtn')===!desktop,'conditional menu items');
    q('#settingsBtn').click();check(visible('#settingsModal'),'settings modal');q('[data-close="settingsModal"]').click();
    if(!desktop&&!menu.open)q('#moreActions summary').click();
    const importAction=desktop?'#sideImport':'#importBtn';
    check(visible(importAction),'missing import');q(importAction).click();
    check(visible('#importModal'),'import modal');q('[data-close="importModal"]').click();menu.open=false;
    if(desktop){
      check(q('#gradeBody').textContent.includes('缓存课程')&&!visible('#retryGradesBtn'),'cached grades');
      const search=value=>{q('#searchInput').value=value;q('#searchInput').dispatchEvent(new Event('input',{bubbles:true}))};
      search('物理');
      check(q('#gradeBody').rows.length===1&&q('#gradeBody .course').textContent.includes('大学物理'),'filter by course');
      search('无此课程');
      check(visible('#emptyState')&&q('#emptyState').innerText.includes('未找到'),'distinct empty search');
      q('#resetBtn').click();
      check(!q('#searchInput').value&&!visible('#emptyState')&&q('#gradeBody').rows.length===2,'reset grade filters');
      check(visible('#sortScore'),'score sort button');
      const directions=new Set();
      for(let i=0;i<2;i++){
        q('#sortScore').click();
        const direction=q('#sortScore').closest('th').getAttribute('aria-sort');
        const scores=[...document.querySelectorAll('#gradeBody .score')].map(cell=>cell.textContent.trim()).join(',');
        check(scores===({ascending:'88,100',descending:'100,88'})[direction],'numeric score sort and aria-sort');
        directions.add(direction);
      }
      check(directions.size===2,'score sort toggles');
      q('main').style.minHeight='200vh';
      const firstNav=q('.sidebar .nav-item'),initialTop=firstNav.getBoundingClientRect().top;
      window.scrollTo({top:400,behavior:'instant'});
      const headerBottom=q('.topbar').getBoundingClientRect().bottom,nav=firstNav.getBoundingClientRect();
      check(window.scrollY>0&&Math.abs(q('.sidebar').getBoundingClientRect().top-headerBottom)<1,'sidebar below header');
      check(Math.abs(nav.top-initialTop)<1&&nav.top>=headerBottom&&nav.bottom<=innerHeight,'sidebar navigation stays visible');
      result.textContent='PASS|desktop';return;
    }
  }catch(error){result.textContent='FAIL|'+error.message;return}
  window.Tesseract={createWorker:async()=>({setParameters:async()=>{},recognize:async image=>{document.body.dataset.ocrInputType=image.tagName;return{data:{text:'ABCD',confidence:99}}}})};
  document.querySelector('#loginBtn').click();
  document.querySelector('#loginAccount').value='20250001';
  document.querySelector('#loginPassword').value='secret';
  let captchaAttempts=0;const captchaTimer=setInterval(()=>{const value=document.querySelector('#loginCaptcha').value;if(value==='abcd'){clearInterval(captchaTimer);document.body.dataset.ocrValue=value;document.querySelector('#directLoginForm').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))}else if(++captchaAttempts>50){clearInterval(captchaTimer);result.textContent='FAIL|ocr='+value}},20);
  let attempts=0;
  const timer=setInterval(()=>{
    const rows=document.querySelectorAll('#gradeBody tr').length;
    const scheduleRows=document.querySelectorAll('#scheduleTableWrap .schedule-table tr').length,weekCards=document.querySelectorAll('#weekDayGrid .week-course-card').length,planRows=document.querySelectorAll('#planBody tr').length,examRows=document.querySelectorAll('#examBody tr').length;
    if(rows===2&&scheduleRows===2&&weekCards===3&&planRows===3&&examRows===2){
      clearInterval(timer);
      for(const selector of ['#gradeBody tr .course','#gradeBody tr .score']){
        const rect=q(selector)?.getBoundingClientRect();
        if(!visible(selector)||rect.left<0||rect.right>document.documentElement.clientWidth){
          result.textContent='FAIL|mobile grade outside viewport: '+selector;return;
        }
      }
      document.querySelector('.mobile-nav [data-view="schedule"]').click();
      const scheduleDisplay=getComputedStyle(document.querySelector('#scheduleView')).display;
      const cards=[...document.querySelectorAll('.course-card')],visibleCards=cards.filter(card=>!card.hidden).length,sameCourseColor=cards[0].style.getPropertyValue('--course')===cards[2].style.getPropertyValue('--course'),notesText=document.querySelector('#scheduleNotes').textContent,courseNames=cards.map(card=>card.querySelector('.course-name').textContent);
      URL.createObjectURL=()=> 'blob:test';URL.revokeObjectURL=()=>{};HTMLAnchorElement.prototype.click=function(){document.body.dataset.icsDownload=this.download};document.querySelector('#scheduleWeekOne').value='2025-03-03';document.querySelector('#scheduleIcsBtn').click();
      document.querySelector('[data-schedule-mode="week"]').click();
      const weeklyValues=[document.querySelector('#scheduleWeekPane').hidden,document.querySelector('#scheduleSemesterPane').hidden,document.querySelector('#currentCourseName').textContent,document.querySelector('#nextCourseName').textContent,document.querySelectorAll('#todayCourseList .week-course-card').length,document.querySelectorAll('#weekDayGrid .week-day').length,document.querySelector('#weekCourseCount').textContent,document.querySelector('#weekScheduleTitle').textContent,document.querySelector('#weekScheduleNote').textContent];
      document.querySelector('.mobile-nav [data-view="plan"]').click();
      const planValues=[getComputedStyle(document.querySelector('#planView')).display,planRows,document.querySelectorAll('#planBody .plan-progress.done').length,document.querySelector('#planCourseCount').textContent,document.querySelector('#planTotalCredits').textContent,document.querySelector('#planStatus').textContent];
      document.querySelector('.mobile-nav [data-view="exams"]').click();
      const cache=JSON.parse(localStorage.getItem('xaut-dashboard-cache-v1:'+localStorage.getItem('xaut-active-cache-scope'))||'null'),examValues=[getComputedStyle(document.querySelector('#examView')).display,examRows,document.querySelector('#examCount').textContent,document.querySelector('#nextExamName').textContent,document.querySelector('#nextExamTime').textContent,document.querySelector('#nextExamCountdown').textContent,document.querySelector('#examStatus').textContent,document.querySelectorAll('#examTerm option').length,document.querySelector('#examReminderBtn')!==null,cache?.days===7,cache?.examItems?.length===2,cache?.weekScheduleEvents?.length===3];
      document.querySelector('.mobile-nav [data-view="analysis"]').click();
      const values=[rows,document.querySelectorAll('#yearFilter option').length,getComputedStyle(document.querySelector('.mobile-nav')).display,scheduleDisplay,scheduleRows,cards.length,visibleCards,sameCourseColor,courseNames.includes('大学物理(上)'),courseNames.includes('人工智能探秘'),!courseNames.includes('未命名课程'),document.querySelectorAll('.two-courses .course-card').length===2,document.querySelectorAll('.single-course .course-card').length===1,document.querySelector('.course-switcher')===null,document.body.dataset.icsDownload?.endsWith('.ics'),document.querySelector('#scheduleWeekOne').value==='2025-03-03',notesText.includes('电子CAE综合实训 · 李老师'),!notesText.includes('有课表课程'),document.querySelector('#scheduleExportBtn')!==null,...weeklyValues,...planValues,...examValues,getComputedStyle(document.querySelector('#analysisView')).display,document.querySelectorAll('#analysisBody tr').length,document.documentElement.scrollWidth<=window.innerWidth,document.body.dataset.ocrValue==='abcd',document.body.dataset.ocrInputType==='CANVAS'];
      if(!visible('#loginBtn')||visible('#logoutBtn')||visible('#retryGradesBtn')){result.textContent='FAIL|signed-in actions';return}
      q('#moreActions summary').click();
      if(!visible('#logoutBtn')||visible('#legacyButton')){result.textContent='FAIL|signed-in menu';return}
      q('#logoutBtn').click();
      setTimeout(async()=>{
        values.push(document.querySelector('#loginBtn').hidden,document.querySelector('#logoutBtn').hidden);
        const captchaImg=q('#loginCaptchaImg'),nativeFetch=window.fetch;
        let mode='broken',captchaChanges=0,examRequests=0,gradeRequests=0;
        const src=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');
        Object.defineProperty(captchaImg,'src',{get(){return src.get.call(this)},set(v){captchaChanges++;src.set.call(this,v)}});
        window.fetch=(url,opts)=>{
          if(url==='/api/grades'){
            gradeRequests++;
            if(mode==='broken')return Promise.resolve(Response.json({ok:false,error:'成绩结构不匹配（GRADE_STRUCTURE）'},{status:502}));
            if(mode==='empty')return Promise.resolve(Response.json({ok:true,pages:[],terms:[],empty:true}));
            if(mode==='expired')return Promise.resolve(Response.json({ok:false,error:'会话已过期'},{status:401}));
          }
          if(url==='/api/exams')examRequests++;
          return nativeFetch(url,opts);
        };
        async function login(account){q('#loginAccount').value=account;q('#loginPassword').value='mock';q('#loginCaptcha').value='1234';await q('#directLoginForm').onsubmit({preventDefault(){}})}
        try{
          check(visible('#loginBtn')&&!visible('#logoutBtn')&&!visible('#retryGradesBtn'),'signed-out actions');
          await login('20250001');
          check(visible('#retryGradesBtn'),'missing retry after grade failure');
          const preserved=q('#gradeBody').rows.length===2&&examRequests===1&&!q('#retryGradesBtn').hidden&&!q('#logoutBtn').hidden&&q('#authStatus').textContent.includes('GRADE_STRUCTURE');
          mode='healthy';await q('#retryGradesBtn').onclick();
          check(!visible('#retryGradesBtn'),'retry still visible after recovery');
          const retried=gradeRequests===2&&examRequests===1&&q('#retryGradesBtn').hidden&&captchaChanges===0;
          await q('#logoutBtn').onclick();mode='empty';
          const oldScope='f'.repeat(64),oldCache='xaut-dashboard-cache-v1:'+oldScope,oldGrades='xaut-grade-dashboard-v2:'+oldScope;
          localStorage.setItem(oldCache,JSON.stringify({expiresAt:Date.now()-1,grades:[]}));
          localStorage.setItem(oldGrades,JSON.stringify([{name:'过期的教务成绩',officialUntil:Date.now()-1},{name:'手动导入'}]));
          await login('20259999');
          const isolatedEmpty=q('#gradeBody').rows.length===0&&q('#authStatus').textContent.includes('暂无已发布成绩')&&q('#retryGradesBtn').hidden&&!q('#logoutBtn').hidden&&examRequests===2&&!localStorage.getItem(oldCache)&&JSON.parse(localStorage.getItem(oldGrades)).length===1;
          mode='expired';q('#loginBtn').click();await new Promise(resolve=>setTimeout(resolve,40));
          check(visible('#loginBtn')&&!visible('#retryGradesBtn')&&gradeRequests===4,'expired session handling');
          const expired=q('#logoutBtn').hidden&&!q('#loginBtn').hidden&&captchaChanges===0;
          values.push(preserved,retried,isolatedEmpty,expired);result.textContent='PASS|'+values.join('|');
        }catch(error){result.textContent='FAIL|'+error.message}
      },150);
    }else if(++attempts>40){clearInterval(timer);result.textContent='FAIL|rows='+rows+'|progress='+document.querySelector('#loginProgress').textContent}
  },100);
})();
</script>`;

const server = http.createServer(async (req, res) => {
  if (req.url.startsWith('/api/captcha')) {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="132" height="42"><rect width="100%" height="100%" fill="#eef2ff"/><text x="35" y="27" font-size="18">ABCD</text></svg>');
    return;
  }
  if (req.url === '/api/login' && req.method === 'POST') {
    for await (const _chunk of req) { /* consume without logging credentials */ }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === '/api/grades') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, terms: ['2024-2025-1', '2024-2025-2'], pages: tables.map((table, index) => ({ term: `2024-2025-${index + 1}`, table })) }));
    return;
  }
  if (req.url.startsWith('/api/schedule')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, terms: ['2024-2025-1', '2024-2025-2'], selectedTerm: '2024-2025-2', tables: [], page: '<html><body><table id="timetable"><tr><th>节次</th><th>星期一</th><th>星期二</th></tr><tr><th>第一大节<br>(01,02小节)<br>08:00-09:50</th><td><input type="hidden" name="jx0415zbdiv_1" value="slot-1"><input type="hidden" name="jx0415zbdiv_2" value="slot-2"><div id="slot-1" class="kbcontent1">大学物理(上)<br><font title="周次(节次)">1-12(周)</font><br><font title="教室">综南224</font><br>----------------------<br><font>人工智能探秘</font><br><font title="周次(节次)">13-16(周)</font><br><font title="教室">综南217</font></div><div id="slot-2" class="kbcontent"><div class="item-box"></div><font>大学物理(上)</font><br><font title="教师">解光勇</font><br><font title="周次(节次)">1-12(周)[01-02节]</font><br><font title="教室">综南224</font><br><font name="tzdbh" title="通知单编号">通知单编号：202520262004726</font><br><font name="ktmcstr" title="班级">班级：电子H班</font><br>---------------------<br><font>人工智能探秘</font><br><font title="教师">石伟伟</font><br><font title="周次(节次)">13-16(周)[01-02节]</font><br><font title="教室">综南217</font><br><font name="tzdbh" title="通知单编号">通知单编号：202520262002820</font></div><div class="kbcontent">&nbsp;</div></td><td><div class="kbcontent"><font>大学物理(上)</font><br><font title="教师">解光勇</font><br><font title="周次(节次)">1-12(周)[01-02节]</font><br><font title="教室">综南225</font></div><div class="kbcontent">&nbsp;</div></td></tr><tr><th>备注：</th><td colspan="2">工程训练D 1-10周</td></tr></table><table id="dataTables"><tr><th colspan="9">无课表课程</th></tr><tr><th>序号</th><th>上课班级</th><th>课程编号</th><th>课程名称</th><th>授课教师</th><th>排课人数</th><th>选课人数</th><th>课程属性</th><th>课程性质</th></tr><tr><th>1</th><td>电子H班</td><td>22111150</td><td>电子CAE综合实训</td><td>李老师</td><td>81</td><td>87</td><td>专业课</td><td>必修课</td></tr></table><table id="dataTables2"><tr><th>有课表课程</th></tr><tr><td>这里不应显示</td></tr></table></body></html>' }));
    return;
  }
  if (req.url === '/api/week-schedule') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, selectedDate: '2026-09-24', currentWeek: 4, totalWeeks: 26, dates: ['2026-09-21','2026-09-22','2026-09-23','2026-09-24','2026-09-25','2026-09-26','2026-09-27'], note: '创新创业实训 赵老师 4-14周', events: [
      { name: '大学物理(下)', teacher: '解光勇', room: '综南220', weeks: '第1-14周', sections: '01-02节', dayIndex: 0, date: '2026-09-21', startTime: '08:00', endTime: '09:50' },
      { name: '概率论与数理统计', teacher: '肖燕婷', room: '综南220', weeks: '第2-12周', sections: '01-02节', dayIndex: 3, date: '2026-09-24', startTime: '00:00', endTime: '23:59' },
      { name: '模拟电子技术', teacher: '谌娟', room: '综南220', weeks: '第2-15周', sections: '03-04节', dayIndex: 4, date: '2026-09-25', startTime: '10:10', endTime: '12:00' }
    ] }));
    return;
  }
  if (req.url === '/api/plan') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, items: [
      { index: 1, term: '2024-2025-1', code: 'C001', name: '高等数学', department: '理学院', credit: 3, hours: 48, assessment: '考试', attribute: '公共基础课', nature: '必修课', exam: '是' },
      { index: 2, term: '2025-2026-1', code: 'C002', name: '模拟电子技术', department: '自动化学院', credit: 4, hours: 64, assessment: '考试', attribute: '专业课', nature: '必修课', exam: '是' },
      { index: 3, term: '2025-2026-2', code: 'C003', name: '集成电路可靠性', department: '自动化学院', credit: 2, hours: 32, assessment: '考查', attribute: '选修课', nature: '院级选修课', exam: '是' }
    ] }));
    return;
  }
  if (req.url.startsWith('/api/exams')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, terms: ['2025-2026-1', '2025-2026-2'], selectedTerm: '2025-2026-2', count: 2, items: [
      { term: '2025-2026-2', code: 'C010', name: '高等数学', timeText: '2026-10-03 08:30~10:30', date: '2026-10-03', startTime: '08:30', endTime: '10:30', room: '综南224', campus: '金花校区', teacher: '王老师', seat: '18', session: '第1场', type: '期末考试', note: '' },
      { term: '2025-2026-2', code: 'C011', name: '模拟电子技术', timeText: '2026-11-15 14:00~16:00', date: '2026-11-15', startTime: '14:00', endTime: '16:00', room: '综南323', campus: '金花校区', teacher: '谌娟', seat: '26', session: '第2场', type: '期末考试', note: '' }
    ] }));
    return;
  }
  if (req.url === '/api/logout' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === '/' || req.url === '/index.html' || req.url === '/?cached') {
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8')
      .replace('</head>', (req.url === '/?cached' ? cachedDesktop : '') + '</head>')
      .replace('</body>', `${injectedTest}</body>`);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  res.writeHead(404); res.end('Not found');
});

await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));

async function runBrowser(width, query = '') {
  const chrome = spawn(chromePath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-gpu-sandbox', '--disable-software-rasterizer',
    '--disable-gpu-compositing', '--disable-gpu-shader-disk-cache', '--disable-crash-reporter', '--disable-breakpad',
    '--disable-features=SkiaGraphite,Vulkan,DawnGraphiteCache,UseSkiaRenderer', '--no-first-run',
    `--user-data-dir=${path.join(profile, String(width))}`, `--window-size=${width},844`,
    '--virtual-time-budget=6000', '--dump-dom', `http://127.0.0.1:${port}/${query}`
  ], { windowsHide: true });
  let output = '', errors = '';
  chrome.stdout.setEncoding('utf8');
  chrome.stderr.setEncoding('utf8');
  chrome.stdout.on('data', chunk => { output += chunk; });
  chrome.stderr.on('data', chunk => { errors += chunk; });
  const exitCode = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { chrome.kill('SIGKILL'); reject(new Error('Chrome browser test timed out')); }, 15000);
    chrome.on('close', code => { clearTimeout(timeout); resolve(code); });
    chrome.on('error', reject);
  });
  assert.equal(exitCode, 0, errors);
  const match = output.match(/<pre id="browser-test-result">([^<]+)<\/pre>/);
  assert.ok(match, `Browser test did not produce a result\n${errors}\n${output.slice(0, 1000)}`);
  return match[1];
}

try {
  assert.equal(await runBrowser(1280, '?cached'), 'PASS|desktop');
  const mobile = await runBrowser(390);
  assert.equal(mobile, 'PASS|2|2|flex|block|2|3|3|true|true|true|true|true|true|true|true|true|true|true|true|false|true|概率论与数理统计|模拟电子技术|1|7|3 节课|第 4 周课表|备注：创新创业实训 赵老师 4-14周|block|3|1|3|9.0|已获取 3 门计划课程|block|2|2|高等数学|2026-10-03 08:30–10:30|9 天 0 小时|已获取 2 门考试|2|true|true|true|true|block|2|true|true|true|false|true|true|true|true|true');
  console.log('Browser tests passed: grades, cached dashboard, semester and weekly schedules, exams, training plan, current/next course, exports, mobile navigation');
} finally {
  server.closeAllConnections?.();
  server.close();
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
      break;
    } catch (error) {
      if (error.code !== 'EBUSY' || attempt === 4) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
}
