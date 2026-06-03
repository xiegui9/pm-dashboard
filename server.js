const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const crypto = require('crypto');

const APP_ID = process.env.FEISHU_APP_ID || 'cli_aa9b0b259638dbb3';
const APP_SECRET = process.env.FEISHU_APP_SECRET || 'Qr8Ul06tgq6CMd8QgAHQmbgMuZrK1IvY';
const PORT = process.env.PORT || 3000;

// OAuth redirect URI — will be set to ngrok URL at runtime
let BASE_URL = process.env.BASE_URL || 'http://localhost:' + PORT;

let tokenCache = { token: null, expireAt: 0 };
let userTokenCache = { token: null, expireAt: 0 };

// ========== Access Config ==========
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
const CONFIG_PATH = path.join(DATA_DIR, 'access-config.json');
function loadAccessConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')); }
  catch(e) { return { sessions: {}, whitelist: [] }; }
}
function saveAccessConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf-8');
}
function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

// ========== Helpers ==========
function getTenantToken() {
  return new Promise((resolve, reject) => {
    if (tokenCache.token && Date.now() < tokenCache.expireAt) {
      return resolve(tokenCache.token);
    }
    const postData = JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET });
    const options = {
      hostname: 'open.feishu.cn', port: 443,
      path: '/open-apis/auth/v3/tenant_access_token/internal',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData) }
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.code === 0) {
            tokenCache.token = json.tenant_access_token;
            tokenCache.expireAt = Date.now() + (json.expire - 60) * 1000;
            resolve(json.tenant_access_token);
          } else {
            reject(new Error('Failed to get token: ' + data));
          }
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

// Resolve a feishu URL to a docx document_id
// Supports both docx URLs (direct) and wiki URLs (needs resolution)
function resolveDocId(url) {
  const docxMatch = (url || '').match(/docx\/([a-zA-Z0-9]+)/);
  if (docxMatch) return Promise.resolve(docxMatch[1]);

  const wikiMatch = (url || '').match(/wiki\/([a-zA-Z0-9]+)/);
  if (!wikiMatch) return Promise.resolve(null);

  const wikiToken = wikiMatch[1];
  return getTenantToken().then(token => {
    return new Promise((resolve) => {
      const options = {
        hostname: 'open.feishu.cn', port: 443,
        path: '/open-apis/wiki/v2/spaces/get_node?token=' + wikiToken,
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + token }
      };
      const fReq = https.request(options, (fRes) => {
        let data = '';
        fRes.on('data', chunk => data += chunk);
        fRes.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (json.code === 0 && json.data && json.data.node) {
              const node = json.data.node;
              if (node.obj_token) resolve(node.obj_token);
              else resolve(null);
            } else resolve(null);
          } catch (e) { resolve(null); }
        });
      });
      fReq.on('error', () => resolve(null));
      fReq.end();
    });
  });
}

// Extract progress note from doc content lines
function extractProgressNote(lines) {
  const headingPatterns = [
    /^进度说明[\s:：]*/,
    /^最新进展[\s:：]*/,
    /^当前进度[\s:：]*/,
    /^进度更新[\s:：]*/,
    /^进展[\s:：]*/,
    /^进度[\s:：]*/,
  ];
  let lastSectionLines = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    let matched = false;
    for (const pat of headingPatterns) {
      if (pat.test(trimmed)) { matched = true; break; }
    }
    if (matched) {
      const collected = [];
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
        const cl = lines[j].trim();
        if (!cl) continue;
        if (cl.length <= 8 && /^[#\s\u3010\u3011\[]/.test(cl)) break;
        if (/^(PM|制作人员|制作|采购|接口人|乙方接口人|商务接口人|审核人|人天|排期|需求类型|截止时间|优先级|需求说明|备注)[\s:：]/.test(cl)) break;
        collected.push(cl);
        if (collected.length >= 3) break;
      }
      if (collected.length > 0) {
        lastSectionLines = collected;
      }
    }
  }

  if (lastSectionLines.length > 0) {
    return lastSectionLines.join(' ').substring(0, 200);
  }
  return '';
}

