// 用 Playwright 在模拟页面上跑油猴脚本，检查导出的 Markdown 结构。
// 用法：npm test        （或 node tests/run.js）
// 指定别的脚本版本：SCRIPT=path/to/other.user.js node tests/run.js
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const SCRIPT = fs.readFileSync(
  process.env.SCRIPT || path.join(ROOT, 'ai-chat-to-markdown.user.js'),
  'utf8'
);
const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

/* ---------- 读不压缩的 zip（脚本只写这种） ---------- */

function unzip(buf) {
  const files = {};
  for (let p = 0; buf.readUInt32LE(p) === 0x04034b50;) {
    const size = buf.readUInt32LE(p + 18);
    const nameLen = buf.readUInt16LE(p + 26);
    const extra = buf.readUInt16LE(p + 28);
    const name = buf.slice(p + 30, p + 30 + nameLen).toString('utf8');
    const start = p + 30 + nameLen + extra;
    files[name] = buf.slice(start, start + size);
    p = start + size;
  }
  return files;
}

/* ---------- 从导出的 Markdown 里拆出结构 ---------- */

function parse(md) {
  const title = (md.match(/^# (.+)$/m) || [])[1];
  const body = md.split(/^## 备注$/m)[0];
  const turns = body.split(/^## 第 \d+ 轮$/m).slice(1).map((t) => {
    const user = t.match(/\*\*User：\*\*\n\n([\s\S]*?)(?=\n\*\*\w+：\*\*|\n---\n|$)/);
    const ai = t.match(/\*\*(Claude|ChatGPT|Gemini|Grok)：\*\*\n\n([\s\S]*?)(?=\n---\n|$)/);
    return {
      user: user ? user[1].trim() : null,
      ai: ai ? ai[2].trim() : null,
    };
  });
  return { title, turns };
}

/* ---------- 测试用例 ---------- */

const claudeChatCheck = (md, { title, turns }) => {
  assert.strictEqual(title, '普通会话');
  assert.strictEqual(turns.length, 2);
  assert.strictEqual(turns[0].user, '> *[附件：图片或文件，未随文本导出]*\n\n解释这份文件');
  assert.match(turns[0].ai, /这是 \*\*回答\*\*。/);
  assert.match(turns[0].ai, /```python\nprint\(1\)\n```/);
  assert.strictEqual(turns[1].user, '> *[附件：图片或文件，未随文本导出]*');
  assert.strictEqual(turns[1].ai, '看到了图片。');
  assert.doesNotMatch(md, /尚未发送|草稿|侧栏|分享快照/);
};

// 45 轮按顺序一轮不缺；第 20 轮用户只发了图片
const historyCheck = (md, { turns }) => {
  assert.strictEqual(turns.length, 45, '45 轮一轮不缺');
  turns.forEach((t, i) => {
    const n = i + 1;
    assert.strictEqual(t.user, n === 20 ? '> *[附件：图片或文件，未随文本导出]*' : `Question ${n}`, `第 ${n} 轮用户`);
    assert.strictEqual(t.ai, `Answer ${n}`, `第 ${n} 轮 AI`);
  });
};

const CASES = [
  {
    name: 'Claude 虚拟列表多条无 ID 纯附件消息（卸载重挂）',
    url: 'https://claude.ai/chat/virtual-attachments',
    html: fixture('claude-virtual-attachments.html'),
    timeout: 120000,
    check(md, { turns }) {
      assert.strictEqual(turns.length, 30);
      turns.forEach((t, i) => {
        assert.strictEqual(t.user, i % 3 === 0
          ? '> *[附件：图片或文件，未随文本导出]*' : `Question ${i + 1}`);
        assert.strictEqual(t.ai, `Answer ${i + 1}`);
      });
    },
  },
  {
    name: 'Claude 虚拟列表（60 条消息，只挂载视口附近）',
    url: 'https://claude.ai/chat/virtual-test',
    html: fixture('claude-virtual.html'),
    timeout: 120000,
    async before(page) {
      assert.ok(await page.locator('[data-message-id]').count() < 20);
    },
    check(md, { turns }) {
      assert.strictEqual(turns.length, 30);
      turns.forEach((t, i) => {
        assert.strictEqual(t.user, `Question ${i + 1}`);
        assert.strictEqual(t.ai, `Answer ${i + 1}`);
      });
    },
  },
  {
    name: 'Claude 普通会话（标题、正文、附件、输入框隔离）',
    url: 'https://claude.ai/chat/chat-test',
    html: fixture('claude-chat.html'),
    diag: { user: 2, ai: 2 },
    check: claudeChatCheck,
  },
  {
    name: 'Claude 从首页无刷新进入会话，再返回首页',
    url: 'https://claude.ai/new',
    html: fixture('claude-chat.html'),
    async afterInject(page) {
      assert.strictEqual(await page.locator('#ai2md-tab').count(), 0);
      await page.evaluate(() => history.pushState({}, '', '/chat/chat-test'));
      await page.locator('#ai2md-tab').waitFor({ state: 'visible' });
      await page.evaluate(() => history.pushState({}, '', '/new'));
      await page.locator('#ai2md-tab').waitFor({ state: 'hidden' });
      await page.evaluate(() => history.pushState({}, '', '/chat/chat-test'));
    },
    check: claudeChatCheck,
  },
  {
    name: 'Claude 分享页',
    url: 'https://claude.ai/share/test-123',
    html: fixture('claude-share.html'),
    check(md, { title, turns }) {
      assert.strictEqual(title, '勾股定理小测验');
      assert.strictEqual(turns.length, 2);
      assert.match(md, /参与者\*\*：User \/ Claude/);
      assert.match(turns[0].user, /^> \*\[附件：分享快照中未显示\]\*/);
      assert.match(turns[0].user, /什么是勾股定理？/);
      assert.doesNotMatch(turns[0].user, /notes\.pdf/, '附件名不应进正文');
      assert.match(turns[0].ai, /^\*（Used 2 tools）\*/, '工具调用应压成开头的斜体小注');
      assert.match(turns[0].ai, /\$a\^2\+b\^2=c\^2\$/, '行内公式');
      assert.match(turns[0].ai, /\$\$\nc=\\sqrt\{a\^2\+b\^2\}\n\$\$/, '块级公式');
      assert.match(turns[0].ai, /```python\nprint\(3\*\*2 \+ 4\*\*2\)\n```/);
      assert.match(turns[0].ai, /\| a \| b \| c \|\n\| --- \| --- \| --- \|\n\| 3 \| 4 \| 5 \|/);
      assert.doesNotMatch(md, /Shared by|^Copy$/m, '界面提示行应被剔除');
      assert.match(turns[1].ai, /不客气，\*\*加油\*\*！/);
      assert.match(turns[1].ai, /- 第一点\n  - 子项\n- 第二点/, '嵌套列表');
    },
  },
  {
    name: 'Claude 分享页（中文界面，只发附件的消息、附件与文字并排）',
    url: 'https://claude.ai/share/attach-test',
    html: fixture('claude-share-attach.html'),
    diag: { user: 4, ai: 4 },
    promptAnswer: '复试与试岗准备',
    check(md, { title, turns }, { prompts, fname }) {
      assert.strictEqual(prompts.length, 1, '页面没有标题时应弹窗确认一次');
      assert.strictEqual(prompts[0].defaultValue, '你看看这份简历', '建议标题是第一条有文字的用户消息');
      assert.strictEqual(title, '复试与试岗准备', '用用户填写的标题');
      assert.match(fname, /-Claude-复试与试岗准备\.md$/, '文件名也用用户填写的标题');
      assert.strictEqual(turns.length, 4, '只发附件的那条也要算一轮');
      assert.strictEqual(turns[0].user, '> *[附件：分享快照中未显示]*', '只发附件的消息只留附件标注');
      assert.match(turns[0].ai, /^### 复试科目：选初中数理/);
      assert.strictEqual(turns[1].user, '> *[附件：分享快照中未显示]*\n\n你看看这份简历', '和文字并排的附件也要标注');
      assert.strictEqual(turns[1].ai, '*（已使用 4 个工具）*\n\n简历整体不错。');
      assert.strictEqual(turns[2].user, '能找到真题吗');
      assert.strictEqual(turns[2].ai, '*（已搜索网页）*\n\n能找到，不用下载。');
      assert.strictEqual(turns[3].user, '搜索网页需要注意什么？', '用户消息不套用工具提示规则');
      assert.strictEqual(turns[3].ai, '*（思考了 1m 28s）*\n\n已使用工具前先想清楚要查什么。\n\n思考了很久之后再搜，效果更好。', '只认完整的短标签，正文句子要保留');
      assert.doesNotMatch(md, /共享时会隐藏文件|由 Test User 分享/);
    },
  },
  {
    name: 'ChatGPT 静态页',
    url: 'https://chatgpt.com/c/static-test',
    html: fixture('chatgpt-static.html'),
    check(md, { title, turns }) {
      assert.strictEqual(title, 'Static Test');
      assert.strictEqual(turns.length, 2);
      assert.strictEqual(turns[0].user, 'Hello there');
      assert.strictEqual(turns[0].ai, '*（Thought for 5 seconds）*\n\nGeneral *Kenobi*.');
      assert.doesNotMatch(md, /You said|ChatGPT said/);
      assert.strictEqual(turns[1].ai, 'Second answer with `code`.');
    },
  },
  {
    name: 'ChatGPT 虚拟列表（60 条消息，只挂载视口附近）',
    url: 'https://chatgpt.com/c/virtual-test',
    html: fixture('chatgpt-virtual.html'),
    timeout: 120000,
    async before(page) {
      const n = await page.evaluate(() => document.querySelectorAll('[data-message-author-role]').length);
      assert.ok(n < 20, `模拟页应只挂载一部分消息，实际挂载了 ${n} 条`);
    },
    check(md, { turns }) {
      assert.strictEqual(turns.length, 30, '30 轮一轮不缺');
      turns.forEach((t, i) => {
        assert.strictEqual(t.user, `Question ${i + 1}`, `第 ${i + 1} 轮用户`);
        assert.strictEqual(t.ai, `Answer ${i + 1}`, `第 ${i + 1} 轮 AI`);
      });
    },
  },
  {
    name: '导出进行中点诊断：菜单保持打开，进度不被锁死',
    url: 'https://chatgpt.com/c/virtual-test',
    html: fixture('chatgpt-virtual.html'),
    timeout: 120000,
    async duringExport(page) {
      const [dl] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#ai2md-diag').click(),
      ]);
      const dump = JSON.parse(fs.readFileSync(await dl.path(), 'utf8'));
      assert.strictEqual(dump.adapter, 'chatgpt');
      assert.ok(dump.scroll && dump.scroll.scrollHeight > 0, '诊断里有滚动区状态');
      assert.ok('lastExport' in dump, '诊断里有最近一次导出的顶部加载记录（刚开始导出时可能还是空的）');
      const panel = page.locator('#ai2md-panel');
      assert.strictEqual(await panel.isVisible(), true, '导出进行中点诊断，菜单不应收起');
      assert.match(await page.locator('#ai2md-export').textContent(), /已收集|加载/, '进度文字还在');
      await page.locator('#ai2md-tab').click();
      assert.strictEqual(await panel.isVisible(), true, '导出进行中点标签，菜单仍应开着');
      await page.keyboard.press('Escape');
      assert.strictEqual(await panel.isVisible(), true, '导出进行中按 Esc，菜单仍应开着');
    },
    check(md, { turns }) {
      assert.strictEqual(turns.length, 30, '诊断没有打断导出');
    },
  },
  {
    name: 'ChatGPT 登录态新界面（无角色标记、倒序滚动、内容延迟出现、旧会话残留在页面里）',
    url: 'https://chatgpt.com/c/app-shell-test',
    html: fixture('chatgpt-app-shell.html'),
    timeout: 120000,
    async before(page) {
      const n = await page.evaluate(() => document.querySelectorAll('#active-thread [data-content-search-unit-key]').length);
      assert.strictEqual(n, 0, '点导出时会话还没加载出来，脚本应等待而不是直接报错');
    },
    check(md, { title, turns }) {
      assert.strictEqual(title, 'App Shell Test');
      assert.strictEqual(turns.length, 20, '20 轮一轮不缺');
      turns.forEach((t, i) => {
        const n = i + 1;
        assert.strictEqual(t.user, `Question ${n}`, `第 ${n} 轮用户`);
        if (n === 1) {
          assert.strictEqual(t.ai, '*（思考了 11s）*\n\nAnswer 1 with **bold** and `code`.\n\n- item one\n- item two');
        } else if (n === 2) {
          assert.strictEqual(t.ai, '先查一下资料。\n\nAnswer 2', '一个 AI 单元里的多条消息都要导出');
        } else if (n % 3 === 1) {
          assert.strictEqual(t.ai, `*（思考了 ${10 + n}s）*\n\nAnswer ${n}`, `第 ${n} 轮思考小注`);
        } else {
          assert.strictEqual(t.ai, `Answer ${n}`, `第 ${n} 轮 AI`);
        }
      });
      assert.doesNotMatch(md, /你说|ChatGPT 说|^复制$|每日关注简报|9月24日/m, '读屏标题、按钮、侧边栏、日期分隔不应进正文');
      assert.doesNotMatch(md, /previous chat/, '藏在页面里的上一个会话不应混进来');
    },
  },
  {
    name: 'ChatGPT 超长会话：滚到顶后分批慢慢加载更早的消息，不用手动先拉到顶',
    url: 'https://chatgpt.com/c/history-test',
    html: fixture('chatgpt-history.html'),
    timeout: 120000,
    async before(page) {
      const n = await page.evaluate(() => document.querySelectorAll('[data-content-search-unit-key]').length);
      assert.ok(n < 20, `打开时应只有最近几轮，实际 ${n} 个单元`);
    },
    check: historyCheck,
  },
  {
    name: 'ChatGPT 超长会话：更早的消息在往下收集途中才到，轮次号整体后移，要从头再收一遍',
    url: 'https://chatgpt.com/c/history-test?late',
    html: fixture('chatgpt-history.html'),
    timeout: 180000,
    check: historyCheck,
  },
  {
    name: 'ChatGPT 超长会话：一批里有很长的回复，顶上转圈 8 秒才加载出来，要等它转完',
    url: 'https://chatgpt.com/c/history-test?slow',
    html: fixture('chatgpt-history.html'),
    timeout: 180000,
    check: historyCheck,
  },
  {
    name: 'ChatGPT 图片：上传的图和生成的图打包进 zip，搜索配图和图标不下载，打不开的图写提示',
    url: 'https://chatgpt.com/c/images-test',
    html: fixture('chatgpt-images.html'),
    zip: true,
    check(md, { title, turns }, { zip, fname }) {
      assert.strictEqual(title, 'Images Test');
      assert.strictEqual(turns.length, 3);
      // 图片放在和 md 同名的 .assets 文件夹；链接里的空格转义
      const dir = fname.replace(/\.zip$/, '.assets');
      const link = (n) => `![图片](${dir.replace(/ /g, '%20')}/${n})`;
      assert.strictEqual(turns[0].user, `${link('001.png')}\n\n看这张图`, '按钮里的上传图要导出，且不再标注附件');
      assert.strictEqual(turns[0].ai, '这是一张红色的图。参考：\n\n![VRoid Studio]\n\n![图片] 来源网站', '搜索配图和小图标不下载，保持原来的文字');
      assert.strictEqual(turns[1].user, link('002.png'), '只发图片的消息');
      assert.strictEqual(turns[1].ai, `图片生成好了。\n\n${link('003.png')}`, '正文外、aria-hidden 里的生成图要导出，重复的只留一张');
      assert.strictEqual(turns[2].user, '*[图片：未能下载]*\n\n这张打不开');
      assert.match(md, /图片保存在同名的 `\.assets` 文件夹/);
      const files = ['001.png', '002.png', '003.png'].map((n) => `${dir}/${n}`);
      assert.deepStrictEqual(Object.keys(zip).filter((n) => !n.endsWith('.md')).sort(), files);
      for (const n of files) assert.strictEqual(zip[n].slice(1, 4).toString('latin1'), 'PNG', `${n} 是 PNG`);
      // 第 1、2、3 张分别是 64、96、120 像素宽
      assert.deepStrictEqual(files.map((n) => zip[n].readUInt32BE(16)), [64, 96, 120]);
    },
  },
  {
    name: 'ChatGPT 图片：页面没有标题时，建议标题和文件名里不能混进图片占位符',
    url: 'https://chatgpt.com/c/images-test',
    html: fixture('chatgpt-images.html').replace('<title>Images Test</title>', '<title>ChatGPT</title>'),
    zip: true,
    promptAnswer: '',
    check(md, { title }, { prompts, fname, zip }) {
      assert.strictEqual(prompts.length, 1);
      assert.strictEqual(prompts[0].defaultValue, '看这张图', '建议标题只取文字');
      assert.strictEqual(title, '看这张图');
      assert.match(fname, /-ChatGPT-看这张图\.zip$/);
      assert.ok(Object.keys(zip).every((n) => !/[\uE000-\uF8FF]/.test(n)), 'zip 里的文件名不含占位符');
    },
  },
  {
    name: 'ChatGPT 图片：选「不带图片」时和以前一样只导出 md，图片位置标注附件',
    url: 'https://chatgpt.com/c/images-test',
    html: fixture('chatgpt-images.html'),
    button: '#ai2md-export-text',
    check(md, { turns }) {
      assert.strictEqual(turns.length, 3);
      assert.strictEqual(turns[0].user, '> *[附件：图片或文件，未随文本导出]*\n\n看这张图');
      assert.strictEqual(turns[1].user, '> *[附件：图片或文件，未随文本导出]*');
      assert.doesNotMatch(md, /\.assets|未能下载|图片保存在/, '不带图片时不应出现图片链接或图片说明');
    },
  },
  {
    name: 'ChatGPT 导出途中切换会话：应取消，不能把两个会话拼在一起',
    url: 'https://chatgpt.com/c/app-shell-test',
    html: fixture('chatgpt-app-shell.html'),
    async during(page) {
      await page.waitForTimeout(2500); // 已经开始逐屏收集
      await page.evaluate(() => history.pushState({}, '', '/c/another-conversation'));
    },
    expectAlert: /已取消/,
  },
  {
    name: 'Gemini 会话页',
    url: 'https://gemini.google.com/app/abc123',
    html: fixture('gemini-chat.html'),
    check(md, { title, turns }) {
      assert.strictEqual(title, '公式对话');
      assert.strictEqual(turns.length, 2);
      assert.strictEqual(turns[0].user, '写出欧拉公式');
      assert.match(turns[0].ai, /\$e\^\{i\\pi\}\+1=0\$/);
      assert.match(turns[0].ai, /\$\$\ne\^\{ix\}=\\cos x\+i\\sin x\n\$\$/);
      assert.doesNotMatch(turns[0].ai, /thinking text|显示思路|复制/);
      assert.doesNotMatch(md, /^Gemini$/m, '回复头部的 bot 名不应进正文');
      assert.strictEqual(turns[1].ai, '不客气。');
    },
  },
  {
    name: 'Gemini 长会话：滚到顶后分批加载更早的消息，其中一批转圈 6 秒',
    url: 'https://gemini.google.com/app/history',
    html: fixture('gemini-history.html'),
    timeout: 120000,
    async before(page) {
      assert.strictEqual(await page.locator('user-query').count(), 10, '打开时只有最近 10 轮');
    },
    check(md, { turns }) {
      assert.strictEqual(turns.length, 30, '30 轮一轮不缺');
      turns.forEach((t, i) => {
        assert.strictEqual(t.user, `Question ${i + 1}`, `第 ${i + 1} 轮用户`);
        assert.strictEqual(t.ai, `Answer ${i + 1}`, `第 ${i + 1} 轮 AI`);
      });
    },
    async after(page) {
      // Gemini 消息没有 ID：诊断里的导出记录不能带上消息正文
      await openExportMenu(page);
      const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('#ai2md-diag').click()]);
      const text = fs.readFileSync(await dl.path(), 'utf8');
      const dump = JSON.parse(text);
      assert.ok(dump.lastExport.passes[0].rows.length > 0, '诊断里有导出记录');
      assert.doesNotMatch(text, /Question \d|Answer \d/, '诊断不应包含消息正文');
    },
  },
  {
    name: 'Gemini 分享页（无 model-response）',
    url: 'https://gemini.google.com/share/f00dcafe',
    html: fixture('gemini-share.html'),
    diag: { user: 2, ai: 2 },
    check(md, { title, turns }) {
      assert.strictEqual(title, '分享页测试标题');
      assert.strictEqual(turns.length, 2);
      assert.strictEqual(turns[0].user, '第一问');
      assert.strictEqual(turns[0].ai, '第一答');
      assert.strictEqual(turns[1].user, '第二问');
      assert.strictEqual(turns[1].ai, '第二答\n\n1. 甲\n2. 乙');
      assert.doesNotMatch(md, /^Gemini$|分享$/m);
    },
  },
  {
    name: 'Grok（含容易误判的排版类名）',
    url: 'https://grok.com/share/test-abc',
    html: fixture('grok.html'),
    diag: { user: 2, ai: 2 },
    check(md, { title, turns }) {
      assert.strictEqual(title, 'Tricky Grok Test', '去掉 “| Shared Grok Conversation” 后缀');
      assert.strictEqual(turns.length, 2);
      assert.strictEqual(turns[0].user, 'User asks one');
      assert.match(turns[0].ai, /^\*（Thought for 12s）\*/);
      assert.match(turns[0].ai, /Searched the literature carefully/, '以 Searched 开头的长句是正文，不能被当成工具小注');
      assert.match(turns[0].ai, /Grok answer one\./);
      assert.strictEqual(turns[1].user, 'User asks two', '用户气泡里嵌 items-start 也要认成用户');
      assert.strictEqual(turns[1].ai, '*（Searched 8 web pages）*\n\nGrok answer two.');
    },
  },
  {
    name: 'Grok 长会话：虚拟列表只挂载视口附近，行在 DOM 里乱序，顶上分批加载更早的消息',
    url: 'https://grok.com/c/long-test',
    html: fixture('grok-virtual.html'),
    timeout: 120000,
    async before(page) {
      const n = await page.locator('.message-bubble').count();
      assert.ok(n < 12, `模拟页应只挂载一部分消息，实际 ${n} 条`);
    },
    check(md, { title, turns }) {
      assert.strictEqual(title, 'Long Grok Test');
      assert.strictEqual(turns.length, 30, '30 轮一轮不缺');
      turns.forEach((t, i) => {
        assert.strictEqual(t.user, `Question ${i + 1}`, `第 ${i + 1} 轮用户`);
        assert.strictEqual(t.ai, `Answer ${i + 1}`, `第 ${i + 1} 轮 AI`);
      });
    },
  },
  {
    name: 'Grok 新界面（2026 年末）：哈希类名、虚拟列表、回复先显示原始 Markdown 再换成排版好的',
    url: 'https://grok.com/share/new-ui',
    html: fixture('grok-plane.html'),
    timeout: 60000,
    async before(page) {
      const n = await page.locator('[data-plane-row]').count();
      assert.ok(n < 8, `模拟页应只挂载一部分消息，实际 ${n} 条`);
    },
    check(md, { title, turns }) {
      assert.strictEqual(title, 'New Grok Test');
      assert.strictEqual(turns.length, 12, '12 轮一轮不缺');
      const file = '> *[附件：图片或文件，未随文本导出]*';
      const users = { 2: 'line one\nline two', 3: `${file}\n\nQuestion 3`, 4: file };
      turns.forEach((t, i) => {
        const n = i + 1;
        assert.strictEqual(t.user, users[n] || `Question ${n}`, `第 ${n} 轮用户`);
        if (n > 1) assert.strictEqual(t.ai, `*（Thought for 14s）*\n\n**Answer** ${n}`, `第 ${n} 轮 AI`);
      });
      assert.strictEqual(turns[0].ai, [
        '*（Thought for 14s）*', '',
        '**Answer** 1, see [example.com](https://example.com/a).', '',
        '1. Create a file:', '   ```bash', '   echo a', '', '   echo b', '   ```', '   then run it.',
        '2. Outer', '  - inner', '   Next:', '   ```', '   ls', '   ```', '',
        '| A |', '| --- |', '| 1 |', '',
        '![cat]',
      ].join('\n'));
    },
  },
];

