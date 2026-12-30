import {randomUUID} from 'node:crypto';
import {blank,instant,iso,localDay,previousDay} from './diary.mjs';
import {observations} from './analysis.mjs';

// Fixed, read-only examples. No user media or Ring event history.
export function example(now) {
  const d=blank();
  d.name='Tuanzi';
  d.link={account:'sample-only',selected:'sample-1',cameras:[
    {id:'sample-1',name:'Feeding area'},{id:'sample-2',name:'Front door'},{id:'sample-3',name:'Backyard'}
  ]};
  const yesterday=previousDay(localDay(now,d.timeZone));
  const missedDay=previousDay(yesterday),gapDay=previousDay(missedDay);
  d.trackingSince=iso(instant(gapDay,0,d.timeZone));
  for(const day of [yesterday,missedDay,gapDay]) {
    const add=(minute,to,station,activity,summary,intakeSeconds=[],headDown=[])=>{
      const sample={from:0,to,station,activity,summary,intakeSeconds,headDown,clearIntake:intakeSeconds.length>0};
      const inspected=new Set(Array.from({length:to},(_,s)=>s));
      d.visits.push(...observations({visits:[sample],inspected},instant(day,minute,d.timeZone),to*1000,()=>randomUUID()));
    };
    add(481,51,'dispenser','EATING_DRY','She took several bites from the PETKIT tray, looked up, then went back for more.',[4,12,29]);
    add(495,37,'water','DRINKING','She drank from the metal bowl closest to the camera, then walked away.');
    if(day===yesterday) add(782,35,'dispenser','EATING_DRY','She lowered her head into the PETKIT tray twice.',[],
      [{from:5,to:17},{from:27,to:35}]);
    if(day===missedDay) add(784,16,'dispenser','INVESTIGATING','She looked into the PETKIT tray, then walked away.');
    if(day===gapDay) d.gaps.push({start:iso(instant(day,780,d.timeZone)),end:iso(instant(day,840,d.timeZone))});
  }
  return d;
}
