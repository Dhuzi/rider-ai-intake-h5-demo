'use strict';
/* 骑手招聘 AI 信息收集 H5 — mock server (no dependencies) */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 4173);
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONSENT_VERSION = '2026.12-v1';
const HOTLINE = '400-000-1234';
const AI_NOTICE = '本服务由 AI 提供 · 可随时转人工';

const FIELDS = [
  { key: 'name', label: '姓名', prompt: '先告诉我你的姓名，怎么称呼你？' },
  { key: 'phone', label: '手机号', prompt: '方便接听面试通知的手机号是多少？', input: 'tel' },
  { key: 'city', label: '意向城市', prompt: '你想在哪个城市跑单？', options: ['杭州市', '上海市', '南京市'] },
  { key: 'stationId', label: '意向站点', prompt: '想优先考虑哪个站点？', optionsFromSites: true },
  { key: 'availability', label: '可到岗时间', prompt: '最快什么时候可以到岗？', options: ['本周内', '下周内', '下月内'] },
  { key: 'experience', label: '配送经验', prompt: '之前有配送经验吗？', options: ['有', '无'] },
  { key: 'ebike', label: '电动车', prompt: '是否自备电动车？', options: ['有', '无，需要站点协助'] }
];

const SITES = [
  { id: 'st_keji', name: '科技园站', city: '杭州市', distanceKm: 0.8, hiring: 12, addr: '高新区科技路 88 号', slots: ['2026-12-19 10:00', '2026-12-19 14:00', '2026-12-20 10:00'] },
  { id: 'st_binjiang', name: '滨江站', city: '杭州市', distanceKm: 1.6, hiring: 8, addr: '滨江区江南大道 126 号', slots: ['2026-12-19 09:30', '2026-12-20 14:00', '2026-12-21 10:00'] },
  { id: 'st_xihu', name: '西湖站', city: '杭州市', distanceKm: 2.9, hiring: 5, addr: '西湖区文三路 22 号', slots: ['2026-12-19 15:00', '2026-12-20 09:30'] }
];

const POLICIES = [
  { id: 'p_health', question: '报名需要健康证吗？', answer: '报名阶段不要求健康证；入职前需完成餐饮配送健康证明，站点可协助预约体检。', source: '《骑手招募政策 v2026.12》第 2.1 条' },
  { id: 'p_pay', question: '收入怎么结算？', answer: '按单计酬，每周结算一次；具体单价、补贴与奖励以站点当期公示为准。', source: '《骑手招募政策 v2026.12》第 4.2 条' },
  { id: 'p_gear', question: '需要自己准备装备吗？', answer: '需自备符合国标的电动车与头盔；没有电动车的，站点可协助租赁或分期。', source: '《骑手招募政策 v2026.12》第 3.3 条' },
  { id: 'p_interview', question: '面试要带什么？', answer: '请携带身份证原件；到站后在前台说明“线上预约”，站长会安排 10 分钟面谈。', source: '《骑手招募政策 v2026.12》第 5.1 条' },
  { id: 'p_age', question: '有年龄限制吗？', answer: '年满 18 周岁、具备完全民事行为能力即可报名；本岗位不收取任何押金或报名费。', source: '《骑手招募政策 v2026.12》第 1.2 条' }
];

/** sessions: id -> { id, sourceChannel, createdAt, updatedAt, consent, profile, appointment } */
const sessions = new Map();
/** slot usage: `${siteId}|${slot}` -> count */
const slotUsage = new Map();
const revoked = new Set();

const now = () => new Date().toISOString();
const uid = (p) => p + '_' + crypto.randomBytes(6).toString('hex');
const json = (res, code, data) => {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
};
const maskPhone = (p) => (p ? p.slice(0, 3) + '****' + p.slice(-4) : '');
const slotKey = (siteId, slot) => siteId + '|' + slot;
const SLOT_CAPACITY = 3;

