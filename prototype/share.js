/* ==========================================================================
 * 会诊码：共享重建接诊所需的病例来源、难度和患者身份。
 *
 *   SHARE.make(S)          → HX2 会诊码
 *   SHARE.parse(str)       → { ok, data } / { ok:false, err }
 *   SHARE.shorten(str)     → 将旧档案会诊码转换成 HX2
 *   SHARE.rebuild(data, E) → 重建同一例的接诊状态
 * ========================================================================== */
(function (root) {
  'use strict';

  const V = 2;
  const b64 = {
    enc(str) {
      const bytes = new TextEncoder().encode(str);
      let s = '';
      for (const b of bytes) s += String.fromCharCode(b);
      return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },
    dec(b) {
      let s = b.replace(/-/g, '+').replace(/_/g, '/');
      while (s.length % 4) s += '=';
      const bin = atob(s);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder().decode(bytes);
    },
  };

  /* 简单校验：FNV-1a 32 位，取 4 位 36 进制 */
  function check(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36).slice(-4);
  }

  function encodeAdmission({ c, s, g, d, p = {} }) {
    const payload = {
      v: V,
      c,
      s: c === 'gen' ? s ?? 0 : undefined,
      // 第 11、12 版仅更改 N7。N1–N6 沿用第 10 版会诊码，便于跨版本接诊。
      g: c === 'gen' ? ((g === 11 || g === 12) && d >= 1 && d <= 6 ? 10 : g ?? 1) : undefined,
      d,
      p: { n: p?.n || '患者', x: p?.x || '男', a: p?.a || 45, w: p?.w || 70, h: p?.h || 170 },
    };
    const body = b64.enc(JSON.stringify(payload));
    return 'HX2-' + body + '-' + check(body);
  }

  function make(S) {
    if (!S?.cas) return null;
    const p = S.patient || {};
    return encodeAdmission({
      c: S.cas.id === 'gen' || S.caseId === 'gen' ? 'gen' : (S.caseId || S.cas.id),
      s: S.seed ?? S.cas.seed,
      g: S.cas.genVersion,
      d: S.intake?.difficulty ?? S.diff ?? S.cas.diff ?? 3,
      p: { n: p.name, x: p.sex, a: p.age, w: p.weight, h: p.height },
    });
  }

  function parse(str) {
    if (!str) return { ok: false, err: '空内容' };
    const input = String(str).trim().replace(/[\u200B\uFEFF]/g, '');
    const starts = [...input.matchAll(/(?:^|[^A-Za-z0-9_-])(HX[12]-)/g)];
    if (starts.length > 1) return { ok: false, err: '检测到多个会诊码，请一次粘贴一个。' };
    // 聊天转发可能带说明、标点或硬换行。只用校验通过的完整码。
    const start = starts[0];
    const candidate = start ? input.slice(start.index + start[0].length - start[1].length) : input;
    const s = (candidate.match(/^[A-Za-z0-9_\s-]+/)?.[0] || '').replace(/\s+/g, '');
    const version = s.startsWith('HX2-') ? V : s.startsWith('HX1-') ? 1 : null;
    if (!version) return { ok: false, err: '请粘贴以 HX2- 或 HX1- 开头的会诊码' };
    const body = s.slice(4);
    const dash = body.lastIndexOf('-');
    if (dash < 0) return { ok: false, err: '会诊码不完整，请从原消息重新复制整段会诊码。' };
    const data = body.slice(0, dash);
    const sum = body.slice(dash + 1);
    if (check(data) !== sum) return { ok: false, err: '会诊码校验失败，可能在复制或发送时被截断。请让分享者重新发送完整会诊码。' };
    try {
      const obj = JSON.parse(b64.dec(data));
      if (!obj || obj.v !== version) return { ok: false, err: '会诊码版本不支持' };
      return { ok: true, data: obj };
    } catch (e) {
      return { ok: false, err: '会诊码解析失败' };
    }
  }

  function shorten(str) {
    const parsed = parse(str);
    return parsed.ok ? encodeAdmission(parsed.data) : null;
  }

  /* 重建同一例（不重放处置，玩家自己接手） */
  function rebuild(data, E) {
    if (!data) return null;
    let spec = data.c;
    if (data.c === 'gen') {
      if (!root.CASEGEN) return null;
      const gen = root.CASEGEN;
      const version = data.g ?? 1;
      const difficulty = data.d ?? 3;
      const seed = data.s ?? 0;
      if (!Number.isInteger(version) || version < 1 || version > gen.VERSION ||
          !Number.isInteger(difficulty) || difficulty < 1 || difficulty > gen.maximumDifficulty(version) ||
          !Number.isSafeInteger(seed)) return null;
      spec = gen.generateVersion(difficulty, seed, version);
    } else if (typeof spec !== 'string' || !Object.hasOwn(E.CASES, spec)) {
      return null;
    }
    const p = data.p;
    const identity = p ? {
      name: p.n || '患者', sex: p.x || '男', age: p.a || 45, weight: p.w || 70, height: p.h || 170,
    } : undefined;
    return E.create(spec, identity);
  }

  root.SHARE = { make, parse, shorten, rebuild, V };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.SHARE;
})(typeof globalThis !== 'undefined' ? globalThis : this);
