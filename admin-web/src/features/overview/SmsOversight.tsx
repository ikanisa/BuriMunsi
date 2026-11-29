import {useCallback, useContext, useEffect, useId, useRef, useState} from 'react';
import {InteractionSuspendedContext} from '../../ui/useFocusScope';
import {useVisibleOperationsRefresh} from '../operations/useVisibleOperationsRefresh';
import {AdminRequestError, type AdminRequest} from '../../api/client';
import {Link} from 'react-router';
import {Icon} from '../../ui';
import {kigaliTime} from './kigaliTime';
import {parseSmsOversight, receiptLabels, type Oversight} from './smsOversightContract';

const SAMPLE_MAX_AGE_MS = 60_000;

function receiptSummary(queue: NonNullable<Oversight['allocation']>['payer']): string {
  const counts = (Object.keys(receiptLabels) as (keyof typeof receiptLabels)[])
    .filter(key => queue.counts[key] > 0).map(key => queue.counts[key]+' '+receiptLabels[key].toLowerCase());
  if (!counts.length) return 'No receipts recorded';
  if (queue.unobserved) counts.push(queue.unobserved+' without gateway evidence');
  if (queue.reasons.carrier_report_overdue) counts.push(queue.reasons.carrier_report_overdue+' carrier reports overdue');
  const age = queue.oldestOutstandingSeconds;
  if (age !== null) counts.push('oldest outstanding '+(age < 60 ? age+'s' : age < 3600 ? Math.floor(age/60)+'m' : Math.floor(age/3600)+'h'));
  return counts.join(' · ');
}

