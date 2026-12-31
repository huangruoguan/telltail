import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {DynamoDBClient,GetItemCommand,TransactWriteItemsCommand,UpdateItemCommand} from '@aws-sdk/client-dynamodb';
import {SQSClient,SendMessageCommand} from '@aws-sdk/client-sqs';
import {SecretsManagerClient,GetSecretValueCommand} from '@aws-sdk/client-secrets-manager';
import {stagingHandler} from './staging.mjs';
import {webPush} from '../backend/web-push.mjs';
import pushLibrary from './push-vendor.cjs';

const dynamo=new DynamoDBClient({maxAttempts:2});
const secrets=new SecretsManagerClient({maxAttempts:2});
const sqs=new SQSClient({maxAttempts:1});
const {PILOT_TABLE,PILOT_SECRET,PILOT_ORIGIN,JOBS_URL}=process.env;
const enqueue=id=>sqs.send(new SendMessageCommand({QueueUrl:JOBS_URL,MessageBody:id,DelaySeconds:75}),
  {abortSignal:AbortSignal.timeout(3000)});
let cache;
async function configuration() {
  if(cache?.until>Date.now()) return cache.config;
  const {SecretString}=await secrets.send(new GetSecretValueCommand({SecretId:PILOT_SECRET}));
  const s=JSON.parse(SecretString);
  const config={secret:s.TELLTAIL_KEY,clientID:s.GOOGLE_CLIENT_ID,clientSecret:s.GOOGLE_CLIENT_SECRET,
    ringConfig:{clientID:s.RING_CLIENT_ID,clientSecret:s.RING_CLIENT_SECRET,
      hmacKey:s.RING_HMAC_KEY,ownerEmail:s.TELLTAIL_OWNER_GOOGLE_EMAIL}};
  if(![config.secret,config.clientID,config.clientSecret,...Object.values(config.ringConfig)]
    .every(v=>typeof v==='string' && v.length)) return null;
  cache={until:Date.now()+60000,config};
  return config;
}
const update=params=>dynamo.send(new UpdateItemCommand({TableName:PILOT_TABLE,Key:{pk:{S:'staging-v1'}},...params}));
const store={
  async claim() {
    const owner=randomUUID();
    for(let attempt=0;attempt<5;attempt++) {
      const now=Date.now();
      try {
        const {Attributes}=await update({
          UpdateExpression:'SET leaseId=:owner, leaseUntil=:until',
          ConditionExpression:'attribute_not_exists(leaseId) OR leaseUntil<:now OR leaseId=:owner',
          ExpressionAttributeValues:{':owner':{S:owner},':now':{N:String(now)},':until':{N:String(now+35000)}},
          ReturnValues:'ALL_NEW'
        });
        return {owner,data:Attributes?.payload?.B};
      } catch(e) {
        if(e.name!=='ConditionalCheckFailedException' || attempt===4) throw e;
        await delay(40*(attempt+1));
      }
    }
  },
  async read(key) {
    const result=await dynamo.send(new GetItemCommand({TableName:PILOT_TABLE,Key:{pk:{S:key}},ConsistentRead:true}));
    if(!result.Item) return;
    if(!result.Item.payload?.B) throw Error();
    return result.Item.payload.B;
  },
  async finish({owner},data,changes=[]) {
    const params={UpdateExpression:(data?'SET payload=:data ':'')+'REMOVE leaseId, leaseUntil',
      ConditionExpression:'leaseId=:owner',
      ExpressionAttributeValues:{':owner':{S:owner},...(data?{':data':{B:data}}:{})}};
    if(!changes.length) return update(params);
    // The lease condition fences every update, including a stale worker
    // racing a pause request. SDK retries reuse the transaction token.
    const item=(key,fields)=>({Update:{TableName:PILOT_TABLE,Key:{pk:{S:key}},...fields}});
    await dynamo.send(new TransactWriteItemsCommand({ClientRequestToken:owner,TransactItems:[
      item('staging-v1',params),
      ...changes.map(([key,bytes])=>item(key,{UpdateExpression:'SET payload=:data',
        ExpressionAttributeValues:{':data':{B:bytes}}}))
    ]}));
  }
};

// Fixed diagnostic codes only. Never log delivery URLs, message bodies or errors.
export const handler=stagingHandler({origin:PILOT_ORIGIN,configuration,store,enqueue,push:webPush(pushLibrary),
  report:code=>console.warn('Meal clock',code)});