// Parse fields from raw doc content
function parseDocFields(content) {
  const fields = {};
  if (!content) return fields;
  const lines = content.split('\n');
  for (const line of lines) {
    const lt = line.trim();
    if (!lt) continue;
    let m;
    m = lt.match(/^PM[\s:：]*(.+)/);
    if (m && !fields.pm) fields.pm = m[1].trim();
    m = lt.match(/^制作人员[\s:：]*(.+)/);
    if (m && !fields.artists) fields.artists = m[1].trim();
    m = lt.match(/^制作[\s:：]*(.+)/);
    if (m && !fields.artists) fields.artists = m[1].trim();
    m = lt.match(/^采购[\s:：]*(.+)/);
    if (m && !fields.purchaser) fields.purchaser = m[1].trim();
    m = lt.match(/^接口人[\s:：]*(.+)/);
    if (m && !fields.contact) fields.contact = m[1].trim();
    if (!fields.contact) {
      m = lt.match(/^乙方接口人[\s:：]*(.+)/);
      if (m) fields.contact = m[1].trim();
    }
    m = lt.match(/^商务接口人[\s:：]*(.+)/);
    if (m && !fields.bizContact) fields.bizContact = m[1].trim();
    if (!fields.bizContact) {
      m = lt.match(/^商务[\s:：]*(.+)/);
      if (m) fields.bizContact = m[1].trim();
    }
    m = lt.match(/^审核人[\s:：]*(.+)/);
    if (m && !fields.reviewer) fields.reviewer = m[1].trim();
    m = lt.match(/^人天[\s:：]*(.+)/);
    if (m && !fields.manDays) fields.manDays = m[1].trim();
    m = lt.match(/^排期[\s:：]*(.+)/);
    if (m && !fields.schedule) fields.schedule = m[1].trim();
    m = lt.match(/^需求类型[\s:：]*(.+)/);
    if (m && !fields.reqType) fields.reqType = m[1].trim();
    m = lt.match(/^截止时间[\s:：]*(.+)/);
    if (m && !fields.deadline) fields.deadline = m[1].trim();
    m = lt.match(/^优先级[\s:：]*(.+)/);
    if (m && !fields.priority) fields.priority = m[1].trim();
  }
  fields.progressNote = extractProgressNote(lines);
  return fields;
}

