// Keep only a fixed reason and a minimum wait. Provider bodies can contain
// sensitive values. Never include them or response headers in job messages.
function retryDelay(headers,now) {
  if(headers.get('x-should-retry')?.trim().toLowerCase()==='false') return null;
  const minimum=5000;
  const ms=headers.get('retry-after-ms');
  if(ms!=null) return /^\d+(\.\d+)?$/.test(ms)?Math.max(minimum,Math.ceil(Number(ms))):null;
  const after=headers.get('retry-after');
  if(after==null) return minimum;
  if(/^\d+(\.\d+)?$/.test(after)) return Math.max(minimum,Math.ceil(Number(after)*1000));
  if(!after.endsWith(' GMT')) return null;
  const date=Date.parse(after);
  return Number.isFinite(date)?Math.max(minimum,date-now()):null;
}

export async function rejection(response,authentication=false,now=Date.now) {
  const {status,headers}=response;
  if(status===401 || status===403) return {code:'credentials'};
  if(status===402) return {code:'quota'};
  const delayMs=retryDelay(headers,now);
  if(status===429 || status===503) {
    let body;
    try {body=await response.json()} catch {}
    const error=body?.error;
    // Only explicit rejections before processing are safe to resubmit.
    // An unknown 429 might be a billing limit. A generic 503 is ambiguous.
    if(error && !body.usage && !body.id && !body.output &&
      !['insufficient_quota','billing_hard_limit_reached','project_spend_limit_exceeded'].includes(error.type)) {
      if(status===429 && (['rate_limit_exceeded','slow_down'].includes(error.code) ||
        (error.type==='rate_limit_error' && !error.code))) return {code:'rateLimit',delayMs};
      if(status===503 && error.code==='server_is_overloaded') return {code:'overloaded',delayMs};
    }
    if(status===429) return {code:'quota'};
  }
  if(authentication && status>=500) return {code:'authUnavailable',delayMs};
  return {code:authentication?'credentials':'api'};
}
