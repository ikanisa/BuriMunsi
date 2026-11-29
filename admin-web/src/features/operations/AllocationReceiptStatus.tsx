import {useCallback} from 'react';
import {z} from 'zod';
import {hasScopedAdminAuthority} from '../../session/ownerIdentity';
import {useSession, type AdminUser} from '../../session/SessionProvider';
import {LoadingState} from '../../ui';
import {reasonLabels, receiptLabels} from '../overview/smsOversightContract';
import {Facts} from './OperationsRecords';
import {paymentId as id} from './canonicalPaymentAnalysis';
import {useOperationRead} from './useOperationRead';

const recipientLabels = {payer: 'Payer', member: 'Member', payer_and_member: 'Payer and member'} as const;
const receipt = z.object({
  recipient: z.enum(['payer','member','payer_and_member']),
  status: z.enum(Object.keys(receiptLabels) as (keyof typeof receiptLabels)[]),
  reason: z.enum(Object.keys(reasonLabels) as (keyof typeof reasonLabels)[]).nullable(),
}).strict();
const response = z.object({paymentId:id,groupId:id,receipts:z.array(receipt).max(2)}).strict();

export function mayViewReceiptStatus(user: AdminUser | null, group: string | null | undefined): boolean {
  return !!user && !!group && user.financialModel === 'canonical_evidence_ledger' && hasScopedAdminAuthority(user) &&
    user.adminIdentity?.collectionId === group && ['payments.read','sms.read'].every(grant => user.permissions.includes(grant));
}

export function AllocationReceiptStatus({paymentId,groupId}: {paymentId:string;groupId:string}) {
  const session = useSession(), {user,request} = session;
  const allowed = !!user && session.status === 'authenticated' && mayViewReceiptStatus(user,groupId) &&
    session.isCurrentAuthority(session.epoch,user.id,user.sessionId);
  const scope = JSON.stringify([session.epoch,user?.id,user?.sessionId,user?.accountId,groupId,paymentId]);
  const load = useCallback(async (signal:AbortSignal) => {
    const data = response.parse(await request('burimunsi/payments/'+paymentId+'/receipt-status',{signal}));
    const roles = data.receipts.map(row => row.recipient).join(',');
    if (data.paymentId !== paymentId || data.groupId !== groupId || !['','payer','payer_and_member','payer,member'].includes(roles))
      throw new Error('The receipt status could not be verified.');
    return data.receipts;
  }, [request,paymentId,groupId]);
  const {result,retry} = useOperationRead(scope,allowed,load,{pollMs:5000,collectionId:groupId,live:true});
  if (!allowed) return null;
  const receipts = result?.status === 'success' ? result.value : [];
  return <section className="payment-detail-evidence" aria-label="Receipt delivery">
    <h3>Receipt delivery</h3>
    {!result ? <LoadingState label="Checking receipt delivery" /> : result.status === 'error' ?
      <p role="alert">Receipt delivery could not be verified. <button type="button" className="operations-link" onClick={retry}>Try again</button></p> :
      receipts.length === 0 ? <p>No allocation receipt recorded.</p> :
      <Facts items={[
        ...receipts.map(({recipient,status,reason}): [string,string] => [recipientLabels[recipient],
          reason ? receiptLabels[status]+' · '+reasonLabels[reason] : receiptLabels[status]]),
        ...(receipts.length === 1 && receipts[0].recipient === 'payer' ? [['Member','No separate notice recorded'] as [string,string]] : []),
      ]} />}
  </section>;
}
