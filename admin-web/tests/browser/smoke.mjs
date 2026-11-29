import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installLocalNetworkFence } from './local-network-fence.cjs';
import {verifyContinuedAllocation,verifyRosterImages,verifyTwoEmptyStatements,verifyVisibleFinancialLabels} from './member-financial-workflows.mjs';
import { qualifyPhoneTeam } from './phone-team.mjs';
import { qualifyDesktopShortcuts } from './desktop-shortcuts.mjs';
import { qualifyPaymentAuthority } from './payment-authority.mjs';
import {verifyDesktopInstallation} from './desktop-install.mjs';
import { fixtureInactiveMember, fixtureMember, fixtureOriginalSms, fixtureOutgoingPayment, fixturePayment, fixtureSmsEvidenceId } from './operator-read-fixture.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const artifact = resolve(root, process.argv[2] ?? process.env.ADMIN_PWA_BUILD_DIR ?? 'build/admin-web-fixture');
const origin = process.env.ADMIN_PWA_FIXTURE_ORIGIN ?? 'http://127.0.0.1:4175';
const legacySessions = process.env.ADMIN_PWA_LEGACY_SESSIONS === '1';
const url = new URL(origin);
assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.origin === origin && url.port,
  'Use the explicit HTTP loopback origin of the fixture build.');
const { backend } = JSON.parse(await readFile(join(artifact, 'version.json'), 'utf8'));
assert.equal(backend, 'unconfigured', 'Use a synthetic artifact built in fixture mode.');
execFileSync(process.execPath, [join(root, 'admin-web/scripts/build-admin.mjs'), 'verify', artifact], {
  cwd: root, stdio: 'inherit',
});

