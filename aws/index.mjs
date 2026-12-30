import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {DynamoDBClient,UpdateItemCommand} from '@aws-sdk/client-dynamodb';
import {SecretsManagerClient,GetSecretValueCommand} from '@aws-sdk/client-secrets-manager';
import {stagingHandler} from './staging.mjs';

const dynamo=new DynamoDBClient({maxAttempts:2});
const secrets=new SecretsManagerClient({maxAttempts:2});
const {PILOT_TABLE,PILOT_SECRET,PILOT_ORIGIN}=process.env;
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
  async finish({owner},data) {
    await update({UpdateExpression:(data?'SET payload=:data ':'')+'REMOVE leaseId, leaseUntil',
      ConditionExpression:'leaseId=:owner',
      ExpressionAttributeValues:{':owner':{S:owner},...(data?{':data':{B:data}}:{})}});
  }
};

export const handler=stagingHandler({origin:PILOT_ORIGIN,configuration,store});
