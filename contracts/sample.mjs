import {example} from '../backend/sample.mjs';
import {snapshot} from '../backend/diary.mjs';
const now = Date.parse('2026-12-30T20:00:00Z');
console.log(JSON.stringify(snapshot(example(now),1,null,now,true)));
