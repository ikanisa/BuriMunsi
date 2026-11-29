import {discardNativeBody,requireActiveNativeRequest,nativeRequestErrorStatus,MAX_NATIVE_REQUEST_BYTES,MAX_NATIVE_BATCH_REQUEST_BYTES,MAX_NATIVE_PREVIEW_REQUEST_BYTES} from './wire/request-boundary.mjs';
import {ContractViolation,CONTRACT_VERSION,contractRoute,requestBinding,validateNativeRequest,bindNativeResponse,validateNativeQuery,heldObservationOperation} from './wire/native-contract.mjs';
import {nativeRequestUrl,readNativeJson,requireNativeHttpsOrigin} from './wire/native-http.mjs';
import {BuriError,ObservationUploadUnresolved,requirePort,requireThat} from './errors.js';
import {exactKeys,requireId,requireRequestId,sha256} from './values.js';
import {LISTING_QUERY_KEYS} from './listing-query.js';
import {previewOnboardingFile} from './smart-onboarding-request.js';
import {reconciliationDiagnostic} from './reconciliation-diagnostic.js';
import {caughtReconcileFence,markReconcileFenceResponse} from './reconcile-fence-health.js';

const observationFields=['requestId','rawSender','rawBody','sourceMode','complete','capturedAt','serviceCentreAt','inboxReceivedAt','subscriptionId'];
const recordSnapshotReads = new Set(['home','homeSavings','homeWallet','payments','members','ledger','payment','member','history','staff','audit','onboardingSuggestions']);

function sessionProfile(actor){
  return {groupId:actor.groupId,profile:{id:actor.id,name:actor.name,phone:actor.phone,role:actor.role,capabilities:actor.capabilities},expiresAt:actor.expiresAt};
}
/** Candidate native API adapter; attach only to an admitted Collect Edge request.
 * Do not replace the current router or bypass its application fence.
 * Origin/networkBucket are server-owned deployment inputs, not forwarded client claims.
 */