function proxyRequest(req, res, feishuPath, method, body) {
  getTenantToken().then(token => {
    const postData = body ? JSON.stringify(body) : null;
    const options = {
      hostname: 'open.feishu.cn', port: 443,
      path: feishuPath, method: method,
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' }
    };
    if (postData) options.headers['Content-Length'] = Buffer.byteLength(postData);
    const fReq = https.request(options, (fRes) => {
      let data = '';
      fRes.on('data', chunk => data += chunk);
      fRes.on('end', () => {
        res.writeHead(fRes.statusCode, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(data);
      });
    });
    fReq.on('error', (e) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
    if (postData) fReq.write(postData);
    fReq.end();
  }).catch(e => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  });
}

// ========== Server ==========
const server = http.createServer((req, res) => {
  // Auto-detect BASE_URL from Host header (for ngrok etc.)
  const hostHeader = req.headers.host || '';
  if (hostHeader && !hostHeader.startsWith('localhost') && !hostHeader.startsWith('127.0.0.1')) {
    BASE_URL = (req.headers['x-forwarded-proto'] || 'https') + '://' + hostHeader;
  }

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(200, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    return res.end();
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  // ===== Auth Routes (no OAuth needed) =====

  // /auth/login-by-code — Member login: name + access code
  if (url.pathname === '/auth/login-by-code' && req.method === 'POST') {
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(body).toString()); } catch(e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid json' }));
      }
      const inputName = (parsed.name || '').trim();
      const inputCode = (parsed.code || '').trim();

      if (!inputName || !inputCode) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '请输入姓名和访问码' }));
      }

      const cfg = loadAccessConfig();
      if (cfg.access_code && inputCode !== cfg.access_code) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '访问码错误' }));
      }

      // Find member in whitelist by name (case-insensitive)
      const member = cfg.whitelist.find(w =>
        w.name && w.name.trim().toLowerCase() === inputName.toLowerCase()
      );

      if (!member) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '未找到该用户，或该用户未被授权访问' }));
      }

      const sessionToken = generateSessionToken();
      cfg.sessions[sessionToken] = {
        name: member.name,
        avatar: member.avatar || '',
        role: member.role,
        loginAt: Date.now()
      };
      saveAccessConfig(cfg);
      console.log('[Auth] Member login:', member.name, 'role:', member.role);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, token: sessionToken,
        name: member.name, role: member.role, avatar: member.avatar || ''
      }));
    });
    return;
  }

  // /auth/admin-login — Admin login by password
  if (url.pathname === '/auth/admin-login' && req.method === 'POST') {
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(body).toString()); } catch(e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid json' }));
      }
      const inputPwd = (parsed.password || '').trim();
      const cfg = loadAccessConfig();
      const adminPwd = cfg.admin_password || 'admin888';

      if (inputPwd !== adminPwd) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '管理员密码错误' }));
      }

      // Ensure admin exists in whitelist (no open_id field)
      let adminEntry = cfg.whitelist.find(w => w.role === 'admin');
      if (!adminEntry) {
        adminEntry = { name: '管理员', avatar: '', role: 'admin' };
        cfg.whitelist.push(adminEntry);
        // Remove legacy open_id field if present
        delete adminEntry.open_id;
      }

      const sessionToken = generateSessionToken();
      cfg.sessions[sessionToken] = {
        name: adminEntry.name,
        avatar: adminEntry.avatar || '',
        role: 'admin',
        loginAt: Date.now()
      };
      // Remove legacy owner_name field
      delete cfg.owner_name;
      saveAccessConfig(cfg);
      console.log('[Auth] Admin login:', adminEntry.name);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, token: sessionToken,
        name: adminEntry.name, role: 'admin', avatar: adminEntry.avatar || ''
      }));
    });
    return;
  }

  // /api-set-access-code — Admin sets member access code
  if (url.pathname === '/api-set-access-code' && req.method === 'POST') {
    const auth = checkApiAuth(req);
    if (!auth || auth.role !== 'admin') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '需要管理员权限' }));
    }
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(body).toString());
        const cfg = loadAccessConfig();
        cfg.access_code = parsed.access_code || '';
        saveAccessConfig(cfg);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch(e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid json' }));
      }
    });
    return;
  }

  // /api-whoami — Check session + role
  if (url.pathname === '/api-whoami') {
    const token = (req.headers['authorization'] || '').replace('Bearer ', '');
    if (!token) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ authenticated: false }));
    }
    const cfg = loadAccessConfig();
    const session = cfg.sessions[token];
    if (!session) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ authenticated: false }));
    }
    // Check if in whitelist
    const entry = cfg.whitelist.find(w => w.name === session.name);
    const role = entry ? entry.role : null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      authenticated: true,
      name: session.name,
      avatar: session.avatar || (entry && entry.avatar) || '',
      role: role
    }));
    return;
  }

  // /api-logout — Kill session
  if (url.pathname === '/api-logout' && req.method === 'POST') {
    const token = (req.headers['authorization'] || '').replace('Bearer ', '');
    if (token) {
      const cfg = loadAccessConfig();
      delete cfg.sessions[token];
      saveAccessConfig(cfg);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // /api-load-access — Load whitelist config (admin only)
  if (url.pathname === '/api-load-access') {
    const auth = checkApiAuth(req);
    if (!auth || auth.role !== 'admin') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '需要管理员权限' }));
    }
    const cfg = loadAccessConfig();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      code: 0,
      whitelist: cfg.whitelist,
      access_code: cfg.access_code || '',
      admin_password: cfg.admin_password || 'admin888'
    }));
    return;
  }

  // /api-save-access — Save whitelist config (admin only)
  if (url.pathname === '/api-save-access' && req.method === 'POST') {
    const auth = checkApiAuth(req);
    if (!auth || auth.role !== 'admin') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '需要管理员权限' }));
    }
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(body).toString());
        if (parsed.whitelist && Array.isArray(parsed.whitelist)) {
          const cfg = loadAccessConfig();
          // Ensure at least one admin
          const adminCount = parsed.whitelist.filter(w => w.role === 'admin').length;
          if (adminCount === 0) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: '至少保留一个管理员' }));
          }
          cfg.whitelist = parsed.whitelist;
          saveAccessConfig(cfg);
          console.log('[Access] Whitelist saved:', cfg.whitelist.length, 'members');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid format' }));
        }
      } catch(e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid json' }));
      }
    });
    return;
  }

  // ========== Auth helpers for API routes ==========
  // Returns { session, role, entry } or null if not authenticated
  function checkApiAuth(req) {
    const token = (req.headers['authorization'] || '').replace('Bearer ', '');
    if (!token) return null;
    const cfg = loadAccessConfig();
    const session = cfg.sessions[token];
    if (!session) return null;
    const entry = cfg.whitelist.find(w => w.name === session.name);
    return { session, role: entry ? entry.role : null, entry, cfg };
  }

  // Static files
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf-8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  // API proxy
  if (url.pathname.startsWith('/api/')) {
    const apiPath = '/open-apis' + url.pathname.slice(4) + url.search;
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => {
      const parsed = body.length ? JSON.parse(Buffer.concat(body).toString()) : null;
      proxyRequest(req, res, apiPath, req.method, parsed);
    });
    return;
  }

  // Save annual goals (editor+)
  if (url.pathname === '/api-save-goals' && req.method === 'POST') {
    const auth = checkApiAuth(req);
    if (!auth || (auth.role !== 'admin' && auth.role !== 'editor')) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '需要编辑者或管理员权限' }));
    }
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => {
      const goals = Buffer.concat(body).toString();
      fs.writeFileSync(path.join(DATA_DIR, 'goals.json'), goals, 'utf-8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // Load annual goals
  if (url.pathname === '/api-load-goals') {
    const goalsPath = path.join(DATA_DIR, 'goals.json');
    let goals = { revenue: '', projects: '', team: '', custom: [] };
    if (fs.existsSync(goalsPath)) {
      try { goals = JSON.parse(fs.readFileSync(goalsPath, 'utf-8')); } catch (e) {}
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(goals));
    return;
  }

  // Get bitable app name (for sidebar nav label sync)
  if (url.pathname === '/api-bitable-name' && req.method === 'GET') {
    const appToken = url.searchParams.get('appToken');
    if (!appToken) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'appToken required' }));
    }
    getTenantToken().then(token => {
      const options = {
        hostname: 'open.feishu.cn', port: 443,
        path: '/open-apis/bitable/v1/apps/' + appToken,
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + token }
      };
      const fReq = https.request(options, (fRes) => {
        let data = '';
        fRes.on('data', chunk => data += chunk);
        fRes.on('end', () => {
          try {
            const json = JSON.parse(data);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ name: json.data?.app?.name || appToken }));
          } catch (e) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ name: appToken }));
          }
        });
      });
      fReq.on('error', (e) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ name: appToken }));
      });
      fReq.end();
    }).catch(e => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: appToken }));
    });
    return;
  }

  // Generate project progress summary from all project doc URLs
  if (url.pathname === '/api-project-summary' && req.method === 'POST') {
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(body).toString()); } catch(e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid json' }));
      }
      const { projects } = parsed; // [{name, docUrl}]
      if (!Array.isArray(projects) || projects.length === 0) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ summary: '' }));
      }

      getTenantToken().then(token => {
        // Process up to 10 projects concurrently
        const limited = projects.slice(0, 15);
        const promises = limited.map(p => {
          return resolveDocId(p.docUrl).then(docId => {
            if (!docId) return { name: p.name, note: '无文档链接' };
            // Fetch raw_content and document title in parallel
            const contentPromise = new Promise((resolve) => {
              const options = {
                hostname: 'open.feishu.cn', port: 443,
                path: '/open-apis/docx/v1/documents/' + docId + '/raw_content',
                method: 'GET',
                headers: { 'Authorization': 'Bearer ' + token }
              };
              const r = https.request(options, (fRes) => {
                let data = '';
                fRes.on('data', chunk => data += chunk);
                fRes.on('end', () => {
                  try {
                    const json = JSON.parse(data);
                    resolve(json.code === 0 ? (json.data.content || '') : '');
                  } catch(e) { resolve(''); }
                });
              });
              r.on('error', () => resolve(''));
              r.end();
            });
            const titlePromise = new Promise((resolve) => {
              const options = {
                hostname: 'open.feishu.cn', port: 443,
                path: '/open-apis/docx/v1/documents/' + docId,
                method: 'GET',
                headers: { 'Authorization': 'Bearer ' + token }
              };
              const r = https.request(options, (fRes) => {
                let data = '';
                fRes.on('data', chunk => data += chunk);
                fRes.on('end', () => {
                  try {
                    const json = JSON.parse(data);
                    resolve(json.code === 0 && json.data && json.data.document ? (json.data.document.title || '') : '');
                  } catch(e) { resolve(''); }
                });
              });
              r.on('error', () => resolve(''));
              r.end();
            });
            return Promise.all([contentPromise, titlePromise]).then(([content, docTitle]) => {
              const lines = content.split('\n');
              let displayName = p.name;
              if (docTitle && !docTitle.startsWith('http')) {
                displayName = docTitle;
              } else if (p.name && p.name.startsWith('http')) {
                // Fallback: shorten URL if name is still a raw URL
                try {
                  const parts = p.name.replace(/\/$/, '').split('/');
                  const last = parts[parts.length - 1] || '';
                  if (last.length > 12 && /^[a-zA-Z0-9]+$/.test(last)) {
                    const parent = parts[parts.length - 2] || '';
                    const typeLabel = parent === 'docx' ? '飞书文档' : parent === 'wiki' ? '知识库文档' : '文档';
                    displayName = typeLabel + ' ' + last.substring(0, 8) + '...';
                  }
                } catch(e) {}
              }
              const note = extractProgressNote(lines) || '';
              const hasProblem = /问题|风险|延期|卡住|阻塞/i.test(content);
              return { name: displayName, note: note || (hasProblem ? '有风险/问题' : '目前无问题'), hasProblem };
            });
          }).catch(() => ({ name: p.name, note: '文档解析失败' }));
        });

        Promise.all(promises).then(results => {
          const lines = results.map((r, i) => {
            const prefix = (i + 1) + '、';
            const status = r.hasProblem ? '⚠️ ' + (r.note || '有问题/风险') : '目前无问题';
            return prefix + r.name + '：' + status;
          });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ summary: lines.join('\n') }));
        }).catch(e => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        });
      }).catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    });
    return;
  }

  // AIGC revenue: sum of AB column in AIGC收发包记录表
  if (url.pathname === '/api-aigc-revenue') {
    getTenantToken().then(token => {
      const sheetToken = 'DBZksDoVWhT0mRtNfEwcXJxynvt';
      const sheetId = 'f18489';
      const range = encodeURIComponent(sheetId + '!AB2:AB200');
      const options = {
        hostname: 'open.feishu.cn', port: 443,
        path: '/open-apis/sheets/v2/spreadsheets/' + sheetToken + '/values/' + range,
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + token }
      };
      const fReq = https.request(options, (fRes) => {
        let data = '';
        fRes.on('data', chunk => data += chunk);
        fRes.on('end', () => {
          try {
            const json = JSON.parse(data);
            const rows = (json.data && json.data.valueRange && json.data.valueRange.values) || [];
            let total = 0;
            const items = [];
            rows.forEach((row, idx) => {
              const v = row[0];
              if (v !== null && v !== undefined && v !== '') {
                const num = parseFloat(v);
                if (!isNaN(num)) {
                  total += num;
                  items.push({ row: idx + 2, value: num });
                }
              }
            });
            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ total, items, sheetUrl: 'https://i7qoo1pvz2.feishu.cn/wiki/SwYywGwsIiGW2kk0RfrcGD6Dnwf' }));
          } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ error: e.message }));
          }
        });
      });
      fReq.on('error', e => {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: e.message }));
      });
      fReq.end();
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
    return;
  }

  // Fetch doc info: extract PM, 制作人员, etc from feishu docx raw content
  if (url.pathname === '/api-doc-info' && req.method === 'GET') {
    const docUrl = url.searchParams.get('url');
    if (!docUrl) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'missing url param' }));
    }

    resolveDocId(docUrl).then(documentId => {
      if (!documentId) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ error: 'invalid docx/wiki url, cannot resolve document_id' }));
      }

      getTenantToken().then(token => {
        // Fetch raw content and document title in parallel
        const contentPromise = new Promise((resolve) => {
          const options = {
            hostname: 'open.feishu.cn', port: 443,
            path: '/open-apis/docx/v1/documents/' + documentId + '/raw_content',
            method: 'GET',
            headers: { 'Authorization': 'Bearer ' + token }
          };
          const fReq = https.request(options, (fRes) => {
            let data = '';
            fRes.on('data', chunk => data += chunk);
            fRes.on('end', () => {
              try {
                const json = JSON.parse(data);
                resolve(json.code === 0 ? (json.data.content || '') : '');
              } catch (e) { resolve(''); }
            });
          });
          fReq.on('error', () => resolve(''));
          fReq.end();
        });

        const titlePromise = new Promise((resolve) => {
          const options = {
            hostname: 'open.feishu.cn', port: 443,
            path: '/open-apis/docx/v1/documents/' + documentId,
            method: 'GET',
            headers: { 'Authorization': 'Bearer ' + token }
          };
          const fReq = https.request(options, (fRes) => {
            let data = '';
            fRes.on('data', chunk => data += chunk);
            fRes.on('end', () => {
              try {
                const json = JSON.parse(data);
                resolve(json.code === 0 && json.data && json.data.document ? (json.data.document.title || '') : '');
              } catch(e) { resolve(''); }
            });
          });
          fReq.on('error', () => resolve(''));
          fReq.end();
        });

        Promise.all([contentPromise, titlePromise]).then(([content, docTitle]) => {
          try {
            const fields = parseDocFields(content);
            fields._raw = content;
            fields._docTitle = docTitle || '';
            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify(fields));
          } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ error: e.message }));
          }
        }).catch(e => {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: e.message }));
        });
      }).catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'getTenantToken error: ' + e.message }));
      });
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'resolveDocId error: ' + e.message }));
    });
    return;
  }

  // Add a new project record to 磐蒲日报 (admin only)
  if (url.pathname === '/api-add-project' && req.method === 'POST') {
    const auth = checkApiAuth(req);
    if (!auth || auth.role !== 'admin') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '需要管理员权限' }));
    }
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(body).toString()); } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid json' }));
      }
      const { docUrl, docName } = parsed;
      if (!docUrl && !docName) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'docUrl or docName required' }));
      }

      // Step1: Resolve docx document_id and fetch content/title
      resolveDocId(docUrl).then(documentId => {
        let content = '';
        let docTitle = '';

        const doFetch = !documentId ? Promise.resolve() : Promise.all([
          new Promise((resolve) => {
            getTenantToken().then(token => {
              const options = {
                hostname: 'open.feishu.cn', port: 443,
                path: '/open-apis/docx/v1/documents/' + documentId + '/raw_content',
                method: 'GET',
                headers: { 'Authorization': 'Bearer ' + token }
              };
              const fReq = https.request(options, (fRes) => {
                let data = '';
                fRes.on('data', chunk => data += chunk);
                fRes.on('end', () => {
                  try {
                    const json = JSON.parse(data);
                    if (json.code === 0) resolve(json.data.content || '');
                    else resolve('');
                  } catch (e) { resolve(''); }
                });
              });
              fReq.on('error', () => resolve(''));
              fReq.end();
            }).catch(() => resolve(''));
          }),
          new Promise((resolve) => {
            getTenantToken().then(token => {
              const options = {
                hostname: 'open.feishu.cn', port: 443,
                path: '/open-apis/docx/v1/documents/' + documentId,
                method: 'GET',
                headers: { 'Authorization': 'Bearer ' + token }
              };
              const fReq = https.request(options, (fRes) => {
                let data = '';
                fRes.on('data', chunk => data += chunk);
                fRes.on('end', () => {
                  try {
                    const json = JSON.parse(data);
                    if (json.code === 0 && json.data && json.data.document) resolve(json.data.document.title || '');
                    else resolve('');
                  } catch (e) { resolve(''); }
                });
              });
              fReq.on('error', () => resolve(''));
              fReq.end();
            }).catch(() => resolve(''));
          })
        ]).then(([c, t]) => { content = c; docTitle = t; });

        doFetch.then(() => {
          // Parse content for fields
          const parsedFields = parseDocFields(content);

          // Determine the display name for the link
          let finalName = (docName && docName.trim()) || null;
          if (!finalName && docTitle) finalName = docTitle;
          if (!finalName && content) {
            const firstLine = content.split('\n')[0].trim();
            if (firstLine) finalName = firstLine;
          }
          if (!finalName && docUrl) finalName = docUrl;

          // Build the record to insert into bitable
          const appToken = 'PjvabDc6HaYtMVsblsMc88ikn7e';
          const tableId = 'tblbEetgui4y3G9j';

          const recordFields = {};
          if (docUrl) {
            recordFields['需求文档链接'] = { link: docUrl, text: finalName || docUrl };
          } else if (docName) {
            recordFields['需求文档链接'] = docName;
          }

          // Fill in parsed fields into bitable columns
          // Note: PM and 制作人员 are type=11 (person) fields, cannot set text directly
          if (parsedFields.reqType) recordFields['需求类型'] = parsedFields.reqType;
          if (parsedFields.priority) recordFields['优先级'] = parsedFields.priority;
          if (parsedFields.deadline) recordFields['截止时间'] = parsedFields.deadline;

          const postData = JSON.stringify({ fields: recordFields });
          const apiPath = '/open-apis/bitable/v1/apps/' + appToken + '/tables/' + tableId + '/records';

          getTenantToken().then(token => {
            const options = {
              hostname: 'open.feishu.cn', port: 443,
              path: apiPath, method: 'POST',
              headers: {
                'Authorization': 'Bearer ' + token,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(postData)
              }
            };
            const fReq = https.request(options, (fRes) => {
              let data = '';
              fRes.on('data', chunk => data += chunk);
              fRes.on('end', () => {
                try {
                  const json = JSON.parse(data);
                  // Attach parsed fields info to the response for frontend use
                  const response = Object.assign({}, json, { parsedFields });
                  res.writeHead(fRes.statusCode, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                  res.end(JSON.stringify(response));
                } catch (e) {
                  res.writeHead(500, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: e.message }));
                }
              });
            });
            fReq.on('error', e => {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: e.message }));
            });
            fReq.write(postData);
            fReq.end();
          }).catch(e => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
          });
        });
      });
    });
    return;
  }

  // Update project status (editor+)
  if (url.pathname === '/api-update-project-status' && req.method === 'POST') {
    const auth = checkApiAuth(req);
    if (!auth || (auth.role !== 'admin' && auth.role !== 'editor')) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '需要编辑者或管理员权限' }));
    }
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(body).toString()); } catch(e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid json' }));
      }
      const { recordId, status } = parsed;
      if (!recordId || !status) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'recordId and status required' }));
      }

      getTenantToken().then(token => {
        const appToken = 'PjvabDc6HaYtMVsblsMc88ikn7e';
        const tableId = 'tblbEetgui4y3G9j';
        const postData = JSON.stringify({
          fields: { '优先级': status }
        });
        const options = {
          hostname: 'open.feishu.cn', port: 443,
          path: '/open-apis/bitable/v1/apps/' + appToken + '/tables/' + tableId + '/records/' + recordId,
          method: 'PUT',
          headers: {
            'Authorization': 'Bearer ' + token,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(postData)
          }
        };
        const fReq = https.request(options, (fRes) => {
          let data = '';
          fRes.on('data', chunk => data += chunk);
          fRes.on('end', () => {
            try {
              const json = JSON.parse(data);
              res.writeHead(fRes.statusCode, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
              res.end(JSON.stringify(json));
            } catch (e) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: e.message }));
            }
          });
        });
        fReq.on('error', (e) => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        });
        fReq.write(postData);
        fReq.end();
      }).catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    });
    return;
  }

  // Delete a project record from 磐蒲日报 (admin only)
  if (url.pathname === '/api-delete-project' && req.method === 'POST') {
    const auth = checkApiAuth(req);
    if (!auth || auth.role !== 'admin') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '需要管理员权限' }));
    }
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(body).toString()); } catch(e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid json' }));
      }
      const { recordId } = parsed;
      if (!recordId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'recordId required' }));
      }

      getTenantToken().then(token => {
        const appToken = 'PjvabDc6HaYtMVsblsMc88ikn7e';
        const tableId = 'tblbEetgui4y3G9j';
        const options = {
          hostname: 'open.feishu.cn', port: 443,
          path: '/open-apis/bitable/v1/apps/' + appToken + '/tables/' + tableId + '/records/' + recordId,
          method: 'DELETE',
          headers: { 'Authorization': 'Bearer ' + token }
        };
        const fReq = https.request(options, (fRes) => {
          let data = '';
          fRes.on('data', chunk => data += chunk);
          fRes.on('end', () => {
            try {
              const json = JSON.parse(data);
              res.writeHead(fRes.statusCode, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
              res.end(JSON.stringify(json));
            } catch (e) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: e.message }));
            }
          });
        });
        fReq.on('error', (e) => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        });
        fReq.end();
      }).catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    });
    return;
  }

  // ===== Create project from template =====
  // 1. Copy template doc via Drive Copy File API
  // 2. Get child block count of the new document root block
  // 3. Delete all child blocks using the correct API (DELETE with start_index/end_index)
  // 4. Set document title to the project name
  // 5. Add record to bitable with new doc URL
  if (url.pathname === '/api-add-project-template' && req.method === 'POST') {
    const auth = checkApiAuth(req);
    if (!auth || auth.role !== 'admin') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '需要管理员权限' }));
    }
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(body).toString()); } catch(e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid json' }));
      }
      const { projectName } = parsed;
      if (!projectName || !projectName.trim()) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'projectName is required' }));
      }

      const TEMPLATE_DOC_ID = 'Iglfdf74yoItAaxdffWcU9oBnue';
      const APP_TOKEN = 'PjvabDc6HaYtMVsblsMc88ikn7e';
      const TABLE_ID = 'tblbEetgui4y3G9j';

      // Helper: make an https request and return parsed JSON
      function feishuRequest(options, postData) {
        return new Promise((resolve, reject) => {
          const fReq = https.request(options, (fRes) => {
            let data = '';
            fRes.on('data', chunk => data += chunk);
            fRes.on('end', () => {
              try { resolve(JSON.parse(data)); }
              catch(e) { reject(new Error('JSON parse error: ' + data.substring(0, 200))); }
            });
          });
          fReq.on('error', reject);
          if (postData) fReq.write(postData);
          fReq.end();
        });
      }

      // Delay helper for rate limiting (飞书 API 3次/秒限制)
      function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

      getTenantToken().then(token => {
        // Step 1: Copy template document
        const copyBody = JSON.stringify({
          name: projectName.trim(),
          type: 'docx',
          folder_token: '' // root folder
        });
        console.log('[Template] Step1: Copying template document...');
        return feishuRequest({
          hostname: 'open.feishu.cn', port: 443,
          path: '/open-apis/drive/v1/files/' + TEMPLATE_DOC_ID + '/copy',
          method: 'POST',
          headers: {
            'Authorization': 'Bearer ' + token,
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(copyBody)
          }
        }, copyBody).then(async (copyResult) => {
          if (copyResult.code !== 0 || !copyResult.data || !copyResult.data.file) {
            throw new Error('复制模板失败: ' + (copyResult.msg || JSON.stringify(copyResult)));
          }
          const newDocToken = copyResult.data.file.token;
          const newDocUrl = 'https://i7qoo1pvz2.feishu.cn/docx/' + newDocToken;
          console.log('[Template] Copied to token:', newDocToken);

          // Step2: List child blocks of document root to get count
          await delay(400); // rate limit
          console.log('[Template] Step2: Listing blocks...');
          const blocksResult = await feishuRequest({
            hostname: 'open.feishu.cn', port: 443,
            path: '/open-apis/docx/v1/documents/' + newDocToken + '/blocks/' + newDocToken + '/children?page_size=500',
            method: 'GET',
            headers: { 'Authorization': 'Bearer ' + token }
          });

          if (blocksResult.code !== 0 || !blocksResult.data || !blocksResult.data.items) {
            throw new Error('获取文档块失败: ' + (blocksResult.msg || JSON.stringify(blocksResult)));
          }

          const childBlocks = blocksResult.data.items.filter(b => b.block_id !== newDocToken);
          const childCount = childBlocks.length;
          console.log('[Template] Found', childCount, 'child blocks');

          // Step3: Delete all child blocks using correct API
          // DELETE /open-apis/docx/v1/documents/{document_id}/blocks/{block_id}/children/batch_delete
          // Body: { start_index: 0, end_index: childCount }
          if (childCount > 0) {
            await delay(400); // rate limit
            console.log('[Template] Step3: Deleting', childCount, 'child blocks...');
            const deletePath = '/open-apis/docx/v1/documents/' + newDocToken + '/blocks/' + newDocToken + '/children/batch_delete';
            const deleteBody = JSON.stringify({ start_index: 0, end_index: childCount });
            const deleteResult = await feishuRequest({
              hostname: 'open.feishu.cn', port: 443,
              path: deletePath,
              method: 'DELETE',
              headers: {
                'Authorization': 'Bearer ' + token,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(deleteBody)
              }
            }, deleteBody);

            if (deleteResult.code !== 0) {
              console.error('[Template] Delete blocks warning:', deleteResult.msg);
              // Continue anyway - title can still be set
            } else {
              console.log('[Template] All blocks deleted successfully');
            }
          } else {
            console.log('[Template] No blocks to delete');
          }

          // Step 4: Set document title to the project name
          // Use Drive API to update file title (not docx batch_update)
          await delay(400); // rate limit
          console.log('[Template] Step4: Setting document title to:', projectName.trim());
          const driveUpdateBody = JSON.stringify({ name: projectName.trim() });
          const driveResult = await feishuRequest({
            hostname: 'open.feishu.cn', port: 443,
            path: '/open-apis/drive/v1/files/' + newDocToken,
            method: 'PATCH',
            headers: {
              'Authorization': 'Bearer ' + token,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(driveUpdateBody)
            }
          }, driveUpdateBody);
          if (driveResult.code !== 0) {
            console.error('[Template] Set title warning:', driveResult.msg);
          } else {
            console.log('[Template] Title set successfully via Drive API');
          }

          // Step 5: Add record to bitable
          await delay(400); // rate limit
          console.log('[Template] Step5: Adding record to bitable...');
          const recordBody = JSON.stringify({
            fields: {
              '需求文档链接': { link: newDocUrl, text: projectName.trim() },
              '优先级': '未启动'
            }
          });
          const bitableResult = await feishuRequest({
            hostname: 'open.feishu.cn', port: 443,
            path: '/open-apis/bitable/v1/apps/' + APP_TOKEN + '/tables/' + TABLE_ID + '/records',
            method: 'POST',
            headers: {
              'Authorization': 'Bearer ' + token,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(recordBody)
            }
          }, recordBody);

          console.log('[Template] Done! bitable code:', bitableResult.code);
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ code: 0, docUrl: newDocUrl, token: newDocToken }));
        });
      }).catch(e => {
        console.error('[Template] Error:', e.message);
        res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ code: -1, error: e.message }));
      });
    });
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, () => {
  console.log(`Dashboard server running at http://localhost:${PORT}`);
});
