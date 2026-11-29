// BuriMunsi payment receipt v2. The original recorded-savings wording discloses
// only the recipient's own immutable post-payment balance.
export const paymentSmsTemplate = Object.freeze({
  template_key: 'buri_munsi.payment_received',
  version: 2,
  locale: 'rw',
  kind: 'receipt',
  body: 'BuriMunsi: Ubwizigame bwa {{amount}} RWF bwanditswe. Igiteranyo cyawe cyanditswe muri iri tsinda ku {{recorded_at}}: {{member_balance}} RWF. Ref: {{reference}}.',
  variables: Object.freeze({ amount: 'text', recorded_at: 'datetime', member_balance: 'text', reference: 'text' }),
});

const kigali = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Kigali', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function formattedRwf(value, min) {
  if (!Number.isSafeInteger(value) || value < min) throw Error('invalid_payment_sms_amount');
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function paymentSmsVariables({ amount, memberBalance, recordedAt, reference }) {
  const time = typeof recordedAt === 'string' ? Date.parse(recordedAt) : NaN;
  if (!Number.isFinite(time) || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/.test(reference ?? '')) {
    throw Error('invalid_payment_sms_reference');
  }
  return {
    amount: formattedRwf(amount, 1),
    recorded_at: new Date(time).toISOString(),
    member_balance: formattedRwf(memberBalance, 0),
    reference,
  };
}

export function renderPaymentSms(facts) {
  const variables = paymentSmsVariables(facts);
  return paymentSmsTemplate.body.replace(/\{\{([a-z_]+)\}\}/g,
    (_, field) => field === 'recorded_at' ? kigaliTime(variables.recorded_at) : variables[field]);
}

function kigaliTime(instant) {
  const time = typeof instant === 'string' ? Date.parse(instant) : NaN;
  if (!Number.isFinite(time)) throw Error('invalid_payment_sms_time');
  const pieces = Object.fromEntries(kigali.formatToParts(new Date(time))
    .filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, value]));
  return pieces.year + '-' + pieces.month + '-' + pieces.day + ' ' + pieces.hour + ':' + pieces.minute + ' CAT';
}

// The payer can be a different person from the member receiving the allocation.
export function renderAllocationSms({amount_rwf, reference, member_balance_rwf, recorded_at, preference_link, receipt_template_version = 2}) {
  const amount = formattedRwf(amount_rwf, 1);
  let balance;
  if (member_balance_rwf != null) {
    // Keep the exact signed PostgreSQL decimal even above Number.MAX_SAFE_INTEGER.
    if (typeof member_balance_rwf !== 'string' || !/^(0|-?[1-9]\d{0,30})$/.test(member_balance_rwf)) {
      throw Error('invalid_member_statement_balance');
    }
    balance = member_balance_rwf.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    if (receipt_template_version === 2) {
      return 'BuriMunsi: Twakiriye ubwizigame bwawe bwa ' + amount + '. Balance: ' + balance + '.';
    }
    if (receipt_template_version !== 1) throw Error('unknown_member_receipt_template');
  }
  const ref = typeof reference === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/.test(reference)
    ? ' Ref: ' + reference + '.' : '';
  const acknowledgment = 'BuriMunsi: Twakiriye ubwishyu bwa ' + amount + ' RWF.';
  let link = '';
  if (preference_link != null) {
    const {purpose, token} = preference_link;
    if (!['enable', 'disable'].includes(purpose) || !/^[a-f0-9]{64}$/.test(token ?? '')) throw Error('invalid_receipt_preference_link');
    link = purpose === 'enable' ? ' Kwemerera SMS zerekana igiteranyo: https://burimunsi-admin.ikanisa.com/privacy/r#' :
      ' Guhagarika SMS zerekana igiteranyo: https://burimunsi-admin.ikanisa.com/privacy/r#-';
    link += token;
  }
  if (balance === undefined) return acknowledgment + ref + link;
  // Rebuild previously submitted messages for GET reconciliation against their original digest.
  return acknowledgment + ' Igiteranyo cyawe cyanditswe muri iri tsinda ku ' + kigaliTime(recorded_at) + ': ' + balance + ' RWF.' + ref + link;
}