const modulePath = process.env.PLAYWRIGHT_CORE_PATH;
const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)).href : 'playwright-core');
const server = spawn(process.execPath, [fileURLToPath(new URL('./fixture-server.mjs', import.meta.url)), artifact], {
  env: { COLLECT_FIXTURE_PORT: url.port, COLLECT_FIXTURE_SIGN_IN: '1', COLLECT_FIXTURE_LEGACY_SESSIONS: legacySessions ? '1' : '0',
    COLLECT_FIXTURE_SESSION_HOME: legacySessions ? '0' : '1' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const exited = new Promise(resolveExit => server.once('close', resolveExit));
const denied = [];
const pageErrors = [];
const unexpectedAuth = [];
const incorrectIdentityHeaders = [];
const sessionPath = '/api/admin/auth/session';
const signInPath = '/api/admin/auth/phone-passcode';
const verifyPasscodePath = '/api/admin/auth/passcode/verify';
const allowedAuth = new Set([sessionPath, signInPath, verifyPasscodePath, '/api/admin/auth/passcode/change', '/api/admin/auth/logout']);
const sessionApi = url => url.origin === origin && url.pathname === sessionPath;
let browser;
try {
  await new Promise((ready, fail) => {
    const timer = setTimeout(() => fail(new Error('Admin fixture did not bind its loopback port.')), 5000);
    server.once('exit', code => {
      clearTimeout(timer);
      fail(new Error(`Admin fixture exited with status ${code}.`));
    });
    server.once('error', error => {
      clearTimeout(timer);
      fail(error);
    });
    server.stdout.on('data', output => {
      if (output.toString().includes(origin)) {
        clearTimeout(timer);
        ready();
      }
    });
  });

  const installed = chromium.executablePath();
  const executablePath = process.env.ADMIN_PWA_CHROME || (existsSync(installed) ? installed : undefined);
  browser = await chromium.launch({
    headless: true, args: ['--disable-background-networking'],
    // The fixture serves its own origin and refuses proxy requests. Bound the
    // network here too so the service-worker context can use normal navigation.
    proxy: { server: origin, bypass: '127.0.0.1' },
    ...(executablePath ? { executablePath } : { channel: 'chrome' }),
  });
  if (!legacySessions) await verifyDesktopInstallation(chromium, executablePath, origin);
  async function open(viewport, serviceWorkers) {
    const context = await browser.newContext({ viewport, serviceWorkers });
    context.setDefaultTimeout(10_000);
    const page = await context.newPage();
    context.on('request', request => {
      const {pathname} = new URL(request.url());
      if (pathname.startsWith('/api/admin/auth/') && !allowedAuth.has(pathname)) unexpectedAuth.push(pathname);
      if (pathname.startsWith('/api/admin/')) {
        const sessionRead = request.method() === 'GET' && pathname === sessionPath;
        const passcodeExchange = request.method() === 'POST' && [signInPath, verifyPasscodePath].includes(pathname);
        const identityVersion = request.headers()['x-collect-owner-identity-version'];
        if (identityVersion !== (sessionRead || passcodeExchange ? '1' : undefined)) incorrectIdentityHeaders.push([request.method(), pathname]);
      }
    });
    page.on('pageerror', error => pageErrors.push(error.message));
    if (serviceWorkers === 'block') await installLocalNetworkFence(page, origin, denied);
    else context.on('request', request => {
      const target = new URL(request.url());
      if (target.origin !== origin) denied.push({ origin: target.origin, resourceType: request.resourceType() });
    });
    return { context, page };
  }

  async function openPrivacyAndDeletion(page) {
    const source = page.url();
    const [notice] = await Promise.all([
      page.waitForEvent('popup'),
      page.getByRole('link', {name: 'Privacy and data use (opens in a new tab)'}).click(),
    ]);
    try {
      await notice.getByRole('heading', {name: 'Privacy and data use', level: 1}).waitFor();
      assert.equal(notice.url(), origin + '/privacy');
      await notice.getByRole('link', {name: 'request account deletion'}).click();
      await notice.getByRole('heading', {name: 'Account deletion', level: 1}).waitFor();
      assert.equal(notice.url(), origin + '/privacy/account-deletion');
      assert.equal(page.url(), source);
    } finally {
      await notice.close();
    }
  }

  const starterNotice = 'If this page does not finish opening, reopen it while online.';
  const startup = await open({ width: 390, height: 844 }, 'block');
  const entryPath = /^\/_build\/[0-9a-f]{64}\/assets\/admin-entry\.js$/;
  await startup.page.route(url => url.origin === origin && entryPath.test(url.pathname), route =>
    route.fulfill({ status: 404, contentType: 'text/plain', headers: { 'Cache-Control': 'no-store' },
      body: 'Synthetic missing Admin entry' }));
  const failedEntry = startup.page.waitForResponse(response => entryPath.test(new URL(response.url()).pathname));
  const shell = await startup.page.goto(origin + '/');
  assert.equal(shell.status(), 200);
  assert.equal((await failedEntry).status(), 404);
  await startup.page.getByRole('main').getByRole('heading', { name: 'BuriMunsi Admin', exact: true }).waitFor();
  await startup.page.getByRole('main').getByText(starterNotice, { exact: true }).waitFor();
  assert.equal(await startup.page.getByRole('heading', { name: 'Welcome to BuriMunsi' }).count(), 0);
  assert.equal((await startup.context.cookies()).length, 0);
  await startup.context.close();

  const desktop = await open({ width: 1440, height: 900 }, 'block');
  const { page } = desktop;
  await page.goto(origin + '/admin/forgot-password');
  await page.getByRole('heading', { name: 'Welcome to BuriMunsi' }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/admin/login');
  assert.equal(await page.getByText(starterNotice, { exact: true }).count(), 0);
  await page.goto(origin + '/admin');
  await page.getByRole('heading', { name: 'Welcome to BuriMunsi' }).waitFor();
  assert.equal(await page.getByLabel('Email', { exact: true }).count(), 0);
  await page.getByLabel('Mobile number', { exact: true }).fill('0780 000 001');
  await openPrivacyAndDeletion(page);
  assert.equal(await page.getByLabel('Mobile number', { exact: true }).inputValue(), '0780 000 001');
  await page.getByLabel('Four-digit passcode', { exact: true }).fill('0123');
  const loginRequests = [];
  const recordLogin = request => {
    const {pathname} = new URL(request.url());
    if (pathname.startsWith('/api/admin/auth/')) loginRequests.push(pathname);
  };
  page.on('request', recordLogin);
  const longMember = 'Fixture Member With A Very Long Registered Mobile Money Name For A Compact Payment Table';
  let finishHome;
  const heldHome = new Promise(resolve => {finishHome = resolve;});
  await desktop.context.route(url => url.pathname === '/api/admin/burimunsi/home', async route => {
    const response = await route.fetch();
    const json = await response.json();
    await heldHome;
    await route.fulfill({response,json:{...json,recentPayments:json.recentPayments.map((payment,index) =>
      index === 0 ? {...payment,[payment.memberId ? 'memberName' : 'payerNameRaw']:longMember} : payment)}});
  }, {times:1});
  const firstOverview = page.waitForResponse(response => new URL(response.url()).pathname === '/api/admin/burimunsi/home' && response.ok());
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const overview = page.getByRole('heading', { name: 'Home' });
  await overview.waitFor();
  const homeLoading = page.locator('[data-loading-layout="home"]');
  await homeLoading.waitFor();
  assert.equal(await homeLoading.getAttribute('role'),'status');
  assert.match(await homeLoading.textContent(),/Loading Home/);
  assert.equal(await page.getByRole('heading',{name:'Recent payments',exact:true}).count(),0);
  const hasMotion = () => homeLoading.evaluate(root => [root,...root.querySelectorAll('*')].some(node => {
    const style = getComputedStyle(node);
    return style.animationName !== 'none' && Number.parseFloat(style.animationDuration) > .02;
  }));
  assert.equal(await hasMotion(),true);
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await hasMotion(),false);
  finishHome();
  await firstOverview;
  await homeLoading.waitFor({state:'hidden'});
  await page.getByRole('heading',{name:'Recent payments',exact:true}).waitFor();
  await page.emulateMedia({reducedMotion:'no-preference'});
  const paymentCardBackgrounds = new Set();
  for (const [name, href] of [
    [/Cumulative incoming payments.*RWF 5,000/, '#/admin/payments?direction=incoming'],
    [/Cumulative outgoing payments.*RWF 5,000/, '#/admin/payments?direction=outgoing'],
  ]) {
    const card = page.getByRole('link', {name});
    assert.equal(await card.getAttribute('href'), href);
    assert(await card.locator('.overview-metric-label').evaluate(label=>label.getBoundingClientRect().width>30 && getComputedStyle(label).clip==='auto'));
    paymentCardBackgrounds.add(await card.evaluate(element => getComputedStyle(element).backgroundColor));
  }
  const walletCard = page.getByRole('button',{name:/Latest MoMo SMS balance.*RWF 0/});
  assert(await walletCard.locator('.overview-metric-label').evaluate(label=>label.getBoundingClientRect().width>30 && getComputedStyle(label).clip==='auto'));
  paymentCardBackgrounds.add(await walletCard.evaluate(element=>getComputedStyle(element).backgroundColor));
  assert.equal(paymentCardBackgrounds.size, 3);
  await walletCard.click();
  const walletDetails = page.getByRole('dialog',{name:'Wallet details',exact:true});
  await walletDetails.getByText('Latest verified SMS balance',{exact:true}).waitFor();
  assert.equal(await walletDetails.getByText('Latest verified SMS balance',{exact:true}).locator('+ dd').textContent(),'RWF 0');
  assert.equal(await walletDetails.getByRole('link',{name:'Open SMS inbox',exact:true}).getAttribute('href'),'#/admin/payments?view=sms');
  await page.keyboard.press('Escape');
  await walletDetails.waitFor({state:'hidden'});
  assert.equal(await walletCard.evaluate(element=>document.activeElement===element),true);
  await page.setViewportSize({width:1007,height:825});
  const memberLabel = page.getByRole('region',{name:'Payments',exact:true}).getByRole('table').getByText(longMember,{exact:true});
  assert.equal(await memberLabel.getAttribute('title'),longMember);
  assert.equal(await memberLabel.evaluate(label => {
    const style = getComputedStyle(label);
    return style.whiteSpace === 'nowrap' && style.textOverflow === 'ellipsis' && label.scrollWidth > label.clientWidth;
  }),true);
  await page.setViewportSize({width:1440,height:900});
  assert.equal(await page.getByText(/sync pending|checking sync|inbox status unknown/i).count(),0);
  assert.equal(await page.getByRole('link', {name:'M-Money SMS',exact:true}).count(),0);
  await page.getByRole('button', {name:/^Account:/}).click();
  const accountMenu = page.locator('#admin-account-options');
  assert(await accountMenu.getByRole('link',{name:'Account security',exact:true}).isVisible());
  assert(await accountMenu.getByRole('link',{name:'Team',exact:true}).isVisible());
  assert.equal(await accountMenu.getByText(/^(Help|Activity|Workspace|Privacy requests|Open-source notices)$/).count(),0);
  assert.equal(await accountMenu.getByRole('link',{name:/WhatsApp support/}).count(),0);
  await openPrivacyAndDeletion(page);
  await page.getByRole('button', {name:/^Account:/}).click();
  page.off('request', recordLogin);
  assert.deepEqual(loginRequests, legacySessions ? [signInPath, sessionPath] : [signInPath]);
  const cookies = await desktop.context.cookies(origin);
  assert(cookies.some(cookie => cookie.name === 'collect_fixture_session' && cookie.httpOnly));
  assert(!String(await page.evaluate(() => document.cookie)).includes('collect_fixture_session'));
  const homePath='/api/admin/burimunsi/home';
  const reloadReads=[];
  const recordReload=request=>{
    const target=new URL(request.url());
    if(target.origin===origin && [sessionPath,homePath].includes(target.pathname)) {
      reloadReads.push([target.pathname,request.headers()['x-burimunsi-session-home'] ?? null]);
    }
  };
  page.on('request',recordReload);
  await page.reload();
  await page.getByRole('heading',{name:'Recent payments',exact:true}).waitFor();
  page.off('request',recordReload);
  assert.deepEqual(reloadReads,legacySessions ? [[sessionPath,'1'],[homePath,null]] : [[sessionPath,'1']]);
  await page.goto(origin + '/admin/security/verify-passcode?returnTo=%2Fadmin');
  await overview.waitFor();
  assert.equal(new URL(page.url()).hash, '#/admin');

  // Modern phone accounts bypass the old verification screen. Exercise it
  // with the preceding Core contract and the same authenticated fixture cookie.
  const stepUp = await open({ width: 1440, height: 900 }, 'block');
  const verificationRequests = [];
  try {
    await stepUp.context.addCookies(cookies);
    const ownerEmail = 'local-owner@example.test';
    const ownerIdentity = {schemaVersion: 1, adminId: 'synthetic-admin', principalId: 'synthetic-principal', email: ownerEmail};
    const user = {id: ownerIdentity.adminId, principalId: ownerIdentity.principalId, email: ownerEmail,
      role: 'owner', sessionId: 'synthetic-legacy-session', authMethod: 'phone_passcode', phone: '+250780000001',
      permissions: ['overview.read'], financialModel: 'canonical_evidence_ledger', passcodeVerifiedAt: new Date(Date.now() - 310_000).toISOString()};
    const state = {user, ownerEmail, ownerIdentity, expiresAt: new Date(Date.now() + 600_000).toISOString(), csrfToken: 'b'.repeat(64)};
    await stepUp.context.route(sessionApi, route => route.fulfill({json: state}));
    await stepUp.context.route(url => url.origin === origin && url.pathname === verifyPasscodePath, route => {
      const request = route.request();
      assert.equal(request.method(), 'POST');
      assert.deepEqual(request.postDataJSON(), {pin: '0123'});
      assert.equal(request.headers()['x-collect-csrf'], state.csrfToken);
      user.passcodeVerifiedAt = new Date().toISOString();
      const proof = {contractVersion: 1, sessionId: user.sessionId, passcodeVerifiedAt: user.passcodeVerifiedAt};
      const direct = !legacySessions && request.headers()['x-collect-owner-identity-version'] === '1';
      return route.fulfill({json: {...proof, ...(direct ? {session: {...state, sessionContract: 2}} : {})}});
    });
    await stepUp.page.goto(origin + '/admin/security/verify-passcode?returnTo=%2Fadmin');
    await stepUp.page.getByRole('heading', {name: 'Verify your passcode'}).waitFor();
    stepUp.page.on('request', request => {
      const {pathname} = new URL(request.url());
      if (allowedAuth.has(pathname)) verificationRequests.push(pathname);
    });
    await stepUp.page.getByLabel('Four-digit passcode', {exact: true}).fill('0123');
    await stepUp.page.getByRole('button', {name: 'Verify passcode', exact: true}).click();
    await stepUp.page.getByRole('heading', {name: 'Home'}).waitFor();
    assert.deepEqual(verificationRequests, legacySessions ? [verifyPasscodePath, sessionPath] : [verifyPasscodePath]);
  } finally {
    await stepUp.context.close();
  }

  // The canonical financial table remains available while its scoped M-Money inbox is open.
  const nav = page.getByRole('navigation', {name: 'Admin sections'});
  await verifyVisibleFinancialLabels(page);
  assert.deepEqual(await nav.getByRole('link').allTextContents(), ['Home', 'Members', 'Payments']);
  assert.equal(await page.getByRole('searchbox', {name: 'Search admin sections'}).count(), 0);
  for (const retiredPath of ['/admin/requests', '/admin/privacy-requests', '/admin/groups']) {
    await page.goto(origin + '/#' + retiredPath);
    await page.waitForURL(url => url.hash === '#/admin');
    await overview.waitFor();
  }
  const payments = nav.getByRole('link', {name: 'Payments', exact: true});
  assert.equal(await payments.getAttribute('href'), '#/admin/payments');
  const paymentListResponse = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname === '/api/admin/burimunsi/payments/analysis' && !url.search &&
      response.request().method() === 'POST' && response.request().postDataJSON()?.offset === 0;
  });
  await payments.click();
  assert.equal((await paymentListResponse).status(), 200);
  await page.getByRole('heading', {name: 'Payments', level: 1, exact: true}).waitFor();
  assert.equal(new URL(page.url()).hash, '#/admin/payments');
  assert.equal(await page.getByRole('navigation', {name: 'Payment views'}).count(), 0);
  const paymentTable = page.getByRole('table', {name: 'Payments', exact: true});
  await paymentTable.getByRole('columnheader', {name:'Member phone',exact:true}).waitFor();
  assert.equal(await paymentTable.getByRole('columnheader', {name:/Counterparty|Member number/}).count(),0);
  const paymentRow = payment => paymentTable.getByRole('row').filter({has: page.getByRole('button', {name: payment.ftId, exact: true})});
  await paymentRow(fixturePayment).getByRole('cell', {name: 'Incoming', exact: true}).waitFor();
  await paymentRow(fixtureOutgoingPayment).getByRole('cell', {name: 'Outgoing', exact: true}).waitFor();
  await paymentTable.getByRole('columnheader', {name:'Time',exact:true}).waitFor();
  await paymentTable.getByRole('columnheader', {name:'Amount',exact:true}).waitFor();
  const flowColor = row => row.locator('.payment-direction').evaluate(node=>getComputedStyle(node).color);
  assert.notEqual(await flowColor(paymentRow(fixturePayment)),await flowColor(paymentRow(fixtureOutgoingPayment)));
  await paymentTable.getByRole('button', {name: 'Filter IN/OUT', exact: true}).click();
  const directionFilter = page.getByRole('dialog', {name: 'Filter IN/OUT', exact: true});
  await directionFilter.getByRole('checkbox', {name: 'Outgoing', exact: true}).check();
  await directionFilter.getByRole('button', {name: 'Apply filter', exact: true}).click();
  await paymentRow(fixturePayment).waitFor({state: 'hidden'});
  await paymentRow(fixtureOutgoingPayment).waitFor();
  await page.getByRole('region',{name:'Totals for matching payments'}).getByText('RWF −5,000',{exact:true}).waitFor();
  await page.getByRole('button', {name: 'Clear all filters', exact: true}).click();
  await paymentRow(fixturePayment).waitFor();
  const receiptInbox = page.getByRole('region', {name: 'M-Money SMS inbox', exact: true});
  const inboxToggle = receiptInbox.getByRole('button', {name: 'M-Money SMS', exact: true});
  assert.equal(await inboxToggle.getAttribute('aria-expanded'), 'false');
  await inboxToggle.click();
  await page.waitForURL(url => url.hash === '#/admin/payments?view=sms');
  const observationTable = receiptInbox.getByRole('region', {name: 'Android receiver observations', exact: true}).getByRole('table');
  await observationTable.waitFor();
  await receiptInbox.getByRole('region',{name:'Inbox completeness',exact:true}).getByRole('status').waitFor();
  assert.equal(await inboxToggle.getAttribute('aria-expanded'), 'true');
  await paymentRow(fixturePayment).waitFor();
  await page.setViewportSize({width: 390, height: 844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const tableScroll = page.getByRole('region', {name: 'Payments table scroll area', exact: true});
  assert.equal(await tableScroll.evaluate(region => region.scrollWidth > region.clientWidth), true);
  await inboxToggle.click();
  await page.waitForURL(url => url.hash === '#/admin/payments');
  await observationTable.waitFor({state: 'hidden'});
  assert.equal(await inboxToggle.getAttribute('aria-expanded'), 'false');
  await paymentRow(fixtureOutgoingPayment).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({width: 1440, height: 900});
  await nav.getByRole('link', {name: 'Home', exact: true}).click();
  await overview.waitFor();

  // The demo reads are synthetic and confined to this authenticated fixture.
  await nav.getByRole('link', {name: 'Members', exact: true}).click();
  const memberSearch = page.getByLabel('Search Members', {exact: true});
  await memberSearch.waitFor();
  assert.equal(await page.getByRole('navigation', {name: 'Member directory views'}).count(), 0);
  const membersTable = page.getByRole('table', {name: 'Members', exact: true});
  const activeRow = membersTable.getByRole('row').filter({hasText: fixtureMember.display_name});
  const inactiveRow = membersTable.getByRole('row').filter({hasText: fixtureInactiveMember.display_name});
  await inactiveRow.waitFor();
  await membersTable.getByRole('button',{name:'Sort Collect ID ascending',exact:true}).click();
  await membersTable.locator('th[aria-label="Collect ID"][aria-sort="ascending"]').waitFor();
  const memberIds = () => membersTable.locator('tbody tr td:first-child').allTextContents();
  await page.waitForFunction(()=>document.querySelector('.member-roster tbody tr td')?.textContent==='900001');
  assert.deepEqual(await memberIds(), ['900001','900002']);
  await membersTable.getByRole('button',{name:'Sort Collect ID descending',exact:true}).click();
  await membersTable.locator('th[aria-label="Collect ID"][aria-sort="descending"]').waitFor();
  await page.waitForFunction(()=>document.querySelector('.member-roster tbody tr td')?.textContent==='900002');
  assert.deepEqual(await memberIds(), ['900002','900001']);
  const searchMember = async value => {
    await memberSearch.fill(value);
    await memberSearch.press('Enter');
    await page.waitForURL(url => (new URLSearchParams(url.hash.split('?')[1]).get('search') ?? '') === value);
  };
  await searchMember('eric   SYNTHETIC');
  await activeRow.waitFor({state:'hidden'});
  await inactiveRow.waitFor();
  await searchMember('+250 78-000-0901');
  await inactiveRow.waitFor({state:'hidden'});
  await activeRow.waitFor();
  await searchMember('');
  await inactiveRow.waitFor();
  const filterMemberStatus = membersTable.getByRole('button',{name:'Filter Status',exact:true});
  const memberStatus = page.getByRole('dialog',{name:'Filter Status',exact:true});
  const applyMemberStatus = () => memberStatus.getByRole('button',{name:'Apply filter',exact:true}).click();
  await filterMemberStatus.click();
  await memberStatus.getByRole('checkbox',{name:'Inactive',exact:true}).check();
  await applyMemberStatus();
  await activeRow.waitFor({state:'hidden'});
  await inactiveRow.getByRole('cell', {name: 'Inactive', exact:true}).waitFor();
  const memberHeadings = await membersTable.getByRole('columnheader').evaluateAll(headers => headers.map(header => header.getAttribute('aria-label')));
  assert.deepEqual(memberHeadings.filter(name => /number|phone|WhatsApp/i.test(name)), ['Mobile number']);
  const fullDirectoryDownload=page.waitForEvent('download');
  await page.getByRole('button',{name:'Export all members',exact:true}).click();
  const directoryFile=await fullDirectoryDownload;
  const directoryCsv=await readFile(await directoryFile.path(),'utf8');
  assert.match(directoryFile.suggestedFilename(),/^burimunsi-members-[a-f0-9]{12}\.csv$/);
  assert(directoryCsv.includes(fixtureMember.public_id) && directoryCsv.includes(fixtureInactiveMember.public_id));
  assert(!directoryCsv.includes(fixtureMember.id));
  const refreshedRoster = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname === '/api/admin/core/members' &&
      url.searchParams.get('directory') === 'roster' && url.searchParams.get('window') === '1' && url.searchParams.get('limit') === '25' && response.ok();
  });
  await page.getByRole('button', {name: 'Refresh Members', exact: true}).click();
  await refreshedRoster;
  await inactiveRow.getByRole('cell', {name: 'Inactive', exact:true}).waitFor();
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('status'), 'inactive');
  const scopedDetail = member => page.waitForResponse(response => response.url() === origin + '/api/admin/operations/members/' + member.id + '?include=statement' && response.ok());
  await Promise.all([scopedDetail(fixtureInactiveMember), inactiveRow.getByRole('button', {name:'View ' + fixtureInactiveMember.public_id}).click()]);
  await page.getByRole('heading', {name: 'Record details',exact:true}).waitFor();
  await page.getByText('Mobile number', {exact: true}).locator('+ dd').waitFor();
  const contactLabels = await page.locator('main dl dt').allTextContents();
  assert.deepEqual(contactLabels.filter(name => /number|phone|WhatsApp/i.test(name)), ['Mobile number']);
  assert.equal(await page.getByText('Status', {exact:true}).locator('+ dd').textContent(), 'Inactive');
  await page.getByRole('button', {name:'Back to members',exact:true}).click();
  await filterMemberStatus.click();
  assert.equal(await memberStatus.getByRole('checkbox',{name:'Inactive',exact:true}).isChecked(),true);
  await memberStatus.getByRole('checkbox',{name:'Inactive',exact:true}).uncheck();
  await memberStatus.getByRole('checkbox',{name:'Active',exact:true}).check();
  await applyMemberStatus();
  await activeRow.waitFor();
  await searchMember('No synthetic member matches');
  await page.getByText('No matching records.', {exact: true}).waitFor();
  await searchMember(fixtureMember.display_name);
  const memberRow = activeRow;
  const memberReads = [];
  const recordMemberRead = request => {
    const url = new URL(request.url());
    if (url.origin === origin && (url.pathname === '/api/admin/operations/members/' + fixtureMember.id || url.searchParams.has('statement'))) {
      memberReads.push(url.pathname + url.search);
    }
  };
  page.on('request',recordMemberRead);
  await Promise.all([scopedDetail(fixtureMember), memberRow.getByRole('button', {name: `View ${fixtureMember.public_id}`, exact: true}).click()]);
  await page.getByRole('heading', {name: 'Record details', exact: true}).waitFor();
  await page.getByText(fixtureMember.display_name, {exact: true}).waitFor();
  assert.equal(await page.getByText('MoMo provider', {exact:true}).count(),0);
  assert.equal(await page.getByRole('button',{name:'Check person change request',exact:true}).count(),0);
  assert.equal(await page.getByRole('heading',{name:'Memberships',exact:true}).count(),0);
  const statement = page.getByRole('table',{name:'Member transactions',exact:true});
  await statement.getByRole('row').filter({hasText:'STATEMENT-01'}).waitFor();
  assert.equal(await page.getByText('Closing balance',{exact:true}).locator('+ dd').textContent(),'RWF 4,000');
  const nextStatementPage = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.origin === origin && url.pathname === '/api/admin/burimunsi/payments' && url.searchParams.get('statement') === '1' &&
      url.searchParams.get('memberId') === fixtureMember.id && url.searchParams.get('offset') === '25';
  });
  await page.getByRole('button',{name:'Next page',exact:true}).click();
  const nextStatementUrl = new URL((await nextStatementPage).url());
  assert.match(nextStatementUrl.searchParams.get('revision') ?? '',/^[a-f0-9]{64}$/);
  const lastMovement = statement.getByRole('row').filter({hasText:'STATEMENT-26'});
  await lastMovement.waitFor();
  page.off('request',recordMemberRead);
  assert.deepEqual(memberReads, ['/api/admin/operations/members/' + fixtureMember.id + '?include=statement',
    nextStatementUrl.pathname + nextStatementUrl.search]);
  assert.deepEqual((await lastMovement.getByRole('cell').allTextContents()).slice(2),['1,000','—','4,000']);
  const statementRowButton = lastMovement.getByRole('button',{name:'View transaction STATEMENT-26',exact:true});
  await statementRowButton.click();
  const transactionDetails = page.getByRole('dialog',{name:'Transaction details',exact:true});
  await transactionDetails.getByText('Debit',{exact:true}).waitFor();
  assert.equal(await transactionDetails.getByText('Running balance',{exact:true}).locator('+ dd').textContent(),'RWF 4,000');
  await page.keyboard.press('Escape');
  await transactionDetails.waitFor({state:'hidden'});
  assert.equal(await statementRowButton.evaluate(element=>document.activeElement===element),true);
  await statement.getByRole('button',{name:'Sort Balance (RWF) ascending',exact:true}).click();
  await statement.getByRole('button',{name:'Sort Balance (RWF) descending',exact:true}).click();
  const topMovement = statement.locator('tbody tr').first();
  await topMovement.getByRole('button',{name:'View transaction STATEMENT-25',exact:true}).waitFor();
  assert.deepEqual((await topMovement.getByRole('cell').allTextContents()).slice(2),['—','200','5,000']);
  await statement.getByRole('button',{name:'Filter Debit (RWF)',exact:true}).click();
  const debitFilter = page.getByRole('dialog',{name:'Filter Debit (RWF)',exact:true});
  await debitFilter.getByLabel('Minimum',{exact:true}).fill('1,000');
  await debitFilter.getByRole('button',{name:'Apply filter',exact:true}).click();
  await lastMovement.waitFor();
  await statement.getByRole('row').filter({hasText:'STATEMENT-25'}).waitFor({state:'hidden'});
  assert.deepEqual((await lastMovement.getByRole('cell').allTextContents()).slice(2),['1,000','—','4,000']);
  const statementDownload = page.waitForEvent('download');
  await page.getByRole('button',{name:'Download statement',exact:true}).click();
  const downloadedStatement = await statementDownload;
  assert.match(downloadedStatement.suggestedFilename(),/^burimunsi-member-100000000001-[a-f0-9]{12}\.csv$/);
  const exportedStatement = await readFile(await downloadedStatement.path(),'utf8');
  assert.match(exportedStatement,/Membership record number,"100000000001"/);
  assert.match(exportedStatement,/Statement revision,"[a-f0-9]{64}"/);
  assert.match(exportedStatement,/STATEMENT-01/);
  assert.match(exportedStatement,/STATEMENT-26/);
  assert.match(exportedStatement,/Closing balance[^\r\n]*4000/);
  await page.setViewportSize({width:320,height:720});
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('link', {name:/Open member statement/}).click();
  await page.getByRole('heading',{name:'Member statement',exact:true}).waitFor();
  await statement.getByRole('row').filter({hasText:'STATEMENT-01'}).waitFor();
  for (const width of [320, 360, 1440]) {
    await page.setViewportSize({width, height: 800});
    const datesFit = await statement.locator('.statement-local-time, .statement-source-time').evaluateAll(times => times.length > 0 && times.every(time => {
      const range = document.createRange();
      range.selectNodeContents(time);
      const cell = time.closest('td').getBoundingClientRect();
      return [...range.getClientRects()].every(rect => rect.right <= cell.right + 1 && rect.left >= cell.left - 1);
    }));
    assert(datesFit, `Dates overlap adjacent statement cells at ${width}px`);
  }
  await page.getByRole('button',{name:'Back to member',exact:true}).click();
  await page.getByRole('heading',{name:'Record details',exact:true}).waitFor();
  await page.setViewportSize({width:1440,height:900});
  await page.getByRole('button', {name: 'Back to members', exact: true}).click();
  assert.equal(await memberSearch.inputValue(), fixtureMember.display_name);
  const personBookmark = new URLSearchParams({search: fixtureMember.display_name, status:'active', sort: 'public_id_asc'});
  await page.goto(origin + '/#/admin/users?' + personBookmark);
  await page.waitForURL(url => url.hash === '#/admin/members?' + personBookmark);
  await page.getByRole('row').filter({hasText: fixtureMember.display_name}).waitFor();
  assert.equal(await memberSearch.inputValue(), fixtureMember.display_name);

  await page.getByRole('link',{name:'Add member',exact:true}).click();
  const memberMethods = page.getByRole('dialog',{name:'Add member',exact:true}).getByRole('list',{name:'Enrollment methods',exact:true});
  await memberMethods.waitFor();
  assert.deepEqual(await memberMethods.getByRole('button').allTextContents(),
    ['Suggested from MoMo','Add manually','Import member list']);
  const [rosterChooser] = await Promise.all([page.waitForEvent('filechooser'),
    memberMethods.getByRole('button',{name:'Import member list',exact:true}).click()]);
  assert.equal(rosterChooser.isMultiple(),false);
  const rosterFile = page.getByLabel('Roster file',{exact:true});
  await rosterFile.waitFor();
  assert.equal(await page.locator('main input[type="file"]').count(),1);
  assert.equal(await rosterFile.getAttribute('capture'),null);
  const rosterFormats = (await rosterFile.getAttribute('accept')).toLowerCase();
  assert.match(rosterFormats,/csv/);
  assert.match(rosterFormats,/image\/png|\.png/);
  await verifyRosterImages(page,root,origin);
  await verifyTwoEmptyStatements(page,origin);
  await verifyContinuedAllocation(page,origin);

  await nav.getByRole('link', {name: 'Payments', exact: true}).click();
  await page.getByRole('button', {name: 'Filter FT reference', exact: true}).click();
  const paymentFilter = page.getByRole('dialog', {name: 'Filter FT reference', exact: true});
  await paymentFilter.getByRole('searchbox', {name:'Contains', exact:true}).fill(fixturePayment.ftId);
  await paymentFilter.getByRole('button', {name:'Apply filter', exact:true}).click();
  assert.equal(await page.getByRole('button', {name: fixtureOutgoingPayment.ftId, exact:true}).count(), 0);
  const linkedSmsReads = [];
  const captureLinkedSms = request => {
    const url=new URL(request.url());
    if (url.origin===origin && (url.pathname.includes('/sms-evidence') || url.pathname.startsWith('/api/admin/momo/observations'))) {
      linkedSmsReads.push([request.method(),url.pathname,url.search,request.headers()['x-collect-review-reason'] ?? null]);
    }
  };
  page.on('request',captureLinkedSms);
  await paymentRow(fixturePayment).getByRole('button', {name: 'Review linked SMS', exact: true}).click();
  const paymentDetail = page.getByRole('region', {name: 'Payment details', exact: true});
  await paymentDetail.getByRole('region', {name:'Original SMS', exact:true}).getByText(fixtureOriginalSms, {exact:true}).waitFor();
  assert.equal(await paymentDetail.evaluate(detail => document.getElementById(detail.getAttribute('aria-describedby'))?.textContent),fixturePayment.ftId);
  assert.equal(await paymentDetail.getByRole('heading',{name:'Original SMS',exact:true}).count(),1);
  assert.equal(await paymentDetail.getByText(fixturePayment.ftId,{exact:true}).count(),0);
  page.off('request',captureLinkedSms);
  assert.deepEqual(linkedSmsReads,[['GET','/api/admin/burimunsi/payments/'+fixturePayment.id+'/sms-evidence','',null],
    ['GET','/api/admin/momo/observations/'+fixtureSmsEvidenceId+'/content','?collectionId='+fixturePayment.groupId,'View SMS from payment details']]);
  assert.equal(await paymentDetail.getByRole('textbox').count(),0);

  assert.equal(await paymentDetail.getByText('Unallocated', {exact:true}).count(),0);
  await paymentRow(fixturePayment).getByTitle('Unallocated',{exact:true}).waitFor();
  await paymentDetail.getByRole('button', {name: 'Close', exact: true}).click();
  await paymentDetail.waitFor({state: 'hidden'});
  assert(await paymentRow(fixturePayment).getByRole('button',{name:'Review linked SMS',exact:true}).evaluate(button=>button===document.activeElement));
  await page.getByRole('button', {name: 'Clear all filters', exact: true}).click();
  await paymentRow(fixtureOutgoingPayment).getByRole('button', {name: fixtureOutgoingPayment.ftId, exact: true}).click();
  await page.waitForFunction(reference => {
    const detail=document.querySelector('[aria-label="Payment details"]');
    return detail && document.getElementById(detail.getAttribute('aria-describedby'))?.textContent===reference;
  },fixtureOutgoingPayment.ftId);
  assert.equal(await paymentDetail.getByText(fixtureOutgoingPayment.ftId, {exact: true}).count(),0);
  assert.equal(await paymentDetail.getByText('RWF 5,000', {exact: true}).count(),0);
  await paymentRow(fixtureOutgoingPayment).getByText('5,000',{exact:true}).waitFor();
  assert.equal(await paymentDetail.getByRole('region', {name:'Original SMS', exact:true}).count(), 0);
  assert.equal(await paymentDetail.getByText(fixtureOriginalSms,{exact:true}).count(),0);
  assert.equal(await paymentDetail.getByText(fixtureSmsEvidenceId, {exact: true}).count(), 0);
  await page.setViewportSize({width: 320, height: 640});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await paymentDetail.getByRole('button', {name: 'Close', exact: true}).click();
  await page.setViewportSize({width: 1440, height: 900});
  await nav.getByRole('link', {name: 'Home', exact: true}).click();
  await overview.waitFor();

  const receipts = requestUrl => requestUrl.origin === origin && requestUrl.pathname === '/api/admin/momo/observations' &&
    requestUrl.searchParams.get('limit') === '25';
  await desktop.context.route(receipts, route => route.fulfill({
    status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'service_unavailable' } }),
  }), { times: 1 });
  assert.equal(await nav.getByRole('link', {name: 'SMS receipts', exact: true}).count(), 0);
  const failedReceipts = page.waitForResponse(response => receipts(new URL(response.url())) && response.status() === 503);
  await page.goto(origin + '/#/admin/sms-receipts');
  await page.waitForURL(url => url.hash === '#/admin/payments?view=sms');
  await page.getByRole('heading', { name: 'Payments', level: 1, exact: true }).waitFor();
  await failedReceipts;
  const retriedReceipts = page.waitForResponse(response => {
    const url = new URL(response.url());
    return receipts(url) && url.searchParams.get('collectionId') === fixturePayment.groupId &&
      url.searchParams.get('includeProcessing') === '1' && response.ok();
  });
  await receiptInbox.getByRole('button', {name: 'Try again', exact: true}).click();
  await retriedReceipts;
  const receiptRow = observationTable.getByRole('row').nth(1);
  await receiptRow.waitFor();
  const receiptCells = receiptRow.getByRole('cell');
  assert.match(await receiptCells.nth(1).innerText(), /\bParsed\b/);
  assert.equal(await observationTable.getByRole('columnheader', {name: 'Payment reference', exact: true}).count(), 0);
  await observationTable.getByRole('columnheader', {name: 'Payer SMS', exact: true}).waitFor();
  const receiptHeadings = await observationTable.getByRole('columnheader').allTextContents();
  const payerSmsCell = receiptCells.nth(receiptHeadings.indexOf('Payer SMS'));
  await payerSmsCell.filter({hasText: 'No receipt recorded'}).waitFor();
  await desktop.context.route(receipts, async route => {
    const response = await route.fetch();
    const pageData = await response.json();
    const [first, ...rest] = pageData.items;
    await route.fulfill({response, json: {...pageData, items: [{...first, payerStatus: 'delivered'}, ...rest]}});
  }, {times: 1});
  await receiptInbox.getByRole('button', {name: 'Refresh receiver', exact: true}).click();
  await payerSmsCell.filter({hasText: 'Reported delivered'}).waitFor();
  await page.setViewportSize({width: 320, height: 768});
  assert.equal(await receiptRow.evaluate((row) => getComputedStyle(row).display), 'grid');
  assert.match(await payerSmsCell.innerText(), /Payer SMS\s+Reported delivered/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({width: 1440, height: 900});
  await page.goBack();
  await overview.waitFor();

  const phoneTeamChecks = await qualifyPhoneTeam({admin: page, origin, open, legacySessions});
  const desktopShortcutChecks = await qualifyDesktopShortcuts({origin, open, staffPin: '7391'});
  const authorityChecks = [
    ...await qualifyPaymentAuthority({origin, open, staffPin:'7391'}),
    ...await qualifyPaymentAuthority({origin, open, staffPin:'7391', installed:true}),
  ];

  const recovery = await open({ width: 1440, height: 900 }, 'block');
  await recovery.context.addCookies(cookies);
  const sessionPage = recovery.page;
  let nextSession = 'default';
  let expiresAt;
  await recovery.context.route(sessionApi, async route => {
    const mode = nextSession;
    nextSession = 'default';
    if (mode === 'default') return route.fallback();
    if (mode === 'unavailable') return route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } });
    const response = await route.fetch({maxRedirects: 0});
    const body = await response.json();
    if (mode === 'capture-expiry') {
      // Chromium can release the previous document's response body on navigation.
      expiresAt = body.expiresAt;
      return route.fulfill({response});
    }
    // The role and grants alone cannot establish the current Admin's scope.
    return route.fulfill({ response, json: { ...body, adminIdentity: null } });
  });
  const protectedReads = [];
  sessionPage.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/admin/burimunsi/') || ['/api/admin/momo/native-setup', '/api/admin/team/accounts'].includes(pathname)) protectedReads.push(pathname);
  });

  await sessionPage.goto(origin + '/admin/security/authenticator?' + new URLSearchParams({ returnTo: '/admin/burimunsi?draft=private' }));
  await sessionPage.getByRole('heading', { name: 'BuriMunsi access' }).waitFor();
  const loadAccess = sessionPage.getByRole('button', { name: 'Load BuriMunsi access', exact: true });
  await loadAccess.waitFor();
  assert.equal(new URL(sessionPage.url()).hash, '#/admin/burimunsi');

  nextSession = 'unattested';
  await sessionPage.reload();
  await sessionPage.getByRole('heading', { name: 'Access unavailable' }).waitFor();
  assert.equal(await loadAccess.count(), 0);

  nextSession = 'unavailable';
  await sessionPage.reload();
  await sessionPage.getByRole('heading', { name: 'Workspace unavailable' }).waitFor();
  assert.equal(await sessionPage.getByRole('heading', { name: 'BuriMunsi access' }).count(), 0);
  await sessionPage.getByRole('button', { name: 'Try again' }).click();
  await loadAccess.waitFor();

  nextSession = 'capture-expiry';
  const sessionRead = sessionPage.waitForResponse(response => sessionApi(new URL(response.url())) && response.request().method() === 'GET');
  await sessionPage.goto(origin + '/admin/licenses');
  assert.equal((await sessionRead).status(), 200);
  assert.ok(Number.isFinite(Date.parse(expiresAt)), 'The fixture session must supply its expiry.');
  await sessionPage.getByRole('heading', { name: 'Open-source licenses' }).waitFor();
  // Advance only wall time, as on tab resume before the browser runs due timers.
  await sessionPage.clock.setSystemTime(new Date(Date.parse(expiresAt) + 1));
  await sessionPage.getByRole('button', {name: /^Account:/}).click();
  await sessionPage.getByRole('link', {name: 'Team', exact: true}).click();
  await sessionPage.getByRole('heading', { name: 'Welcome to BuriMunsi' }).waitFor();
  assert.equal(new URL(sessionPage.url()).hash, '#/admin/login?returnTo=%2Fadmin%2Fadmin-users');
  await sessionPage.goBack();
  await sessionPage.waitForURL(url => url.hash === '#/admin/login?returnTo=%2Fadmin%2Flicenses');
  assert.equal(await sessionPage.getByRole('heading', { name: 'Open-source licenses' }).count(), 0);
  assert.deepEqual(protectedReads, []);
  await recovery.context.close();

  const mobile = await open({ width: 390, height: 844 }, 'block');
  await mobile.page.goto(origin + '/admin/sms-receipts');
  await mobile.page.getByRole('heading', { name: 'Welcome to BuriMunsi' }).waitFor();
  assert(!decodeURIComponent(mobile.page.url()).includes('780000001'));
  assert.equal(await mobile.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await mobile.page.getByRole('heading', { name: 'Payments' }).count(), 0);

  await mobile.context.addCookies(cookies);
  await mobile.page.goto(origin + '/admin/sms-receipts');
  await mobile.page.getByRole('heading', { name: 'M-Money SMS', level: 2, exact: true }).waitFor();
  const openNavigation = mobile.page.getByRole('button', { name: 'Open navigation' });
  const closeNavigation = mobile.page.getByRole('button', { name: 'Close navigation' });
  await openNavigation.click();
  await closeNavigation.waitFor();
  assert.equal(await closeNavigation.evaluate(button => document.activeElement === button), true);
  assert.equal(await mobile.page.locator('.admin-main-column').evaluate(column => column.inert), true,
    'Background controls should be inert while the drawer is open.');
  await mobile.page.keyboard.press('Control+k');
  assert.equal(await closeNavigation.evaluate(button => document.activeElement === button), true);
  await mobile.page.keyboard.press('Escape');
  await openNavigation.waitFor();
  assert.equal(await openNavigation.evaluate(button => document.activeElement === button), true);
  await openNavigation.click();
  await mobile.page.setViewportSize({ width: 1024, height: 844 });
  await mobile.page.waitForFunction(() => !document.querySelector('.admin-main-column').inert);
  await mobile.page.getByRole('main').waitFor();
  await mobile.context.close();

  // The tablet layout should keep the working surfaces usable without opening
  // any shared Collect reconciliation or financial-write routes.
  const tablet = await open({width:820,height:1180},'block');
  await tablet.context.addCookies(cookies);
  try {
    for(const [entry,name] of [['/admin','Home'],['/admin/members','Members'],['/admin/payments','Payments'],
        ['/admin/sms-receipts','M-Money SMS'],['/admin/admin-users','Team access'],['/admin/security','Account security']]){
      await tablet.page.goto(origin+entry);
      await tablet.page.getByRole('heading',{name,exact:true}).first().waitFor();
      assert(await tablet.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),entry);
    }
    await tablet.page.goto(origin+'/admin/reconciliations');
    await tablet.page.getByRole('heading',{name:'Access unavailable',exact:true}).waitFor();
  } finally {await tablet.context.close();}

  await page.getByRole('button', { name: /^Account:/ }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('heading', { name: 'Welcome to BuriMunsi' }).waitFor();
  assert(!(await desktop.context.cookies(origin)).some(cookie => cookie.name === 'collect_fixture_session'));

  // Exercise the installed worker in a separate browser context.
  const pwa = await open({ width: 1280, height: 800 }, 'allow');
  await pwa.page.goto(origin + '/');
  await pwa.page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.active?.state === 'activated');
  // A first install waits for an existing tab to close. Reopen the app under
  // the installed scope, then require the worker to serve a bookmarked URL
  // with the browser offline.
  await pwa.page.close();
  const reopened = await pwa.context.newPage();
  reopened.on('pageerror', error => pageErrors.push(error.message));
  await reopened.goto(origin + '/?reopen=online');
  await reopened.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  // The first reopened document can begin loading while activation propagates.
  // A regular navigation from that document must enter the installed scope.
  if (!await reopened.evaluate(() => Boolean(navigator.serviceWorker.controller))) {
    const controlledNavigation = reopened.waitForNavigation();
    await reopened.evaluate(next => location.assign(next), origin + '/?resume=fixture');
    await controlledNavigation;
  }
  await reopened.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
  await pwa.context.setOffline(true);
  const offline = await reopened.goto(origin + '/admin?reopen=fixture');
  assert(offline?.fromServiceWorker() && offline.status() === 200, 'The installed worker must serve the offline bookmark.');
  await reopened.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
  const cachedPaths = await reopened.evaluate(async () => {
    const names = await caches.keys();
    const requests = (await Promise.all(names.map(async name => (await caches.open(name)).keys()))).flat();
    return requests.map(request => new URL(request.url).pathname);
  });
  assert(cachedPaths.some(path => /^\/_build\/[0-9a-f]{64}\/assets\/admin-entry\.js$/.test(path)));
  assert(cachedPaths.every(path => path.startsWith('/_build/') || ['/', '/manifest.json', '/version.json'].includes(path)));
  await reopened.getByText('You’re offline.', {exact: true}).waitFor();
  const restored = reopened.waitForResponse(response => sessionApi(new URL(response.url())) && response.status() === 200);
  await pwa.context.setOffline(false);
  await restored;
  await reopened.getByRole('heading', {name: 'Welcome to BuriMunsi'}).waitFor();
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(denied, []);
  assert.deepEqual(unexpectedAuth, []);
  assert.deepEqual(incorrectIdentityHeaders, []);
  const checks = ['visible_financial_labels_320_1280','static_roster_and_multiframe_refusal_before_upload','distinct_empty_member_statement_downloads','continued_same_name_allocation_lookup','allocated_payment_payer_and_member_delivery_status','full_directory_export_from_filtered_view','missing_react_entry_retains_readable_static_notice', 'healthy_react_mount_replaces_static_notice', 'obsolete_password_route_returns_to_phone_sign_in', 'phone_passcode_sign_in_and_httponly_cookie', 'sign_in_with_expected_session_request_count', 'verification_with_expected_session_request_count', 'reload_restores_session', 'home_has_no_sms_status_and_retired_admin_pages_return_home', 'long_home_member_names_truncate_with_full_text', 'home_loading_follows_the_request_and_respects_motion_preference', 'retired_passcode_bookmark_returns_to_overview', 'three_daily_links_and_no_redundant_sidebar_search', 'canonical_payment_direction_filter_and_clear', 'inline_inbox_preserves_financial_table_and_390px_scroll', 'protected_sms_deep_link', 'filtered_member_detail_and_return', 'single_mobile_number_in_member_roster_and_detail', 'member_refresh_preserves_filter_and_rows', 'inline_member_statement_pinned_revision_full_balance_and_320px_reflow', 'payment_expansion_shows_authorized_original_sms', 'payment_without_source_and_320px_reflow', 'sms_read_failure_retry',
      'signed_out_privacy_and_deletion_link_preserves_form', 'signed_in_account_opens_privacy_and_deletion',
      'payer_sms_empty_and_reported_delivered', 'compact_receipt_cards', 'browser_back_restores_overview', 'fresh_mobile_deep_link_requires_sign_in',
      'retired_authenticator_bookmark_preserves_safe_destination', 'missing_scoped_admin_identity_removes_controls', 'session_failure_and_recovery_require_server_authority', 'expired_request_and_history_return_require_sign_in',
      'mobile_drawer_traps_and_restores_focus_and_reflows', 'tablet_core_routes_fit_viewport_and_collect_reconciliation_stays_closed', 'sign_out_clears_fixture_cookie', 'installed_worker_caches_static_files_only', ...phoneTeamChecks, ...desktopShortcutChecks, ...authorityChecks, 'no_unexpected_auth_request', 'identity_version_only_on_session_exchanges'];
  checks.push('offline_reopen_and_session_recovery');
  if (!legacySessions) checks.push('desktop_install_standalone_shortcuts_draft_and_window_title');
  console.log(JSON.stringify({status: 'pass', environment: 'synthetic_loopback', origin, count: checks.length, checks,
    sessionExchange: {mode: legacySessions ? 'legacy' : 'negotiated', signInRequests: loginRequests.length, verificationRequests: verificationRequests.length}}, null, 2));
} finally {
  await browser?.close();
  if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
  await exited;
}