export function SmsOversight({request, permissions, authorityKey, preferSmsHealth, inInbox = false, refreshGeneration = 0}: {request: AdminRequest; permissions: readonly string[]; authorityKey: string; preferSmsHealth?: boolean; inInbox?: boolean; refreshGeneration?: number}) {
  const allowed = permissions.includes('system_health.read'), suspended = useContext(InteractionSuspendedContext);
  const descriptionId = useId();
  const [revision, setRevision] = useState(0), [now, setNow] = useState(Date.now);
  const [state, setState] = useState<{scope: string; access: string; sample: Oversight | null; error: boolean} | null>(null);
  const legacyAuthority = useRef<string | null>(null);
  const inFlight = useRef<AbortController | null>(null), invalidated = useRef(false);
  const refresh = useCallback((changed: boolean) => {
    setNow(Date.now());
    if (inFlight.current) {if (changed) invalidated.current = true;}
    else setRevision(value => value + 1);
  }, []);
  useVisibleOperationsRefresh(allowed && !suspended, preferSmsHealth ? 30_000 : 5000, refresh);
  const hasSmsRead = permissions.includes('sms.read');
  const access = JSON.stringify([authorityKey, hasSmsRead]), scope = JSON.stringify([access, revision, refreshGeneration]);
  const current = state?.scope === scope || (state?.access === access && !state?.error) ? state : null;
  useEffect(() => {
    if (!allowed || suspended) return;
    const controller = new AbortController(); inFlight.current = controller;
    invalidated.current = false;
    const options = {authenticated: true, expectedStatus: 200, signal: controller.signal};
    const read = async () => {
      if (preferSmsHealth && legacyAuthority.current !== authorityKey) {
        try {return parseSmsOversight(await request('oversight/sms-health', options), 'admin_sms_health');}
        catch (failure) {
          if (controller.signal.aborted || !(failure instanceof AdminRequestError) || failure.statusCode !== 404 ||
              !['oversight_not_found', 'proxy_route_not_allowed'].includes(failure.code ?? '')) throw failure;
          legacyAuthority.current = authorityKey;
        }
      }
      const fullHealth = hasSmsRead ? 'oversight/health?evidenceVersion=2' : 'oversight/health';
      return parseSmsOversight(await request(fullHealth, options));
    };
    void read()
      .then(sample => {if (!controller.signal.aborted) {setNow(Date.now()); setState({scope, access, sample, error: false});}})
      .catch(() => {if (!controller.signal.aborted) setState({scope, access, sample: null, error: true});})
      .finally(() => {
        if (inFlight.current !== controller) return;
        inFlight.current = null;
        if (invalidated.current && document.visibilityState === 'visible' && navigator.onLine) setRevision(value => value + 1);
      });
    return () => {controller.abort(); if (inFlight.current === controller) inFlight.current = null;};
  }, [access, allowed, authorityKey, hasSmsRead, preferSmsHealth, request, scope, suspended]);
  const sample = current?.sample;
  const checked = sample ? Date.parse(sample.checkedAt) : NaN;
  const fresh = Number.isFinite(checked) && now >= checked - 5000 && now < checked + SAMPLE_MAX_AGE_MS;
  useEffect(() => {
    if (!allowed || !Number.isFinite(checked)) return;
    const update = () => setNow(Date.now());
    const left = checked + SAMPLE_MAX_AGE_MS - Date.now();
    // Expire a report even when offline polling has stopped.
    const timer = left > 0 && left <= SAMPLE_MAX_AGE_MS + 5000 ? window.setTimeout(update, left) : undefined;
    window.addEventListener('pageshow', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener('pageshow', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [allowed, checked]);

  if (!allowed) return null;
  if (inInbox) return <section aria-label="Allocation receipt health"><h3>Receipt delivery</h3>
    {current?.error ? <p role="status">Receipt delivery counts could not be verified.</p> :
      !sample ? <p role="status">Checking receipt delivery…</p> :
      !sample.allocation ? <p role="status">Allocation receipt counts have not been reported.</p> :
      <><p>Payer · {receiptSummary(sample.allocation.payer)}</p><p>Member · {receiptSummary(sample.allocation.member)}</p>
        <small>{fresh ? 'Checked' : 'Last check is out of date'} · <time dateTime={sample.checkedAt}>{kigaliTime.format(new Date(sample.checkedAt))} Kigali</time></small></>}
  </section>;
  let status = 'Checking SMS…';
  if (current?.error) status = 'SMS status could not be verified';
  else if (sample && !fresh) status = 'Last SMS check is out of date';
  else if (sample) {
    const native = sample.native?.counts;
    const lanes = sample.allocation ? Object.values(sample.allocation) : [];
    if (sample.parsing === 'disabled') status = 'Native SMS processing disabled';
    else if (sample.parsing === 'unknown' || !native) status = 'SMS processing not verified';
    else if (native.blocked || native.unmatched) status = 'Some SMS need attention';
    else if (lanes.some(lane => lane.counts.unknown || lane.reasons.carrier_report_overdue)) status = 'Some receipt deliveries are unconfirmed';
    else if (lanes.some(lane => lane.oldestOutstandingSeconds !== null)) status = 'Receipt delivery pending';
    else if (native.pending || native.retrying) status = 'SMS processing pending';
    else status = 'No pending or unresolved SMS at last check';
  }
  const summary = <>
    <Icon name="message" />
    <p id={descriptionId}>
      <strong>SMS</strong> <span role="status">{status}</span>
      {sample?.allocation && <><small>Payer · {receiptSummary(sample.allocation.payer)}</small>
        <small>Member · {receiptSummary(sample.allocation.member)}</small></>}
      {sample && <small>Checked <time dateTime={sample.checkedAt}>{kigaliTime.format(new Date(sample.checkedAt))} Kigali</time></small>}
    </p>
  </>;
  const rowClass = 'overview-sms-row overview-evidence-card';
  return <section className="overview-sms" aria-label="SMS processing status">
    {hasSmsRead ? <Link className={rowClass} to="/admin/payments?view=sms" aria-label="Open SMS evidence" aria-describedby={descriptionId}>
      {summary}
      <span className="overview-card-action" aria-hidden="true"><Icon name="chevron" /></span>
    </Link> : <div className={rowClass}>{summary}</div>}
  </section>;
}
