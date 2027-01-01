// The only interface from screens to the service. No account IDs are accepted.
async function call(path, data) {
  const response = await fetch(path, {
    credentials:'same-origin', cache:'no-store', redirect:'error',
    ...(data && {method:'POST', headers:{'Content-Type':'application/json','X-Telltail':'1'},
      body:JSON.stringify(data)})
  });
  const body = await response.json();
  if (!response.ok) throw Object.assign(new Error(body.error),{status:response.status});
  return body;
}
const endpoint = day => '/api/v1/diary' + (day ? '?day='+encodeURIComponent(day) : '');
export const api = {
  session: () => call('/api/v1/session'),
  demo: () => call('/auth/example', {}),
  signOut: () => call('/auth/logout', {}),
  household: command => call('/api/v1/household',command),
  notifications: command => call('/api/v1/notifications',command),
  dismissWarning: (day,id) => call('/api/v1/warnings/dismiss?day='+encodeURIComponent(day),{id}),
  analysis: (mode,version,revision) => call('/api/v1/analysis',{mode,version,revision}),
  limits: (limits,version,revision) => call('/api/v1/analysis',{action:'limits',limits,version,revision}),
  confirmRing: challenge => call('/api/v1/ring/confirm',{challenge}),
  cancelRing: () => call('/api/v1/ring/cancel',{}),
  refreshRing: () => call('/api/v1/ring/refresh',{}),
  read: day => call(endpoint(day)),
  settings: (day,revision,command) => call(endpoint(day), {revision,command})
};
