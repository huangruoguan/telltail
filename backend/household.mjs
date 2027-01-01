import {randomUUID} from 'node:crypto';
import {requireThat,sessions} from './auth.mjs';
import {accounts} from './diary.mjs';

// One owner plus seven places, including people who have not signed in yet.
const householdLimit=8;

// This adapter owns the single-home SQLite layout. In Lambda the same tables
// are restored and committed together under the existing staging lease.
export function householdStore({db,crypto,realm,restore}) {
  const diaries=accounts(db,crypto);
  const owners=sessions(db,realm);
  const members=sessions(db,'member:'+realm+':');
  db.exec('CREATE TABLE IF NOT EXISTS household (id TEXT PRIMARY KEY, body BLOB)');
  db.exec('CREATE TABLE IF NOT EXISTS ring_staging (realm TEXT PRIMARY KEY, owner TEXT, body BLOB)');
  restore?.();

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result=fn();
      db.exec('COMMIT');
      return result;
    } catch(e) {db.exec('ROLLBACK');throw e}
  }
  const check=ok=>requireThat(ok,503,'Household storage needs review.');
  const sealHome=home=>crypto.seal(home,'household:'+home.id);
  function loadHome() {
    const rows=db.prepare('SELECT * FROM household').all();
    check(rows.length<=1);
    if(!rows.length) return;
    const row=rows[0], home=crypto.open(row.body,'household:'+row.id);
    check(home.id===row.id && home.realm===realm);
    // Keep the existing grant ID and Google binding so sessions and devices
    // continue to work. Persist the list on the next normal household write.
    if(home.member) {
      check(!home.members);
      home.members=[home.member];
      delete home.member;
    }
    home.members??=[];
    check(Array.isArray(home.members) && home.members.length<householdLimit);
    return home;
  }

  // Upgrade the old owner-keyed pilot in place. Never infer ownership from
  // the first incoming sign-in. Refuse ambiguous or disconnected records.
  const id=transaction(()=>{
    const home=loadHome();
    const records=db.prepare('SELECT * FROM diaries').all();
    const links=db.prepare('SELECT * FROM ring_staging').all();
    check(records.length<=1 && links.length<=1);
    const [diary]=records,[link]=links;
    check(!link || (link.realm===realm && link.owner===diary?.owner));
    if(home) {
      check(!diary || diary.owner===home.id);
      return home.id;
    }
    const owner=diary?.owner;
    check(!diary || /^[\w-]{43}$/.test(owner));
    const id='home_'+randomUUID();
    if(diary) {
      const data=crypto.open(diary.body,owner+':'+diary.revision);
      check(Boolean(data.link)===Boolean(link));
      if(link) {
        const grant=crypto.open(link.body,realm+':'+owner);
        check(grant.account===data.link.account);
        delete grant.owner;
        db.prepare('UPDATE ring_staging SET owner=?,body=? WHERE realm=?')
          .run(id,crypto.seal(grant,realm+':'+id),realm);
      }
      if(data.name==='Tuanzi' || data.name==='My cat') data.name='Tuanz';
      db.prepare('UPDATE diaries SET owner=?,body=? WHERE owner=?')
        .run(id,crypto.seal(data,id+':'+diary.revision),owner);
    }
    db.prepare('INSERT INTO household VALUES (?,?)').run(id,sealHome({id,realm,owner}));
    return id;
  });
  function updateHome(home) {
    check(home.id===id && home.realm===realm);
    db.prepare('UPDATE household SET body=? WHERE id=?').run(sealHome(home),id);
  }
  return {
    id,owners,members,loadHome,updateHome,transaction,
    read() {
      const record=diaries.read(id);
      if(!record.revision) record.diary.name='Tuanz';
      return record;
    },
    save:(diary,revision)=>diaries.save(id,diary,revision),
    getGrant() {
      const row=db.prepare('SELECT body FROM ring_staging WHERE realm=? AND owner=?').get(realm,id);
      if(row) return crypto.open(row.body,realm+':'+id);
    },
    saveGrant(grant) {
      db.prepare('INSERT OR REPLACE INTO ring_staging VALUES (?,?,?)')
        .run(realm,id,crypto.seal(grant,realm+':'+id));
    },
    removeGrant() {
      db.prepare('DELETE FROM ring_staging WHERE realm=? AND owner=?').run(realm,id);
    }
  };
}

// Only the server chooses a role. Member cookies never enter the owner realm.
export function householdAccess({store,crypto,ownerEmail,clock}) {
  const admin=ownerEmail.toLowerCase();
  // Dotted variants cannot take a second place. Sign-in still requires the
  // exact primary address returned by Google and its original subject.
  const mailbox=email=>email.replaceAll('.','');
  function signIn({sub,email}) {
    const home=store.loadHome();
    const subject=crypto.account(home.realm+':'+sub);
    if(email===admin) {
      requireThat(!home.owner || home.owner===subject,401);
      if(!home.owner) store.updateHome({...home,owner:subject});
      return store.owners.create(subject,clock());
    }
    const member=home.members.find(m=>m.email===email);
    requireThat(home.owner && member && home.owner!==subject &&
      (!member.subject || member.subject===subject) &&
      !home.members.some(m=>m!==member && m.subject===subject),401);
    if(!member.subject) {
      member.subject=subject;
      store.updateHome(home);
    }
    return store.members.create(member.id,clock());
  }
  function session(sid,home) {
    if(!sid) return;
    home??=store.loadHome();
    if(home.owner && store.owners.get(sid,clock())===home.owner) return {role:'owner',recipient:home.owner};
    const id=store.members.get(sid,clock());
    if(id && home.members.some(m=>m.id===id && m.subject)) return {role:'member',recipient:id};
  }
  function sharing(sid,command) {
    const home=store.loadHome();
    const user=session(sid,home);
    if(user?.role==='member' && command===undefined) {
      // Only the address this person signed in with, never the grant ID.
      const member=home.members.find(m=>m.id===user.recipient);
      return {member:{email:member.email}};
    }
    requireThat(user?.role==='owner',403);
    if(command!==undefined) {
      if(command?.action==='share') {
        const email=typeof command.email==='string'?command.email.trim().toLowerCase():'';
        requireThat(email.length<=254 && /^[a-z0-9]+(?:\.[a-z0-9]+)*@gmail\.com$/.test(email) &&
          mailbox(email)!==mailbox(admin),422,'Enter the other person’s primary Gmail address.');
        requireThat(!home.members.some(m=>mailbox(m.email)===mailbox(email)),409,'This person already has access.');
        requireThat(home.members.length+1<householdLimit,409,'This household already has '+householdLimit+' people.');
        home.members.push({email,id:randomUUID()});
      } else {
        const index=home.members.findIndex(m=>m.id===command?.id);
        requireThat(command?.action==='remove' && index>=0,
          409,'Sharing has changed. Reopen household settings.');
        // A new grant always gets a new ID, including for a re-added address.
        home.members.splice(index,1);
      }
      store.updateHome(home);
    }
    return {limit:householdLimit,members:home.members.map(({id,email})=>({id,email}))};
  }
  function revoke(sid) {
    store.owners.revoke(sid);
    store.members.revoke(sid);
  }
  return {signIn,session,sharing,revoke};
}
