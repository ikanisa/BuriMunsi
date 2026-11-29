import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {NATIVE_AUTO_SCHEMA_VERSION} from '../../../../supabase/functions/_shared/domain/burimunsi/native-auto-parser.js';

const sha=text=>createHash('sha256').update(text).digest('hex');

export async function exerciseReceiptSourceProof({client,group,flow,fullWire,providerOutput,enable,assign,notices,makeWorker,closeDelivery}){
 const member=randomUUID(),memberPhone='+250780000081';
 await client.query("INSERT INTO app.users(id,access_status,member_type,momo_number) VALUES($1,'active','app',$2)",[member,memberPhone]);
 await client.query('INSERT INTO app.memberships(collection_id,user_id,active) VALUES($1,$2,1)',[group,member]);
 await enable(member,memberPhone);

 const source=(reference,own=false)=>{
  const sample=fullWire();
  const body=sample.rawBody.replace('987654322',reference);
  const rawBody=own?body.replace(providerOutput(body).payer_identifier_raw,memberPhone):body;
  return {...sample,rawBody};
 };
 // Older standalone binaries sent the same validated model output and facts to
 // auto_finish, without a separately authenticated role/route witness.
 const priorParser=Object.create(flow.parser);
 priorParser.authority={write:fn=>flow.parser.authority.write(tx=>fn({unsafe:(sql,params)=>
  sql.includes("set_config('burimunsi.receipt_source_proof'")?Promise.resolve([]):tx.unsafe(sql,params)}))};
 const capture=async(base,{suffix='',scope,model,parser=flow.parser,relation='accepted'}={})=>{
  const {receivingSimScope,...oldWire}=base;
  const wire={...oldWire,requestId:randomUUID(),sourceKey:sha(randomUUID()),rawBody:base.rawBody+suffix,
   ...(scope===undefined?{}:{receivingSimScope:scope})};
  const admitted=await flow.route('',wire);
  flow.provider({...providerOutput(base.rawBody),schema_version:NATIVE_AUTO_SCHEMA_VERSION,wallet_effect:'credit',...model});
  assert.deepEqual(await parser.process(admitted.sourceId),{state:'completed',relation});
  const {rows:[raw]}=await client.query(`SELECT s.body_sha256,EXISTS(SELECT FROM burimunsi.raw_sms r WHERE r.id=s.id) AS retained
    FROM app.sms_receipts s WHERE s.id=$1`,[admitted.sourceId]);
  assert.deepEqual(raw,{body_sha256:sha(wire.rawBody),retained:true});
  return admitted.sourceId;
 };
 const blocked=async id=>{
  await assert.rejects(assign(id,member),error=>error.code==='payment_evidence_conflict'&&error.status===409);
  const {rows:[row]}=await client.query(`SELECT allocation_state,version::int,amount_rwf::int FROM burimunsi.payments WHERE id=$1`,[id]);
  assert.deepEqual(row,{allocation_state:'unallocated',version:1,amount_rwf:1000});
  assert.deepEqual(await notices(id),[]);
 };
 const memberOnly=async(id,expectedBalance)=>{
  await assign(id,member);
  assert.deepEqual((await notices(id)).map(row=>row.recipient_kind),['member','payer']);
  const memberWorker=await makeWorker(),payerWorker=await makeWorker();
  await memberWorker.drain();
  assert.equal(memberWorker.submitted.to,memberPhone);
  assert.equal(memberWorker.submitted.text,'BuriMunsi: Twakiriye ubwizigame bwawe bwa 1,000. Balance: '+expectedBalance+'.');
  assert.deepEqual(await payerWorker.drain(),{status:'complete',processed:0});
  assert.deepEqual(payerWorker.requests,[]);
  await payerWorker.complete();
  await closeDelivery(memberWorker);
  assert.deepEqual((await notices(id)).map(row=>[row.recipient_kind,row.status,row.reason]),[
   ['member','delivered',null],['payer','suppressed','unverified_destination']]);
 };

 // The model selected the support number, which is also the member's verified
 // contact. Older Android wire has no new SIM field and the payment can allocate.
 const ambiguous=source('985570001'),original=providerOutput(ambiguous.rawBody);
 const support='Support: '+memberPhone;
 const guess=await capture(ambiguous,{suffix:' '+support+'.',
  model:{payer_identifier_raw:memberPhone,evidence:{...original.evidence,payer:support}}});
 await memberOnly(guess,'1,000');
 // A previous parser's otherwise convincing quote still has unknown role proof.
 const legacy=await capture(source('985570002',true),{parser:priorParser});
 await memberOnly(legacy,'2,000');

 // The slot ID and even a different capture asserting one active SIM cannot
 // identify the group wallet. A new original with the same strong carrier ID,
 // identical financial facts and an explicit matching group wallet can.
 const base=source('985570003',true),id=await capture(base,{scope:'multiple'});
 await blocked(id);
 await capture(base,{scope:'single',relation:'duplicate'});await blocked(id);
 const confirmed=await capture(base,{suffix:' Your wallet number: 0788000002.',scope:'multiple',relation:'duplicate'});
 assert.notEqual(confirmed,id);
 assert.deepEqual(await flow.parser.process(confirmed),{state:'completed',relation:'duplicate'});
 await assign(id,member);
 assert.deepEqual((await notices(id)).map(row=>[row.recipient_kind,row.balance]),[['payer','3000']]);
 const combined=await makeWorker();await combined.drain();
 assert.equal(combined.submitted.to,memberPhone);
 assert.equal(combined.submitted.text,'BuriMunsi: Twakiriye ubwizigame bwawe bwa 1,000. Balance: 3,000.');
 await closeDelivery(combined);
 assert.deepEqual((await notices(id)).map(row=>row.status),['delivered']);

 // An explicitly different wallet is a real contradiction. Subsequent matching
 // evidence cannot erase the conflict, even if the first hold was wallet-only.
 const other=source('985570004'),wrong=await capture(other,{scope:'multiple'});
 await blocked(wrong);
 await capture(other,{scope:'multiple',suffix:' Your wallet number: 0788000999.',relation:'duplicate'});
 await capture(other,{scope:'multiple',suffix:' Your wallet number: 0788000002.',relation:'duplicate'});
 await blocked(wrong);
 const {rows:[holds]}=await client.query('SELECT wallet_only FROM burimunsi.payment_evidence_holds WHERE payment_id=$1',[wrong]);
 assert.equal(holds.wallet_only,false);
}