function getSession(id) {
  if (!id || revoked.has(id)) return null;
  return sessions.get(id) || null;
}
function slotRemaining(siteId, slot) {
  return Math.max(0, SLOT_CAPACITY - (slotUsage.get(slotKey(siteId, slot)) || 0));
}
function publicProfile(p) {
  if (!p) return null;
  return { ...p, phone: maskPhone(p.phone) };
}
function sitesView() {
  return SITES.map((s) => ({
    id: s.id, name: s.name, city: s.city, distanceKm: s.distanceKm, hiring: s.hiring, addr: s.addr,
    slots: s.slots.map((slot) => ({ slot, remaining: slotRemaining(s.id, slot) })).filter((x) => x.remaining > 0)
  }));
}
function validProfile(body) {
  const errs = [];
  const v = {};
  v.name = String(body.name || '').trim();
  if (v.name.length < 2 || v.name.length > 20) errs.push('姓名需为 2–20 个字');
  v.phone = String(body.phone || '').trim();
  if (!/^1\d{10}$/.test(v.phone)) errs.push('手机号格式不正确');
  v.city = String(body.city || '').trim();
  if (!['杭州市', '上海市', '南京市'].includes(v.city)) errs.push('请选择意向城市');
  v.stationId = String(body.stationId || '').trim();
  if (!SITES.some((s) => s.id === v.stationId)) errs.push('请选择意向站点');
  v.availability = String(body.availability || '').trim();
  if (!['本周内', '下周内', '下月内'].includes(v.availability)) errs.push('请选择可到岗时间');
  v.experience = String(body.experience || '').trim();
  if (!['有', '无'].includes(v.experience)) errs.push('请选择配送经验');
  v.ebike = String(body.ebike || '').trim();
  if (!['有', '无，需要站点协助'].includes(v.ebike)) errs.push('请选择电动车情况');
  return { errs, value: v };
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { if (!raw) return resolve({}); try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('invalid json')); } });
    req.on('error', reject);
  });
}
function appointmentView(a) {
  const s = SITES.find((x) => x.id === a.siteId);
  return { ...a, siteName: s ? s.name : a.siteId, addr: s ? s.addr : '', virtualPhone: '138****0001' };
}
function meView(sess) {
  return {
    sessionId: sess.id,
    sourceChannel: sess.sourceChannel,
    consent: sess.consent,
    profile: publicProfile(sess.profile),
    appointment: sess.appointment ? appointmentView(sess.appointment) : null,
    hotline: HOTLINE,
    aiNotice: AI_NOTICE
  };
}