export function createNativeHandler({auth,records,contributions,members,gateway,observations=null,cursor=null,origin,networkBucket,strictContract=false,groupId,requestReadTimeoutMs=15000,verifiedObservationStatusEnabled=false,readRecordActor=null,paymentsOnly=false}) {
  requirePort(auth,['login','authenticate','logout','changePasscode','manageStaff']);
  requirePort(records,['home','page','detail','exportLedger','commandStatus']);
  requirePort(contributions,['allocate']);requirePort(members,['enroll','setActive']);
  requirePort(gateway,['status','replace']);
  requireThat(typeof networkBucket==='function','trusted_network_resolver_required',503);
  requireNativeHttpsOrigin(origin);
  if(strictContract)requireId(groupId);
  const headers={...(strictContract?{'X-BuriMunsi-Contract':CONTRACT_VERSION}:{}),'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Pragma':'no-cache','X-Content-Type-Options':'nosniff'};
  const paymentReferenceHeader='X-BuriMunsi-Payment-Reference-Version';
  return async req=>{
    const started=performance.now();
    // Request-local state prevents concurrent requests from sharing identity metadata.
    let wireRoute=null,wireBinding=null,requestBody=null,wireQuery=null;
    const body=async(request,allowed,required=allowed)=>{
      const maxBytes=wireRoute?.operation==='onboardingPreview'?MAX_NATIVE_PREVIEW_REQUEST_BYTES:
        wireRoute?.operation==='membersImport'?MAX_NATIVE_BATCH_REQUEST_BYTES:MAX_NATIVE_REQUEST_BYTES;
      const value=await readNativeJson(request,{strictContract,timeoutMs:requestReadTimeoutMs,maxBytes});
      if(strictContract)validateNativeRequest(wireRoute.operation,value);
      else exactKeys(value,allowed,required);
      requireActiveNativeRequest(req);requestBody=value;return value;
    };
    const json=(data,status=200)=>{
      let value={ok:true,data};
      if(strictContract){
        try{value=bindNativeResponse(wireRoute,wireBinding,requestBody,data,req.headers.get('x-burimunsi-operation-origin'));}
        catch(_){throw new BuriError('contract_invalid_response',503);}
      }
      return new Response(JSON.stringify(value),{status,headers:wireRoute?.operation==='paymentDetailV1'?{...headers,[paymentReferenceHeader]:'1'}:headers});
    };
    try{
      requireActiveNativeRequest(req);
      const url=nativeRequestUrl(req,origin);
      requireThat(url.pathname.startsWith('/v1/burimunsi/'),'not_found',404);
      const route=url.pathname.slice('/v1/burimunsi'.length),method=req.method;
      if(paymentsOnly)requireThat(!/^\/(?:ledger(?:\/|$)|members\/[^/]+\/ledger\.csv$|payments\/[^/]+\/history$)/.test(route),'not_found',404);
      const heldOperation=heldObservationOperation(url.pathname);
      if(heldOperation)requireThat(verifiedObservationStatusEnabled===true&&strictContract&&
        method===(heldOperation==='observationReconcileVerifiedStatus'?'GET':'POST'),'not_found',404);
      const installationId=req.headers.get('x-burimunsi-installation');requireId(installationId);
      if(strictContract){
        wireBinding=requestBinding(req,installationId,groupId);
        const csv=method==='GET'&&/^\/members\/[A-Za-z0-9_-]+\/ledger\.csv$/.test(route);
        if(!csv){wireRoute=contractRoute(method,route);if(method==='GET')validateNativeRequest(wireRoute.operation,null);}
        wireQuery=validateNativeQuery(csv?'csv':wireRoute.operation,url.search.slice(1));
        if(wireRoute?.operation==='home'&&wireQuery.include){
          requireThat(paymentsOnly&&['savings','wallet'].includes(wireQuery.include),'invalid_query',400);
          wireRoute={...wireRoute,operation:wireQuery.include==='wallet'?'homeWallet':'homeSavings'};
        }
      }
      if(route==='/session/login'&&method==='POST'){
        const b=await body(req,['phone','pin']);
        const network=await networkBucket(req);requireActiveNativeRequest(req);
        const data=await auth.login({...b,installationId,installationToken:req.headers.get('x-burimunsi-device')},network);
        if(strictContract)wireBinding.actorId=data?.profile?.id;
        return json(data);
      }
      const token=(req.headers.get('authorization')??'').match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      requireActiveNativeRequest(req);
      // The server-owned PIN selector only names the actor to the records
      // service, which reloads and checks the full actor inside its snapshot.
      const usesRecordSnapshot=recordSnapshotReads.has(wireRoute?.operation)||
        (wireRoute?.operation==='session'&&wireQuery?.include!==undefined);
      const selector=method==='GET'&&token&&usesRecordSnapshot?readRecordActor?.(req):null;
      const actor=selector??await auth.authenticate(token,installationId);
      requireActiveNativeRequest(req);
      if(strictContract){requireThat(actor.groupId===groupId,'access_denied',403);wireBinding.actorId=actor.id;}
      if(route==='/session'&&method==='GET'){
        if(wireQuery?.include===undefined)return json(sessionProfile(actor));
        const optionalSavings=wireQuery.include==='home_savings';
        requireThat(!optionalSavings||paymentsOnly,'invalid_query',400);
        requirePort(records,['sessionHome']);
        wireRoute.includeHome=true;
        wireRoute.includeHomeSavings=optionalSavings;
        const {current,home}=await (optionalSavings?records.sessionHome(actor,{optionalSavings}):records.sessionHome(actor));
        return json({...sessionProfile(current),home});
      }
      if(route==='/session/logout'&&method==='POST'){await body(req,[]);return json(await auth.logout(actor));}
      if(route==='/session/passcode'&&method==='POST')return json(await auth.changePasscode(actor,await body(req,['current','newPin','confirm','replacementToken'])));
      const recovery=/^\/operations\/([A-Za-z0-9_-]+)\/recovery$/.exec(route);
      if(recovery&&method==='GET'){
        requireThat([...url.searchParams.keys()].length===0,'invalid_query');
        requirePort(records,['recoverCommandStatus']);
        // Historical selector, not authentication. Keep out of query/body logs.
        return json(await records.recoverCommandStatus(actor,recovery[1],req.headers.get('x-burimunsi-operation-origin')));
      }
      const resolution=/^\/operations\/([A-Za-z0-9_-]+)\/staff-resolution$/.exec(route);
      if(resolution&&method==='POST'){
        requireThat([...url.searchParams.keys()].length===0,'invalid_query');
        requirePort(auth,['resolveStaffCommand']);
        const input=await body(req,['operation']);
        return json(await auth.resolveStaffCommand(actor,{requestId:resolution[1],
          originDigest:req.headers.get('x-burimunsi-operation-origin'),operation:input.operation}));
      }
      const outcome=/^\/operations\/([A-Za-z0-9_-]+)$/.exec(route);
      if(outcome&&method==='GET')return json(await records.commandStatus(actor,outcome[1]));
      if(route==='/home'&&method==='GET'){
        if(!strictContract&&url.searchParams.has('include'))throw new BuriError('invalid_query',400);
        if(wireRoute?.operation==='homeSavings')return json(await records.home(actor,{includeSavings:true}));
        if(wireRoute?.operation==='homeWallet')return json(await records.home(actor,{includeWallet:true}));
        return json(await records.home(actor));
      }
      if(route==='/members/suggestions'&&method==='GET'){
        requirePort(records,['onboardingSuggestions']);
        const query=strictContract?wireQuery:Object.fromEntries(url.searchParams);
        if(!strictContract&&query.limit!==undefined)query.limit=Number(query.limit);
        return json(await records.onboardingSuggestions(actor,query));
      }
      if(route==='/members/import/preview'&&method==='POST'){
        requirePort(records,['onboardingPreview']);
        const required=['mimeType','fileBytes','externalOcrConsent'];
        const input=await body(req,[...required,'importFlowId','ocrDisclosureVersion'],required);
        return json(await previewOnboardingFile(req,input,source=>records.onboardingPreview(actor,source)));
      }
      if(route==='/members/import'&&method==='POST'){
        requirePort(members,['importMembers']);return json(await members.importMembers(actor,await body(req,['requestId','rows'])));
      }
      if(route==='/sms/observation-consent'&&method==='GET'){
        requirePort(observations,['readConsent']);return json(await observations.readConsent(actor));
      }
      if(route==='/sms/observation-consent'&&method==='POST'){
        requirePort(observations,['setConsent']);return json(await observations.setConsent(actor,await body(req,['enabled','generation'])));
      }
      if(route==='/sms/observation-profile'&&method==='GET'){
        requirePort(observations,['profile']);return json(await observations.profile(actor));
      }
      if(route==='/sms/observations'&&method==='POST'){
        requirePort(observations,['observe']);return json(await observations.observe(actor,await body(req,
          [...observationFields,'sourceKey','receivingSimScope'],observationFields)));
      }
      if(route==='/sms/observations'&&method==='GET'){
        requirePort(observations,['page']);
        requireThat([...url.searchParams.keys()].every(k=>['q','filter','limit','cursor','sort','fromAt','untilAt'].includes(k))&&
          [...new Set(url.searchParams.keys())].every(k=>url.searchParams.getAll(k).length===1),'invalid_query');
        const query=strictContract?wireQuery:Object.fromEntries(url.searchParams);
        if(!strictContract&&query.limit!==undefined)query.limit=Number(query.limit);
        return json(await observations.page(actor,query,cursor));
      }
      if(route==='/sms/observations/processing-status'&&method==='POST'){
        requirePort(observations,['processingStatus']);
        return json(await observations.processingStatus(actor,await body(req,['sourceIds'])));
      }
      if(route==='/sms/observations/reconcile'&&method==='POST'){
        requirePort(observations,['reconcile']);
        return json(await observations.reconcile(actor,await body(req,
          ['sourceKey','bodySha256','rawSender','serviceCentreAt','inboxReceivedAt','subscriptionId'])));
      }
      if(route==='/sms/observations/reconcile-batch'&&method==='POST'){
        requirePort(observations,['reconcileBatch']);
        return json(await observations.reconcileBatch(actor,await body(req,['items','runId','includeProcessing'],['items'])));
      }
      if(route==='/sms/observations/inbox-check'&&method==='POST'){
        requirePort(observations,['inboxCheck']);
        return json(await observations.inboxCheck(actor,await body(req,['runId','expectedConsentGeneration','state',
          'candidateCount','missingCount','pendingCount','phoneLatestKey','parsedLatestKey','collectionRevision'])));
      }
      if(route==='/sms/observations/reconcile-status'&&method==='GET'){
        requirePort(observations,['reconcileStatus']);
        return json(await observations.reconcileStatus(actor));
      }
      if(heldOperation==='observationReconcileVerifiedStatus'){
        requirePort(observations,['reconcileVerifiedStatus']);
        return json(await observations.reconcileVerifiedStatus(actor,wireQuery.scope));
      }
      if(heldOperation==='observationRecoverHeld'||heldOperation==='observationRecoverHeldAck'){
        const port=heldOperation==='observationRecoverHeld'?'recoverHeld':'recoverHeldAck';
        requirePort(observations,[port]);
        const required=[...observationFields,'sourceKey','expectedConsentGeneration'];
        const input=await body(req,[...required,'receivingSimScope'],required);
        wireRoute.observationBodySha256=await sha256(input.rawBody);
        return json(await observations[port](actor,input));
      }
      const observedRetry=/^\/sms\/observations\/([A-Za-z0-9_-]+)\/retry$/.exec(route);
      if(observedRetry&&method==='POST'){
        requirePort(observations,['processingRetry']);
        return json(await observations.processingRetry(actor,observedRetry[1],await body(req,['requestId'])));
      }
      const observedReveal=/^\/sms\/observations\/([A-Za-z0-9_-]+)\/reveal$/.exec(route);
      if(observedReveal&&method==='POST'){
        requirePort(observations,['reveal']);const input=await body(req,['reason','displayHintsVersion'],['reason']);
        return json(await observations.reveal(actor,observedReveal[1],{...input,
          requestId:requireRequestId(req.headers.get('x-burimunsi-request'))}));
      }
      if(method==='GET'&&/^\/(payments|members|ledger|sms|staff|audit)$/.test(route)){
        requireThat([...url.searchParams.keys()].every(k=>LISTING_QUERY_KEYS.includes(k)),'invalid_query');
        requireThat([...new Set(url.searchParams.keys())].every(k=>url.searchParams.getAll(k).length===1),'invalid_query');
        const query=strictContract?wireQuery:Object.fromEntries(url.searchParams);if(!strictContract&&query.limit!==undefined)query.limit=Number(query.limit);
        return json(await records.page(actor,route.slice(1),query));
      }
      const history=/^\/payments\/([A-Za-z0-9_-]+)\/history$/.exec(route);
      if(history&&method==='GET'){
        requireThat([...url.searchParams.keys()].every(k=>['q','filter','limit','cursor','sort','fromAt','untilAt','minRwf','maxRwf'].includes(k)),'invalid_query');
        requireThat([...new Set(url.searchParams.keys())].every(k=>url.searchParams.getAll(k).length===1),'invalid_query');
        requirePort(records,['paymentHistory']);
        const query=strictContract?wireQuery:Object.fromEntries(url.searchParams);if(!strictContract&&query.limit!==undefined)query.limit=Number(query.limit);
        return json(await records.paymentHistory(actor,history[1],query));
      }
      const detail=/^\/(payments|members|sms)\/([A-Za-z0-9_-]+)$/.exec(route);
      if(detail?.[1]==='payments'&&method==='GET'&&req.headers.has(paymentReferenceHeader)){
        requireThat(req.headers.get(paymentReferenceHeader)==='1','unsupported_payment_reference_version',400);
        wireRoute={operation:'paymentDetailV1',recordId:detail[2]};
        return json(await records.detail(actor,'payment',detail[2],{includePaymentReference:true}));
      }
      if(detail&&method==='GET')return json(await records.detail(actor,{payments:'payment',members:'member',sms:'sms'}[detail[1]],detail[2]));
      const reveal=/^\/sms\/([A-Za-z0-9_-]+)\/reveal$/.exec(route);
      if(reveal&&method==='POST'){
        const request=await body(req,['reason']);requirePort(records,['revealSms']);
        return json(await records.revealSms(actor,reveal[1],{...request,
          requestId:requireRequestId(req.headers.get('x-burimunsi-request'))}));
      }
      const allocation=/^\/payments\/([A-Za-z0-9_-]+)\/allocate$/.exec(route);
      if(allocation&&method==='POST'){
        const required=['memberId','expectedVersion','requestId'];
        const input=await body(req,[...required,'note'],paymentsOnly?required:[...required,'note']);
        return json(await contributions.allocate(actor,{...input,[paymentsOnly?'paymentId':'transactionId']:allocation[1]}));
      }
      if(route==='/members'&&method==='POST')return json(await members.enroll(actor,await body(req,['name','phone','requestId'])));
      if(detail?.[1]==='members'&&method==='PATCH')return json(await members.setActive(actor,{...await body(req,['active','expectedVersion','requestId']),memberId:detail[2]}));
      if(route==='/staff'&&method==='POST')return json(await auth.manageStaff(actor,await body(req,['action','phone','pin','name','capabilities','requestId'],['action','phone','name','capabilities','requestId'])));
      if(route==='/staff'&&method==='PATCH')return json(await auth.manageStaff(actor,await body(req,['action','id','expectedVersion','phone','name','pin','capabilities','requestId'],['action','id','expectedVersion','requestId'])));
      if(route==='/gateway'&&method==='GET')return json(await gateway.status(actor));
      if(route==='/gateway/pair'&&method==='POST'){requirePort(gateway,['pair']);return json(await gateway.pair(actor,await body(req,['pairingCode','replace','requestId'])));}
      if(route==='/gateway/replace'&&method==='POST')return json(await gateway.replace(actor,await body(req,['replacementCode','requestId'])));
      const exportRoute=/^\/members\/([A-Za-z0-9_-]+)\/ledger.csv$/.exec(route);
      if(exportRoute&&method==='GET')return new Response(await records.exportLedger(actor,exportRoute[1]),{headers:{...headers,'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="burimunsi-ledger.csv"'}});
      throw new BuriError('not_found',404);
    }catch(error){
      // No request body, raw SMS, token, phone, PIN, stack, or SQL in client failures.
      const known=error instanceof BuriError;const contract=error instanceof ContractViolation;
      const code=contract?error.code.toLowerCase():known?error.code:'service_unavailable';
      const status=contract?nativeRequestErrorStatus(error):known?error.status:503;
      // Only the verified observation-specific exception carries this proof.
      // It binds to this request without returning SMS content or a body hash.
      const proof=strictContract&&wireRoute?.operation==='observation'&&error instanceof ObservationUploadUnresolved&&
       requestBody?.requestId===error.requestId&&wireBinding?.requestId?
       {'X-BuriMunsi-Observation-Unresolved':'v1','X-BuriMunsi-Observation-Request-Id':error.requestId,
        'X-BuriMunsi-Correlation-Id':wireBinding.requestId}:{};
      const response=new Response(JSON.stringify({...(strictContract?{contractVersion:CONTRACT_VERSION}:{}),ok:false,error:{code}}),
        {status,headers:{...headers,...proof}});
      markReconcileFenceResponse(req,response,error,'native_handler');
      if(status===503&&wireRoute?.operation==='observationReconcileBatch'&&requestBody&&!caughtReconcileFence(response)){
        try{
          const event=await reconciliationDiagnostic(wireBinding.requestId,requestBody,performance.now()-started,error);
          console.warn(JSON.stringify(event));
        }catch{ /* Diagnostic failure must preserve the original HTTP outcome. */ }
      }
      return response;
    }finally{discardNativeBody(req);}
  };
}
