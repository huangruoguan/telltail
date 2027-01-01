import {randomUUID} from 'node:crypto';

const minute=60000;
const confirmAfter=5*minute,recheckAfter=15*minute;

// The selected camera has one incident regardless of how many events,
// meals or devices report it. A new signal invalidates in-flight probes.
// These mutations are saved under the same household lease as the diary.
export function cameraConnection(watch,clock,changed) {
  function update(at) {
    watch.cameraSignal=randomUUID();
    if(at!==undefined) watch.cameraObservedAt=at;
    changed();
  }
  function recheck(at) {
    if(!watch.cameraIssue) return;
    watch.cameraIssue.checkAt=clock();
    update(at);
  }
  function problem(code,{at=clock(),history=false,configuration=false,detached=false,checked=false}={}) {
    const since=Math.min(clock(),at);
    const issue=watch.cameraIssue??={id:randomUUID(),since,checkAt:since+confirmAfter};
    issue.code=code;
    if(history) issue.history=true;
    if(configuration) issue.configuration=true;
    if(detached) issue.detached=true;
    if(checked) {
      // After revocation no further Ring calls are authorized. The owner
      // must reconnect the camera and explicitly resume Meal watch.
      const due=issue.since+confirmAfter;
      issue.checkAt=since<due?due:issue.detached?null:since+recheckAfter;
    }
    update(since);
    return issue;
  }
  function signal({at,online}) {
    // A delayed webhook can still matter to the diary. It must not reopen
    // an incident after a newer successful check. Online is only a hint.
    if(at<watch.cameraObservedAt) return;
    if(online) recheck(at);
    else if(!watch.cameraIssue || at!==watch.cameraObservedAt) problem('cameraOffline',{at});
  }
  function sample({online,unavailable,events}) {
    const now=clock();
    const prior=watch.cameraIssue;
    if(online===true && !unavailable && (!prior?.history || events)) {
      delete watch.cameraIssue;
      update(now);
      if(prior) return {id:prior.id,type:'cameraRestored'};
      return;
    }
    const type=online===false?'cameraOffline':'cameraUnavailable';
    const issue=problem(type,{at:now,history:unavailable==='history',checked:true});
    if(now>=issue.since+confirmAfter) return {id:issue.id,type};
  }
  return {problem,recheck,signal,sample};
}
