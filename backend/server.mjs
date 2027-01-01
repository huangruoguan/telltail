import {createServer} from 'node:http';
import {readFileSync, mkdirSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {sessions, sessionLifetime, googleLogin, vault, requireThat, RequestError} from './auth.mjs';
import {accounts, change, monitoredDiary, snapshot} from './diary.mjs';
import {example} from './sample.mjs';
import {ringStaging,ringRealm} from './ring-staging.mjs';
import {householdStore,householdAccess} from './household.mjs';
import {localDay,checkDay} from './time.mjs';
import {deviceCookieAge} from './notifications.mjs';

const assets = new Map([
  ['/','text/html'], ['/app.js','text/javascript'], ['/client.js','text/javascript'],
  ['/theme.js','text/javascript'],
  ['/styles.css','text/css'], ['/sw.js','text/javascript'], ['/manifest.webmanifest','application/manifest+json'],
  ['/assets/icons.svg','image/svg+xml'],
  ['/assets/meal-icons.png','image/png'],
  ['/assets/ring.jpg','image/jpeg'],
  ...['portrait','wordmark','paper','mealtime','journal'].map(name => ['/assets/'+name+'.webp','image/webp']),
  ...[180,192,512].map(size => ['/assets/icon-'+size+'.png','image/png'])
]);
export const isPublicAsset=path=>assets.has(path);

// Safari probes the first two bytes before requesting the audio for playback.
let themeAudio;
function sendTheme(res,range) {
  themeAudio ??= readFileSync(new URL('../web/assets/theme.m4a',import.meta.url));
  const size=themeAudio.length;
  res.setHeader('Content-Type','audio/mp4');
  res.setHeader('Accept-Ranges','bytes');
  let start=0,end=size-1;
  if(range) {
    const parts=/^bytes=(\d*)-(\d*)$/i.exec(range);
    if(!parts || (!parts[1] && !parts[2])) start=size;
    else if(!parts[1]) start=Math.max(0,size-Number(parts[2]));
    else {
      start=Number(parts[1]);
      if(parts[2]) end=Math.min(end,Number(parts[2]));
    }
    if(start>end) {
      res.writeHead(416,{'Content-Range':'bytes */'+size});
      return res.end();
    }
    res.setHeader('Content-Range','bytes '+start+'-'+end+'/'+size);
  }
  res.writeHead(range?206:200,{'Content-Length':String(end-start+1)});
  res.end(themeAudio.subarray(start,end+1));
}

// A plan can contain one named serving per minute. Only schedule writes need
// the larger envelope. All other JSON requests keep their original ceiling.
export const diaryWriteBytes=256*1024;
function cookies(headers) {
  return Object.fromEntries((headers.cookie || '').split(/; */).map(v => v.split('=')));
}
function browserCookies(secure) {
  const cookieName=secure?'__Host-telltail':'telltail';
  const flowName=cookieName+'-signin',linkName=cookieName+'-ring',deviceName=cookieName+'-push';
  const cookie=(name,value,ttl)=>name+'='+value+'; Path=/; Max-Age='+ttl+'; HttpOnly; SameSite=Lax'+(secure?'; Secure':'');
  const clear=jar=>[cookieName,flowName,linkName,...(jar[deviceName]?[deviceName]:[])].map(name=>cookie(name,'',0));
  return {cookieName,flowName,linkName,deviceName,cookie,clear};
}
export function responseHeaders(secure) {
  return {
    'Cache-Control':'private, no-store',
    'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    'X-Content-Type-Options':'nosniff',
    'Referrer-Policy':'no-referrer',
    'X-Frame-Options':'DENY',
    'Cross-Origin-Resource-Policy':'same-origin',
    'Permissions-Policy':'camera=(), microphone=(), geolocation=()',
    ...(secure?{'Strict-Transport-Security':'max-age=31536000'}:{})
  };
}
const validPost=(headers,origin)=>headers.origin===origin && headers['x-telltail']==='1';
const signInRequired='Sign in to view your diary.';
const signInFailed='/?signin=failed';
const signedOut=(demo,linking)=>({signedIn:false,demo,...(linking?{linking:true}:{})});

// Only short-circuit browser requests that cannot use the household. A positive
// lookup never grants access. The handler checks again against the locked state.
export async function signedOutReply({method,path,headers,origin},needsLease) {
  const logout=path==='/auth/logout',callback=path==='/auth/callback';
  if(!logout && !callback && !path.startsWith('/api/v1/')) return;
  if(method==='POST' && !validPost(headers,origin)) return {status:403,body:{error:'Invalid request.'}};
  const {cookieName,flowName,linkName,deviceName,cookie,clear}=browserCookies(true);
  const jar=cookies(headers);
  if(callback) {
    const flow=jar[flowName];
    if(flow && await needsLease({flow})) return;
    return {status:303,location:signInFailed,cookies:[cookie(flowName,'',0)]};
  }
  // Even after session expiry an explicit logout must revoke this installation.
  const sid=jar[cookieName],device=logout && jar[deviceName];
  if((sid || device) && await needsLease({sid,device})) return;
  if(logout) return {status:200,body:{ok:true},cookies:clear(jar)};
  if(path==='/api/v1/session') return {status:200,body:signedOut(false,jar[linkName])};
  return {status:401,body:{error:signInRequired}};
}
async function readBody(req,type,limit=8192) {
  requireThat(req.headers['content-type']?.split(';')[0].trim().toLowerCase() === type,415);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    requireThat(bytes <= limit,413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function payload(req,limit) {
  const raw=await readBody(req,'application/json',limit);
  try {return JSON.parse(raw)} catch {throw new RequestError(400,'Invalid JSON.')}
}

export function createApp({db,origin,secret,clientID,clientSecret,demo=false,googleRequest,clock=Date.now,ringConfig,continuation,analysis}) {
  const site = new URL(origin);
  const secure = site.protocol === 'https:';
  const loopback = ['localhost','127.0.0.1'].includes(site.hostname);
  if (site.origin !== origin || (!secure && !loopback) || (demo && !loopback)) throw new Error('Invalid public origin');
  if (ringConfig && (demo || !secure)) throw new Error('Ring staging requires HTTPS and Google sign-in.');
  if (demo && (clientID || clientSecret)) throw new Error('Keep demo and real logins separate');
  if (!demo && (!clientID || !clientSecret)) throw new Error('Google OAuth client ID and secret required.');
  const {cookieName,flowName,linkName,deviceName,cookie,clear:clearCookies}=browserCookies(secure);
  const crypto = vault(secret);
  const home=ringConfig && householdStore({db,crypto,realm:ringRealm(ringConfig),restore:continuation?.restore});
  const ring=home && ringStaging({store:home,clock,config:ringConfig,continuation});
  const access=home && householdAccess({store:home,crypto,ownerEmail:ringConfig.ownerEmail,clock});
  const jobs=home && analysis?.(home,ring);
  // The standalone preview and Google-only server retain per-user diaries.
  const diaries = !home && accounts(db,crypto);
  const logins = access || sessions(db);
  const principal=sid=>access?access.session(sid)?.role:logins.get(sid,clock());
  const google = demo ? null : googleLogin({clientID,clientSecret,origin,requireEmail:Boolean(ring),
    flow:continuation?.google,clock},googleRequest);
  const server=createServer({maxHeaderSize:16384,requestTimeout:15000},async (req,res) => {
    const send = (status,data) => {
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(data));
    };
    const go = location => {res.writeHead(303,{Location:location});res.end()};
    for(const [name,value] of Object.entries(responseHeaders(secure))) res.setHeader(name,value);
    try {
      requireThat(req.headers.host === site.host,403);
      const {pathname:path,searchParams:query,origin:target} = new URL(req.url,origin);
      requireThat(target === origin,403);
      const get = req.method==='GET';
      const post = req.method==='POST';
      // Only these two Ring server-to-server routes bypass browser CSRF checks.
      if (ring && post && path==='/ring/token') {
        const form=await readBody(req,'application/x-www-form-urlencoded');
        await ring.token(new URLSearchParams(form.toString()));
        return send(200,{ok:true});
      }
      if (ring && post && path==='/ring/webhook') {
        const received=ring.webhook(await readBody(req,'application/json',65536),req.headers['x-signature']);
        await jobs?.admit(received);
        return send(200,{ok:true});
      }
      if (!get) requireThat(post && validPost(req.headers,origin),403);
      const jar = cookies(req.headers);
      const sid = jar[cookieName];
      if (get && assets.has(path)) {
        const content = readFileSync(new URL('../web'+(path==='/'?'/index.html':path),import.meta.url));
        res.writeHead(200,{'Content-Type':assets.get(path),'Cache-Control':'no-cache'});
        return res.end(content);
      }
      if (get && path==='/auth/google' && google) {
        const flow = google.begin();
        res.setHeader('Set-Cookie',cookie(flowName,flow.cookie,600));
        return go(flow.redirect);
      }
      if (get && path==='/auth/callback' && google) {
        const clear = cookie(flowName,'',0);
        res.setHeader('Set-Cookie',clear);
        let identity;
        try {identity = await google.finish(jar[flowName],query)}
        catch {return go(signInFailed)}
        // Reauthentication preserves this device only for the same verified
        // account and sharing grant, including after an idle session expires.
        logins.revoke(sid);
        let next;
        try {
          next=access ? access.signIn(identity) : logins.create(crypto.account(identity.sub),clock());
        } catch(e) {
          if(!(e instanceof RequestError) || e.status!==401) throw e;
        }
        const changed=jar[deviceName] && await jobs?.notifications?.switchAccount(jar[deviceName],access.session(next));
        const clearDevice=changed?[cookie(deviceName,'',0)]:[];
        if(!next) {
          res.setHeader('Set-Cookie',[clear,cookie(cookieName,'',0),cookie(linkName,'',0),...clearDevice]);
          return go(signInFailed);
        }
        res.setHeader('Set-Cookie',[clear,cookie(cookieName,next,sessionLifetime),...clearDevice]);
        return go('/');
      }
      if (post && demo && path==='/auth/example') {
        const owner = crypto.account(randomBytes(32).toString('hex'));
        logins.revoke(sid);
        diaries.save(owner,example(clock()),0);
        res.setHeader('Set-Cookie',cookie(cookieName,logins.create(owner,clock()),sessionLifetime));
        return send(200,{ok:true});
      }
      const user=principal(sid);
      const member=access && user==='member';
      if (ring && get && path==='/ring/link') {
        requireThat(!member,403);
        const handle=ring.redirect(query);
        res.setHeader('Set-Cookie',cookie(linkName,handle,600));
        return go('/');
      }
      if (post && path==='/auth/logout') {
        if(jar[deviceName]) await jobs?.notifications?.revoke(jar[deviceName],access.session(sid));
        logins.revoke(sid);
        if(user==='owner') ring?.cancel(jar[linkName]);
        res.setHeader('Set-Cookie',clearCookies(jar));
        return send(200,{ok:true});
      }
      if (get && path==='/api/v1/session') {
        if(!user) return send(200,signedOut(demo,ring && jar[linkName]));
        const result={signedIn:true,demo};
        if(ring && jar[linkName] && !member) result.linking=ring.preview(jar[linkName])??{expired:true};
        return send(200,result);
      }
      requireThat(user,401,signInRequired);
      if(get && path==='/api/v1/theme.m4a') return sendTheme(res,req.headers.range);
      if(jobs?.notifications && path==='/api/v1/notifications') {
        const command=post?await payload(req):undefined;
        const person=access.session(sid);
        requireThat(person?.role===user,403);
        const result=await jobs.notifications.settings(person,jar[deviceName],command,req.headers['user-agent']);
        if(result.cookie!==undefined)
          res.setHeader('Set-Cookie',cookie(deviceName,result.cookie,result.cookie?deviceCookieAge:0));
        return send(200,result.body);
      }
      // Personal notifications are the only settings that members can change.
      requireThat(!member || (get && (path==='/api/v1/diary' || path==='/api/v1/household')),
        403,'Only the owner can change household settings.');
      if(jobs && post && path==='/api/v1/analysis') {
        const command=await payload(req);
        requireThat(principal(sid)==='owner',403);
        return send(200,await jobs.control(command));
      }
      if(access && path==='/api/v1/household') {
        const command=post?await payload(req):undefined;
        const result=access.sharing(sid,command);
        if(command?.action==='remove') await jobs?.notifications?.unshare();
        return send(200,result);
      }
      if (ring && post && path==='/api/v1/ring/confirm') {
        const body=await payload(req);
        const result=await ring.confirm(jar[linkName],body?.challenge,()=>principal(sid)==='owner');
        res.setHeader('Set-Cookie',cookie(linkName,'',0));
        return send(200,result);
      }
      if (ring && post && path==='/api/v1/ring/cancel') {
        ring.cancel(jar[linkName]);
        res.setHeader('Set-Cookie',cookie(linkName,'',0));
        return send(200,{ok:true});
      }
      if (ring && post && path==='/api/v1/ring/refresh') {
        try {await ring.refresh()}
        catch(error) {
          await jobs?.refreshed(false);
          throw error;
        }
        await jobs?.refreshed(true);
        return send(200,{ok:true});
      }
      const dismiss=jobs && post && path==='/api/v1/warnings/dismiss';
      requireThat(dismiss || path==='/api/v1/diary',404,'Page not found.');
      const edit=post && !dismiss;
      const body=post?await payload(req,edit?diaryWriteBytes:undefined):undefined;
      if(dismiss) {
        requireThat(principal(sid)==='owner',403);
        requireThat(body && Object.keys(body).length===1 && typeof body.id==='string' &&
          /^[\w-]{43}$/.test(body.id) && query.has('day'),422);
        checkDay(query.get('day'));
      }
      const {diary,revision} = home ? home.read() : diaries.read(user);
      const now = clock();
      const savingPlan=edit && body?.command?.action==='preferences';
      const previous=jobs && savingPlan && {timeZone:diary.timeZone,schedule:diary.schedule,at:now};
      if (edit) {
        requireThat(principal(sid)===user,401);
        requireThat(body?.revision===revision,409,'The diary changed. Refresh before saving.');
        change(diary,body?.command,now);
      }
      // A plan save evaluates only today in the newly saved home time zone.
      // Historical pages are fetched separately on explicit diary reads.
      const requestedDay=savingPlan ? null : query.get('day');
      let display=ring ? {...diary,trackingSince:null,watchers:[]} : diary;
      let analysisView;
      if(jobs) {
        const today=localDay(now,diary.timeZone);
        const day=requestedDay || today;
        checkDay(day);
        requireThat(day<=today);
        analysisView=await jobs.display(diary,day,user==='owner',previous);
        display=monitoredDiary(diary,day,analysisView);
      }
      const view = snapshot(display,revision+(edit?1:0),requestedDay,now,demo);
      if(analysisView) {
        view.monitoring=analysisView.monitoring;
        view.analysis=analysisView.analysis;
        if(user==='owner') view.otherEvents=analysisView.otherEvents;
      }
      if(ring) {
        view.access=user;
        if(member) {
          // Share only the selected name. The local key reveals neither a
          // Ring device ID nor the size or order of the owner's camera list.
          const selected=view.cameras.find(c=>c.id===view.selectedCamera);
          view.cameras=selected?[{id:'selected',name:selected.name}]:[];
          view.selectedCamera=selected?'selected':null;
          view.ringTest={linked:ring.status(diary).linked};
        } else view.ringTest=ring.status(diary);
      }
      // Rebuild exactly what the owner can dismiss under the household lease.
      // Leave the plan revision, monitoring settings and delivery claims alone.
      analysisView?.overview(view,dismiss?body.id:undefined);
      if (edit) {
        if(home) home.save(diary,revision);
        else diaries.save(user,diary,revision);
      }
      return send(200,view);
    } catch (e) {
      // Never print URLs, login query strings, tokens, cookies, or diary content.
      if (e instanceof RequestError) return send(e.status,{error:e.message});
      return send(500,{error:'Unable to complete this request.'});
    }
  });
  if(ring) server.once('close',ring.close);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const demo = process.argv.includes('--demo');
  const staging=process.argv.includes('--ring-staging');
  if(staging && demo) throw new Error('Ring staging cannot be used with demo.');
  const port = Number(process.env.PORT || 4173);
  const origin = demo ? 'http://127.0.0.1:'+port : process.env.PUBLIC_ORIGIN;
  if (!demo && ![origin,process.env.TELLTAIL_KEY,process.env.GOOGLE_CLIENT_ID,process.env.GOOGLE_CLIENT_SECRET].every(Boolean))
    throw new Error('Missing account configuration. See README.md or run make demo for the isolated preview.');
  const folder = new URL('../Local/',import.meta.url);
  if (!demo) mkdirSync(folder,{recursive:true,mode:0o700});
  const db = new DatabaseSync(demo ? ':memory:' : fileURLToPath(new URL(staging?'ring-staging.sqlite':'accounts.sqlite',folder)));
  const options = demo ? {demo,secret:randomBytes(32).toString('base64')} : {
    secret:process.env.TELLTAIL_KEY,clientID:process.env.GOOGLE_CLIENT_ID,clientSecret:process.env.GOOGLE_CLIENT_SECRET
  };
  if(staging) options.ringConfig={clientID:process.env.RING_CLIENT_ID,clientSecret:process.env.RING_CLIENT_SECRET,
    hmacKey:process.env.RING_HMAC_KEY,ownerEmail:process.env.TELLTAIL_OWNER_GOOGLE_EMAIL};
  createApp({db,origin,...options}).listen(port,'127.0.0.1',() => {
    console.log('Telltail '+(demo?'sample diary':staging?'Ring staging (motion only)':'Google sign-in')+' at '+origin);
  });
}
