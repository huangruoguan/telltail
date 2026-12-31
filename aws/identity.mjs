import {rejection} from './openai-error.mjs';

// Both bearer tokens stay inside this invocation. Neither the queue nor the
// caller can choose the role, exchange endpoint, audience or project identity.
const audience = 'https://api.openai.com/v1';
const exchange = 'https://auth.openai.com/oauth/token';
const duration = 300;
const validID = id => typeof id === 'string' && /^(?!sk-)[A-Za-z0-9_-]{6,128}$/.test(id);

async function mint(input) {
  const {STSClient, GetWebIdentityTokenCommand} = await import('@aws-sdk/client-sts');
  const client = new STSClient({region:'us-east-2', maxAttempts:1});
  try {
    const reply = await client.send(new GetWebIdentityTokenCommand(input),
      {abortSignal:AbortSignal.timeout(6000)});
    return reply.WebIdentityToken;
  } finally {
    client.destroy();
  }
}

// Never propagate SDK errors, OAuth response bodies, headers or issuer claims.
export async function workloadIdentity({issue=mint, request=fetch, env=process.env, now=Date.now}={}) {
  let stage = 'configuration',signal;
  try {
    const {OPENAI_IDENTITY_PROVIDER_ID:provider, OPENAI_SERVICE_ACCOUNT_ID:service} = env;
    if (!validID(provider) || !validID(service)) throw Error();
    stage = 'sts';
    const jwt = await issue({Audience:[audience], SigningAlgorithm:'ES384', DurationSeconds:duration});
    if (typeof jwt !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt)) throw Error();
    stage = 'exchange';
    signal=AbortSignal.timeout(30000);
    const response = await request(exchange, {
      method:'POST', redirect:'error', cache:'no-store', signal,
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({
        grant_type:'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token_type:'urn:ietf:params:oauth:token-type:jwt',
        subject_token:jwt, identity_provider_id:provider, service_account_id:service,
      }),
    });
    if (!response.ok) {
      if ([400,401,403,429].includes(response.status)) stage += '-' + response.status;
      return {failure:stage,...await rejection(response,true,now)};
    }
    stage = 'token';
    const result = await response.json();
    const token = result.access_token;
    const lifetime = result.expires_at - Math.floor(now()/1000);
    // The worker also checks remaining token life before any resubmission.
    if (result.token_type?.toLowerCase() !== 'bearer' ||
        !Number.isSafeInteger(result.expires_at) || lifetime < 240 || lifetime > duration+5 ||
        typeof token !== 'string' || !/^[A-Za-z0-9._~+/=-]+$/.test(token)) throw Error();
    stage = 'permissions';
    const scopes = new Set(result.scope?.split(/\s+/));
    if (!scopes.has('api.files.write') || !scopes.has('api.responses.write') ||
        [...scopes].some(s=>!/^api\.(files|responses)\.(read|write)$/.test(s))) throw Error();
    return {token,expiresAt:result.expires_at*1000};
  } catch(error) {
    if(signal?.aborted || ['TimeoutError','AbortError'].includes(error?.name))
      return {failure:stage+'-timeout',code:'authTimeout',delayMs:5000};
    if((stage==='exchange' && error instanceof TypeError) ||
      (stage==='sts' && (error?.$retryable || error?.$metadata?.httpStatusCode>=500)))
      return {failure:stage,code:'authUnavailable',delayMs:5000};
    return {failure:stage};
  }
}

// Direct authenticated Lambda invocation only. Never accept Records, a URL,
// user input or a job alongside the diagnostic. Return no token material.
export async function checkIdentity(authenticate=workloadIdentity) {
  const {token,failure} = await authenticate();
  return token ? {authenticated:true} : {authenticated:false,stage:failure};
}
