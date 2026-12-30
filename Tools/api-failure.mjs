// The provider's message can contain credentials or account details. Display
// only known codes, local guidance and a numeric Retry-After for rate limits.
const guidance=new Map([
  ['credit_balance_exhausted','Check the API credit grants for the organization that owns Telltail.'],
  ['organization_usage_limit_exceeded','Check the API organization’s approved usage tier.'],
  ['organization_spend_limit_exceeded','Check the API organization’s enforced spending limit.'],
  ['project_spend_limit_exceeded','Check the Telltail project’s enforced spending limit.'],
  ['api_key_spend_limit_exceeded','Check the test key’s monthly spending limit.'],
  ['insufficient_quota','Check the API credit balance and enforced limits before retrying.'],
  ['rate_limit_exceeded','Check the model’s token and request limits. One clip can exceed the token limit.']
]);

export async function apiFailure(phase,response) {
  const prefix=`OpenAI ${phase} failed (HTTP ${response.status}).`;
  if(response.status!==429) return prefix;
  let error;
  try { error=(await response.json())?.error } catch { /* No usable JSON. */ }
  const code=[error?.code,error?.type].find(value=>guidance.has(value));
  if(!code) return prefix+' Check API credits, spending limits and rate limits before retrying.';
  const retry=response.headers.get('retry-after');
  const wait=code==='rate_limit_exceeded' && /^\d{1,6}$/.test(retry??'')
    ? ` Wait at least ${Number(retry)} seconds before another request.` : '';
  return `${prefix} ${code}. ${guidance.get(code)}${wait}`;
}