/* ---- Contract v1 compatibility helpers (mock, for H5 integration) ---- */
const CONTRACT_FIELD_KEYS = ['name', 'phone', 'city', 'stationId', 'availability', 'experience', 'ebike'];
function sidFrom(body, url) {
  return (body && (body.session_token || body.sessionId)) || (url && (url.searchParams.get('session_token') || url.searchParams.get('sessionId'))) || null;
}
function contractOptions(key) {
  if (key === 'city') return ['杭州市', '上海市', '南京市'];
  if (key === 'stationId') return SITES.map((s) => s.name);
  if (key === 'availability') return ['本周内', '下周内', '下月内'];
  if (key === 'experience') return ['有', '无'];
  if (key === 'ebike') return ['有', '无，需要站点协助'];
  return [];
}
function contractFieldLabel(key, value) {
  if (key === 'stationId') { const s = SITES.find((x) => x.id === value); return s ? s.name : value; }
  return value;
}
function parseContractAnswer(key, raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (key === 'name') return value.length >= 2 && value.length <= 20 ? { value } : { error: '姓名需为 2–20 个字' };
  if (key === 'phone') return /^1\d{10}$/.test(value) ? { value } : { error: '手机号格式不正确，请输入 11 位手机号' };
  if (key === 'city') return ['杭州市', '上海市', '南京市'].includes(value) ? { value } : { error: '请选择：杭州市 / 上海市 / 南京市' };
  if (key === 'stationId') {
    const s = SITES.find((x) => x.id === value || x.name === value || x.name === value + '站' || value.includes(x.name) || x.name.startsWith(value));
    return s ? { value: s.id } : { error: '请选择一个可预约站点：' + SITES.map((x) => x.name).join(' / ') };
  }
  const opts = contractOptions(key);
  return opts.includes(value) ? { value } : { error: '请选择：' + opts.join(' / ') };
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
    const ext = path.extname(file).toLowerCase();
    const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const m = req.method;
    if (p === '/api/health') return json(res, 200, { ok: true, name: 'rider-ai-intake-demo' });
    if (p === '/api/bootstrap' && m === 'GET') {
      return json(res, 200, { consentVersion: CONSENT_VERSION, hotline: HOTLINE, aiNotice: AI_NOTICE, fields: FIELDS.map((f) => ({ key: f.key, label: f.label })), policies: POLICIES, sites: sitesView() });
    }
    if (p === '/api/session' && m === 'POST') {
      const body = await readBody(req);
      const id = uid('sess');
      const sess = { id, sourceChannel: String(body.sourceChannel || 'direct').slice(0, 40), createdAt: now(), updatedAt: now(), consent: null, profile: null, appointment: null };
      sessions.set(id, sess);
      return json(res, 201, { sessionId: id });
    }
    const consentMatch = p.match(/^\/api\/consent$/);
    if (consentMatch && m === 'POST') {
      const body = await readBody(req);
      const sess = getSession(body.sessionId);
      if (!sess) return json(res, 404, { error: 'session_not_found' });
      if (body.agreed === true) {
        if (body.version !== CONSENT_VERSION) return json(res, 400, { error: 'consent_version_mismatch' });
        sess.consent = { agreed: true, version: CONSENT_VERSION, at: now() };
        sess.updatedAt = now();
        return json(res, 200, { ok: true, consent: sess.consent });
      }
      sess.consent = { agreed: false, version: body.version || CONSENT_VERSION, at: now() };
      return json(res, 200, { exited: true, hotline: HOTLINE, message: '已记录你的选择，未开始报名；可电话咨询。' });
    }
    if (p === '/api/profile' && m === 'POST') {
      const body = await readBody(req);
      const sess = getSession(body.sessionId);
      if (!sess) return json(res, 404, { error: 'session_not_found' });
      if (!sess.consent || sess.consent.agreed !== true) return json(res, 403, { error: 'consent_required' });
      const { errs, value } = validProfile(body);
      if (errs.length) return json(res, 422, { error: 'validation_failed', details: errs });
      sess.profile = value; sess.updatedAt = now();
      return json(res, 200, { ok: true, profile: publicProfile(value) });
    }
    if (p === '/api/sites' && m === 'GET') return json(res, 200, { sites: sitesView() });
    if (p === '/api/policies' && m === 'GET') {
      const q = (url.searchParams.get('q') || '').trim();
      const list = q ? POLICIES.filter((x) => (x.question + x.answer).includes(q)) : POLICIES;
      return json(res, 200, { policies: list, disclaimer: '以上回答基于政策库，具体以站点现场解释为准。' });
    }
    if (p === '/api/appointments' && m === 'POST') {
      const body = await readBody(req);
      const sess = getSession(body.sessionId);
      if (!sess) return json(res, 404, { error: 'session_not_found' });
      if (!sess.profile) return json(res, 403, { error: 'profile_required' });
      const s = SITES.find((x) => x.id === body.siteId);
      if (!s || !s.slots.includes(body.slot)) return json(res, 422, { error: 'invalid_slot' });
      if (sess.appointment) return json(res, 409, { error: 'already_booked', appointment: appointmentView(sess.appointment) });
      if (slotRemaining(s.id, body.slot) <= 0) return json(res, 409, { error: 'slot_full' });
      slotUsage.set(slotKey(s.id, body.slot), (slotUsage.get(slotKey(s.id, body.slot)) || 0) + 1);
      sess.appointment = { id: uid('apt'), siteId: s.id, slot: body.slot, status: 'booked', createdAt: now() };
      sess.updatedAt = now();
      return json(res, 201, { ok: true, appointment: appointmentView(sess.appointment) });
    }
    const aptMatch = p.match(/^\/api\/appointments\/([^/]+)$/);
    if (aptMatch) {
      const aptId = aptMatch[1];
      let owner = null;
      for (const s of sessions.values()) if (s.appointment && s.appointment.id === aptId) owner = s;
      if (!owner) return json(res, 404, { error: 'appointment_not_found' });
      if (m === 'PATCH') {
        const body = await readBody(req);
        const s = SITES.find((x) => x.id === owner.appointment.siteId);
        if (!s || !s.slots.includes(body.slot)) return json(res, 422, { error: 'invalid_slot' });
        if (body.slot !== owner.appointment.slot) {
          if (slotRemaining(s.id, body.slot) <= 0) return json(res, 409, { error: 'slot_full' });
          slotUsage.set(slotKey(s.id, owner.appointment.slot), Math.max(0, (slotUsage.get(slotKey(s.id, owner.appointment.slot)) || 1) - 1));
          slotUsage.set(slotKey(s.id, body.slot), (slotUsage.get(slotKey(s.id, body.slot)) || 0) + 1);
          owner.appointment.slot = body.slot;
        }
        owner.updatedAt = now();
        return json(res, 200, { ok: true, appointment: appointmentView(owner.appointment) });
      }
      if (m === 'DELETE') {
        slotUsage.set(slotKey(owner.appointment.siteId, owner.appointment.slot), Math.max(0, (slotUsage.get(slotKey(owner.appointment.siteId, owner.appointment.slot)) || 1) - 1));
        owner.appointment = null; owner.updatedAt = now();
        return json(res, 200, { ok: true, cancelled: true });
      }
    }
    const meMatch = p.match(/^\/api\/me\/([^/]+)$/);
    if (meMatch) {
      const sess = getSession(meMatch[1]);
      if (!sess) return json(res, 404, { error: 'session_not_found' });
      if (m === 'GET') return json(res, 200, meView(sess));
      if (m === 'PATCH') {
        const body = await readBody(req);
        if (!sess.profile) return json(res, 400, { error: 'profile_missing' });
        const merged = { ...sess.profile, ...body, sessionId: sess.id };
        const { errs, value } = validProfile(merged);
        if (errs.length) return json(res, 422, { error: 'validation_failed', details: errs });
        sess.profile = value; sess.updatedAt = now();
        return json(res, 200, { ok: true, profile: publicProfile(value) });
      }
    }
    const exportMatch = p.match(/^\/api\/me\/([^/]+)\/export$/);
    if (exportMatch && m === 'GET') {
      const sess = getSession(exportMatch[1]);
      if (!sess) return json(res, 404, { error: 'session_not_found' });
      return json(res, 200, { exportedAt: now(), consent: sess.consent, profile: sess.profile, appointment: sess.appointment ? appointmentView(sess.appointment) : null, note: '这是你的个人信息副本（演示数据）' });
    }
    const withdrawMatch = p.match(/^\/api\/me\/([^/]+)\/withdraw$/);
    if (withdrawMatch && m === 'POST') {
      const id = withdrawMatch[1];
      const sess = getSession(id);
      if (!sess) return json(res, 404, { error: 'session_not_found' });
      if (sess.appointment) slotUsage.set(slotKey(sess.appointment.siteId, sess.appointment.slot), Math.max(0, (slotUsage.get(slotKey(sess.appointment.siteId, sess.appointment.slot)) || 1) - 1));
      sessions.delete(id); revoked.add(id);
      return json(res, 200, { ok: true, deleted: true, message: '已撤回授权并删除本会话数据' });
    }
    /* ================= Contract v1 compatibility mock endpoints ================= */
    if (p === '/api/v1/chat/session' && m === 'POST') {
      const body = await readBody(req);
      const id = uid('sess');
      const sess = { id, sourceChannel: String(body.source_channel || body.sourceChannel || 'direct').slice(0, 40), createdAt: now(), updatedAt: now(), consent: null, profile: null, appointment: null, chat: { answers: {} } };
      sessions.set(id, sess);
      return json(res, 201, { success: true, session_token: id, sessionId: id, consent_version: CONSENT_VERSION });
    }
    if (p === '/api/v1/consent' && m === 'POST') {
      const body = await readBody(req);
      const sess = getSession(sidFrom(body, url));
      if (!sess) return json(res, 404, { success: false, error: 'session_not_found' });
      if (body.agreed === true) {
        if (body.version !== CONSENT_VERSION) return json(res, 400, { success: false, error: 'consent_version_mismatch' });
        sess.consent = { agreed: true, version: CONSENT_VERSION, at: now() }; sess.updatedAt = now();
        return json(res, 200, { success: true, data: { consent: sess.consent } });
      }
      sess.consent = { agreed: false, version: body.version || 'unknown', at: now() };
      return json(res, 200, { success: true, data: { exited: true, hotline: HOTLINE, message: '已记录你的选择，未开始报名；可电话咨询。' } });
    }
    if (p === '/api/v1/chat/message' && m === 'POST') {
      const body = await readBody(req);
      const sess = getSession(sidFrom(body, url));
      if (!sess) return json(res, 404, { success: false, error: 'session_not_found' });
      if (!sess.consent || sess.consent.agreed !== true) return json(res, 403, { success: false, error: 'consent_required' });
      if (!sess.chat) sess.chat = { answers: {} };
      const answers = sess.chat.answers;
      const key = CONTRACT_FIELD_KEYS.find((k) => !Object.prototype.hasOwnProperty.call(answers, k));
      if (!key) return json(res, 200, { success: true, data: { reply: '7 项信息已收齐，下一步：选站点并预约面试。', collected: 7, total: 7, done: true, quick_replies: [] } });
      const parsed = parseContractAnswer(key, body.text);
      const collected = Object.keys(answers).length;
      if (parsed.error) {
        const prompt = FIELDS.find((f) => f.key === key).prompt;
        return json(res, 200, { success: true, data: { reply: parsed.error + '。' + prompt, collected, total: 7, done: false, error: parsed.error, quick_replies: contractOptions(key) } });
      }
      answers[key] = parsed.value; sess.updatedAt = now();
      const nextKey = CONTRACT_FIELD_KEYS.find((k) => !Object.prototype.hasOwnProperty.call(answers, k));
      if (nextKey) {
        const nextPrompt = FIELDS.find((f) => f.key === nextKey).prompt;
        return json(res, 200, { success: true, data: { reply: '已记录' + FIELDS.find((f) => f.key === key).label + '：' + contractFieldLabel(key, parsed.value) + '。' + nextPrompt, collected: Object.keys(answers).length, total: 7, done: false, quick_replies: contractOptions(nextKey) } });
      }
      const valid = validProfile(answers);
      if (valid.errs.length) return json(res, 422, { success: false, error: 'validation_failed', details: valid.errs });
      sess.profile = valid.value;
      return json(res, 200, { success: true, data: { reply: '7 项信息已收齐，下一步：选站点并预约面试。', collected: 7, total: 7, done: true, quick_replies: [], profile: publicProfile(sess.profile) } });
    }
    if (p === '/api/v1/stations/recommend' && m === 'GET') {
      const stations = sitesView();
      return json(res, 200, { success: true, stations, data: { stations } });
    }
    if (p === '/api/v1/appointments') {
      const body = m === 'GET' ? {} : await readBody(req);
      const sess = getSession(sidFrom(body, url));
      if (!sess) return json(res, 404, { success: false, error: 'session_not_found' });
      if (m === 'GET') return json(res, 200, { success: true, data: { appointments: sess.appointment ? [appointmentView(sess.appointment)] : [] } });
      if (m === 'POST') {
        if (!sess.profile) return json(res, 403, { success: false, error: 'profile_required' });
        const siteId = body.siteId || body.station_id || body.stationId;
        const s = SITES.find((x) => x.id === siteId || x.name === siteId);
        if (!s || !s.slots.includes(body.slot)) return json(res, 422, { success: false, error: 'invalid_slot' });
        if (sess.appointment) return json(res, 409, { success: false, error: 'already_booked', appointment: appointmentView(sess.appointment) });
        if (slotRemaining(s.id, body.slot) <= 0) return json(res, 409, { success: false, error: 'slot_full' });
        slotUsage.set(slotKey(s.id, body.slot), (slotUsage.get(slotKey(s.id, body.slot)) || 0) + 1);
        sess.appointment = { id: uid('apt'), siteId: s.id, slot: body.slot, status: 'booked', createdAt: now() }; sess.updatedAt = now();
        return json(res, 201, { success: true, data: { appointment: appointmentView(sess.appointment) } });
      }
      if (m === 'PATCH') {
        if (!sess.appointment || (body.id && body.id !== sess.appointment.id)) return json(res, 404, { success: false, error: 'appointment_not_found' });
        const s = SITES.find((x) => x.id === sess.appointment.siteId);
        if (!s || !s.slots.includes(body.slot)) return json(res, 422, { success: false, error: 'invalid_slot' });
        if (body.slot !== sess.appointment.slot) {
          if (slotRemaining(s.id, body.slot) <= 0) return json(res, 409, { success: false, error: 'slot_full' });
          slotUsage.set(slotKey(s.id, sess.appointment.slot), Math.max(0, (slotUsage.get(slotKey(s.id, sess.appointment.slot)) || 1) - 1));
          slotUsage.set(slotKey(s.id, body.slot), (slotUsage.get(slotKey(s.id, body.slot)) || 0) + 1);
          sess.appointment.slot = body.slot;
        }
        sess.updatedAt = now();
        return json(res, 200, { success: true, data: { appointment: appointmentView(sess.appointment) } });
      }
      return json(res, 405, { success: false, error: 'method_not_allowed' });
    }
    if (p === '/api/v1/me/pii') {
      const body = m === 'GET' ? {} : await readBody(req);
      const sess = getSession(sidFrom(body, url));
      if (!sess) return json(res, 404, { success: false, error: 'session_not_found' });
      if (m === 'GET') return json(res, 200, { success: true, data: { profile: publicProfile(sess.profile), consent: sess.consent } });
      if (m === 'PATCH') {
        if (!sess.profile) return json(res, 400, { success: false, error: 'profile_missing' });
        const merged = { ...sess.profile, ...body, sessionId: sess.id };
        delete merged.session_token;
        const valid = validProfile(merged);
        if (valid.errs.length) return json(res, 422, { success: false, error: 'validation_failed', details: valid.errs });
        sess.profile = valid.value; sess.updatedAt = now();
        return json(res, 200, { success: true, data: { profile: publicProfile(sess.profile) } });
      }
      if (m === 'DELETE') {
        if (sess.appointment) slotUsage.set(slotKey(sess.appointment.siteId, sess.appointment.slot), Math.max(0, (slotUsage.get(slotKey(sess.appointment.siteId, sess.appointment.slot)) || 1) - 1));
        sessions.delete(sess.id); revoked.add(sess.id);
        return json(res, 200, { success: true, data: { deleted: true, message: '已撤回授权并删除本会话数据' } });
      }
      return json(res, 405, { success: false, error: 'method_not_allowed' });
    }
    if (p.startsWith('/api/')) return json(res, 404, { error: 'not_found' });
    return serveStatic(req, res, p);
  } catch (e) {
    return json(res, 400, { error: 'bad_request', detail: String(e.message || e) });
  }
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => console.log(`Rider AI intake demo: http://localhost:${PORT}`));
}
module.exports = server;