/* ---------- 运行 ---------- */

// 点开右侧贴边标签。诊断在点开之前不可见，排在两个导出按钮下面。
async function openExportMenu(page) {
  const tab = page.locator('#ai2md-tab');
  await tab.waitFor();
  const box = await tab.boundingBox();
  const vp = page.viewportSize();
  assert.ok(box, '导出标签应可见');
  assert.ok(box.x + box.width >= vp.width - 2, `导出标签应贴在窗口右缘，实际 right=${box.x + box.width}，视口 ${vp.width}`);
  const fromBottom = vp.height - (box.y + box.height);
  assert.ok(fromBottom <= 24, `导出标签应贴在右下角，实际离底边 ${fromBottom}px`);
  assert.ok(box.y > vp.height / 2, `导出标签不应留在视口上半部，实际 top=${box.y}`);
  const barStyle = await page.locator('#ai2md-bar').evaluate((el) => {
    const s = getComputedStyle(el);
    return { position: s.position, right: s.right, zIndex: s.zIndex };
  });
  assert.strictEqual(barStyle.position, 'fixed');
  assert.strictEqual(barStyle.right, '0px');
  assert.ok(Number(barStyle.zIndex) < 2147483647, '标签不应再用整数最大层级');
  const diag = page.locator('#ai2md-diag');
  assert.strictEqual(await diag.isVisible(), false, '点开标签之前，诊断不可见');
  await tab.click();
  await page.locator('#ai2md-export').waitFor({ state: 'visible' });
  assert.strictEqual(await diag.isVisible(), true, '点开标签之后，诊断出现在菜单里');
  const labels = await page.locator('#ai2md-panel button').allTextContents();
  assert.match(labels[0], /^导出 .+ 会话（带图片）$/, '第一行是带图片导出');
  assert.match(labels[1], /^导出 .+ 会话（不带图片）$/, '第二行是不带图片导出');
  assert.strictEqual(labels[2], '导出诊断数据', '第三行是诊断');
}

