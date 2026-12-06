// 커피 장부 알림 서버 (Cloudflare Worker)
// - 사이트가 "게임 시작/공개"를 저장한 뒤 이 주소를 부르면,
//   Firestore의 games/current 를 직접 읽어서 실제로 그런 일이 있었을 때만 알림을 보냅니다.
// - 같은 게임에 같은 알림은 한 번만 보냅니다 (notifiedStart / notifiedReveal 기록).
// - 비밀값: FIREBASE_SA (Firebase 서비스 계정 JSON 전체)

const SITE = 'https://tmapcoffee.kro.kr';
const ALLOW_ORIGINS = [SITE, 'http://tmapcoffee.kro.kr'];
const KIND = { card: ['🃏', '카드 뽑기', '카드를', '가'], wheel: ['🎡', '룰렛', '칸을', '이'], ladder: ['🪜', '사다리 타기', '자리를', '가'] };
let cachedToken = null, cachedExp = 0;

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOW_ORIGINS.includes(origin) ? origin : SITE,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method === 'GET') return new Response('커피 장부 알림 서버 OK', { headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8' } });
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: cors });
    try {
      if (!env.FIREBASE_SA) throw new Error('FIREBASE_SA 비밀값이 없어요');
      const sa = JSON.parse(env.FIREBASE_SA);
      const result = await handle(sa);
      return new Response(JSON.stringify(result), { headers: { ...cors, 'Content-Type': 'application/json' } });
    } catch (e) {
      return new Response(JSON.stringify({ error: String((e && e.message) || e) }), { status: 500, headers: { ...cors, 'Content-Type': 'application/json' } });
    }
  }
};

function b64url(input) {
  let s;
  if (typeof input === 'string') s = btoa(unescape(encodeURIComponent(input)));
  else { const b = new Uint8Array(input); let bin = ''; for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]); s = btoa(bin); }
  return s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedExp - 60) return cachedToken;
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(header + '.' + claim));
  const jwt = header + '.' + claim + '.' + b64url(sig);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + jwt
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('구글 인증 실패: ' + JSON.stringify(j));
  cachedToken = j.access_token; cachedExp = now + (j.expires_in || 3600);
  return cachedToken;
}

function val(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('mapValue' in v) return fields(v.mapValue.fields || {});
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(val);
  return null;
}
function fields(f) { const o = {}; for (const k in f) o[k] = val(f[k]); return o; }
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

async function handle(sa) {
  const pid = sa.project_id;
  const base = `https://firestore.googleapis.com/v1/projects/${pid}/databases/(default)/documents`;
  const H = { Authorization: 'Bearer ' + (await getAccessToken(sa)) };

  for (let attempt = 0; attempt < 4; attempt++) {
    const gr = await fetch(base + '/games/current', { headers: H });
    if (gr.status === 404) return { skip: '게임 없음' };
    const gdoc = await gr.json();
    const g = fields(gdoc.fields || {});
    if (g.day !== kstToday()) return { skip: '오늘 게임 아님' };

    const cdoc = await (await fetch(base + '/config/main', { headers: H })).json();
    const cfg = fields(cdoc.fields || {});
    const name = id => ((cfg.members || []).find(m => m.id === id) || {}).name || '누군가';
    const k = KIND[g.kind] || KIND.card;
    const others = (g.cands || []).filter(id => id !== g.starterId);

    let ev = null;
    if (g.status === 'picking' && g.notifiedStart !== g.gid)
      ev = { field: 'notifiedStart', to: others, title: `${k[0]} ${k[1]}${k[3]} 시작됐어요!`, body: `${name(g.starterId)}님이 시작했어요. 내 ${k[2]} 골라주세요` };
    else if (g.status === 'revealed' && g.notifiedReveal !== g.gid)
      ev = { field: 'notifiedReveal', to: others, title: `🎉 ${name(g.winnerId)}님 당첨!`, body: `${k[1]} 결과가 나왔어요` };
    if (!ev) return { skip: '보낼 알림 없음' };

    // 같은 알림 두 번 방지: 읽은 시점 그대로일 때만 표시를 남김
    const pr = await fetch(`${base}/games/current?updateMask.fieldPaths=${ev.field}&currentDocument.updateTime=${encodeURIComponent(gdoc.updateTime)}`, {
      method: 'PATCH', headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { [ev.field]: { stringValue: g.gid } } })
    });
    if (!pr.ok) continue; // 그 사이에 바뀌었으면 다시 읽기

    const tj = await (await fetch(base + '/pushTokens?pageSize=300', { headers: H })).json();
    const toks = (tj.documents || []).map(d => ({ path: d.name, ...fields(d.fields || {}) })).filter(t => t.token && ev.to.includes(t.memberId));
    let sent = 0;
    for (const t of toks) {
      const r = await fetch(`https://fcm.googleapis.com/v1/projects/${pid}/messages:send`, {
        method: 'POST', headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: { token: t.token, data: { title: ev.title, body: ev.body, url: SITE + '/#game' }, webpush: { headers: { Urgency: 'high', TTL: '3600' } } } })
      });
      if (r.ok) sent++;
      else {
        const txt = await r.text();
        if (r.status === 404 || /UNREGISTERED/.test(txt)) await fetch('https://firestore.googleapis.com/v1/' + t.path, { method: 'DELETE', headers: H });
      }
    }
    return { sent, tokens: toks.length, to: ev.to.length, event: ev.field };
  }
  return { skip: '바쁨, 다음에' };
}
