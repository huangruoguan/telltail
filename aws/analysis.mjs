import {setTimeout as delay} from 'node:timers/promises';
import {consumeDownload} from '../backend/ring-clip.mjs';
import {analyzeClip} from '../backend/video.mjs';

// Exactly one opaque ID. No action, time, URL, secret or media from the queue.
export function jobID(event,queue) {
  const [record]=event?.Records??[];
  if(!queue || event.Records.length!==1 || record?.eventSource!=='aws:sqs' ||
    record.eventSourceARN!==queue || typeof record.body!=='string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(record.body)) throw Error();
  return record.body;
}

const check=ok=>{if(!ok) throw Error()};
export async function runJob(id,{call,secret,remaining,request=fetch,sleep=delay,jitter=Math.random}) {
  let ticket;
  // Only poll for a short initial period, leaving time for a bounded GET,
  // upload, model call, cleanup and settlement within the Lambda timeout.
  for(let n=0;n<7;n++) {
    if(remaining()<270000) return call({step:'unavailable',id});
    ticket=await call({step:'prepare',id});
    if(ticket.action==='stop') return;
    if(ticket.action!=='wait') break;
    if(n===6) return call({step:'unavailable',id});
    await sleep(Math.min(32,4*2**n)*1000+Math.floor(jitter()*1500));
  }
  check(ticket.action==='download');
  const {attempt}=ticket;
  const outcome={step:'finish',id,attempt};
  const permit=async(step,fields={})=>{
    const result=await call({step,id,attempt,...fields});
    check(result.action==='proceed');
  };
  let uploading=false;
  try {
    let apiKey;
    try {
      apiKey=await secret();
      check(typeof apiKey==='string' && /^sk-[!-~]+$/.test(apiKey));
    } catch {outcome.failure='credentials';throw Error()}
    check(remaining()>=250000);
    await consumeDownload(ticket,request,async(bytes,start,length)=>{
      await permit('upload',{start,length});
      check(remaining()>=200000);
      uploading=true;
      const {output}=await analyzeClip(bytes,{apiKey,request,includeAudio:true,guard:{
        uploaded(){uploading=false},
        async start(){
          check(remaining()>=175000);
          await permit('start');
        },
        rejected(status) {
          if([400,401,402,403,413,429].includes(status)) uploading=false;
          if([401,403].includes(status)) outcome.failure='credentials';
          if([402,429].includes(status)) outcome.failure='quota';
        },
        usage(data){
          const {input_tokens:input,output_tokens:output,input_tokens_details:detail}=data??{};
          outcome.usage={input,output,cached:detail?.cached_tokens,cacheWrite:detail?.cache_write_tokens};
        },
        cleanupFailed(){outcome.cleanupFailed=true}
      }});
      const result={visits:output.visits,inspected:[...output.inspected],audioRanges:output.audioRanges};
      if(Buffer.byteLength(JSON.stringify(result))<64000) outcome.output=result;
    });
  } catch {
    // Neither file upload nor model submission has a retry path. Unknown
    // upload outcomes require review even when a file ID never arrived.
    if(uploading) outcome.cleanupFailed=true;
  }
  for(let n=0;n<3;n++) {
    try {await call(outcome);return}
    catch {if(n===2 || remaining()<12000) throw Error();await sleep(500*2**n)}
  }
}

export async function handler(event,context) {
  try {
    const {JOBS_ARN,WEB_ARN,OPENAI_SECRET_ARN}=process.env;
    const id=jobID(event,JOBS_ARN);
    const {LambdaClient,InvokeCommand}=await import('@aws-sdk/client-lambda');
    const {SecretsManagerClient,GetSecretValueCommand}=await import('@aws-sdk/client-secrets-manager');
    const lambda=new LambdaClient({maxAttempts:1});
    const secrets=new SecretsManagerClient({maxAttempts:1});
    await runJob(id,{
      remaining:()=>context.getRemainingTimeInMillis(),
      async secret(){
        const result=await secrets.send(new GetSecretValueCommand({SecretId:OPENAI_SECRET_ARN}),
          {abortSignal:AbortSignal.timeout(5000)});
        return JSON.parse(result.SecretString).OPENAI_API_KEY;
      },
      async call(message){
        const result=await lambda.send(new InvokeCommand({FunctionName:WEB_ARN,InvocationType:'RequestResponse',
          Payload:Buffer.from(JSON.stringify({analysisJob:message}))}),{abortSignal:AbortSignal.timeout(29000)});
        check(!result.FunctionError && result.StatusCode===200);
        const reply=JSON.parse(Buffer.from(result.Payload));
        check(reply.action);
        return reply;
      }
    });
  } catch {
    // Only this constant message may reach the platform logs or failure path.
    throw Error('Analysis job unavailable.');
  }
}
