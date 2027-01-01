import {
  randomBytes, createHash, createHmac, createPublicKey, verify, timingSafeEqual,
  createCipheriv, createDecipheriv, hkdfSync
} from 'node:crypto';

const random = () => randomBytes(32).toString('base64url');
export const hash = value => createHash('sha256').update(value).digest('base64url');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));

export class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export function requireThat(test, status = 400, message = 'Invalid request.') {
  if (!test) throw new RequestError(status, message);
}

// User IDs come exclusively from a verified Google subject. Separate keys keep
// the index independent from the authenticated encryption of each diary.
export function vault(secret) {
  const root = Buffer.from(secret, 'base64');
  if (root.length !== 32) throw new Error('A 32-byte base64 TELLTAIL_KEY is required.');
  const derive = label => hkdfSync('sha256', root, 'telltail-v1', label, 32);
  const indexKey = derive('account');
  const key = derive('diary');
  return {
    account(sub) {
      return createHmac('sha256', indexKey).update('google:' + sub).digest('base64url');
    },
    seal(data, context) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(context));
      const bytes = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
    open(data, context) {
      const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      cipher.setAAD(Buffer.from(context));
      cipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]));
    }
  };
}

const authorize = 'https://accounts.google.com/o/oauth2/v2/auth';
const tokens = 'https://oauth2.googleapis.com/token';
const keys = 'https://www.googleapis.com/oauth2/v3/certs';
const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString());
export function verifyIdentity(token, jwks, audience, nonce, now = Date.now() / 1000, requireEmail) {
  const parts = token.split('.');
  requireThat(parts.length === 3, 401);
  const [header, claims, signature] = parts;
  const {alg, kid} = decode(header);
  requireThat(alg === 'RS256' && typeof kid === 'string', 401);
  const jwk = jwks.find(k => k.kid === kid && k.kty === 'RSA' && k.use === 'sig' && k.alg === 'RS256');
  requireThat(jwk && verify('RSA-SHA256', Buffer.from(header + '.' + claims),
    createPublicKey({key: jwk, format:'jwk'}), Buffer.from(signature, 'base64url')), 401);
  const p = decode(claims);
  requireThat(['accounts.google.com','https://accounts.google.com'].includes(p.iss) &&
    p.aud === audience && (!p.azp || p.azp === audience) && same(p.nonce, nonce) &&
    Number.isSafeInteger(p.exp) && p.exp > now && Number.isSafeInteger(p.iat) &&
    p.iat <= now + 60 && p.iat >= now - 660 &&
    typeof p.sub === 'string' && p.sub.length > 0 && p.sub.length <= 255, 401);
  if (!requireEmail) return {sub:p.sub};
  requireThat(p.email_verified===true && typeof p.email==='string' && p.email.length>0,401);
  return {sub:p.sub,email:p.email.toLowerCase()};
}

export function googleLogin({clientID, clientSecret, origin, requireEmail,flow=new Map(),clock=Date.now}, request = fetch) {
  const redirect = origin + '/auth/callback';
  let cached;
  async function getJSON(url, options) {
    const result = await request(url, { ...options, redirect:'error', signal:AbortSignal.timeout(9000) });
    requireThat(result.ok, 401);
    return result.json();
  }
  return {
    begin() {
      for (const [id, f] of flow) if (f.expires <= clock()) flow.delete(id);
      requireThat(flow.size < (requireEmail?32:500), 429, 'Try again later.');
      const cookie = random(), state = random(), verifier = random(), nonce = random();
      flow.set(hash(cookie), {state, verifier, nonce, expires: clock() + 600000});
      const params = new URLSearchParams({
        client_id:clientID, redirect_uri:redirect, response_type:'code', scope:requireEmail?'openid email':'openid',
        code_challenge_method:'S256', code_challenge:hash(verifier), nonce, state, prompt:'select_account'
      });
      return {cookie, redirect:authorize + '?' + params};
    },
    async finish(cookie, params) {
      const id = hash(cookie || '');
      const pending = flow.get(id);
      flow.delete(id);
      requireThat(pending && pending.expires > clock() &&
        same(pending.state, params.get('state')) && params.get('code') && !params.has('error'), 401);
      const result = await getJSON(tokens, {method:'POST', body:new URLSearchParams({
        grant_type:'authorization_code', code:params.get('code'), code_verifier:pending.verifier,
        redirect_uri:redirect, client_id:clientID, client_secret:clientSecret
      })});
      if (!cached || cached.expires <= clock()) {
        const {keys: jwks} = await getJSON(keys);
        cached = {jwks, expires:clock() + 300000};
      }
      return verifyIdentity(result.id_token, cached.jwks, clientID, pending.nonce, clock()/1000, requireEmail);
    }
  };
}

// Max-Age is in seconds. The database stores absolute deadlines in milliseconds.
export const sessionLifetime = 30 * 86400;
const idle = 7 * 86400 * 1000;

export function sessions(db, realm='') {
  const digestOf=sid=>hash(realm+sid);
  db.exec('CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, owner TEXT, idle INTEGER, expiry INTEGER)');
  return {
    create(owner, now = Date.now()) {
      db.prepare('DELETE FROM sessions WHERE idle <= ? OR expiry <= ?').run(now, now);
      const sid = random();
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(digestOf(sid), owner, now+idle, now+sessionLifetime*1000);
      return sid;
    },
    get(sid, now = Date.now()) {
      if (!sid) return;
      const digest = digestOf(sid);
      const row = db.prepare('SELECT * FROM sessions WHERE digest=?').get(digest);
      if (!row || row.idle <= now || row.expiry <= now) return;
      if (row.idle < now + idle - 60000)
        db.prepare('UPDATE sessions SET idle=? WHERE digest=?').run(now+idle, digest);
      return row.owner;
    },
    revoke(sid) {
      if (sid) db.prepare('DELETE FROM sessions WHERE digest=?').run(digestOf(sid));
    }
  };
}
