import {BURIMUNSI_ADMIN_ORIGIN, BURIMUNSI_PRODUCT_MODE} from '../../burimunsi-standalone.js';
import {ApiError, digest, json, readJson} from '../core.js';

const path = '/api/admin/receipt-preference';
const tokenFormat = /^[0-9a-f]{64}$/;
const privateHeaders = {'Cache-Control':'private, no-store', 'X-Robots-Tag':'noindex, nofollow, noarchive'};

// An SMS link grants only the action recorded for that receipt. The runtime's
// normal write transaction carries its http_admin fence to this single function.
export async function receiptPreference(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== path) return null;
  if (env.BURIMUNSI_PRODUCT_MODE !== BURIMUNSI_PRODUCT_MODE || url.search) {
    return json({status:'unavailable'}, 404, privateHeaders);
  }
  if (request.method !== 'POST') return json({status:'unavailable'}, 405, {...privateHeaders,Allow:'POST'});
  if (url.protocol !== 'https:' || request.headers.get('Origin') !== BURIMUNSI_ADMIN_ORIGIN ||
      request.headers.get('X-Collect-Requested-With') !== 'collect-admin' ||
      request.headers.get('Sec-Fetch-Site') === 'cross-site') {
    return json({status:'unavailable'}, 403, privateHeaders);
  }

  const body = await readJson(request, 256);
  if (Object.keys(body).sort().join(',') !== 'action,token' || typeof body.token !== 'string' ||
      !tokenFormat.test(body.token) || !['enable','disable'].includes(body.action)) {
    return json({status:'unavailable'}, 400, privateHeaders);
  }

  const fingerprint = await digest(body.token);
  const statement = env.DB.prepare('SELECT private.burimunsi_redeem_receipt_preference(?,?) AS result')
    .bind(fingerprint, body.action);
  const [batch] = await env.DB.batch([statement]);
  const result = batch.results[0]?.result;
  if (result?.status === 'unavailable') return json({status:'unavailable'}, 410, privateHeaders);
  if (body.action === 'enable' && result?.status === 'enabled' && typeof result.revoke_token === 'string' &&
      tokenFormat.test(result.revoke_token) && result.revoke_token !== body.token) {
    return json({status:'enabled', revoke_token:result.revoke_token}, 200, privateHeaders);
  }
  if (body.action === 'disable' && result?.status === 'disabled') {
    return json({status:'disabled'}, 200, privateHeaders);
  }
  throw new ApiError(503, 'receipt_preference_unavailable', 'Your SMS preference could not be confirmed.');
}