async function runCase(browser, c) {
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => { throw e; });
  // 把真实域名的请求拦下来，换成本地模拟页，这样 location.hostname 和真实站点一致
  await page.route('**/*', (route) =>
    route.request().isNavigationRequest()
      ? route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: c.html })
      : route.abort()
  );
  // 记录脚本设置的下载文件名（无头 Chromium 对非 ASCII 文件名会退化成 "download"）
  await page.addInitScript(() => {
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.__dlName = this.download;
      return click.call(this);
    };
  });
  // 标题确认弹窗：记录下来，按用例给定的内容回答
  const prompts = [];
  if (c.promptAnswer !== undefined) {
    page.on('dialog', async (d) => {
      prompts.push({ type: d.type(), defaultValue: d.defaultValue() });
      if (d.type() === 'prompt') await d.accept(c.promptAnswer);
      else await d.dismiss();
    });
  }
  await page.goto(c.url);
  if (c.before) await c.before(page);
  await page.addScriptTag({ content: SCRIPT });
  if (c.afterInject) await c.afterInject(page);

  const exportBtn = page.locator(c.button || '#ai2md-export');
  await openExportMenu(page);

  if (c.diag) {
    const [dl] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ai2md-diag').click(),
    ]);
    const dump = JSON.parse(fs.readFileSync(await dl.path(), 'utf8'));
    assert.deepStrictEqual(dump.roles, c.diag, '诊断数据里的角色计数');
    await openExportMenu(page);
  }

  if (c.expectAlert) {
    let downloaded = false;
    page.on('download', () => { downloaded = true; });
    const dialog = page.waitForEvent('dialog', { timeout: 60000 });
    await exportBtn.click();
    if (c.during) await c.during(page);
    const d = await dialog;
    assert.match(d.message(), c.expectAlert, '提示内容');
    await d.accept();
    await page.waitForTimeout(1500);
    assert.ok(!downloaded, '取消后不应下载文件');
    await context.close();
    return;
  }

  let dl;
  if (c.duringExport) {
    // 诊断下载发生在 Markdown 下载之前，必须先单独接住，不能让下面的等待把它拿走
    await exportBtn.click();
    await c.duringExport(page);
    dl = await page.waitForEvent('download', { timeout: c.timeout || 30000 });
  } else {
    [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: c.timeout || 30000 }),
      exportBtn.click(),
    ]);
  }
  const fname = await page.evaluate(() => window.__dlName);
  assert.match(fname, /^\d{4}-\d{2}-\d{2}-(Claude|ChatGPT|Gemini|Grok)-.+\.(md|zip)$/, '文件名格式');
  let md;
  let zip = null;
  if (fname.endsWith('.zip')) {
    zip = unzip(fs.readFileSync(await dl.path()));
    const mdName = Object.keys(zip).find((n) => n.endsWith('.md'));
    assert.strictEqual(mdName, fname.replace(/\.zip$/, '.md'), 'zip 里的 md 和 zip 同名');
    md = zip[mdName].toString('utf8');
  } else {
    md = fs.readFileSync(await dl.path(), 'utf8');
  }
  assert.strictEqual(!!zip, !!c.zip, c.zip ? '有图片时应下载 zip' : '没有图片时应下载 md');
  try {
    c.check(md, parse(md), { prompts, fname, zip });
  } catch (e) {
    e.message += `\n----- 导出内容 -----\n${md}`;
    throw e;
  }
  if (c.after) await c.after(page);
  await context.close();
}

(async () => {
  const browser = await chromium.launch();
  let failed = 0;
  for (const c of CASES) {
    const t0 = Date.now();
    try {
      await runCase(browser, c);
      console.log(`✔ ${c.name}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    } catch (e) {
      failed++;
      console.log(`✘ ${c.name}\n  ${e.message.split('\n').join('\n  ')}`);
    }
  }
  await browser.close();
  console.log(failed ? `\n${failed} 个用例失败` : `\n全部 ${CASES.length} 个用例通过`);
  process.exit(failed ? 1 : 0);
})();
