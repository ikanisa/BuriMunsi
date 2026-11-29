package app.cool.mobile.receiver_sms

import android.Manifest
import android.content.Context
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import rw.ikanisa.burimunsi.core.*
import rw.ikanisa.burimunsi.data.NativeRepository
import rw.ikanisa.burimunsi.storage.SecureStore
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Synthetic JVM-only integration checks for the real capture, scan and coordinator classes. */
fun main(args:Array<String>) {
 var checks=0
 val failures=mutableListOf<String>()
 fun test(name:String,block:()->Unit){
  try{block();checks++;println("PASS $name")}catch(failure:Throwable){
   val line=failure.stackTrace.firstOrNull{it.fileName=="AdapterChecks.kt"}?.lineNumber
   failures.add("$name (line $line)");println("FAIL $name (line $line)")
  }
 }
 val adminA=ObservationOwner("group-1","admin-1");val adminB=ObservationOwner("group-1","admin-2")
 val installation="50000000-0000-4000-8000-000000000001"
 val body="You have received 1000 RWF from EXAMPLE (*****001) at 2026-10-08 15:15:20. Balance: 2000 RWF. FT Id: 123456789."
 val time=System.currentTimeMillis()
 fun profile():JSONObject {val now=System.currentTimeMillis();return JSONObject().put("profileVersion","approved-v1")
  .put("senders",JSONArray().put("M-Money")).put("incomingPrefixes",JSONArray().put("You have received"))
  .put("currencyAliases",JSONArray().put("RWF")).put("transactionIdPrefixes",JSONArray().put("FT Id:"))
  .put("offsetMinutes",120).put("issuedAt",now).put("expiresAt",now+86_400_000L).put("legacyHold",false)}
 fun row(id:Long,text:String=body):Map<String,Any?> = mapOf("_id" to id,"address" to "M-Money","body" to text,
  "date" to time,"date_sent" to null,"sub_id" to 3)
 fun pdu(text:String,sequence:Int,reference:Int=7):ByteArray {
  val data=byteArrayOf(5,0,3,reference.toByte(),2,sequence.toByte())+text.toByteArray()
  return byteArrayOf(0,64,2,0x91.toByte(),0x21,0,4,0,0,0,0,0,0,0,data.size.toByte())+data
 }
 data class Env(val context:Context,val repository:NativeRepository,val approved:JSONObject,val observerLease:Any)
 fun setup(owner:ObservationOwner=adminA):Env {
  android.os.SystemClock.fixed=null;android.os.SystemClock.afterRead=null
  ReceiverFixture.reset();ObservationStateStore.reset();SecureStore.reset();Settings.Secure.testId="1234567890abcdef";NativeRepository.switch(owner)
  val observerLease=ObservationInboxRevision.observerRegistered()
  val context=Context();val approved=profile();val config=ObservationConfigStore(context)
  config.saveProfile(owner,approved,System.currentTimeMillis())
  config.saveConsent(owner,ObservationConsentState(ObservationConsentRevision(true,1),true))
  val repo=NativeRepository();repo.profile=approved;repo.consent=ObservationConsentRevision(true,1)
  return Env(context,repo,approved,observerLease)
 }
 fun witness(e:Env,text:String=body,sent:Long=time-1_000,at:Long=System.currentTimeMillis(),reference:Int=7):PduEvidence {
  val left=text.substring(0,55);val right=text.substring(55)
  check(ObservationPduCapture.record(e.context,NativeRepository.observationOwner(e.context)!!,at,3,"3gpp",
   listOf("M-Money","M-Money"),listOf(sent,sent),listOf(left,right),listOf(pdu(left,1,reference),pdu(right,2,reference))))
  return PduCorrelationStore(e.context).read().pdus.last()
 }
 fun pending(owner:ObservationOwner)=ObservationJournal(ObservationStateStore(Context())).pending(owner)
 fun cloudKey(owner:ObservationOwner,id:Long,received:Long=time)=ObservationSourceIdentity.reinstallStable(
  "1234567890abcdef",owner.collectionId,id,Instant.ofEpochMilli(received).toString())
 fun legacyHeld(owner:ObservationOwner,id:Long,phase:String):Pair<String,String>{
  val key=cloudKey(owner,id);val device=Values.sha256("1234567890abcdef")
  val fields=listOf("held-recovery-v1",owner.collectionId,owner.accountId,installation,device,key)
  val name="observation-held-recovery-"+Values.sha256(fields.joinToString(""){"${it.length}:$it"})
  val at=Instant.ofEpochMilli(time).toString()
  val value=JSONObject().put("version",1).put("phase",phase).put("collectionId",owner.collectionId)
   .put("accountId",owner.accountId).put("installationId",installation).put("deviceScope",device).put("rowId",id)
   .put("requestId","50000000-0000-4000-8000-000000000045").put("rawSender","M-Money").put("rawBody",body)
   .put("sourceKey",key).put("sourceMode","catch_up").put("complete",false).put("capturedAt",at)
   .put("inboxReceivedAt",at).put("serviceCentreAt",JSONObject.NULL).put("subscriptionId",3)
  if(phase in setOf("CONFIRMED","MATCHED_EXISTING"))value.put("terminalSourceId","synthetic-existing-source")
  return (name to value.toString()).also{SecureStore.data[it.first]=it.second}
 }
 test("full sync retires only the exact locator admitted by the new approved profile") {
  val e=setup();val raw=body.replace("You have received","Funds credited")
  e.context.contentResolver.rows=listOf(row(1277,raw))
  val first=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  val oldKey=SecureStore.data.entries.single{it.key.startsWith("unclassified-sms-")}.key
  check(!first.completed&&e.repository.requests.isEmpty())
  val approved=profile().put("profileVersion","approved-v2")
      .put("incomingPrefixes",JSONArray().put("You have received").put("Funds credited"))
  e.repository.profile=approved
  ObservationConfigStore(e.context).saveProfile(adminA,approved,System.currentTimeMillis())
  ObservationInboxRevision.changed()
  var result=first
  repeat(10){if(!result.completed)result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})}
  check(result.completed&&e.repository.requests.size==1&&cloudKey(adminA,1277) in e.repository.retainedSources)
  check(SecureStore.data[oldKey]=="1|0"&&e.repository.reports.last().state=="verified")
 }
 test("confirmed local credential-only exclusion clears its locator without exposing a body or digest") {
  val e=setup();val notice="Your verification code is 789012."
  e.context.contentResolver.rows=listOf(row(1280,"Unknown format for local review"))
  check(!ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  e.context.contentResolver.rows=listOf(row(1280,notice));ObservationInboxRevision.changed()
  var complete=false
  repeat(6){if(!complete)complete=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed}
  check(complete&&e.repository.requests.isEmpty()&&e.repository.reconciliationBatches.flatten().isEmpty())
  check(SecureStore.data.values.none{it.contains(notice)||it.contains(Values.sha256(notice))})
 }
 test("scoped locator overflow survives interrupted publication and requires every exact resolution") {
  val e=setup();var active=true;val scope=Values.sha256("1234567890abcdef")
  fun store()=AndroidUnclassifiedSmsStore(e.context,adminA.collectionId,adminA.accountId,installation,scope,{active},1)
  check(store().hold(1,time)==CursorPermission.MAY_ADVANCE)
  SecureStore.beforeWrite={name->if(name.startsWith("sms-review-page-count-"))error("simulated process interruption")}
  check(store().hold(2,time)==CursorPermission.BLOCKED)
  SecureStore.beforeWrite=null
  check(store().hasUnresolved()&&!store().complete(true))
  check(store().hold(2,time)==CursorPermission.MAY_ADVANCE&&store().hold(3,time)==CursorPermission.MAY_ADVANCE)
  check(store().resolve(1,time){ReviewDecision.PROVEN_NOT_FINANCIAL}==ReviewResult.RESOLVED)
  check(store().resolve(2,time+1){ReviewDecision.ACCEPTED_BY_DURABLE_JOURNAL}==ReviewResult.BLOCKED)
  check(store().resolve(2,time){active=false;ReviewDecision.PROVEN_NOT_FINANCIAL}==ReviewResult.BLOCKED)
  active=true
  check(store().resolve(2,time){ReviewDecision.ACCEPTED_BY_DURABLE_JOURNAL}==ReviewResult.RESOLVED)
  check(!store().complete(true))
  check(store().resolve(3,time){ReviewDecision.PROVEN_NOT_FINANCIAL}==ReviewResult.RESOLVED)
  check(!store().complete(false)&&store().complete(true))
  val original=SecureStore.data.keys.single{it.startsWith("unclassified-sms-")}
  SecureStore.data[original]="1|1"
  check(!store().complete(true))
 }
 test("encrypted first-enrollment pages fit the protected record and resume the original cut after interruption") {
  for(n in listOf(0,29_849,30_000,100_000)){
   val e=setup();val config=ObservationConfigStore(e.context)
   val original=profile().put("legacyHold",true);e.repository.profile=original
   config.saveProfile(adminA,original,System.currentTimeMillis())
   val p=config.profile(adminA,System.currentTimeMillis())!!;val consent=config.consent(adminA)!!
   val session=NativeRepository.observationOwner(e.context)!!
   e.context.contentResolver.rows=(1L..n.toLong()).map{row(it)}
   fun snapshot()=ObservationHeldInbox(e.context,config).snapshot(session,p,consent,config.controlState(adminA)){false}
   if(n==30_000){
    var written=0
    SecureStore.beforeWrite={name->if(name.startsWith("observation-baseline-page-")&&++written==3)error("simulated interruption")}
    check(runCatching{snapshot()}.getOrNull()==null&&written==3)
    check(SecureStore.data.keys.none{it.startsWith("observation-legacy-held-")})
    SecureStore.beforeWrite=null
    e.context.contentResolver.rows=e.context.contentResolver.rows+row(n.toLong()+1)
   }
   val held=snapshot()!!.second
   check(held.size==n&&snapshot()!!.second==held&&cloudKey(adminA,n.toLong()+1) !in held)
   check(e.context.contentResolver.bodyReads==0&&e.repository.requests.isEmpty())
   check(SecureStore.data.values.all{it.toByteArray().size<=2_000_000})
   if(n!=0)check(cloudKey(adminA,1) in held&&cloudKey(adminA,n.toLong()) in held)
  }
 }
 test("held repair requires positive receipt evidence and exact reconciled identity before marker or transport"){
  val e=setup()
  val config=ObservationConfigStore(e.context)
  val active=config.profile(adminA,System.currentTimeMillis())!!
  val consent=config.consent(adminA)!!
  val session=NativeRepository.observationOwner(e.context)!!
  val held=ObservationHeldInbox(e.context,config)
  val device=held.deviceId()!!
  val at=Instant.ofEpochMilli(time).toString()
  val id=17L
  val key=cloudKey(adminA,id)
  val request=ObservationReconcileRequest(key,Values.sha256(body),"M-Money",null,at,3)
  // Fix this synthetic receipt in the original held baseline.
  val deviceScope=Values.sha256(listOf("burimunsi-held-device-v1",adminA.collectionId,device.lowercase())
   .joinToString(""){"${it.length}:$it"})
  val baseline="observation-prior-cursor-held-"+Values.sha256(listOf(adminA.collectionId,adminA.accountId)
   .joinToString(""){"${it.length}:$it"})
  SecureStore.data[baseline]=JSONObject().put("collectionId",adminA.collectionId).put("deviceScope",deviceScope)
   .put("keys",JSONArray().put(key)).toString()
  val before=SecureStore.data.toMap()
  fun repair(r:ObservationReconcileRequest,text:String)=held.recoverMissing(e.repository,session,consent,active,device,key,r,text)
  for(text in listOf("Your verification code is 123456.", "Confirm your subscription today.", "Unfamiliar transfer format 1000 RWF.")){
   check(!repair(request.copy(bodySha256=Values.sha256(text)),text))
  }
  check(!repair(request.copy(sourceKey=cloudKey(adminA,id+1)),body))
  check(!repair(request.copy(bodySha256="0".repeat(64)),body))
  check(!repair(request.copy(gatewayEnvelopeId="synthetic-conflicting-gateway"),body))
  check(SecureStore.data==before&&e.repository.heldRequests.isEmpty())
  check(repair(request,body))
  check(repair(request,body))
  check(e.repository.heldRequests.size==2&&e.repository.heldRequests.distinct().size==1)
  check(e.repository.heldRequests.first().sourceKey==key&&e.repository.requests.isEmpty())
 }
 for(phase in listOf("PREPARED","ATTEMPTING")){
  test("code-48 $phase preserves the exact uncertain request when the phone and Cloud are empty"){
   val e=setup();val (name,original)=legacyHeld(adminA,21,phase)
   val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(!result.completed&&e.repository.requests.isEmpty()&&SecureStore.data[name]==original)
   check(HeldRecoveryJournal.hasUncertain(e.context,adminA,installation,Values.sha256("1234567890abcdef")))
  }
 }
 if(args.isNotEmpty()){
  require(args.size in 2..3&&args[0]=="--emulator-sms")
  test("Android telephony emulator inbox row survives offline capture, processing, restart and a same-identity repair") {
   val rowData=JSONObject(java.io.File(args[1]).readText())
   val sender=rowData.getString("address");val text=rowData.getString("body");val sub=rowData.getInt("sub_id")
   check(sender.removePrefix("+")=="15555219877")
   val masked=text=="You have received 1000 RWF from EXAMPLE (*****001) at 2026-11-22 15:00:00. Balance: 2000 RWF. FT Id: 987654321."
   val full=Regex("""You have received 1000 RWF from EXAMPLE \(\+250780000001\) at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\. Balance: 2000 RWF\. FT Id: 987654322\.""").matches(text)
   check(masked||full)
   val e=setup();ReceiverFixture.subscriptions=setOf(sub)
   e.approved.put("senders",JSONArray().put(sender));ObservationConfigStore(e.context).saveProfile(adminA,e.approved,System.currentTimeMillis())
   fun cycle(online:Boolean=true)=ObservationSyncCycle.run(e.context,online,restore={e.repository},stopped={false})
   check(cycle().completed)
   val id=rowData.getLong("_id");val received=rowData.getLong("date")
   val handset=mapOf("_id" to id,"address" to sender,"body" to text,"date" to received,"date_sent" to rowData.getLong("date_sent"),"sub_id" to sub)
   e.context.contentResolver.rows=listOf(handset);ObservationInboxRevision.changed()
   val localStarted=System.nanoTime()
   check(!cycle(false).completed&&pending(adminA).size==1&&e.repository.requests.isEmpty())
   val localQueueMs=(System.nanoTime()-localStarted)/1_000_000.0
   val original=pending(adminA).single().observation
   check(original.rawBody==text && original.sourceKey==cloudKey(adminA,id,received))
   val onlineStarted=System.nanoTime()
   check(cycle().completed)
   val adapterUploadMs=(System.nanoTime()-onlineStarted)/1_000_000.0
   check(cycle().completed&&e.repository.requests.size==1)
   e.repository.retainedSources.remove(original.sourceKey);e.repository.retainedSourceKeys.remove(original.sourceKey)
   check(!cycle().completed&&pending(adminA).single().observation==original)
   check(cycle().completed&&pending(adminA).isEmpty()&&e.repository.requests.size==2)
   val report=e.repository.reports.last()
   check(report.state=="verified"&&report.candidateCount==1&&report.phoneLatestKey==original.sourceKey&&report.parsedLatestKey==original.sourceKey)
   if(args.size==3){
    val payloads=JSONArray();e.repository.requests.forEach{payloads.put(rw.ikanisa.burimunsi.data.observationBody(it))}
    val source=e.repository.reconciliationRequests.last()
    val proof=JSONObject().put("type","emulator-provider-and-receiver-adapter").put("offlineRetained",1)
     .put("candidateCount",report.candidateCount).put("simulatedServerSourceCount",e.repository.retainedSources.size)
     .put("hostQueueRetentionMs",localQueueMs).put("hostUploadAndVerifyMs",adapterUploadMs)
     .put("handset",rowData).put("uploads",payloads).put("latestWitness",rw.ikanisa.burimunsi.data.reconciliationItem(source))
     .put("phoneLatestKey",report.phoneLatestKey).put("parsedLatestKey",report.parsedLatestKey)
     .put("runId",report.runId).put("expectedConsentGeneration",report.expectedConsentGeneration)
    java.io.File(args[2]).writeText(proof.toString())
   }
  }
 }
 test("held presence inventory lists files without fetching or changing protected content"){
  val e=setup();val (name,original)=legacyHeld(adminA,22,"PREPARED")
  val (terminal,terminalOriginal)=legacyHeld(adminA,23,"CONFIRMED")
  check(HeldRecoveryJournal.hasRecords(e.context))
  check(SecureStore.readCounts[name]==null&&SecureStore.readCounts[terminal]==null)
  check(SecureStore.data[name]==original&&SecureStore.data[terminal]==terminalOriginal)
 }
 test("capture cannot recreate an uncertain held source with a new ID for either operator"){
  for(owner in listOf(adminA,adminB)){
   val e=setup(owner);val (name,original)=legacyHeld(adminA,22,"ATTEMPTING")
   val fingerprint=ObservationConfigStore(e.context).profile(owner,time)!!.fingerprint()
   val result=ObservationCapture.retain(e.context,NativeRepository.observationOwner(e.context)!!,fingerprint,
    "inbox:22","M-Money",body,"catch_up",false,null,Instant.ofEpochMilli(time).toString(),3)
   check(result==ObservationCapture.Result.AMBIGUOUS&&pending(owner).isEmpty()&&e.repository.requests.isEmpty()&&SecureStore.data[name]==original)
  }
 }
 test("another installation or collection cannot acquire a saved uncertain request"){
  val e=setup();legacyHeld(adminA,22,"PREPARED");val device=Values.sha256("1234567890abcdef")
  check(!HeldRecoveryJournal.hasUncertain(e.context,adminB,installation,device))
  check(!HeldRecoveryJournal.protects(e.context,adminA,"50000000-0000-4000-8000-000000000099",device,cloudKey(adminA,22)))
  val foreign=adminA.copy(collectionId="group-2")
  check(!HeldRecoveryJournal.protects(e.context,foreign,installation,device,cloudKey(foreign,22)))
 }
 for(phase in listOf("CONFIRMED","MATCHED_EXISTING")){
  test("a code-48 $phase record becomes its original compact tombstone and protects the row"){
   val e=setup();val (name,original)=legacyHeld(adminA,23,phase);val device=Values.sha256("1234567890abcdef")
   check(HeldRecoveryJournal.protects(e.context,adminA,installation,device,cloudKey(adminA,23)))
   check(SecureStore.data[name]==original &&
    HeldRecoveryJournal.protects(e.context,adminB,installation,device,cloudKey(adminA,23)))
   HeldRecoveryJournal.compactTerminalRecords(e.context)
   val redacted=SecureStore.data.getValue(name);val v=JSONObject(redacted)
   check(v.keys().asSequence().toSet()==setOf("version","phase","requestId","sourceId","rowDigest")&&v.getInt("version")==2&&
    v.getString("requestId")==JSONObject(original).getString("requestId")&&v.getString("phase")==phase&&
    v.getString("sourceId")=="synthetic-existing-source"&&!redacted.contains(body))
   check(!HeldRecoveryJournal.hasUncertain(e.context,adminA,installation,device)&&SecureStore.data[name]==redacted)
  }
 }
 test("corrupt or cross-named held ciphertext keeps Sync unconfirmed and does not hide valid terminal cleanup"){
  val e=setup();val (wrong,raw)=legacyHeld(adminA,24,"ATTEMPTING");SecureStore.data[wrong]=JSONObject(raw).put("accountId",adminB.accountId).toString()
  val (valid,_)=legacyHeld(adminA,25,"CONFIRMED");val saved=SecureStore.data[wrong]
  check(HeldRecoveryJournal.hasUncertain(e.context,adminA,installation,Values.sha256("1234567890abcdef")))
  check(SecureStore.data[wrong]==saved&&JSONObject(SecureStore.data.getValue(valid)).getInt("version")==1)
  HeldRecoveryJournal.compactTerminalRecords(e.context)
  check(SecureStore.data[wrong]==saved&&JSONObject(SecureStore.data.getValue(valid)).getInt("version")==2)
  check(!ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed&&e.repository.requests.isEmpty())
 }
 test("the regular upload coordinator retains an overlapping held row while allowing an unrelated row"){
  val e=setup();val owner=NativeRepository.observationOwner(e.context)!!
  val fp=ObservationConfigStore(e.context).profile(adminA,time)!!.fingerprint();val at=Instant.ofEpochMilli(time).toString()
  for(id in listOf(26,27))check(ObservationCapture.retain(e.context,owner,fp,"inbox:$id","M-Money",body,"catch_up",false,null,at,3)==ObservationCapture.Result.STORED)
  val original=pending(adminA).first().observation;val (name,held)=legacyHeld(adminA,26,"ATTEMPTING")
  check(!ObservationCoordinator(e.context,e.repository).cycle{false})
  check(pending(adminA).single().observation==original&&e.repository.requests.map{it.sourceKey}==listOf(cloudKey(adminA,27))&&SecureStore.data[name]==held)
 }
 test("historical credential evidence is retained unchanged without starving later safe queue entries") {
  val e=setup();val owner=NativeRepository.observationOwner(e.context)!!
  val fp=ObservationConfigStore(e.context).profile(adminA,time)!!.fingerprint();val at=Instant.ofEpochMilli(time).toString()
  for(id in listOf(26,27,28))check(ObservationCapture.retain(e.context,owner,fp,"inbox:$id","M-Money",body,"catch_up",false,null,at,3)==ObservationCapture.Result.STORED)
  // Simulate the encrypted journal decoded exactly as retained by an older client.
  val current=ObservationStateStore.value
  val previousBodies=listOf("Never share your PIN.\n987654",body+" OTP 5678")
  val historical=current.pending.take(2).zip(previousBodies).map{(entry,raw)->
   entry.copy(observation=entry.observation.copy(rawBody=raw))
  }
  val byRequest=historical.associateBy{it.observation.requestId}
  ObservationStateStore.value=ObservationJournalState(
   historical + current.pending.last(),
   current.seen.map{seen->byRequest[seen.requestId]?.let{seen.copy(bodySha256=Values.sha256(it.observation.rawBody))}?:seen},
  )
  val seen=ObservationStateStore.value.seen
  val diagnostic=ObservationSyncDiagnostics.begin(true){System.nanoTime()/1_000_000L}
  val coordinator=ObservationCoordinator(e.context,e.repository,diagnostic)
  check(!coordinator.cycle{false}&&e.repository.requests.map{it.sourceKey}==listOf(cloudKey(adminA,28)))
  check(pending(adminA)==historical&&ObservationStateStore.value.seen==seen)
  check(diagnostic.snapshot().fence==ObservationSyncDiagnostics.Fence.CREDENTIAL_EVIDENCE_HELD)
  check(!coordinator.cycle{false}&&e.repository.requests.size==1&&pending(adminA)==historical)
 }
 test("historical non-receipts remain unchanged and later qualified requests keep exact identity"){
  val e=setup();val session=NativeRepository.observationOwner(e.context)!!
  val fp=ObservationConfigStore(e.context).profile(adminA,time)!!.fingerprint();val at=Instant.ofEpochMilli(time).toString()
  for(id in 31..33)check(ObservationCapture.retain(e.context,session,fp,"inbox:$id","M-Money",body,"catch_up",false,null,at,3)==ObservationCapture.Result.STORED)
  val original=ObservationStateStore.value
  val prior=original.pending.take(2).zip(listOf("Provider news: a new rewards programme.", "Payment settled for 2000 RWF.")).map{(entry,text)->
   entry.copy(observation=entry.observation.copy(rawBody=text))
  }
  val priorSeen=original.seen.map{seen->prior.firstOrNull{it.observation.requestId==seen.requestId}
   ?.let{seen.copy(bodySha256=Values.sha256(it.observation.rawBody))}?:seen}
  ObservationStateStore.value=ObservationJournalState(prior+original.pending.last(),priorSeen)
  val diagnostic=ObservationSyncDiagnostics.begin(true){System.nanoTime()/1_000_000L}
  val coordinator=ObservationCoordinator(e.context,e.repository,diagnostic)
  repeat(2){check(!coordinator.cycle())}
  check(e.repository.requests==listOf(original.pending.last().observation))
  check(pending(adminA)==prior&&ObservationStateStore.value.seen==priorSeen)
  val report=diagnostic.snapshot()
  check(report.fence==ObservationSyncDiagnostics.Fence.UNCLASSIFIED_EVIDENCE_HELD&&report.attempts==1&&report.acknowledged==1)
 }
 test("queue cannot continue dispatch after the active receipt profile changes"){
  val e=setup();e.context.contentResolver.rows=(31L..32L).map{row(it)};ObservationRecovery(e.context).scan()
  val original=pending(adminA).map{it.observation}
  val changed=JSONObject(e.approved.toString()).put("profileVersion","later").put("currencyAliases",JSONArray().put("FRW"))
  e.repository.switchDuringSubmit={
   e.repository.profile=changed
   ObservationConfigStore(e.context).saveProfile(adminA,changed,System.currentTimeMillis())
  }
  val diagnostic=ObservationSyncDiagnostics.begin(true){System.nanoTime()/1_000_000L}
  check(!ObservationCoordinator(e.context,e.repository,diagnostic).cycle())
  check(diagnostic.snapshot().fence==ObservationSyncDiagnostics.Fence.PROFILE_CHANGED)
  check(e.repository.requests==listOf(original.first())&&pending(adminA).single().observation==original.last())
  check(!ObservationCoordinator(e.context,e.repository).cycle())
  check(e.repository.requests==listOf(original.first())&&pending(adminA).single().observation==original.last())
 }
 fun seedSeen(owner:ObservationOwner,ids:LongRange):List<ObservationSeen> = ids.map{id->
  val received=Instant.ofEpochMilli(time).toString()
  ObservationSeen(owner,ObservationSourceIdentity.inbox(installation,owner,id,received),id,UUID.randomUUID().toString(),Values.sha256(body),received)
 }
 fun cursor(context:Context)=SecureStore(context,"observation-bounded-rescan-"+
  Values.sha256(listOf(adminA.collectionId,adminA.accountId,false.toString()).joinToString(""){"${it.length}:$it"})).read()
 test("missing device identity keeps the inbox row unacknowledged for later recovery") {
  val e=setup();e.context.contentResolver.rows=listOf(row(1));Settings.Secure.testId=null
  ObservationRecovery(e.context).scan();check(pending(adminA).isEmpty());check(cursor(e.context)==null)
  Settings.Secure.testId="1234567890abcdef";ObservationRecovery(e.context).scan()
  check(pending(adminA).single().observation.sourceKey!=null)
 }
 test("missing inbox identity is not uploaded or acknowledged") {
  val e=setup();val session=NativeRepository.observationOwner(e.context)!!
  val fingerprint=ObservationConfigStore(e.context).profile(adminA,System.currentTimeMillis())!!.fingerprint()
  check(ObservationCapture.retain(e.context,session,fingerprint,"inbox:0","M-Money",body,"catch_up",false,
   null,Instant.ofEpochMilli(time).toString(),3)==ObservationCapture.Result.UNAVAILABLE)
  check(pending(adminA).isEmpty())
 }
 test("same device and inbox row keep their source identity after reinstall or account switch") {
  val e=setup(adminA);e.context.contentResolver.rows=listOf(row(11),row(12));ObservationRecovery(e.context).scan()
  val first=pending(adminA).map{it.observation.sourceKey};check(first.size==2&&first.toSet().size==2)
  val replacement=setup(adminB);replacement.context.contentResolver.rows=listOf(row(11),row(12));ObservationRecovery(replacement.context).scan()
  check(pending(adminB).map{it.observation.sourceKey}==first)
 }
 test("legacy snapshot holds existing rows but syncs later lower IDs and older timestamps") {
  val e=setup();e.approved.put("legacyHold",true);ObservationConfigStore(e.context).saveProfile(adminA,e.approved,System.currentTimeMillis())
  e.context.contentResolver.rows=listOf(row(100));val recovery=ObservationRecovery(e.context)
  check(recovery.backfill()==ObservationRecovery.Backfill.COMPLETE);recovery.scan();check(pending(adminA).isEmpty())
  e.context.contentResolver.rows=listOf(row(100),row(150));ObservationRecovery(e.context).scan()
  check(pending(adminA).size==1)
  e.context.contentResolver.rows=listOf(row(50)+("date" to (time-86_400_000L)),row(100),row(150))
  ObservationRecovery(e.context).scan();check(pending(adminA).size==2)
  check(pending(adminA).map{it.observation.sourceKey}.toSet().size==2)
 }
 test("clean Cloud receiver holds existing inbox rows even when the server has no legacy records") {
  val e=setup();app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=true
  try {
   e.context.contentResolver.rows=listOf(row(100));val recovery=ObservationRecovery(e.context)
   check(recovery.backfill()==ObservationRecovery.Backfill.COMPLETE)
   recovery.scan();check(pending(adminA).isEmpty())
   e.context.contentResolver.rows=listOf(row(100),row(101));recovery.scan()
   check(pending(adminA).size==1)
   recovery.scan();check(pending(adminA).size==1)
  } finally { app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=false }
 }
 test("insertion during legacy snapshot is processed after the held snapshot commits") {
  val e=setup();e.approved.put("legacyHold",true);ObservationConfigStore(e.context).saveProfile(adminA,e.approved,System.currentTimeMillis())
  e.context.contentResolver.rows=listOf(row(10));e.context.contentResolver.afterDateRead={e.context.contentResolver.rows=listOf(row(10),row(11))}
  ObservationRecovery(e.context).scan();check(pending(adminA).size==1)
 }
 test("permission revocation during legacy snapshot holds all rows until recovery") {
  val e=setup();e.approved.put("legacyHold",true);ObservationConfigStore(e.context).saveProfile(adminA,e.approved,System.currentTimeMillis())
  e.context.contentResolver.rows=listOf(row(10));e.context.contentResolver.afterDateRead={e.context.denied=setOf(Manifest.permission.READ_SMS)}
  ObservationRecovery(e.context).scan();check(pending(adminA).isEmpty())
  e.context.denied=emptySet();ObservationRecovery(e.context).scan();check(pending(adminA).isEmpty())
  e.context.contentResolver.rows=listOf(row(10),row(11));ObservationRecovery(e.context).scan();check(pending(adminA).size==1)
 }
 test("legacy held identities survive process restart while offline new rows remain queued") {
  val e=setup();e.approved.put("legacyHold",true);ObservationConfigStore(e.context).saveProfile(adminA,e.approved,System.currentTimeMillis())
  e.context.contentResolver.rows=listOf(row(100));ObservationRecovery(e.context).scan()
  e.context.contentResolver.rows=listOf(row(100),row(101));ObservationRecovery(e.context).scan()
  val queued=pending(adminA).single().observation;e.repository.failSubmit=true
  check(!ObservationCoordinator(e.context,e.repository).cycle());check(pending(adminA).single().observation==queued)
  ObservationRecovery(e.context).scan();check(pending(adminA).single().observation==queued)
  e.repository.failSubmit=false;check(ObservationCoordinator(e.context,e.repository).cycle());check(pending(adminA).isEmpty())
  ObservationRecovery(e.context).scan();check(pending(adminA).isEmpty())
 }
 test("a reused row ID with a later received time is a distinct unheld message") {
  val e=setup();e.approved.put("legacyHold",true);ObservationConfigStore(e.context).saveProfile(adminA,e.approved,System.currentTimeMillis())
  e.context.contentResolver.rows=listOf(row(100));ObservationRecovery(e.context).scan();check(pending(adminA).isEmpty())
  e.context.contentResolver.rows=listOf(row(100)+("date" to (time+1)));ObservationRecovery(e.context).scan()
  check(pending(adminA).size==1)
 }
 test("a lower-ID restored message arriving mid-sweep is picked up on the next bounded sweep") {
  val e=setup();e.approved.put("legacyHold",true);ObservationConfigStore(e.context).saveProfile(adminA,e.approved,System.currentTimeMillis())
  val old=(1L..201L).map{row(it*2)};e.context.contentResolver.rows=old
  check(ObservationRecovery(e.context).scan());check(pending(adminA).isEmpty())
  e.context.contentResolver.rows=old+listOf(row(101)+("date" to (time-86_400_000L)))
  repeat(5){ObservationRecovery(e.context).scan()}
  check(pending(adminA).size==1)
 }
 test("a collection without legacy requests catches restored lower IDs after a restart") {
  val e=setup();e.context.contentResolver.rows=listOf(row(100),row(150));ObservationRecovery(e.context).scan()
  val original=pending(adminA).map{it.observation.requestId};check(original.size==2)
  e.context.contentResolver.rows=listOf(row(50)+("date" to (time-86_400_000L)),row(100),row(150))
  ObservationRecovery(e.context).scan()
  val recovered=pending(adminA).map{it.observation.requestId}
  check(recovered.size==3&&recovered.take(2)==original&&recovered.toSet().size==3)
 }
 test("a collection without legacy requests captures a reused row ID with a new received time") {
  val e=setup();e.context.contentResolver.rows=listOf(row(100));ObservationRecovery(e.context).scan()
  e.context.contentResolver.rows=listOf(row(100)+("date" to (time+1)));ObservationRecovery(e.context).scan()
  check(pending(adminA).size==2&&pending(adminA).map{it.observation.sourceKey}.toSet().size==2)
 }
 test("unidentified old local rows are held without blocking newer no-legacy captures") {
  val e=setup();val request=UUID.randomUUID().toString()
  val old=ObservationSeen(adminA,ObservationSourceIdentity.inbox(installation,adminA,1000),1000,request,Values.sha256(body))
  ObservationStateStore.value=ObservationJournalState(emptyList(),listOf(old))
  e.context.contentResolver.rows=listOf(row(1000),row(1001));ObservationRecovery(e.context).scan()
  check(pending(adminA).size==1&&pending(adminA).single().observation.sourceKey==
   ObservationSourceIdentity.reinstallStable("1234567890abcdef",adminA.collectionId,1001,Instant.ofEpochMilli(time).toString()))
 }
 test("a lower-ID insertion during a no-legacy sweep is found on the following sweep") {
  val e=setup();val rows=(1L..201L).map{row(it*2)};e.context.contentResolver.rows=rows
  check(ObservationRecovery(e.context).scan());check(pending(adminA).size==100)
  e.context.contentResolver.rows=rows+listOf(row(101)+("date" to (time-86_400_000L)))
  repeat(4){ObservationRecovery(e.context).scan()}
  check(pending(adminA).size==202&&pending(adminA).map{it.observation.sourceKey}.toSet().size==202)
 }
 test("scanner uses dynamic sender selection to reach candidates after unrelated inbox rows") {
  val e=setup();e.context.contentResolver.rows=(1L..3000L).map{row(it)+("address" to "Other")} +
   listOf(row(3001),row(3002))
  ObservationRecovery(e.context).scan();ObservationRecovery(e.context).scan()
  check(pending(adminA).size==2)
  check(e.context.contentResolver.querySelection?.contains("address COLLATE NOCASE")==true)
  check(e.context.contentResolver.querySelection?.contains("M-Money")==false)
 }
 test("provider selection refusal falls back to the complete inbox scan") {
  val e=setup();e.context.contentResolver.rejectFilteredSelection=true;e.context.contentResolver.rows=listOf(row(5))
  ObservationRecovery(e.context).scan()
  check(pending(adminA).size==1&&e.context.contentResolver.querySelection=="_id > ?")
 }
 test("refused or ignored sender SQL never projects unrelated bodies") {
  for(refused in listOf(false,true)){
   val e=setup();val resolver=e.context.contentResolver
   resolver.rejectFilteredSelection=refused;resolver.ignoreFilteredSelection=!refused
   resolver.rows=listOf(row(1,"private unrelated text")+("address" to "Other"),row(2))
   check(ObservationRecovery(e.context).scanStatus()==ObservationRecovery.Scan.COMPLETE)
   check(resolver.scanProjections.isNotEmpty()&&resolver.scanProjections.none{"body" in it})
   check(resolver.itemQueries==listOf(2L)&&resolver.bodyRowIds==listOf(2L))
   check(pending(adminA).map{it.observation.rawBody}==listOf(body))
  }
 }
 test("unrelated metadata consumes a bounded scan page without body queries") {
  val e=setup();val resolver=e.context.contentResolver
  resolver.rejectFilteredSelection=true
  resolver.rows=(1L..101L).map{row(it,"private unrelated text")+("address" to "Other")}+row(102)
  val recovery=ObservationRecovery(e.context)
  check(recovery.scanStatus()==ObservationRecovery.Scan.MORE)
  check(resolver.cursorRowsRead>=100 && resolver.itemQueries.isEmpty() && resolver.bodyRowIds.isEmpty())
  check(recovery.scanStatus()==ObservationRecovery.Scan.COMPLETE)
  check(resolver.itemQueries==listOf(102L)&&resolver.bodyRowIds==listOf(102L)&&pending(adminA).size==1)
 }
 test("disappeared duplicate changed or unauthorized exact item blocks without body or checkpoint") {
  for(reason in listOf("missing","duplicate","sender","date","sim","ignored_id","revoked","new_owner","paused","scope_change","consent_disabled")){
   val e=setup();val resolver=e.context.contentResolver
   resolver.rows=listOf(row(2))
   resolver.beforeItemQuery={id->
    check(id==2L)
    when(reason){
     "missing"->resolver.rows=emptyList()
     "duplicate"->resolver.rows=listOf(row(2),row(2))
     "sender"->resolver.rows=listOf(row(2)+("address" to "Other"))
     "date"->resolver.rows=listOf(row(2)+("date" to (time+100)))
     "sim"->resolver.rows=listOf(row(2)+("sub_id" to 9))
     "ignored_id"->{resolver.ignoreItemUri=true;resolver.rows=listOf(row(1))}
     "revoked"->e.context.denied=setOf(Manifest.permission.READ_SMS)
     "new_owner"->NativeRepository.switch(adminB)
     "paused"->ObservationConfigStore(e.context).setPaused(adminA,true)
     "scope_change"->{
       e.approved.put("senders",JSONArray().put("Other"))
       ObservationConfigStore(e.context).saveProfile(adminA,e.approved,System.currentTimeMillis())
     }
     "consent_disabled"->ObservationConfigStore(e.context).saveConsent(adminA,
       ObservationConsentState(ObservationConsentRevision(false,2),true))
    }
   }
   check(ObservationRecovery(e.context).scanStatus()==ObservationRecovery.Scan.BLOCKED)
   check(resolver.scanProjections.none{"body" in it}&&resolver.bodyRowIds.isEmpty()&&cursor(e.context)==null)
   check(pending(adminA).isEmpty()&&e.repository.requests.isEmpty())
  }
 }
 test("policy mutation while metadata is loading does not refresh the old body lease") {
  val e=setup();val resolver=e.context.contentResolver
  val recovery=ObservationRecovery(e.context)
  check(recovery.scanStatus()==ObservationRecovery.Scan.COMPLETE)
  val previous=cursor(e.context)
  resolver.rows=listOf(row(2))
  resolver.afterScanQuery={
   resolver.afterScanQuery=null
   ObservationConfigStore(e.context).saveConsent(adminA,ObservationConsentState(ObservationConsentRevision(true,2),true))
  }
  check(recovery.scanStatus()==ObservationRecovery.Scan.BLOCKED)
  check(resolver.itemQueries.isEmpty()&&resolver.bodyRowIds.isEmpty()&&cursor(e.context)==previous)
 }
 test("optional column fallback keeps both bounds and the approved sender selection") {
  val e = setup()
  val resolver = e.context.contentResolver
  resolver.unsupportedColumns = setOf("date_sent", "sub_id")
  resolver.rows = listOf(row(10), row(11), row(12) + ("address" to "Other"), row(13))
  val profile=ObservationConfigStore(e.context).profile(adminA,time)!!.receipt
  val owner=NativeRepository.observationOwner(e.context)!!
  checkNotNull(queryObservationInbox(e.context, 10, profile, through = 12, bodyOwner = owner)).use { cursor ->
   check(cursor.getColumnIndex("date_sent") == -1 && cursor.getColumnIndex("sub_id") == -1)
   check(cursor.moveToNext() && cursor.getLong(cursor.getColumnIndexOrThrow("_id")) == 11L)
   check(!cursor.moveToNext())
  }
  check(resolver.queries == 4 && resolver.querySelection?.contains("address COLLATE NOCASE") == true)
 }
 test("sender selection retains non-ASCII case equivalents for final matching") {
  val e=setup();e.approved.put("senders",JSONArray().put("Kiosk"));ObservationConfigStore(e.context).saveProfile(adminA,e.approved,System.currentTimeMillis())
  e.context.contentResolver.rows=listOf(row(6)+("address" to "Kiosk"))
  ObservationRecovery(e.context).scan()
  check(pending(adminA).size==1&&e.context.contentResolver.querySelection?.contains("GLOB")==true)
 }
 test("non-ASCII configured senders use the complete inbox scan") {
  val e=setup();e.approved.put("senders",JSONArray().put("Kiosk"));ObservationConfigStore(e.context).saveProfile(adminA,e.approved,System.currentTimeMillis())
  e.context.contentResolver.rows=listOf(row(7)+("address" to "Kiosk"))
  ObservationRecovery(e.context).scan()
  check(pending(adminA).size==1&&e.context.contentResolver.querySelection=="_id > ?")
 }
 test("scanner excludes credentials and holds unfamiliar approved-sender rows as locators") {
  val e=setup();val outgoing="Transfer completed to another account.\r\nRef:\t5678"
  e.context.contentResolver.rows=listOf(row(9,outgoing),row(10,"Your OTP is 1234"),row(11),
   row(12,"Other sender message")+("address" to "Other"),row(13,"Invalid\u0000body"),
   row(14,"Votre code de vérification : 4321"),row(15,"Kode yawe y’ibanga ni 6789"),
   row(16,body+" OTP 1234"),row(17,body+" Never share your PIN."),
   row(18,"Reversal accepted. Transaction code AB-6789."),row(19,"Never share your PIN.\n987654"),
   row(20,body+" Verification complete."))
  ObservationRecovery(e.context).scan()
  val retained=pending(adminA).map{it.observation}
  check(retained.map{it.rawBody}==listOf(body,body+" Never share your PIN.",body+" Verification complete."))
  val held=SecureStore.data.entries.single{it.key.startsWith("unclassified-sms-")}.value
  check(held=="1|0\n9:$time\n16:$time\n18:$time")
  check(SecureStore.data.values.none{it.contains(outgoing)||it.contains(Values.sha256(outgoing))})
  check(retained.all{it.sourceMode=="catch_up"&&!it.complete&&it.inboxReceivedAt!=null})
  check(cursor(e.context)!=null)
 }
 test("upgrade backfills previously filtered messages without replaying old accepted receipts") {
  val e=setup();val fingerprint=ObservationConfigStore(e.context).profile(adminA,System.currentTimeMillis())!!.fingerprint()
  val prior=JSONArray().put(JSONObject().put("collectionId",adminA.collectionId).put("accountId",adminA.accountId)
   .put("profileFingerprint",fingerprint).put("lastId",3000L))
  SecureStore(e.context,"observation-cursors").write(JSONObject().put("items",prior).toString())
  e.context.contentResolver.rows=listOf(row(100,body),row(1100,"You have sent 100 RWF. FT Id: 55667788."),row(2000,body),
   row(2500,"Provider notice"),row(2600,body+" OTP 1234"),row(3001,"You have sent 500 RWF. FT Id: 99887766."))
  check(ObservationRecovery(e.context).backfill()==ObservationRecovery.Backfill.COMPLETE)
  check(pending(adminA).map{it.observation.rawBody}==listOf("You have sent 100 RWF. FT Id: 55667788."))
  val backfilled=SecureStore.data.entries.single{it.key.startsWith("unclassified-sms-")}.value
  check(backfilled=="1|0\n2500:$time\n2600:$time") { "unexpected fixture locators: $backfilled" }
  check(ObservationRecovery(e.context).backfill()==ObservationRecovery.Backfill.COMPLETE)
  ObservationRecovery(e.context).scan()
  check(pending(adminA).map{it.observation.rawBody}==listOf("You have sent 100 RWF. FT Id: 55667788.","You have sent 500 RWF. FT Id: 99887766."))
  check(SecureStore.data.entries.single{it.key.startsWith("unclassified-sms-")}.value=="1|0\n2500:$time\n2600:$time")
 }
 test("backfill permission loss does not advance its protected cursor") {
  val e=setup();val fingerprint=ObservationConfigStore(e.context).profile(adminA,System.currentTimeMillis())!!.fingerprint()
  val prior=JSONArray().put(JSONObject().put("collectionId",adminA.collectionId).put("accountId",adminA.accountId)
   .put("profileFingerprint",fingerprint).put("lastId",100L))
  SecureStore(e.context,"observation-cursors").write(JSONObject().put("items",prior).toString())
  e.context.contentResolver.rows=listOf(row(40,"You have sent 100 RWF. FT Id: 55667788."))
  e.context.contentResolver.afterBodyRead={e.context.denied=setOf(Manifest.permission.READ_SMS)}
  check(ObservationRecovery(e.context).backfill()==ObservationRecovery.Backfill.BLOCKED&&pending(adminA).isEmpty())
  e.context.denied=emptySet()
  check(ObservationRecovery(e.context).backfill()==ObservationRecovery.Backfill.COMPLETE&&pending(adminA).size==1)
 }
 test("fresh installation initializes an empty backfill and scans normally") {
  val e=setup();e.context.contentResolver.rows=listOf(row(5,"You have sent 100 RWF. FT Id: 55667788."))
  check(ObservationRecovery(e.context).backfill()==ObservationRecovery.Backfill.COMPLETE)
  ObservationRecovery(e.context).scan();check(pending(adminA).size==1)
  check(ObservationRecovery(e.context).backfill()==ObservationRecovery.Backfill.COMPLETE&&pending(adminA).size==1)
 }
 test("catch-up preserves the provider timestamp without asserting completeness") {
  val e=setup();val sent=time-5_000;e.context.contentResolver.rows=listOf(row(12)+("date_sent" to sent))
  ObservationRecovery(e.context).scan()
  val value=pending(adminA).single().observation
  check(value.serviceCentreAt==Instant.ofEpochMilli(sent).toString()&&value.inboxReceivedAt==Instant.ofEpochMilli(time).toString())
  check(value.sourceMode=="catch_up"&&!value.complete)
 }
 test("candidate broadcast and its durable inbox request correlate locally without creating a second observation") {
  val e=setup();val session=NativeRepository.observationOwner(e.context)!!;val sent=time-1_000
  val left=body.substring(0,55);val right=body.substring(55)
  check(ObservationPduCapture.record(e.context,session,System.currentTimeMillis(),3,"3gpp",
   listOf("M-Money","M-Money"),listOf(sent,sent),listOf(right,left),listOf(pdu(right,2),pdu(left,1))))
  e.context.contentResolver.rows=listOf(row(13)+("date_sent" to sent));ObservationRecovery(e.context).scan()
  val state=PduCorrelationStore(e.context).read();val witness=state.pdus.single();val item=pending(adminA).single().observation
  check(state.inbox.single().requestId==item.requestId&&PduInboxCorrelation.status(state,witness.witnessId)==CorrelationStatus.CORRELATED_UNVERIFIED)
  check(witness.structurallyComplete&&item.sourceMode=="catch_up"&&!item.complete&&e.repository.requests.isEmpty())
  ObservationRecovery(e.context).scan();check(pending(adminA).size==1&&PduCorrelationStore(e.context).read().inbox.size==1)
 }
 test("inbox-first capture is correlated using the original retained request identity") {
  val e=setup();val sent=time-1_000;e.context.contentResolver.rows=listOf(row(14)+("date_sent" to sent))
  ObservationRecovery(e.context).scan();val original=pending(adminA).single().observation
  val session=NativeRepository.observationOwner(e.context)!!;val left=body.substring(0,55);val right=body.substring(55)
  check(ObservationPduCapture.record(e.context,session,System.currentTimeMillis(),3,"3gpp",
   listOf("M-Money","M-Money"),listOf(sent,sent),listOf(left,right),listOf(pdu(left,1),pdu(right,2))))
  ObservationRecovery(e.context).correlateRecent()
  val state=PduCorrelationStore(e.context).read();check(state.inbox.single().requestId==original.requestId)
  check(PduInboxCorrelation.status(state,state.pdus.single().witnessId)==CorrelationStatus.CORRELATED_UNVERIFIED)
  check(pending(adminA).single().observation==original&&e.repository.requests.isEmpty())
 }
 test("inbox-first identical rows remain separate and make PDU correlation ambiguous") {
  val e=setup();val sent=time-1_000;e.context.contentResolver.rows=listOf(row(15)+("date_sent" to sent),row(16)+("date_sent" to sent))
  ObservationRecovery(e.context).scan();check(pending(adminA).size==2)
  val session=NativeRepository.observationOwner(e.context)!!;val left=body.substring(0,55);val right=body.substring(55)
  check(ObservationPduCapture.record(e.context,session,System.currentTimeMillis(),3,"3gpp",
   listOf("M-Money","M-Money"),listOf(sent,sent),listOf(left,right),listOf(pdu(left,1),pdu(right,2))))
  ObservationRecovery(e.context).correlateRecent()
  val state=PduCorrelationStore(e.context).read()
  check(state.inbox.size==2&&state.inbox.map{it.requestId}.toSet().size==2)
  check(PduInboxCorrelation.status(state,state.pdus.single().witnessId)==CorrelationStatus.AMBIGUOUS)
 }
 test("permission revocation during inbox-first correlation cannot attach PDU evidence") {
  val e=setup();val sent=time-1_000;e.context.contentResolver.rows=listOf(row(17)+("date_sent" to sent))
  ObservationRecovery(e.context).scan();val session=NativeRepository.observationOwner(e.context)!!
  val left=body.substring(0,55);val right=body.substring(55)
  check(ObservationPduCapture.record(e.context,session,System.currentTimeMillis(),3,"3gpp",
   listOf("M-Money","M-Money"),listOf(sent,sent),listOf(left,right),listOf(pdu(left,1),pdu(right,2))))
  e.context.contentResolver.afterBodyRead={e.context.denied=setOf(Manifest.permission.READ_SMS)}
  ObservationRecovery(e.context).correlateRecent();check(PduCorrelationStore(e.context).read().inbox.isEmpty())
  check(pending(adminA).size==1)
 }
 test("500 irrelevant provider rows avoid per-row protected configuration and correlation reads") {
  val e=setup();val sent=time-1_000;e.context.contentResolver.rows=listOf(row(500))
  ObservationRecovery(e.context).scan();val original=pending(adminA);val pdu=witness(e,sent=sent)
  e.context.contentResolver.rows=(1L..500L).map{row(it,"Provider notice $it")+("date_sent" to sent)}
  SecureStore.readCounts.clear();e.context.contentResolver.cursorRowsRead=0;e.context.contentResolver.bodyReads=0
  ObservationRecovery(e.context).correlateRecent()
  val profileReads=SecureStore.readCounts["observation-profile"]?:0
  val consentReads=SecureStore.readCounts["observation-consent"]?:0
  val correlationReads=SecureStore.readCounts["pdu-correlation"]?:0
  println("correlation_prefilter_probe rows=${e.context.contentResolver.bodyReads} profile_reads=$profileReads consent_reads=$consentReads pdu_reads=$correlationReads")
  check(e.context.contentResolver.cursorRowsRead==500&&e.context.contentResolver.bodyReads==500)
  check(profileReads==2&&consentReads==2&&correlationReads==1)
  val state=PduCorrelationStore(e.context).read()
  check(state.inbox.isEmpty()&&PduInboxCorrelation.status(state,pdu.witnessId)==CorrelationStatus.WAITING)
  check(pending(adminA)==original&&e.repository.requests.isEmpty())
 }
 test("rejected rows still honor the existing stop callback within the bounded scan") {
  val e=setup();e.context.contentResolver.rows=listOf(row(500));ObservationRecovery(e.context).scan();witness(e)
  e.context.contentResolver.rows=(1L..500L).map{row(it,"Provider notice $it")+("date_sent" to (time-1_000))}
  e.context.contentResolver.bodyReads=0;var stops=0
  ObservationRecovery(e.context).correlateRecent{++stops>=16}
  check(stops==16&&e.context.contentResolver.bodyReads in 1..15&&PduCorrelationStore(e.context).read().inbox.isEmpty())
 }
 test("a matching row among 499 rejections retains the original request with live guards") {
  val e=setup();val sent=time-1_000;e.context.contentResolver.rows=listOf(row(500)+("date_sent" to sent))
  ObservationRecovery(e.context).scan();val original=pending(adminA).single();val pdu=witness(e,sent=sent)
  e.context.contentResolver.rows=(1L..500L).map{row(it,if(it==500L)body else "Provider notice $it")+("date_sent" to sent)}
  SecureStore.readCounts.clear();ObservationRecovery(e.context).correlateRecent()
  check((SecureStore.readCounts["observation-profile"]?:0) in 2..8)
  val state=PduCorrelationStore(e.context).read()
  check(state.inbox.single().requestId==original.observation.requestId)
  check(PduInboxCorrelation.status(state,pdu.witnessId)==CorrelationStatus.CORRELATED_UNVERIFIED)
  check(pending(adminA)==listOf(original)&&e.repository.requests.isEmpty())
 }
 test("late PDU with a new digest waits for the next snapshot and then retains both ambiguous rows") {
  val e=setup();val sent=time-1_000;val changed=body.replace("1000 RWF","1001 RWF")
  e.context.contentResolver.rows=listOf(row(31,changed)+("date_sent" to sent),row(32,changed)+("date_sent" to sent))
  ObservationRecovery(e.context).scan();val original=pending(adminA);witness(e,sent=sent)
  var late:PduEvidence?=null;e.context.contentResolver.afterBodyRead={late=witness(e,changed,sent,reference=8)}
  ObservationRecovery(e.context).correlateRecent()
  val first=PduCorrelationStore(e.context).read();check(first.pdus.size==2&&first.inbox.isEmpty())
  check(PduInboxCorrelation.status(first,late!!.witnessId)==CorrelationStatus.WAITING)
  ObservationRecovery(e.context).correlateRecent();val next=PduCorrelationStore(e.context).read()
  check(next.inbox.map{it.requestId}.toSet()==original.map{it.observation.requestId}.toSet())
  check(PduInboxCorrelation.status(next,late!!.witnessId)==CorrelationStatus.AMBIGUOUS&&pending(adminA)==original)
 }
 test("snapshot keeps out-of-window rows potential for a later PDU with the same exact digest key") {
  val e=setup();val sent=time-1_000
  e.context.contentResolver.rows=listOf(row(33)+("date_sent" to sent)+("date" to time-600_001),row(34)+("date_sent" to sent))
  ObservationRecovery(e.context).scan();val original=pending(adminA);val first=witness(e,sent=sent,at=time)
  var late:PduEvidence?=null;e.context.contentResolver.afterBodyRead={late=witness(e,sent=sent,at=time-1,reference=8)}
  ObservationRecovery(e.context).correlateRecent();val state=PduCorrelationStore(e.context).read()
  check(state.inbox.size==2&&state.inbox.map{it.requestId}.toSet()==original.map{it.observation.requestId}.toSet())
  check(state.inbox.count{PduInboxCorrelation.matches(first,it)}==1)
  check(state.inbox.count{PduInboxCorrelation.matches(late!!,it)}==2)
  check(PduInboxCorrelation.status(state,late!!.witnessId)==CorrelationStatus.AMBIGUOUS&&pending(adminA)==original)
 }
 test("an unretained matching duplicate still holds a retained row correlation ambiguous") {
  val e=setup();val sent=time-1_000;e.context.contentResolver.rows=listOf(row(42)+("date_sent" to sent))
  ObservationRecovery(e.context).scan();val original=pending(adminA);val pdu=witness(e,sent=sent)
  e.context.contentResolver.rows=listOf(row(41)+("date_sent" to sent),row(42)+("date_sent" to sent))
  ObservationRecovery(e.context).correlateRecent();val state=PduCorrelationStore(e.context).read()
  check(state.inbox.single().requestId==original.single().observation.requestId&&pdu.witnessId in state.conflictedWitnesses)
  check(PduInboxCorrelation.status(state,pdu.witnessId)==CorrelationStatus.AMBIGUOUS&&pending(adminA)==original)
 }
 test("changed retained row content cannot bypass the existing journal conflict hold") {
  val e=setup();val sent=time-1_000;val changed=body.replace("1000 RWF","1001 RWF")
  e.context.contentResolver.rows=listOf(row(43,changed)+("date_sent" to sent));ObservationRecovery(e.context).scan()
  val original=pending(adminA);val pdu=witness(e,sent=sent)
  e.context.contentResolver.rows=listOf(row(43)+("date_sent" to sent));ObservationRecovery(e.context).correlateRecent()
  val state=PduCorrelationStore(e.context).read();check(state.inbox.isEmpty()&&pdu.witnessId in state.conflictedWitnesses)
  check(PduInboxCorrelation.status(state,pdu.witnessId)==CorrelationStatus.AMBIGUOUS&&pending(adminA)==original)
 }
 test("inbox catch-up stores only the row locator for unmatched approved sender text") {
  val e=setup();val text="A synthetic announcement near the next holiday."
  e.context.contentResolver.rows=listOf(row(401,text),row(402))
  ObservationRecovery(e.context).scan();ObservationRecovery(e.context).scan()
  check(pending(adminA).size==1&&pending(adminA).single().observation.rawBody==body&&e.repository.requests.isEmpty())
  val review=SecureStore.data.entries.single{it.key.startsWith("unclassified-sms-")}.value
  check(review=="1|0\n401:$time")
  check(SecureStore.data.values.none{it.contains(text)||it.contains(Values.sha256(text))})
 }
 test("incomplete approved PDU leaves only a durable scope fence and later complete inbox row admits once") {
  val e=setup();val sent=time-1_000;val partial=body.substring(0,55)
  val session=NativeRepository.observationOwner(e.context)!!
  check(!ObservationPduCapture.record(e.context,session,time,3,"3gpp",listOf("M-Money"),listOf(sent),listOf(partial),listOf(pdu(partial,1))))
  val empty=PduCorrelationStore(e.context).read()
  check(empty.unresolvedPduOwners==setOf(adminA)&&empty.pdus.isEmpty()&&empty.inbox.isEmpty()&&pending(adminA).isEmpty())
  val durable=SecureStore.data.getValue("pdu-correlation")
  check(!durable.contains(partial)&&!durable.contains(Values.sha256(partial))&&!durable.contains("pduHex"))
  val exact=witness(e,sent=sent)
  e.context.contentResolver.rows=listOf(row(44)+("date_sent" to sent))
  ObservationRecovery(e.context).scan();ObservationRecovery(e.context).scan()
  val state=PduCorrelationStore(e.context).read()
  check(pending(adminA).size==1&&pending(adminA).single().observation.rawBody==body&&state.pdus.size==1)
  check(PduInboxCorrelation.status(state,exact.witnessId)==CorrelationStatus.AMBIGUOUS)
  check(e.repository.requests.isEmpty())
 }
 for(fence in listOf("owner","session generation","profile","pause","consent","READ_SMS","RECEIVE_SMS","legacy transition","legacy binding"))
 test("potential correlation still fences a changed $fence") {
  val e=setup();val sent=time-1_000;e.context.contentResolver.rows=listOf(row(45)+("date_sent" to sent))
  ObservationRecovery(e.context).scan();val original=pending(adminA);witness(e,sent=sent)
  e.context.contentResolver.afterBodyRead={
   val config=ObservationConfigStore(e.context)
   when(fence){
    "owner"->NativeRepository.switch(adminB)
    "session generation"->{NativeRepository.switch(null);NativeRepository.switch(adminA)}
    "profile"->config.saveProfile(adminA,profile().put("profileVersion","approved-v2"),System.currentTimeMillis())
    "pause"->config.setPaused(adminA,true)
    "consent"->config.saveConsent(adminA,ObservationConsentState(ObservationConsentRevision(false,2),true))
    "READ_SMS"->e.context.denied=setOf(Manifest.permission.READ_SMS)
    "RECEIVE_SMS"->e.context.denied=setOf(Manifest.permission.RECEIVE_SMS)
    "legacy transition"->ReceiverFixture.state=JSONObject().put("control_transition",JSONObject())
    "legacy binding"->ReceiverFixture.state=JSONObject().put("binding",JSONObject())
   }
  }
  ObservationRecovery(e.context).correlateRecent()
  check(PduCorrelationStore(e.context).read().inbox.isEmpty()&&pending(adminA)==original&&pending(adminB).isEmpty())
  check(e.repository.requests.isEmpty())
 }
 test("full or unreadable PDU evidence cannot block the original inbox queue") {
  val e=setup();val sent=time-1_000;val session=NativeRepository.observationOwner(e.context)!!
  val left=body.substring(0,55);val right=body.substring(55)
  check(ObservationPduCapture.record(e.context,session,System.currentTimeMillis(),3,"3gpp",
   listOf("M-Money","M-Money"),listOf(sent,sent),listOf(left,right),listOf(pdu(left,1),pdu(right,2))))
  val witness=PduCorrelationStore(e.context).read().pdus.single()
  check(PduCorrelationStore(e.context,pduLimit=1).record(witness.copy(witnessId=UUID.randomUUID().toString()))==CorrelationWrite.FULL)
  e.context.contentResolver.rows=listOf(row(18)+("date_sent" to sent));ObservationRecovery(e.context).scan()
  check(pending(adminA).single().observation.sourceMode=="catch_up"&&cursor(e.context)!=null)
  SecureStore.unreadable.add("pdu-correlation")
  e.context.contentResolver.rows=listOf(row(19)+("date_sent" to sent));ObservationRecovery(e.context).scan()
  check(pending(adminA).size==2&&pending(adminA).all{!it.observation.complete})
 }
 test("system broadcast captures multipart evidence and schedules inbox recovery without a network request") {
  val e=setup();android.content.BroadcastFixture.reset();ObservationBackground.signals=0;val sent=time-1_000
  val left=body.substring(0,55);val right=body.substring(55)
  val messages=arrayOf(android.provider.SmsMessage("M-Money",sent,right),android.provider.SmsMessage("M-Money",sent,left))
  val intent=android.content.Intent(android.provider.Telephony.Sms.Intents.SMS_RECEIVED_ACTION,
   mapOf("messages" to messages,"pdus" to arrayOf(pdu(right,2),pdu(left,1)),"format" to "3gpp","subscription" to 3))
  ObservationSmsReceiver().onReceive(e.context,intent)
  check(android.content.BroadcastFixture.finished.await(5,java.util.concurrent.TimeUnit.SECONDS))
  val state=PduCorrelationStore(e.context).read()
  check(state.pdus.single().structurallyComplete&&state.inbox.isEmpty()&&pending(adminA).isEmpty())
  check(ObservationBackground.signals>=1&&e.repository.requests.isEmpty())
 }
 test("PDU evidence respects account generation, permission, consent and existing receiver ownership") {
  val e=setup();val session=NativeRepository.observationOwner(e.context)!!;val sent=time-1_000
  val left=body.substring(0,55);val right=body.substring(55)
  fun record()=ObservationPduCapture.record(e.context,session,System.currentTimeMillis(),3,"3gpp",
   listOf("M-Money","M-Money"),listOf(sent,sent),listOf(left,right),listOf(pdu(left,1),pdu(right,2)))
  e.context.denied=setOf(Manifest.permission.READ_SMS);check(!record());e.context.denied=emptySet()
  val cfg=ObservationConfigStore(e.context);cfg.setPaused(adminA,true);check(!record());cfg.setPaused(adminA,false)
  cfg.saveConsent(adminA,ObservationConsentState(ObservationConsentRevision(true,3),true))
  ReceiverFixture.state=JSONObject().put("binding",JSONObject());check(!record());ReceiverFixture.state=null
  NativeRepository.switch(null);NativeRepository.switch(adminA);check(!record())
  check(PduCorrelationStore(e.context).read().pdus.isEmpty())
 }
 test("scanner does not transfer an in-flight row from account A to B") {
  val e=setup();e.context.contentResolver.rows=listOf(row(20))
  e.context.contentResolver.afterBodyRead={NativeRepository.switch(adminB)}
  ObservationRecovery(e.context).scan()
  check(pending(adminA).isEmpty()&&pending(adminB).isEmpty()&&cursor(e.context)==null)
 }
 test("scanner fences logout followed by a new session for the same account") {
  val e=setup();e.context.contentResolver.rows=listOf(row(21))
  e.context.contentResolver.afterBodyRead={NativeRepository.switch(null);NativeRepository.switch(adminA)}
  ObservationRecovery(e.context).scan()
  check(pending(adminA).isEmpty()&&cursor(e.context)==null)
 }
 test("scanner stops before storing when permission is revoked during selection") {
  val e=setup();e.context.contentResolver.rows=listOf(row(22))
  e.context.contentResolver.afterBodyRead={e.context.denied=setOf(Manifest.permission.RECEIVE_SMS)}
  ObservationRecovery(e.context).scan()
  check(pending(adminA).isEmpty()&&cursor(e.context)==null)
 }
 test("an account-scoped pause stops a selected row and reconciles disabled consent") {
  val e=setup();val config=ObservationConfigStore(e.context);e.context.contentResolver.rows=listOf(row(23))
  e.context.contentResolver.afterBodyRead={config.setPaused(adminA,true)}
  ObservationRecovery(e.context).scan()
  check(pending(adminA).isEmpty()&&cursor(e.context)==null&&config.paused(adminA)&&!config.paused(adminB))
  check(!ObservationCoordinator(e.context,e.repository).cycle())
  check(!e.repository.consent.enabled&&e.repository.consent.generation==2L)
  config.setPaused(adminA,false)
  check(ObservationCoordinator(e.context,e.repository).cycle())
  check(e.repository.consent.enabled&&e.repository.consent.generation==3L)
  ObservationRecovery(e.context).scan();check(pending(adminA).size==1)
 }
 test("pause and resume during consent read cannot overwrite a newer generation") {
  val e=setup();val config=ObservationConfigStore(e.context)
  e.repository.afterConsentRead={config.setPaused(adminA,true);config.setPaused(adminA,false)}
  check(!ObservationCoordinator(e.context,e.repository).cycle())
  check(config.controlState(adminA).revision==2L&&config.consent(adminA)?.revision==ObservationConsentRevision(true,3))
  check(config.consent(adminA)?.confirmed==false)
  check(ObservationCoordinator(e.context,e.repository).cycle()&&e.repository.consent==ObservationConsentRevision(true,3))
 }
 test("a pause racing an in-flight enable is followed by the newer disabled revision") {
  val e=setup();val config=ObservationConfigStore(e.context)
  config.saveConsent(adminA,ObservationConsentState(ObservationConsentRevision(true,1),false))
  e.repository.consent=ObservationConsentRevision(false,0)
  e.repository.duringConsentSet={config.setPaused(adminA,true)}
  check(!ObservationCoordinator(e.context,e.repository).cycle())
  check(e.repository.consent==ObservationConsentRevision(true,1)&&config.consent(adminA)?.revision==ObservationConsentRevision(false,2))
  check(!ObservationCoordinator(e.context,e.repository).cycle())
  check(e.repository.consent==ObservationConsentRevision(false,2)&&config.consent(adminA)?.confirmed==true)
 }
 test("canonical inbox candidate holds until exact legacy retention is proven") {
  val e=setup();val binding=JSONObject().put("id","binding-1").put("owner_user_id","owner-1")
   .put("collection_id","group-1").put("receiving_account_id","wallet-1").put("version",1).put("subscription_id",3)
   .put("created_at",Instant.ofEpochMilli(time-60_000).toString())
  ReceiverFixture.state=JSONObject().put("binding",binding).put("gateway_token","a".repeat(64))
   .put("capture_enabled",true).put("installation_id",installation)
  val issued=System.currentTimeMillis()
  val response=JSONObject().put("contractVersion",1).put("collectionId","group-1").put("installationId",installation)
   .put("bindingId","binding-1").put("bindingVersion",1).put("receivingAccountId","wallet-1")
   .put("profileVersion","approved-v1").put("offsetMinutes",120).put("senders",JSONArray().put("M-Money"))
   .put("incomingPrefixes",JSONArray().put("You have received")).put("currencyAliases",JSONArray().put("RWF"))
   .put("transactionIdPrefixes",JSONArray().put("FT Id:")).put("issuedAt",issued).put("expiresAt",issued+86_400_000L)
  val fakeHttp=MomoGatewayHttp(openConnection={target->object:HttpURLConnection(URL(target)){
   override fun connect(){};override fun disconnect(){};override fun usingProxy()=false
   override fun getResponseCode()=200
   override fun getHeaderField(name:String)=if(name.equals("Content-Type",true)) "application/json" else null
   override fun getInputStream()=response.toString().byteInputStream()
  }})
  check(BuriReceiverProfile.refresh(e.context,fakeHttp))
  e.context.contentResolver.rows=listOf(row(30));ObservationRecovery(e.context).scan()
  check(pending(adminA).isEmpty()&&JSONObject(cursor(e.context)!!).getLong("lastId")==0L)
  val before=cursor(e.context)
  val expectedGateway=MomoGatewayPolicy.captureId(installation,"binding-1","M-Money",body,time,3)
  val gap=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!gap.completed&&gap.more&&ReceiverFixture.retainedCaptureId==expectedGateway&&e.repository.requests.isEmpty())
  check(e.repository.reconciliationBatches.flatten().single().gatewayEnvelopeId==expectedGateway)
  val phoneKey=cloudKey(adminA,30)
  e.repository.retainedSources[phoneKey]="canonical-gateway-source";e.repository.parserStates["canonical-gateway-source"]="parsed"
  val healed=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(healed.completed&&e.repository.reports.last().phoneLatestKey==phoneKey&&e.repository.requests.isEmpty())
  check(e.repository.reconciliationRequests.single().gatewayEnvelopeId==expectedGateway&&e.repository.pageCalls==0)
  ReceiverFixture.retainedCaptureId=MomoGatewayPolicy.captureId(installation,"binding-1","M-Money",body,time,3)
  ReceiverFixture.retainedBodyHash=Values.sha256(body)
  ReceiverFixture.afterSourceLookup={ObservationConfigStore(e.context).saveConsent(adminA,ObservationConsentState(ObservationConsentRevision(false,2),true))}
  ObservationRecovery(e.context).scan()
  check(cursor(e.context)==before) // Consent changed after classification/lookup.
  ObservationConfigStore(e.context).saveConsent(adminA,ObservationConsentState(ObservationConsentRevision(true,3),true))
  ObservationRecovery(e.context).scan()
  check(pending(adminA).isEmpty()&&cursor(e.context)!=null)
 }
 test("returning provider profile rescans only the protected overlap") {
  val e=setup();val config=ObservationConfigStore(e.context);val current=config.profile(adminA,System.currentTimeMillis())!!
  val item=SmsObservation(UUID.randomUUID().toString(),"M-Money",body,"catch_up",false,
   Instant.ofEpochMilli(time).toString(),null,Instant.ofEpochMilli(time).toString(),3)
  val journal=ObservationJournal(ObservationStateStore(e.context));val key=ObservationSourceIdentity.inbox(installation,adminA,1600,Instant.ofEpochMilli(time).toString())
  check(journal.append(adminA,key,1600,item,current,System.currentTimeMillis())==ObservationAppend.STORED)
  check(journal.acknowledge(adminA,item.requestId,ObservationAck(item.requestId,"source-1",Values.sha256(body),"source_unresolved",0)))
  val fingerprint=current.fingerprint();val other=if(fingerprint=="f".repeat(64))"e".repeat(64)else "f".repeat(64)
  val rows=JSONArray().put(JSONObject().put("collectionId",adminA.collectionId).put("accountId",adminA.accountId)
   .put("profileFingerprint",fingerprint).put("lastId",100L))
   .put(JSONObject().put("collectionId",adminA.collectionId).put("accountId",adminA.accountId)
    .put("profileFingerprint",other).put("lastId",2000L))
  SecureStore(e.context,"observation-cursors").write(JSONObject().put("items",rows).toString())
  e.context.contentResolver.rows=listOf(row(1200),row(1600),row(1800));ObservationRecovery(e.context).scan()
  check(e.context.contentResolver.queryAfter==0L)
  val kept=pending(adminA);check(kept.size==1&&kept.single().sourceKey==ObservationSourceIdentity.inbox(installation,adminA,1800,Instant.ofEpochMilli(time).toString()))
 }
 test("a sparse inbox ID resumes on the next pass without duplicate or lost requests") {
  val e=setup();e.context.contentResolver.rows=listOf(row(10),row(10_000),row(10_001))
  ObservationRecovery(e.context).scan()
  val first=pending(adminA).map{it.observation.requestId};check(first.size==3)
  ObservationRecovery(e.context).scan()
  val resumed=pending(adminA).map{it.observation.requestId}
  check(e.context.contentResolver.queryAfter==0L&&resumed==first&&resumed.toSet().size==3)
 }
 test("unknown upload outcome preserves the exact request until a later acknowledgement") {
  val e=setup();e.context.contentResolver.rows=listOf(row(40));ObservationRecovery(e.context).scan()
  val original=pending(adminA).single().observation;e.repository.failSubmit=true
  check(!ObservationCoordinator(e.context,e.repository).cycle()&&pending(adminA).single().observation==original)
  e.repository.failSubmit=false;check(ObservationCoordinator(e.context,e.repository).cycle())
  check(pending(adminA).isEmpty()&&e.repository.requests.size==2&&e.repository.requests.all{it==original})
 }
 test("post-dispatch transport failures hold both original receipts until typed acknowledgement") {
  for ((code, status) in listOf("connection_unavailable" to 0, "contract_response_timeout" to 200)) {
   val e = setup()
   e.context.contentResolver.rows = listOf(row(42), row(43))
   ObservationRecovery(e.context).scan()
   val original = pending(adminA).map { it.observation }
   check(original.size == 2)

   e.repository.submitFailure = rw.ikanisa.burimunsi.data.ApiFailure(code, status, true)
   check(!ObservationCoordinator(e.context, e.repository).cycle())
   check(e.repository.requests == listOf(original.first()))
   check(pending(adminA).map { it.observation } == original)

   e.repository.submitFailure = null
   check(ObservationCoordinator(e.context, e.repository).cycle())
   check(pending(adminA).isEmpty())
   check(e.repository.requests == listOf(original.first()) + original)
   check(e.repository.retainedSources.size == original.size)
  }
 }
 test("a proven unresolved source stays queued while two later entries can advance") {
  val e=setup();e.context.contentResolver.rows=(100L..103L).map{row(it)};ObservationRecovery(e.context).scan()
  val original=pending(adminA).map{it.observation};e.repository.unresolvedIds=setOf(original.first().requestId)
  check(!ObservationCoordinator(e.context,e.repository).cycle())
  check(e.repository.requests.map{it.requestId}==original.take(3).map{it.requestId})
  check(pending(adminA).map{it.observation}==listOf(original.first(),original.last()))
  e.repository.unresolvedIds=emptySet();check(ObservationCoordinator(e.context,e.repository).cycle())
  check(pending(adminA).isEmpty()&&e.repository.requests[3]==original.first())
 }
 test("generic or mismatched unresolved failures stop without advancing") {
  for(mismatch in listOf(false,true)){
   val e=setup();e.context.contentResolver.rows=listOf(row(110),row(111));ObservationRecovery(e.context).scan()
   val original=pending(adminA).map{it.observation}
   if(mismatch){e.repository.unresolvedIds=setOf(original.first().requestId);e.repository.unresolvedReportedId=original.last().requestId}else e.repository.failSubmit=true
   check(!ObservationCoordinator(e.context,e.repository).cycle()&&pending(adminA).map{it.observation}==original&&e.repository.requests.size==1)
  }
 }
 test("authority, permission, consent, pause or stop after unresolved proof stops the next dispatch") {
  for(change in listOf("owner","permission","consent","pause","stop")){
   val e=setup();e.context.contentResolver.rows=listOf(row(120),row(121));ObservationRecovery(e.context).scan()
   val original=pending(adminA).map{it.observation};e.repository.unresolvedIds=setOf(original.first().requestId)
   var stopped=false
   e.repository.switchDuringSubmit={when(change){
    "owner"->NativeRepository.switch(adminB)
    "permission"->e.context.denied=setOf(Manifest.permission.READ_SMS)
    "consent"->{val config=ObservationConfigStore(e.context);config.saveConsent(adminA,config.consent(adminA)!!.copy(confirmed=false))}
    "stop"->stopped=true
    else->ObservationConfigStore(e.context).setPaused(adminA,true)
   }}
   check(!ObservationCoordinator(e.context,e.repository).cycle{stopped}&&pending(adminA).map{it.observation}==original&&e.repository.requests.size==1)
  }
 }
 test("unresolved continuation is bounded to sixteen skipped and two later successes") {
  val e=setup();e.context.contentResolver.rows=(200L..219L).map{row(it)};ObservationRecovery(e.context).scan()
  val original=pending(adminA).map{it.observation};e.repository.unresolvedIds=original.take(16).map{it.requestId}.toSet()
  check(!ObservationCoordinator(e.context,e.repository).cycle()&&e.repository.requests.size==18)
  check(pending(adminA).map{it.observation}==original.take(16)+original.drop(18))
  val second=setup();second.context.contentResolver.rows=(300L..317L).map{row(it)};ObservationRecovery(second.context).scan()
  val stuck=pending(adminA).map{it.observation};second.repository.unresolvedIds=stuck.take(17).map{it.requestId}.toSet()
  check(!ObservationCoordinator(second.context,second.repository).cycle()&&second.repository.requests.size==17&&pending(adminA).map{it.observation}==stuck)
 }
 test("in-flight account change cannot acknowledge another owner's retained item") {
  val e=setup();e.context.contentResolver.rows=listOf(row(41));ObservationRecovery(e.context).scan()
  val original=pending(adminA).single().observation;e.repository.switchDuringSubmit={NativeRepository.switch(adminB)}
  check(!ObservationCoordinator(e.context,e.repository).cycle())
  check(pending(adminA).single().observation==original&&pending(adminB).isEmpty())
  NativeRepository.switch(adminA);check(ObservationCoordinator(e.context,e.repository).cycle())
  check(pending(adminA).isEmpty()&&e.repository.requests.all{it==original})
 }
 test("continuous online API outage retains cached-authorized local inbox evidence before restore") {
  val e=setup();e.context.contentResolver.rows=listOf(row(601));var restores=0
  val result=ObservationSyncCycle.run(e.context,true,restore={
   restores++;check(pending(adminA).size==1);throw rw.ikanisa.burimunsi.data.ApiFailure("service_unavailable",503,true)
  },stopped={false})
  check(restores==1&&!result.completed&&result.more&&result.problem=="connection_waiting")
  val original=pending(adminA).single().observation;check(e.repository.requests.isEmpty())
  val recovered=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(recovered.completed&&pending(adminA).isEmpty()&&e.repository.requests==listOf(original))
 }
 test("continuous cached local pass does not bypass missing owner permission or explicit pause") {
  for(kind in listOf("owner","permission","pause")){
   val e=setup();e.context.contentResolver.rows=listOf(row(602))
   when(kind){"owner"->NativeRepository.switch(null);"permission"->e.context.denied=setOf(Manifest.permission.READ_SMS);else->ObservationConfigStore(e.context).setPaused(adminA,true)}
   ObservationSyncCycle.run(e.context,true,restore={throw rw.ikanisa.burimunsi.data.ApiFailure("service_unavailable",503,true)},stopped={false})
   check(pending(adminA).isEmpty()&&e.repository.requests.isEmpty())
  }
 }
 test("continuous stop after dispatch keeps exact observation pending and suppresses acknowledgement") {
  val e=setup();e.context.contentResolver.rows=listOf(row(603));var stop=false
  e.repository.switchDuringSubmit={stop=true}
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={stop})
  check(!result.completed&&e.repository.requests.size==1)
  check(pending(adminA).single().observation==e.repository.requests.single())
 }
 test("continuous execution lease excludes reentry and a second caller until actual owner exit") {
  val gate=ContinuousSyncWorkGate();val entered=java.util.concurrent.CountDownLatch(1);val release=java.util.concurrent.CountDownLatch(1)
  val thread=Thread{gate.runIfIdle{entered.countDown();check(release.await(5,java.util.concurrent.TimeUnit.SECONDS));true}}
  thread.start();check(entered.await(5,java.util.concurrent.TimeUnit.SECONDS))
  check(gate.runIfIdle{error("Concurrent job or restarted service entered") }==null)
  release.countDown();thread.join(5000);check(!thread.isAlive)
  check(gate.runIfIdle{gate.runIfIdle{error("Recursive cycle entered") }==null}==true)
  runCatching{gate.runIfIdle<Unit>{error("Synthetic worker failure")}};check(gate.runIfIdle{true}==true)
 }
 test("continuous work budget bounds elapsed work cancellation and clock reversal") {
  var now=1000L;var stop=false;val budget=ContinuousSyncBudget({now},{stop},2000)
  check(!budget.stopped());now=2999;check(!budget.stopped());now=3000;check(budget.stopped())
  now=1000;val cancelled=ContinuousSyncBudget({now},{stop});stop=true;check(cancelled.stopped())
  stop=false;val reversed=ContinuousSyncBudget({now},{stop});now=999;check(reversed.stopped())
 }
 test("continuous failures back off finitely and successful pending work resets the delay") {
  val retry=ContinuousSyncRetry()
  for(expected in listOf(1_000L,2_000L,4_000L,8_000L,16_000L,32_000L,60_000L,60_000L))check(retry.next(false,true)==expected)
  check(retry.next(true,true)==0L&&retry.next(true,false)==60_000L&&retry.next(false,true)==1_000L)
  check(retry.next(false,true,progress=true)==0L&&retry.next(false,true)==1_000L&&retry.next(false,false)==60_000L)
 }
 test("an empty phone requires an authoritative empty Cloud reservation status") {
  val e=setup()
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  val diagnostic=ObservationSyncDiagnostics.snapshot()!!
  check(result.completed&&e.repository.requests.isEmpty()&&e.repository.pageCalls==0)
  check(diagnostic.outcome==ObservationSyncDiagnostics.Outcome.COMPLETED&&diagnostic.coordinator==ObservationSyncDiagnostics.Outcome.COMPLETED)
  check(diagnostic.queueRead&&diagnostic.queued==0&&diagnostic.attempts==0&&diagnostic.acknowledged==0)
  check(diagnostic.fence==ObservationSyncDiagnostics.Fence.NONE&&diagnostic.stop==ObservationSyncDiagnostics.Stop.NONE)
  val blocked=setup();blocked.repository.pendingReservation=true
  check(!ObservationSyncCycle.run(blocked.context,true,restore={blocked.repository},stopped={false}).completed)
 }
 test("an unreadable encrypted queue cannot prove empty after the Cloud reply") {
  val e=setup();e.context.contentResolver.rows=listOf(row(800))
  e.repository.afterReconcile={
   e.context.contentResolver.rows=listOf(row(800),row(801))
   ObservationRecovery(e.context).scan()
   check(pending(adminA).size==1)
   e.context.contentResolver.rows=listOf(row(800))
   ObservationStateStore.unreadable=true
  }
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed)
  ObservationStateStore.unreadable=false
  check(pending(adminA).size==1)
 }
 test("an acknowledged interior source missing from Cloud reuses its original durable request exactly once") {
  val e=setup();e.context.contentResolver.rows=listOf(row(10),row(11),row(12))
  fun cycle()=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(cycle().completed)
  val original=e.repository.requests[1]
  check(original.receivingSimScope=="single")
  ReceiverFixture.subscriptions=setOf(3,4) // A repair reuses the original envelope after a SIM change.
  e.repository.retainedSources.remove(original.sourceKey);e.repository.retainedSourceKeys.remove(original.sourceKey)
  val missing=cycle();check(!missing.completed && missing.more)
  check(e.repository.reports.last().let{it.state=="incomplete"&&it.missingCount==1&&it.candidateCount==3})
  check(pending(adminA).single().observation==original)
  check(cycle().completed && cycle().completed)
  check(e.repository.requests.count{it.sourceKey==original.sourceKey}==2 && e.repository.requests.last()==original)
  check(e.repository.retainedSources.size==3 && e.repository.reports.last().runId!=e.repository.reports.first().runId)
 }
 test("an interior source awaiting parsing or review prevents a matching latest SMS from passing") {
  val e=setup();e.context.contentResolver.rows=listOf(row(14),row(15))
  fun cycle()=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(cycle().completed)
  val older=e.repository.retainedSources.getValue(cloudKey(adminA,14))
  for(state in listOf("pending","retrying","needs_review","conflict","historical","security","unknown")){
   e.repository.parserStates[older]=state
   check(!cycle().completed)
   val report=e.repository.reports.last()
   check(report.state=="incomplete"&&report.pendingCount==1&&report.phoneLatestKey==report.parsedLatestKey)
   val diagnostics=ObservationSyncDiagnostics.snapshot()!!
   check(diagnostics.auditPending==ObservationSyncDiagnostics.AuditPending(nonfinal=1))
   val trace=java.io.StringWriter()
   ObservationSyncDiagnostics.dump(java.io.PrintWriter(trace))
   check(trace.toString().contains("audit_pending_nonfinal=1")&&!trace.toString().contains(older))
   check(!trace.toString().contains(report.runId))
  }
  e.repository.parserStates[older]="duplicate"
  check(cycle().completed&&e.repository.requests.size==2)
  check(ObservationSyncDiagnostics.snapshot()!!.auditPending==null)
 }
 test("an Admin phone accepts both actual active receiving SIMs and holds an unidentified subscription") {
  val e=setup();e.context.contentResolver.rows=listOf(row(31));ObservationRecovery(e.context).scan()
  ReceiverFixture.subscriptions=setOf(3,4)
  e.context.contentResolver.rows=listOf(row(31),row(32)+("sub_id" to 4)+("date" to time+5))
  var cycle=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(cycle.completed&&e.repository.requests.size==2&&e.repository.reports.last().candidateCount==2)
  val submitted=e.repository.requests
  check(submitted.map{it.receivingSimScope}==listOf("single","multiple"))
  check(submitted.map{rw.ikanisa.burimunsi.data.observationBody(it).getString("receivingSimScope")}==listOf("single","multiple"))
  check(!rw.ikanisa.burimunsi.data.observationBody(submitted.first().copy(receivingSimScope=null)).has("receivingSimScope"))
  e.context.contentResolver.rows=e.context.contentResolver.rows+listOf(row(33)+("sub_id" to null));ObservationInboxRevision.changed()
  cycle=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!cycle.completed&&e.repository.requests.size==2&&e.repository.reports.last().pendingCount==1)
  check(ObservationSyncDiagnostics.snapshot()!!.auditPending==ObservationSyncDiagnostics.AuditPending(custody=1))
 }
 test("receiving SIM holds survive restart without exposing a different Admin or reading the inbox from status") {
  val e=setup()
  val inbox=e.context.contentResolver
  ReceiverFixture.subscriptions=setOf(3,4)
  fun status():GatewayStatus {
   val before=inbox.queries to inbox.bodyReads
   return ObservationGateway.status(e.context).also{check(before==(inbox.queries to inbox.bodyReads))}
  }
  fun cycle()=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  inbox.rows=listOf(row(1)+("sub_id" to null),row(2)+("sub_id" to 4))
  check(!cycle().completed&&status().problem=="observation_source_held"&&status().pending==0)
  check(e.repository.requests.size==1&&e.repository.requests.single().subscriptionId==4)
  val before=SecureStore.data.filterKeys{it.startsWith("observation-bounded-rescan-")}.values.single()
  check(JSONObject(before).getBoolean("sourceHold")&&!before.contains(body)&&!before.contains("M-Money"))
  NativeRepository.switch(adminB)
  val config=ObservationConfigStore(e.context)
  config.saveConsent(adminB,ObservationConsentState(ObservationConsentRevision(true,1),true))
  config.saveProfile(adminB,e.approved,System.currentTimeMillis())
  check(status().problem==null)
  NativeRepository.switch(adminA)
  check(status().problem=="observation_waiting")
  config.saveConsent(adminA,ObservationConsentState(ObservationConsentRevision(true,1),true))
  config.saveProfile(adminA,e.approved,System.currentTimeMillis())
  check(status().problem=="observation_source_held")
  ReceiverFixture.subscriptions=emptySet()
  check(status().problem=="observation_no_sim")
  ReceiverFixture.subscriptions=null
  check(status().problem=="observation_no_sim")
  ReceiverFixture.subscriptions=setOf(3,4)
  inbox.rows=listOf(row(1)+("sub_id" to 3),row(2)+("sub_id" to 4))
  ObservationInboxRevision.changed()
  check(status().problem=="observation_source_held")
  check(cycle().completed&&status().problem==null)
  check(cycle().completed&&e.repository.requests.map{it.subscriptionId}==listOf(4,3))
  check(e.repository.requests.map{it.requestId}.toSet().size==2)
 }
 test("an incomplete second page cannot clear a retained source hold; old checkpoints and nonreceipts remain compatible") {
  val e=setup()
  val inbox=e.context.contentResolver
  fun scan()=ObservationRecovery(e.context).scanStatus()
  fun problem()=ObservationGateway.status(e.context).problem
  inbox.rows=listOf(row(1,"Your code is 123456")+("sub_id" to null))
  check(scan()==ObservationRecovery.Scan.COMPLETE&&problem()==null)
  val name=SecureStore.data.keys.single{it.startsWith("observation-bounded-rescan-")}
  val old=JSONObject(SecureStore.data.getValue(name))
  old.remove("sourceHold");old.remove("passSourceHold");SecureStore.data[name]=old.toString()
  check(problem()==null)
  inbox.rows=(1L..101L).map{if(it==101L)row(it)+("sub_id" to null) else row(it,"Your code is 123456")}
  ObservationInboxRevision.changed()
  check(scan()==ObservationRecovery.Scan.MORE&&scan()==ObservationRecovery.Scan.COMPLETE&&problem()=="observation_source_held")
  inbox.rows=inbox.rows.dropLast(1)+row(101)
  ObservationInboxRevision.changed()
  check(scan()==ObservationRecovery.Scan.MORE&&problem()=="observation_source_held")
  check(ObservationRecovery(e.context).scanStatus{true}==ObservationRecovery.Scan.BLOCKED&&problem()=="observation_source_held")
  check(scan()==ObservationRecovery.Scan.COMPLETE&&problem()==null&&pending(adminA).size==1)
  ReceiverFixture.subscriptions=setOf(4)
  check(problem()=="observation_source_held"&&pending(adminA).single().observation.subscriptionId==3)
  ReceiverFixture.subscriptions=setOf(3,4)
  check(problem()==null&&pending(adminA).single().observation.subscriptionId==3)
 }
 test("first authorized historical sources are automatically retained under their original consent and held for review") {
  val e=setup();app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=true
  try{
   e.context.contentResolver.rows=listOf(row(35))
   val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(!result.completed&&e.repository.heldRequests.size==1&&e.repository.requests.isEmpty())
   val key=e.repository.heldRequests.single().sourceKey!!
   check(e.repository.parserStates[e.repository.retainedSources[key]]=="historical")
   ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(e.repository.heldRequests.size==1&&e.repository.reports.last().pendingCount==1)
  }finally{app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=false}
 }
 test("an old key-only baseline starts a new held review under today's grant and never credits automatically") {
  val e=setup();app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=true
  try{
   e.context.contentResolver.rows=listOf(row(36));ObservationRecovery(e.context).scan()
   SecureStore.data.keys.filter{it.startsWith("observation-held-enrollment-")}.forEach{SecureStore.data.remove(it)}
   check(!ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
   check(e.repository.heldRequests.single().sourceKey==cloudKey(adminA,36)&&e.repository.requests.isEmpty())
   val marker=SecureStore.data.entries.single{it.key.startsWith("observation-held-admission-")}
   check(JSONObject(marker.value).getString("basis")=="current_consent_review")
  }finally{app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=false}
 }
 test("known pending parser work uses bounded sub-second first retry and a completed backlog starts immediately") {
  val retry=ContinuousSyncRetry()
  check(retry.next(false,true,awaitingParser=true)==500L&&retry.next(false,true,awaitingParser=true)==1000L)
  repeat(12){check(retry.next(false,true,awaitingParser=true)<=16_000L)}
  check(retry.next(false,true,progress=true)==0L&&retry.next(false,true,awaitingParser=true)==500L)
 }
 test("every processing pass checks the parser and republishes current phone evidence") {
  val e=setup();android.os.SystemClock.fixed=1_000L;e.context.contentResolver.rows=listOf(row(801))
  val first=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(first.completed&&e.repository.requests.size==1&&e.repository.reconciliationRequests.size==1&&pending(adminA).isEmpty())
  android.os.SystemClock.fixed=300_999L
  val cached=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(cached.completed&&e.repository.reconciliationRequests.size==2)
  check(checkNotNull(cached.healthProof).verifiedAt==300_999L && e.repository.reports.count{it.state=="verified"}==2)
  android.os.SystemClock.fixed=301_000L
  val renewed=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(renewed.completed&&e.repository.reconciliationRequests.size==3)
 }
 test("a receiver control cannot revive a cached reconciliation or an expired notification") {
  val e=setup();android.os.SystemClock.fixed=1_000L;e.context.contentResolver.rows=listOf(row(801))
  val first=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  val proof=checkNotNull(first.healthProof);val positive=rw.ikanisa.burimunsi.gateway.ContinuousReceiverHealth(supported=true,running=true)
  val state=ContinuousSyncHealthState()
  fun read(now:Long,observed:Boolean=true)=state.checked(now,ObservationAuthorityRevision.stable(),ObservationInboxRevision.snapshot(),observed)
  state.set(positive,proof);check(read(300_999L).problem==null)
  check(read(301_000L).problem=="sync_unconfirmed"&&read(1_100L).problem=="sync_unconfirmed")
  state.set(positive,proof);check(read(1_100L,false).problem=="sync_unconfirmed")
  state.set(positive,proof)
  ObservationAuthorityRevision.changing {
   ObservationAuthorityRevision.changing {check(read(1_100L).problem=="sync_unconfirmed")}
   check(ObservationAuthorityRevision.stable()==null)
  }
  state.set(positive,proof);check(read(1_100L).problem=="sync_unconfirmed")
  android.os.SystemClock.fixed=1_100L
  val second=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(second.completed&&second.healthProof?.verifiedAt==1_100L&&e.repository.reconciliationRequests.size==2)
 }
 test("a newer SMS arriving during the Cloud check invalidates the match") {
  val e=setup();e.context.contentResolver.rows=listOf(row(810))
  e.repository.afterReconcile={e.context.contentResolver.rows=listOf(row(810),row(811)+("date" to (time+1)))}
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed&&ObservationSyncDiagnostics.snapshot()!!.fence==ObservationSyncDiagnostics.Fence.RECONCILE_CHANGED)
  val next=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(next.completed&&e.repository.requests.size==2&&e.repository.reconciliationRequests.size==2)
 }
 test("an older insertion during the Cloud check invalidates the sweep and is uploaded on retry") {
  val e=setup();e.context.contentResolver.rows=listOf(row(820)+("date" to (time+1000)))
  e.repository.afterReconcile={e.context.contentResolver.rows=listOf(row(819)+("date" to (time-1000)),row(820)+("date" to (time+1000)));ObservationInboxRevision.changed()}
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed&&result.more&&result.progress&&ObservationSyncDiagnostics.snapshot()!!.fence==ObservationSyncDiagnostics.Fence.RECONCILE_CHANGED)
  val next=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(next.completed&&e.repository.requests.size==2&&pending(adminA).isEmpty()&&
   e.repository.reports.last().phoneLatestKey==cloudKey(adminA,820,time+1000))
 }
 test("the phone latest uses received time and row identity even for identical messages") {
  val e=setup();e.context.contentResolver.rows=listOf(row(830)+("date" to (time+10)),row(831)+("date" to (time+10)),row(999)+("date" to (time-10)))
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  val expected=ObservationSourceIdentity.reinstallStable("1234567890abcdef",adminA.collectionId,831,Instant.ofEpochMilli(time+10).toString())
  check(result.completed&&e.repository.reconciliationRequests.single().sourceKey==expected&&e.repository.requests.size==3)
  check(e.repository.reports.last().phoneLatestKey==expected&&e.repository.reports.last().parsedLatestKey==expected)
 }
 test("an inbox provider that ignores descending order cannot select an older message") {
  val e=setup();e.context.contentResolver.ignoreDescendingOrder=true
  e.context.contentResolver.rows=listOf(row(831)+("date" to (time-100)),row(830)+("date" to (time+100)))
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  val expected=ObservationSourceIdentity.reinstallStable("1234567890abcdef",adminA.collectionId,830,Instant.ofEpochMilli(time+100).toString())
  check(result.completed&&e.repository.reconciliationRequests.single().sourceKey==expected)
 }
 test("latest lookup falls back to an unfiltered inbox without syncing unrelated senders") {
  val e=setup();e.context.contentResolver.rejectFilteredSelection=true
  e.context.contentResolver.rows=listOf(row(840)+("address" to "Other")+("date" to (time+100)),row(841))
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(result.completed&&e.repository.requests.size==1&&e.repository.reconciliationRequests.single().rawSender=="M-Money")
 }
 test("a held newest SMS is never skipped for an older unheld message") {
  val e=setup();app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=true
  try{
   e.context.contentResolver.rows=listOf(row(900)+("date" to (time+1000)));ObservationRecovery(e.context).scan()
   e.context.contentResolver.rows=listOf(row(900)+("date" to (time+1000)),row(901)+("date" to (time-1000)))
   val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(!result.completed&&result.more&&e.repository.reports.last().missingCount==1)
   check(e.repository.requests.size==1&&e.repository.heldRequests.size==1&&e.repository.reconciliationRequests.isEmpty())
  }finally{app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=false}
 }
 test("an earlier unseen phone SMS is uploaded before a matching newest can complete") {
  val e=setup();e.context.contentResolver.rows=listOf(row(910)+("date" to (time+1000)))
  check(ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  e.context.contentResolver.rows=listOf(row(909)+("date" to (time-1000)),row(910)+("date" to (time+1000)))
  ObservationInboxRevision.changed()
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(result.completed&&e.repository.requests.size==2&&e.repository.requests[1].inboxReceivedAt==Instant.ofEpochMilli(time-1000).toString())
  check(pending(adminA).isEmpty())
 }
 test("an earlier backfill is audited without assuming server retention order is phone chronology") {
  val e=setup();e.repository.distinctSourceIds=true;android.os.SystemClock.fixed=1_000L
  e.context.contentResolver.rows=listOf(row(915)+("date" to (time+1000)))
  check(ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  e.context.contentResolver.rows=listOf(row(914)+("date" to (time-1000)),row(915)+("date" to (time+1000)))
  ObservationInboxRevision.changed()
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(result.completed&&pending(adminA).isEmpty()&&e.repository.requests.size==2&&e.repository.reconciliationRequests.size==2)
  check(e.repository.reports.last().phoneLatestKey==e.repository.reports.last().parsedLatestKey)
 }
 test("missing Cloud evidence never recreates an acknowledged SMS; order alone does not imply a gap") {
  for(kind in listOf("missing","order")){
   val e=setup();android.os.SystemClock.fixed=1_000L;e.context.contentResolver.rows=listOf(row(920))
   check(ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
   val key=e.repository.requests.single().sourceKey!!
   e.repository.reconcileOverride=if(kind=="missing")ObservationReconcileReply(key,"missing",null,"source-other")
    else ObservationReconcileReply(key,"matched","source-1","source-other")
   android.os.SystemClock.fixed=301_001L
   val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(result.completed==(kind=="order")&&e.repository.requests.size==1&&pending(adminA).isEmpty())
   if(kind=="missing")check(ObservationSyncDiagnostics.snapshot()!!.fence==ObservationSyncDiagnostics.Fence.RECONCILE_MISSING)
  }
 }
 test("a changed owner or revoked permission after the Cloud response cannot confirm sync") {
  for(kind in listOf("owner","permission")){
   val e=setup();e.context.contentResolver.rows=listOf(row(930))
   e.repository.afterReconcile={if(kind=="owner")NativeRepository.switch(adminB) else e.context.denied=setOf(Manifest.permission.READ_SMS)}
   val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(!result.completed&&ObservationSyncDiagnostics.snapshot()!!.fence==ObservationSyncDiagnostics.Fence.RECONCILE_CHANGED)
  }
 }
 test("Cloud outages and permission loss invalidate a verified cache") {
  val e=setup();android.os.SystemClock.fixed=1_000L;e.context.contentResolver.rows=listOf(row(935))
  check(ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  e.context.denied=setOf(Manifest.permission.READ_SMS)
  check(!ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  e.context.denied=emptySet();e.repository.reconcileFailure=rw.ikanisa.burimunsi.data.ApiFailure("unavailable",503,true)
  val outage=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!outage.completed&&outage.more&&!outage.progress&&outage.problem=="connection_waiting"&&e.repository.reconciliationRequests.size==2)
  e.repository.reconcileFailure=null
  check(ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  check(e.repository.reconciliationRequests.size==3)
 }
 test("a healthy bounded sweep continues quickly without claiming completion") {
  val e=setup();e.context.contentResolver.rows=(1L..210L).map{row(it)}
  val first=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!first.completed&&first.more&&first.progress&&ContinuousSyncRetry().next(first.completed,first.more,first.progress)==0L)
  var completed=first
  repeat(20){if(!completed.completed)completed=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})}
  check(completed.completed&&pending(adminA).isEmpty()&&e.repository.requests.size==210)
 }
 test("slow completed batches resume from the next fully verified page") {
  val e=setup();android.os.SystemClock.fixed=1_000L;e.context.contentResolver.rows=(2101L..2145L).map{row(it)}
  e.repository.afterBatch={android.os.SystemClock.fixed=61_000L}
  var first=ObservationCycleResult(false,false)
  repeat(6){if(e.repository.reconciliationBatches.isEmpty())first=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})}
  check(!first.completed&&first.more&&first.progress&&e.repository.reconciliationBatches.size==1)
  check(e.repository.reconciliationBatches[0].map{it.sourceKey}==(2101L..2120L).map{cloudKey(adminA,it)})
  e.repository.afterBatch={android.os.SystemClock.fixed=121_000L}
  val second=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!second.completed&&second.more&&second.progress&&e.repository.reconciliationBatches.size==2)
  check(e.repository.reconciliationBatches[1].first().sourceKey==cloudKey(adminA,2121))
  var result=second;repeat(8){if(!result.completed)result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})}
  check(result.completed&&e.repository.requests.size==45&&pending(adminA).isEmpty()&&
   e.repository.reconciliationBatches.flatten().map{it.sourceKey}.toSet().size==45)
 }
 test("a late opening and a late last page finish the original check exactly once") {
  val e=setup();val recovery=ObservationRecovery(e.context);recovery.resetAudit()
  e.context.contentResolver.rows=listOf(row(4100))
  e.repository.retainedSources[cloudKey(adminA,4100)]="historical-source"
  e.repository.parserStates["historical-source"]="needs_review"
  var expired=false
  e.repository.afterReport={if(it.state=="checking")expired=true}
  recovery.auditPage(e.repository,{expired},{expired})
  val run=e.repository.reports.single().runId
  check(e.repository.statusCalls==0)
  expired=false
  e.repository.afterBatch={expired=true}
  repeat(5){if(!expired)recovery.auditPage(e.repository,{expired},{expired})}
  check(e.repository.reconciliationBatches.size==1&&e.repository.reports.single().runId==run)
  expired=false
  check(recovery.auditPage(e.repository,{expired},{expired})==ObservationRecovery.Audit.UNCONFIRMED)
  val last=e.repository.reports.last()
  check(e.repository.reports.size==2&&last.runId==run&&last.state=="incomplete"&&last.pendingCount==1)
  check(e.repository.reconciliationBatches.size==1&&e.repository.requests.isEmpty())
 }
 test("ambiguous opening and terminal acknowledgements replay only their original report") {
  val e=setup();val recovery=ObservationRecovery(e.context);recovery.resetAudit()
  e.context.contentResolver.rows=listOf(row(4130))
  e.repository.retainedSources[cloudKey(adminA,4130)]="held-source"
  e.repository.parserStates["held-source"]="needs_review"
  val lost=mutableSetOf("checking","incomplete")
  e.repository.afterReport={if(lost.remove(it.state))throw rw.ikanisa.burimunsi.data.ApiFailure("connection_waiting",0,true)}
  var result=ObservationRecovery.Audit.MORE
  repeat(8){if(result==ObservationRecovery.Audit.MORE){
   try{result=recovery.auditPage(e.repository)}catch(failure:rw.ikanisa.burimunsi.data.ApiFailure){check(failure.status==0)}
  }}
  check(result==ObservationRecovery.Audit.UNCONFIRMED&&lost.isEmpty())
  val reports=e.repository.reports
  check(reports.map{it.state}==listOf("checking","checking","incomplete","incomplete"))
  check(reports.map{it.runId}.distinct().size==1&&reports[2]==reports[3])
  check(e.repository.reconciliationBatches.size==1&&e.repository.requests.isEmpty()&&e.repository.heldRequests.isEmpty())
 }
 test("a missing receipt in a late reconciliation reply enters the original repair journal once") {
  val e=setup();val recovery=ObservationRecovery(e.context);recovery.resetAudit()
  e.context.contentResolver.rows=listOf(row(4131));var expired=false
  check(recovery.auditPage(e.repository)==ObservationRecovery.Audit.MORE)
  e.repository.afterBatch={expired=true}
  recovery.auditPage(e.repository,{expired},{expired})
  check(e.repository.reconciliationBatches.size==1&&pending(adminA).isEmpty())
  expired=false
  check(recovery.auditPage(e.repository,{expired},{expired})==ObservationRecovery.Audit.REPAIRED)
  check(e.repository.reconciliationBatches.size==1&&pending(adminA).size==1)
 }
 test("a slow first historical repair leaves the second item eligible without repeating the first upload") {
  val e=setup();app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=true
  try{
   e.context.contentResolver.rows=listOf(row(4140),row(4141))
   val recovery=ObservationRecovery(e.context);recovery.scan();recovery.resetAudit()
   var expired=false
   check(recovery.auditPage(e.repository)==ObservationRecovery.Audit.MORE)
   e.repository.afterHeldRecovery={expired=true}
   recovery.auditPage(e.repository,{expired},{expired})
   check(e.repository.heldRequests.size==1&&e.repository.reconciliationBatches.size==1)
   expired=false;e.repository.afterHeldRecovery=null
   check(recovery.auditPage(e.repository,{expired},{expired})==ObservationRecovery.Audit.REPAIRED)
   check(e.repository.heldRequests.map{it.sourceKey}==listOf(cloudKey(adminA,4140),cloudKey(adminA,4141)))
   check(e.repository.reconciliationBatches.size==1&&e.repository.requests.isEmpty()&&pending(adminA).isEmpty())
  }finally{app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=false}
 }
 test("the opening reply cannot continue after SMS permission is revoked") {
  val e=setup();val recovery=ObservationRecovery(e.context);recovery.resetAudit()
  e.repository.afterReport={if(it.state=="checking")e.context.denied=setOf(Manifest.permission.READ_SMS)}
  check(recovery.auditPage(e.repository)==ObservationRecovery.Audit.BLOCKED)
  val oldRun=e.repository.reports.single().runId
  check(e.repository.statusCalls==0&&e.repository.reconciliationBatches.isEmpty())
  e.context.denied=emptySet();e.repository.afterReport=null
  check(recovery.auditPage(e.repository)==ObservationRecovery.Audit.MORE)
  check(e.repository.reports.last().runId!=oldRun&&e.repository.statusCalls==1)
 }
 test("one census page proves parser states without a second request on current servers") {
  for(combined in listOf(true,false)){
   val e=setup();e.repository.combinedProcessing=combined
   val rows=(4101L..4120L).toList();e.context.contentResolver.rows=rows.map{row(it)}
   rows.forEach{e.repository.retainedSources[cloudKey(adminA,it)]="source-$it"}
   e.repository.parserStates["source-4113"]="pending"
   val recovery=ObservationRecovery(e.context);recovery.resetAudit();var result=ObservationRecovery.Audit.MORE
   repeat(10){if(result==ObservationRecovery.Audit.MORE)result=recovery.auditPage(e.repository)}
   check(result==ObservationRecovery.Audit.AWAITING_PARSER&&e.repository.processingReads==if(combined)0 else 1)
   check(e.repository.reconciliationBatches.single().size==20&&e.repository.reports.last().state=="incomplete")
  }
 }
 test("an expired transport uses a smaller census page without skipping or crediting a row") {
  val e=setup()
  val rows=(4001L..4020L).toList()
  e.context.contentResolver.rows=rows.map{row(it)}
  rows.forEach{e.repository.retainedSources[cloudKey(adminA,it)]="source-$it"}
  val recovery=ObservationRecovery(e.context);recovery.resetAudit()
  check(recovery.auditPage(e.repository)==ObservationRecovery.Audit.MORE)
  e.repository.batchFailure=rw.ikanisa.burimunsi.data.ApiFailure("connection_unavailable",0)
  check(runCatching{recovery.auditPage(e.repository)}.isFailure)
  e.repository.batchFailure=null
  var result=ObservationRecovery.Audit.MORE
  repeat(10){if(result==ObservationRecovery.Audit.MORE)result=recovery.auditPage(e.repository)}
  check(result==ObservationRecovery.Audit.COMPLETE&&e.repository.requests.isEmpty())
  val batches=e.repository.reconciliationBatches
  check(batches.map{it.size}==listOf(20,10,10)&&batches.drop(1).flatten().map{it.sourceKey}==rows.map{cloudKey(adminA,it)})
 }
 test("multibyte sender witnesses are split at the real request byte limit in original row order") {
  val e=setup();val sender="名".repeat(70)
  val profile=e.approved.put("senders",JSONArray().put(sender))
  ObservationConfigStore(e.context).saveProfile(adminA,profile,System.currentTimeMillis());e.repository.profile=profile
  val rows=(4051L..4070L).toList()
  e.context.contentResolver.rows=rows.map{row(it)+("address" to sender)}
  rows.forEach{e.repository.retainedSources[cloudKey(adminA,it)]="source-$it"}
  val recovery=ObservationRecovery(e.context);recovery.resetAudit();var result=ObservationRecovery.Audit.MORE
  repeat(12){if(result==ObservationRecovery.Audit.MORE)result=recovery.auditPage(e.repository)}
  val batches=e.repository.reconciliationBatches
  check(result==ObservationRecovery.Audit.COMPLETE&&batches.size>1&&e.repository.requests.isEmpty())
  val testRun="08c293bd-bddd-485b-b543-44781f10244b"
  check(batches.all{rw.ikanisa.burimunsi.data.reconciliationBatchBody(it,testRun,includeProcessing=true).toString().toByteArray().size<=8192})
  check(batches.flatten().map{it.sourceKey}==rows.map{cloudKey(adminA,it)})
 }
 test("an initial Cloud status completed after the deadline is checkpointed") {
  val e=setup();android.os.SystemClock.fixed=1_000L;e.context.contentResolver.rows=listOf(row(2115))
  e.repository.afterStatus={calls->if(calls==1)android.os.SystemClock.fixed=61_000L}
  val first=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!first.completed&&first.more&&first.progress&&e.repository.statusCalls==1&&e.repository.reconciliationBatches.isEmpty())
  e.repository.afterStatus=null
  val second=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(second.completed&&e.repository.statusCalls==4&&e.repository.reconciliationBatches.size==1)
 }
 test("the receiver compares its own inventory without downloading another handset's private receipts") {
  val e=setup();e.context.contentResolver.rows=listOf(row(2120))
  e.repository.foreignInstallationSources.add("different-handset")
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(result.completed&&e.repository.pageCalls==0&&e.repository.reports.last().candidateCount==1)
 }
 test("latest comparison resumes each successful late response without repeating it") {
  for(late in listOf("status","source","final")){
   val e=setup();android.os.SystemClock.fixed=1_000L;e.context.contentResolver.rows=listOf(row(2130))
   if(late=="source")e.repository.afterReconcile={android.os.SystemClock.fixed=61_000L}
   else e.repository.afterStatus={calls->if(calls==if(late=="status")3 else 4)android.os.SystemClock.fixed=61_000L}
   val first=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(!first.completed&&first.more&&first.progress)
   val priorSources=e.repository.reconciliationRequests.size;val priorStatus=e.repository.statusCalls
   e.repository.afterStatus=null
   val second=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(second.completed&&e.repository.reconciliationRequests.size==1)
   if(late=="source"||late=="final")check(priorSources==1&&e.repository.reconciliationRequests.size==priorSources)
   if(late=="final")check(e.repository.statusCalls==priorStatus)
  }
 }
 test("late contradictory Cloud evidence discards the comparison and the audit") {
  for(stage in listOf("status","source","final")){
   val e=setup();android.os.SystemClock.fixed=1_000L;e.context.contentResolver.rows=listOf(row(2135))
   if(stage=="source")e.repository.afterReconcile={
    android.os.SystemClock.fixed=61_000L
    e.repository.reconcileOverride=rw.ikanisa.burimunsi.core.ObservationReconcileReply(cloudKey(adminA,2135),"missing",null,null)
   }else{
    val target=if(stage=="status")3 else 4
    e.repository.afterStatus={calls->if(calls==target)android.os.SystemClock.fixed=61_000L}
    e.repository.statusReplyOverride={calls,status->if(calls==target)status.copy(hasPending=true)else status}
   }
   val first=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(!first.completed&&!first.progress&&e.repository.reconciliationBatches.size==1)
   e.repository.afterStatus=null;e.repository.statusReplyOverride=null;e.repository.reconcileOverride=null
   var next=ObservationCycleResult(false,false)
   repeat(4){if(!next.completed)next=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})}
   check(next.completed&&e.repository.reconciliationBatches.size==2)
  }
 }
 test("a late response cannot preserve a cancelled or changed authority") {
  for(change in listOf("cancel","observer","permission","inbox")){
   val e=setup();android.os.SystemClock.fixed=1_000L;e.context.contentResolver.rows=(2141L..2145L).map{row(it)}
   var cancelled=false
   e.repository.afterBatch={
    android.os.SystemClock.fixed=61_000L
    when(change){"cancel"->cancelled=true;"observer"->ObservationInboxRevision.observerDetached(e.observerLease)
     "permission"->e.context.denied=setOf(Manifest.permission.READ_SMS)
     else->{e.context.contentResolver.rows=e.context.contentResolver.rows+row(2146);ObservationInboxRevision.changed()}}
   }
   val first=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={cancelled})
   check(!first.completed&&!first.progress)
   cancelled=false
   if(change=="observer")ObservationInboxRevision.observerRegistered()
   if(change=="permission")e.context.denied=emptySet()
   val before=e.repository.reconciliationBatches.size
   var next=ObservationCycleResult(false,false)
   repeat(6){if(!next.completed)next=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})}
   check(e.repository.reconciliationBatches.size>before&&
    e.repository.reconciliationBatches[before].first().sourceKey==cloudKey(adminA,2141))
  }
 }
 test("an exact comparison cannot renew a five-minute-old witness") {
  val e=setup();android.os.SystemClock.fixed=1_000L;e.context.contentResolver.rows=listOf(row(2150))
  e.repository.afterStatus={calls->if(calls==4)android.os.SystemClock.fixed=301_000L}
  val first=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!first.completed&&e.repository.reconciliationRequests.size==1)
  e.repository.afterStatus=null
  val second=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(second.completed&&e.repository.reconciliationRequests.size==2)
 }
 test("a completed large audit rechecks every source on the next logical run") {
  val e=setup();e.context.contentResolver.rows=(1L..210L).map{row(it)}
  var result=ObservationCycleResult(false,false);repeat(20){if(!result.completed)result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})}
  check(result.completed&&e.repository.requests.size==210)
  val batches=e.repository.reconciliationBatches.size;val pages=e.repository.pageCalls
  check(e.repository.reconciliationBatches.map{it.size}==List(10){20}+10)
  val fresh=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!fresh.completed&&fresh.more&&e.repository.reconciliationBatches.size>batches&&e.repository.pageCalls==pages)
  e.context.contentResolver.rows=e.context.contentResolver.rows+row(211);ObservationInboxRevision.changed()
  result=ObservationCycleResult(false,false);repeat(20){if(!result.completed)result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})}
  check(result.completed&&e.repository.requests.size==211&&e.repository.reconciliationBatches.size>batches)
 }
 test("v57/v58 held snapshots reopen at the genuine byte ceiling without changing custody") {
  val e=setup()
  val config=ObservationConfigStore(e.context)
  val session=NativeRepository.observationOwner(e.context)!!
  val approved=config.profile(adminA,time)!!
  val consent=config.consent(adminA)!!
  val holder=ObservationHeldInbox(e.context,config)
  val device=holder.deviceId()!!
  val deviceScope=Values.sha256(listOf("burimunsi-held-device-v1",adminA.collectionId,device.lowercase())
   .joinToString(""){"${it.length}:$it"})
  val collectionName="observation-legacy-held-"+Values.sha256(adminA.collectionId)
  val cursorName="observation-prior-cursor-held-"+Values.sha256(listOf(adminA.collectionId,adminA.accountId)
   .joinToString(""){"${it.length}:$it"})
  fun read()=holder.snapshot(session,approved,consent,config.controlState(adminA)){false}
  fun key(i:Int)=i.toString(16).padStart(64,'0')
  fun encoded(n:Int,collection:String=adminA.collectionId,scope:String=deviceScope)=
   JSONObject().put("collectionId",collection).put("deviceScope",scope)
    .put("keys",JSONArray().also{a->repeat(n){a.put(key(it))}}).toString()
  val largest=(2_000_000-encoded(1).length)/67+1
  check(largest>20_001&&encoded(largest).length<=2_000_000&&encoded(largest+1).length>2_000_000)
  check(SecureStore.data[cursorName]==null)
  for(name in listOf(collectionName,cursorName)){
   for(n in listOf(0,20_000,20_001,largest)){
    val raw=encoded(n);SecureStore.data[name]=raw
    val start=System.nanoTime()
    val held=read()!!
    val elapsedMillis=(System.nanoTime()-start)/1_000_000
    check(held.first==device&&held.second.size==n&&SecureStore.data[name]==raw)
    if(n!=0)check(held.second.first()==key(0)&&held.second.last()==key(n-1))
    if(n==largest)println("HELD_CAP_PROBE keys=$n bytes=${raw.length} elapsed_ms=$elapsedMillis")
   }
   for(raw in listOf(encoded(largest+1),encoded(1,collection="wrong"),encoded(1,scope="0".repeat(64)),
     "{corrupt",JSONObject(encoded(1)).apply{getJSONArray("keys").put(key(0))}.toString(),
     JSONObject(encoded(1)).put("keys",JSONArray().put(1234)).toString(),
     JSONObject(encoded(1)).put("keys",JSONArray().put("g".repeat(64))).toString())){
    SecureStore.data[name]=raw
    check(runCatching{read()}.isFailure&&SecureStore.data[name]==raw)
   }
   SecureStore.data[name]=encoded(1);SecureStore.unreadable.add(name)
   check(runCatching{read()}.isFailure&&SecureStore.data[name]==encoded(1))
   SecureStore.unreadable.remove(name);SecureStore.data.remove(name)
  }
  check(e.context.contentResolver.queries==0&&e.repository.requests.isEmpty())
  // A missing store must not look like a valid empty predecessor snapshot.
  val unknown=JSONObject(profile().toString()).apply{remove("legacyHold")}
  config.saveProfile(adminA,unknown,time)
  val unconfirmed=config.profile(adminA,time)!!
  check(holder.snapshot(session,unconfirmed,consent,config.controlState(adminA)){false}==null)
  check(e.context.contentResolver.queries==0&&SecureStore.data[cursorName]==null)
 }
 test("a changed audit scope cannot reuse an earlier latest match") {
  val e=setup();android.os.SystemClock.fixed=1_000L;e.context.contentResolver.rows=listOf(row(2200),row(2201))
  check(ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  val oldKey=cloudKey(adminA,2200)
  val oldSource=e.repository.retainedSources.remove(oldKey)!!
  e.repository.retainedSources[oldKey]=oldSource
  val heldName="observation-prior-cursor-held-"+Values.sha256(listOf(adminA.collectionId,adminA.accountId)
   .joinToString(""){"${it.length}:$it"})
  val store=SecureStore(e.context,heldName);val held=JSONObject(store.read()!!)
  held.getJSONArray("keys").put(oldKey);store.write(held.toString())
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(result.completed&&e.repository.reconciliationRequests.size==2&&e.repository.reports.last().state=="verified")
 }
 test("detached inbox monitoring invalidates a completed audit even if the newest SMS is unchanged") {
  val e=setup();e.context.contentResolver.rows=listOf(row(1950),row(1951))
  check(ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  val batches=e.repository.reconciliationBatches.size
  ObservationInboxRevision.observerDetached(e.observerLease)
  e.context.contentResolver.rows=listOf(row(1951)) // An old-row deletion emits no SMS_RECEIVED.
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed&&!result.progress&&e.repository.reconciliationBatches.size==batches&&
   ObservationSyncDiagnostics.snapshot()!!.fence==ObservationSyncDiagnostics.Fence.OBSERVER_UNAVAILABLE)
 }
 test("the job fallback captures new SMS but cannot confirm without a registered inbox observer") {
  val e=setup();ObservationInboxRevision.observerDetached(e.observerLease)
  e.context.contentResolver.rows=listOf(row(1952))
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed&&e.repository.requests.size==1&&pending(adminA).isEmpty()&&
   ObservationSyncDiagnostics.snapshot()!!.fence==ObservationSyncDiagnostics.Fence.OBSERVER_UNAVAILABLE)
 }
 test("a confirmed missing evicted identity is repaired with the same handset source key") {
  val e=setup();ObservationRecovery(e.context).scan()
  ObservationStateStore.value=ObservationJournalState(emptyList(),seedSeen(adminA,2L..1025L))
  e.context.contentResolver.rows=listOf(row(1),row(1025));val latest=cloudKey(adminA,1025)
  e.repository.retainedSources[latest]="source-latest";e.repository.retainedSourceKeys.add(latest)
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed&&e.repository.requests.isEmpty()&&e.repository.reconciliationBatches.flatten().any{it.sourceKey==cloudKey(adminA,1)})
  check(pending(adminA).single().observation.sourceKey==cloudKey(adminA,1))
  check(ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  check(e.repository.retainedSources.size==2 && e.repository.requests.size==1)
 }
 test("an owner switch cannot recreate another owner's acknowledged missing source") {
  val e=setup();check(!ObservationReplayGuard.ambiguous(e.context,adminA,1))
  val config=ObservationConfigStore(e.context);config.saveProfile(adminB,e.approved,System.currentTimeMillis())
  config.saveConsent(adminB,ObservationConsentState(ObservationConsentRevision(true,1),true));NativeRepository.switch(adminB)
  e.context.contentResolver.rows=listOf(row(5000));ObservationRecovery(e.context).scan()
  check(ObservationCoordinator(e.context,e.repository).cycle()&&e.repository.requests.size==1)
  e.repository.retainedSources.clear();e.repository.retainedSourceKeys.clear()
  config.saveProfile(adminA,e.approved,System.currentTimeMillis())
  config.saveConsent(adminA,ObservationConsentState(ObservationConsentRevision(true,1),true));NativeRepository.switch(adminA)
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed&&e.repository.requests.size==1&&pending(adminA).isEmpty())
 }
 test("an unknown lower row below the replay horizon remains visible and unconfirmed") {
  val e=setup();check(ObservationReplayGuard.protect(e.context,adminA,5000))
  e.context.contentResolver.rows=listOf(row(2))
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed&&e.repository.requests.isEmpty()&&e.repository.reconciliationBatches.flatten().any{it.sourceKey==cloudKey(adminA,2)})
 }
 test("a 1100-row seen journal scans in bounded pages without per-row store rereads") {
  val e=setup();ObservationRecovery(e.context).scan()
  ObservationStateStore.value=ObservationJournalState(emptyList(),seedSeen(adminA,1L..1100L))
  e.context.contentResolver.rows=(1L..1100L).map{row(it)}
  val before=ObservationStateStore.reads;val started=System.nanoTime();var state=ObservationRecovery.Scan.MORE
  repeat(12){if(state==ObservationRecovery.Scan.MORE)state=ObservationRecovery(e.context).scanStatus()}
  val elapsed=(System.nanoTime()-started)/1_000_000
  check(state==ObservationRecovery.Scan.COMPLETE&&pending(adminA).isEmpty()&&ObservationStateStore.reads-before<40)
  println("METRIC 1100-row synthetic bounded scan ${elapsed}ms")
 }
 test("a lower insertion between capture pages invalidates the sweep cursor") {
  val e=setup();e.context.contentResolver.rows=(1L..200L).map{row(it*2)}
  check(ObservationRecovery(e.context).scan())
  e.context.contentResolver.rows=e.context.contentResolver.rows+row(101);ObservationInboxRevision.changed()
  ObservationRecovery(e.context).scan()
  check(pending(adminA).any{it.observation.sourceKey==cloudKey(adminA,101)})
 }
 test("a held source is checked read-only and never released or uploaded") {
  val e=setup();app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=true
  try{
   e.context.contentResolver.rows=listOf(row(1200));ObservationRecovery(e.context).scan()
   val key=cloudKey(adminA,1200);e.repository.retainedSources[key]="source-held";e.repository.retainedSourceKeys.add(key)
   val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(result.completed&&e.repository.requests.isEmpty()&&e.repository.reconciliationBatches.flatten().any{it.sourceKey==key})
  }finally{app.cool.mobile.BuildConfig.CLOUD_HOLD_EXISTING_INBOX=false}
 }
 test("known credential-only newest provider SMS is excluded from capture and financial census") {
  val e=setup();e.context.contentResolver.rows=listOf(row(1298),row(1299,"Your OTP is 1234")+("date" to (time+100)))
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(result.completed&&e.repository.requests.size==1&&e.repository.requests.single().rawBody==body)
  check(e.repository.reconciliationBatches.flatten().none{it.sourceKey==cloudKey(adminA,1299)})
 }
 test("mixed credential and financial SMS stays unconfirmed without raw transmission") {
  val e=setup();e.context.contentResolver.rows=listOf(row(1298),row(1299,body+" OTP 1234")+("date" to (time+100)))
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed&&e.repository.requests.size==1&&e.repository.requests.single().rawBody==body)
  check(e.repository.reconciliationBatches.flatten().none{it.sourceKey==cloudKey(adminA,1299)})
 }
 test("a mixed SMS removed after capture keeps only its original scoped locator and cannot clear coverage") {
  val e=setup();val mixed=body+" OTP 1234";val mixedId=1308L
  val resolver=e.context.contentResolver
  resolver.rows=listOf(row(mixedId,mixed))
  check(ObservationRecovery(e.context).scanStatus()==ObservationRecovery.Scan.COMPLETE)
  val held=SecureStore.data.entries.single{it.key.startsWith("unclassified-sms-")}
  check(held.value=="1|0\n$mixedId:$time"&&pending(adminA).isEmpty())
  val device=Values.sha256("1234567890abcdef")
  check(!AndroidUnclassifiedSmsStore(e.context,adminB.collectionId,adminB.accountId,installation,device,{true}).hasUnresolved())
  resolver.rows=emptyList();ObservationInboxRevision.changed()
  check(!ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  check(SecureStore.data[held.key]=="1|0\n$mixedId:$time"&&e.repository.requests.isEmpty())
  check(e.repository.reconciliationBatches.flatten().isEmpty())
  check(SecureStore.data.values.none{it.contains(mixed)||it.contains(Values.sha256(mixed))})
 }
 test("unclassified approved sender text blocks census confirmation without transmitting a fingerprint") {
  for(newest in listOf(false,true)){
   val e=setup();val unknown="A new synthetic message with an unfamiliar layout."
   val received=time+(if(newest)100L else -100L)
   e.context.contentResolver.rows=listOf(row(1297,unknown)+("date" to received),row(1298))
   val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(!result.completed&&e.repository.requests.size==1&&e.repository.requests.single().rawBody==body)
   check(ObservationSyncDiagnostics.snapshot()!!.auditPending==ObservationSyncDiagnostics.AuditPending(unfamiliar=1))
   val trace=java.io.StringWriter()
   ObservationSyncDiagnostics.dump(java.io.PrintWriter(trace))
   check(trace.toString().contains("audit_pending_unfamiliar=1"))
   check(!trace.toString().contains(unknown)&&!trace.toString().contains(Values.sha256(unknown)))
   check(e.repository.reconciliationBatches.flatten().any{it.sourceKey==cloudKey(adminA,1298)})
   check(e.repository.reconciliationBatches.flatten().none{
      it.sourceKey==cloudKey(adminA,1297,received)||it.bodySha256==Values.sha256(unknown)
   })
   check(if(newest)ObservationRecovery(e.context).latest()==ObservationRecovery.Latest.Held
      else ObservationRecovery(e.context).latest() is ObservationRecovery.Latest.Ready)
   check(SecureStore.data.values.none{it.contains(unknown)||it.contains(Values.sha256(unknown))})
  }
 }
 test("missing unclassified locator stays unresolved even after its numeric inbox ID is reused") {
  val e=setup();val unknown="A new synthetic message with an unfamiliar layout."
  val r=e.context.contentResolver
  r.rows=listOf(row(1340,unknown));ObservationRecovery(e.context).scan()
  val entry=SecureStore.data.entries.single{it.key.startsWith("unclassified-sms-")}
  val locatorKey=entry.key;val original=entry.value
  check(original=="1|0\n1340:$time"&&pending(adminA).isEmpty())
  r.rows=emptyList();ObservationInboxRevision.changed()
  check(!ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  check(SecureStore.data[locatorKey]==original&&e.repository.requests.isEmpty())
  val received=time+100
  r.rows=listOf(row(1340)+("date" to received));ObservationInboxRevision.changed()
  val replacement=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!replacement.completed&&e.repository.requests.single().sourceKey==cloudKey(adminA,1340,received))
  check(SecureStore.data[locatorKey]==original)
  check(e.repository.reconciliationBatches.flatten().none{it.sourceKey==cloudKey(adminA,1340)})
 }
 test("same-ID row replacement between metadata and body reads is not dereferenced") {
  val e=setup();val r=e.context.contentResolver
  r.rows=listOf(row(1341,"A synthetic unknown notice."))
  r.beforeItemQuery={id-> if(id==1341L)r.rows=listOf(row(1341)+("date" to time+100))}
  check(ObservationRecovery(e.context).scanStatus()==ObservationRecovery.Scan.BLOCKED)
  check(r.bodyReads==0&&pending(adminA).isEmpty()&&SecureStore.data.keys.none{it.startsWith("unclassified-sms-")})
 }
 test("an unsupported newest approved-provider SMS prevents confirmation") {
  val e=setup();e.context.contentResolver.rows=listOf(row(1300),row(1301,"x".repeat(3001))+("date" to (time+100)))
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed&&e.repository.requests.size==1&&e.repository.requests.single().rawBody==body)
 }
 test("a Cloud-only source prevents an otherwise matching latest witness") {
  val e=setup();android.os.SystemClock.fixed=1_000;e.context.contentResolver.rows=listOf(row(1400))
  check(ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)
  e.repository.cloudOnlySources.add("source-other");android.os.SystemClock.fixed=301_001
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed&&e.repository.requests.size==1)
 }
 test("pending reservations or unmatched canonical sources prevent completion") {
  for(kind in listOf("pending","canonical")){
   val e=setup();e.context.contentResolver.rows=listOf(row(1500))
   if(kind=="pending")e.repository.pendingReservation=true else e.repository.unmatchedCanonical=true
   val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   check(!result.completed)
  }
 }
 test("an item conflict holds its page while later pages are checked without replay") {
  val e=setup();e.context.contentResolver.rows=(1601L..1624L).map{row(it)}
  for(id in 1601L..1624L)e.repository.retainedSources[cloudKey(adminA,id)]="source-$id"
  e.repository.poisonSourceKeys=setOf(cloudKey(adminA,1602))
  val recovery=ObservationRecovery(e.context);recovery.resetAudit();var audit=ObservationRecovery.Audit.MORE
  repeat(5){if(audit==ObservationRecovery.Audit.MORE)audit=recovery.auditPage(e.repository)}
  check(audit==ObservationRecovery.Audit.UNCONFIRMED&&e.repository.reconciliationBatches.size>=2&&
   e.repository.reconciliationBatches.last().first().sourceKey==cloudKey(adminA,1621)&&e.repository.requests.isEmpty())
 }
 test("duplicate or missing source IDs cannot confirm an audit") {
  for(kind in listOf("duplicate","missing")){
   val e=setup();e.context.contentResolver.rows=listOf(row(1605),row(1606))
   e.repository.retainedSources[cloudKey(adminA,1605)]="source-1605"
   e.repository.retainedSources[cloudKey(adminA,1606)]="source-1606"
   e.repository.batchReplyOverride={items->items.mapIndexed{index,item->
    if(kind=="missing"&&index==1)ObservationReconcileReply(item.sourceKey,"missing",null,null)
    else ObservationReconcileReply(item.sourceKey,"matched","source-same",null)
   }}
   ObservationRecovery(e.context).resetAudit()
   val recovery=ObservationRecovery(e.context)
   check(recovery.auditPage(e.repository)==ObservationRecovery.Audit.MORE)
   val audit=recovery.auditPage(e.repository)
   check(audit==if(kind=="missing")ObservationRecovery.Audit.REPAIRED else ObservationRecovery.Audit.UNCONFIRMED)
   check(e.repository.requests.isEmpty())
  }
 }
 test("permission revoked between page read and batch dispatch sends no witness") {
  val e=setup();e.context.contentResolver.rows=listOf(row(1700))
  val key=cloudKey(adminA,1700);e.repository.retainedSources[key]="source-1700"
  ObservationRecovery(e.context).scan()
  val recovery=ObservationRecovery(e.context);recovery.resetAudit()
  check(recovery.auditPage(e.repository)==ObservationRecovery.Audit.MORE)
  e.context.contentResolver.afterBodyRead={e.context.denied=setOf(Manifest.permission.READ_SMS)}
  val audit=recovery.auditPage(e.repository)
  check(audit==ObservationRecovery.Audit.BLOCKED&&e.repository.reconciliationBatches.isEmpty())
 }
 test("permission revoked during status read prevents the latest-witness request") {
  val e=setup();e.context.contentResolver.rows=listOf(row(1701))
  e.repository.afterStatus={calls->if(calls==3)e.context.denied=setOf(Manifest.permission.READ_SMS)}
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(!result.completed&&e.repository.statusCalls==3&&e.repository.reconciliationRequests.isEmpty())
 }
 test("two independent Admin installations verify their own head and catch up the same SMS safely") {
  val phones=listOf("1234567890abcdea","1234567890abcdeb")
  val heads=mutableSetOf<String>();val uploaded=mutableListOf<SmsObservation>()
  for((index,id) in phones.withIndex()){
   val e=setup();Settings.Secure.testId=id
   val first=row(5001);val local=row(5002L+index)+("date" to time+index+1L)
   e.context.contentResolver.rows=listOf(first,local)
   e.repository.foreignInstallationSources.add("previous-installation")
   repeat(2){check(ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false}).completed)}
   val check=e.repository.reports.last();check(check.candidateCount==2&&check.missingCount==0&&check.phoneLatestKey==check.parsedLatestKey)
   heads.add(checkNotNull(check.phoneLatestKey));check(e.repository.requests.size==2&&e.repository.pageCalls==0)
   uploaded.add(e.repository.requests.first())
  }
  check(heads.size==2&&uploaded[0].sourceKey!=uploaded[1].sourceKey&&uploaded[0].rawBody==uploaded[1].rawBody)
 }
 test("diagnostic identifies missing owner and owner loss during consent by their exact fence") {
  for(missing in listOf(true,false)){
   val e=setup()
   if(missing)NativeRepository.switch(null)else e.repository.afterConsentRead={NativeRepository.switch(adminB)}
   val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
   val diagnostic=ObservationSyncDiagnostics.snapshot()!!
   check(!result.completed&&result.problem=="sync_unconfirmed"&&e.repository.requests.isEmpty())
   check(diagnostic.fence==if(missing)ObservationSyncDiagnostics.Fence.OWNER_UNAVAILABLE else ObservationSyncDiagnostics.Fence.OWNER_CHANGED)
   check(diagnostic.fencePhase==if(missing)ObservationSyncDiagnostics.Phase.COORDINATOR_START else ObservationSyncDiagnostics.Phase.CONSENT_MERGE)
   check(diagnostic.coordinator==ObservationSyncDiagnostics.Outcome.UNCONFIRMED&&!diagnostic.queueRead)
  }
 }
 test("ApiClient transport failures retry promptly and preserve the exact pending receipt") {
  val e=setup()
  e.context.contentResolver.rows=listOf(row(5201))
  val retry=ContinuousSyncRetry()
  val errors=listOf(
   rw.ikanisa.burimunsi.data.ApiFailure("connection_unavailable",0) to ObservationSyncDiagnostics.ErrorKind.NETWORK,
   rw.ikanisa.burimunsi.data.ApiFailure("contract_response_timeout",200) to ObservationSyncDiagnostics.ErrorKind.TIMEOUT,
   rw.ikanisa.burimunsi.data.ApiFailure("connection_unavailable",0) to ObservationSyncDiagnostics.ErrorKind.NETWORK)
  val delays=errors.map{(failure,kind)->
   val result=ObservationSyncCycle.run(e.context,true,restore={throw failure},stopped={false})
   check(!result.completed&&result.more&&result.problem=="connection_waiting"&&e.repository.requests.isEmpty())
   val snapshot=checkNotNull(ObservationSyncDiagnostics.snapshot())
   check(snapshot.error==kind&&snapshot.errorPhase==ObservationSyncDiagnostics.Phase.RESTORE)
   retry.next(result.completed,result.more,result.progress,result.awaitingParser)
  }
  check(delays==listOf(1_000L,2_000L,4_000L))
  val original=pending(adminA).single().observation
  val recovered=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  check(recovered.completed&&pending(adminA).isEmpty()&&e.repository.requests==listOf(original))
  for(failure in listOf(rw.ikanisa.burimunsi.data.ApiFailure("invalid_response",0),
      rw.ikanisa.burimunsi.data.ApiFailure("connection_unavailable",400),
      rw.ikanisa.burimunsi.data.ApiFailure("contract_response_timeout",400))){
   check(ObservationSyncDiagnostics.errorKind(failure)==ObservationSyncDiagnostics.ErrorKind.API_OTHER)
  }
 }
 test("diagnostic distinguishes restore timeout from elapsed budget and cancellation") {
  val timed=setup()
  val timeout=ObservationSyncCycle.run(timed.context,true,restore={throw java.net.SocketTimeoutException("sensitive-timeout-detail")},stopped={false})
  var diagnostic=ObservationSyncDiagnostics.snapshot()!!
  check(!timeout.completed&&timeout.problem=="connection_waiting"&&diagnostic.error==ObservationSyncDiagnostics.ErrorKind.TIMEOUT)
  check(diagnostic.errorPhase==ObservationSyncDiagnostics.Phase.RESTORE&&diagnostic.stop==ObservationSyncDiagnostics.Stop.NONE)
  val budgeted=setup();android.os.SystemClock.fixed=1_000
  val expired=ObservationSyncCycle.run(budgeted.context,true,restore={android.os.SystemClock.fixed=61_000;budgeted.repository},stopped={false})
  diagnostic=ObservationSyncDiagnostics.snapshot()!!
  check(!expired.completed&&expired.problem=="sync_unconfirmed"&&budgeted.repository.requests.isEmpty())
  check(diagnostic.stop==ObservationSyncDiagnostics.Stop.ELAPSED_BUDGET&&diagnostic.stopPhase==ObservationSyncDiagnostics.Phase.RESTORE)
  check(diagnostic.error==ObservationSyncDiagnostics.ErrorKind.NONE&&diagnostic.coordinator==ObservationSyncDiagnostics.Outcome.NOT_RUN)
  val cancelled=setup();var restores=0
  val stopped=ObservationSyncCycle.run(cancelled.context,true,restore={restores++;cancelled.repository},stopped={true})
  diagnostic=ObservationSyncDiagnostics.snapshot()!!
  check(!stopped.completed&&stopped.problem=="sync_unconfirmed"&&restores==0)
  check(diagnostic.stop==ObservationSyncDiagnostics.Stop.CANCELLED&&diagnostic.stopPhase==ObservationSyncDiagnostics.Phase.IDLE)
 }
 test("diagnostic preserves coordinator success when the overall empty-queue cycle exhausts its budget") {
  val e=setup();android.os.SystemClock.fixed=1_000
  e.repository.afterProfileRead={
   var reads=0;android.os.SystemClock.afterRead={if(++reads==1)android.os.SystemClock.fixed=61_000}
  }
  val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={false})
  val diagnostic=ObservationSyncDiagnostics.snapshot()!!
  check(!result.completed&&result.problem=="sync_unconfirmed"&&e.repository.requests.isEmpty())
  check(diagnostic.coordinator==ObservationSyncDiagnostics.Outcome.COMPLETED&&diagnostic.queueRead&&diagnostic.queued==0)
  check(diagnostic.outcome==ObservationSyncDiagnostics.Outcome.UNCONFIRMED&&diagnostic.stop==ObservationSyncDiagnostics.Stop.ELAPSED_BUDGET)
  check(diagnostic.stopPhase==ObservationSyncDiagnostics.Phase.COORDINATOR_FINISHED)
 }
 test("diagnostic identifies a reversed monotonic clock and preserves unconfirmed status") {
  val e=setup();android.os.SystemClock.fixed=1_000
  val result=ObservationSyncCycle.run(e.context,true,restore={android.os.SystemClock.fixed=999;e.repository},stopped={false})
  val diagnostic=ObservationSyncDiagnostics.snapshot()!!
  check(!result.completed&&result.problem=="sync_unconfirmed"&&diagnostic.stop==ObservationSyncDiagnostics.Stop.CLOCK_REVERSED)
  check(diagnostic.stopPhase==ObservationSyncDiagnostics.Phase.RESTORE)
 }
 test("diagnostic retains permission consent and acknowledgement failure fences with exact queued requests") {
  for(kind in listOf("permission","consent","ack","owner","stop")){
   val e=setup();e.context.contentResolver.rows=listOf(row(701));var stop=false
   e.repository.invalidAck=kind=="ack"
   e.repository.switchDuringSubmit={when(kind){
    "permission"->e.context.denied=setOf(Manifest.permission.READ_SMS)
    "consent"->{val config=ObservationConfigStore(e.context);config.saveConsent(adminA,config.consent(adminA)!!.copy(confirmed=false))}
    "owner"->NativeRepository.switch(adminB)
    "stop"->stop=true
   }}
   val result=ObservationSyncCycle.run(e.context,true,restore={e.repository},stopped={stop})
   val diagnostic=ObservationSyncDiagnostics.snapshot()!!
   val fence=when(kind){
    "permission"->ObservationSyncDiagnostics.Fence.PERMISSION_REQUIRED
    "consent"->ObservationSyncDiagnostics.Fence.CONSENT_NOT_CAPTURING
    "owner"->ObservationSyncDiagnostics.Fence.OWNER_CHANGED
    "stop"->ObservationSyncDiagnostics.Fence.STOPPED
    else->ObservationSyncDiagnostics.Fence.ACK_REJECTED
   }
   check(!result.completed&&diagnostic.fence==fence&&diagnostic.fencePhase==ObservationSyncDiagnostics.Phase.ACKNOWLEDGE)
   check(diagnostic.queued==1&&diagnostic.attempts==1&&diagnostic.acknowledged==0)
   check(pending(adminA).single().observation==e.repository.requests.single())
  }
 }
 test("busy reentry keeps the actual running cycle diagnostic and never calls a second restore") {
  val e=setup();e.context.contentResolver.rows=listOf(row(960))
  val result=ObservationSyncCycle.run(e.context,true,restore={
   val before=ObservationSyncDiagnostics.snapshot()!!
   val busy=ObservationSyncCycle.run(e.context,true,restore={error("second restore must not run")},stopped={false})
   check(busy.busy&&!busy.completed&&ObservationSyncDiagnostics.snapshot()!!.phase==before.phase)
   check(ObservationSyncDiagnostics.snapshot()!!.outcome==ObservationSyncDiagnostics.Outcome.RUNNING)
   e.repository
  },stopped={false})
  check(result.completed&&ObservationSyncDiagnostics.snapshot()!!.coordinator==ObservationSyncDiagnostics.Outcome.COMPLETED)
 }
 test("diagnostic dump is read-only and excludes unknown errors API codes identities and SMS content") {
  val secret="secret-detail-$installation-${adminA.collectionId}-${adminA.accountId}-$body"
  for(failure in listOf(IllegalStateException(secret),rw.ikanisa.burimunsi.data.ApiFailure(secret,422),rw.ikanisa.burimunsi.data.ApiFailure(secret,401))){
   val e=setup()
   val result=ObservationSyncCycle.run(e.context,true,restore={throw failure},stopped={false})
   check(!result.completed)
   check(result.problem==if(failure is rw.ikanisa.burimunsi.data.ApiFailure&&failure.status==401)"authorization_required"else "sync_unconfirmed")
   val before=ObservationSyncDiagnostics.snapshot()!!;val queries=e.context.contentResolver.queries
   val output=java.io.StringWriter();val writer=java.io.PrintWriter(output)
   repeat(3){ObservationSyncDiagnostics.dump(writer)};writer.flush()
   val text=output.toString()
   check(ObservationSyncDiagnostics.snapshot()==before&&e.context.contentResolver.queries==queries&&e.repository.requests.isEmpty())
   check(listOf(secret,installation,adminA.collectionId,adminA.accountId,body,"IllegalStateException","ApiFailure","approved-v1").none{text.contains(it)})
   check(text.length<12_288)
   val token=Regex("[a-z_]+=(?:[A-Z][A-Z_]*|true|false|[0-9]+)")
   check(text.lineSequence().filter{it.isNotEmpty()&&!it.startsWith("buri_sync_diagnostics ")}.all{line->line.split(' ').all{token.matches(it)}})
  }
 }
 test("diagnostic counters and durations remain bounded under concurrent updates and dumps") {
  var now=1_000L
  val diagnostic=ObservationSyncDiagnostics.begin(true){now}
  diagnostic.queued(Int.MAX_VALUE)
  val threads=(1..4).map{Thread{repeat(3_000){diagnostic.attempted();diagnostic.acknowledged();diagnostic.unresolved()}}.also{it.start()}}
  threads.forEach{it.join(5_000);check(!it.isAlive)}
  now=Long.MAX_VALUE
  check(diagnostic.snapshot().elapsedMs==ObservationSyncDiagnostics.MAX_DURATION_MS)
  val snapshot=diagnostic.snapshot()
  check(listOf(snapshot.queued,snapshot.attempts,snapshot.acknowledged,snapshot.unresolved).all{it==ObservationSyncDiagnostics.MAX_COUNT})
  diagnostic.finish(ObservationCycleResult(false,true,"unexpected-$installation"))
  diagnostic.finish(ObservationCycleResult(true,false))
  check(diagnostic.snapshot().outcome==ObservationSyncDiagnostics.Outcome.UNCONFIRMED&&diagnostic.snapshot().problem==ObservationSyncDiagnostics.Problem.UNKNOWN)
 }
 test("notification distinguishes connection waiting from unconfirmed starting and active states") {
  check(ObservationSyncDiagnostics.notificationState("connection_waiting")==ObservationSyncDiagnostics.NotificationState.WAITING)
  check(ObservationSyncDiagnostics.notificationState("sync_unconfirmed")==ObservationSyncDiagnostics.NotificationState.UNCONFIRMED)
  check(ObservationSyncDiagnostics.notificationState("starting")==ObservationSyncDiagnostics.NotificationState.STARTING)
  check(ObservationSyncDiagnostics.notificationState(null)==ObservationSyncDiagnostics.NotificationState.ACTIVE)
  check(ObservationSyncDiagnostics.notificationState("authorization_required")==ObservationSyncDiagnostics.NotificationState.UNCONFIRMED)
  check(ObservationSyncDiagnostics.notificationState("unknown-private-detail")==ObservationSyncDiagnostics.NotificationState.UNCONFIRMED)
 }
 test("idle enabled receiver yields to initial access while a running receiver stays eligible") {
  val startup=ContinuousForegroundStartup()
  val idleStarts=AtomicBoolean(false)
  val active=CountDownLatch(1)
  startup.changed(true,awaitingInitialAccess=true,serviceRunning=false){idleStarts.set(true)}
  startup.changed(true,awaitingInitialAccess=true,serviceRunning=true){current->check(current());active.countDown()}
  check(active.await(5,TimeUnit.SECONDS)&&!idleStarts.get())
  val resumed=CountDownLatch(1)
  startup.changed(true){current->check(current());resumed.countDown()}
  check(resumed.await(5,TimeUnit.SECONDS))
 }
 test("foreground startup runs off the caller and drops a start after leaving the foreground") {
  val startup=ContinuousForegroundStartup()
  val main=Thread.currentThread()
  val reading=CountDownLatch(1)
  val finished=CountDownLatch(1)
  val release=CountDownLatch(1)
  val staleStart=AtomicBoolean(true)
  val newStart=AtomicBoolean(false)
  startup.changed(true){current->
   check(Thread.currentThread()!==main&&current())
   reading.countDown()
   check(release.await(5,TimeUnit.SECONDS))
   staleStart.set(current())
  }
  try{
   check(reading.await(2,TimeUnit.SECONDS))
   startup.changed(false){staleStart.set(true)}
   startup.changed(true){current->newStart.set(current());finished.countDown()}
  }finally{release.countDown()}
  check(finished.await(2,TimeUnit.SECONDS)&&!staleStart.get()&&newStart.get())
 }
 test("receiver resume schedules held journal maintenance without waiting for a protected read") {
  val e=setup()
  val (name,original)=legacyHeld(adminA,70,"PREPARED")
  val reading=CountDownLatch(1)
  val release=CountDownLatch(1)
  val scheduled=CountDownLatch(1)
  val maintenance=CountDownLatch(1)
  SecureStore.beforeDirectoryRead={
   if(Thread.currentThread().name=="fixture-held-reader"){
    reading.countDown()
    check(release.await(5,TimeUnit.SECONDS))
   }else if(Thread.currentThread().name=="held-recovery-privacy-migration")maintenance.countDown()
  }
  val reader=Thread({HeldRecoveryJournal.hasRecords(e.context)},"fixture-held-reader")
  val resume=Thread{HeldRecoveryJournal.maintain(e.context);scheduled.countDown()}
  reader.start()
  try {
   check(reading.await(2,TimeUnit.SECONDS))
   resume.start()
   check(scheduled.await(1,TimeUnit.SECONDS)) {"Resume waited for held journal inventory"}
  } finally {
   release.countDown()
   reader.join(2_000)
   resume.join(2_000)
  }
  check(maintenance.await(2,TimeUnit.SECONDS))
  check(HeldRecoveryJournal.hasRecords(e.context)&&SecureStore.data[name]==original)
  SecureStore.beforeDirectoryRead=null
 }
 check(failures.isEmpty()){failures.joinToString("\n")}
 println("PASS $checks actual-adapter host checks with synthetic doubles")
}
