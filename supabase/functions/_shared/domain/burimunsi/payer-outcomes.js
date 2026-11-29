export const payerStates=new Set(['pending','gateway_accepted','sent','delivered','failed','unknown','suppressed','expired']);
export const payerReasons=new Set(['historical','preferences_disabled','unverified_destination','reversed','ineligible','authority_changed',
  'before_activation','prior_posting','window_elapsed','claim_suppressed','gateway_failed','gateway_expired','gateway_cancelled','gateway_unconfirmed',
  'member_authority_changed','receipt_expired','payment_evidence_conflict','carrier_report_overdue']);

export function validReceiptRecipients(receipts){
  if(!Array.isArray(receipts)||receipts.length>2)return false;
  return receipts.every((row,index)=>row&&Object.keys(row).sort().join(',')==='reason,recipient,status'&&
    payerStates.has(row.status)&&(row.reason===null||payerReasons.has(row.reason))&&
    (index===0?row.recipient==='payer'||row.recipient==='payer_and_member'&&receipts.length===1:row.recipient==='member'));
}
