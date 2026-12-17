import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { Miniflare } from 'miniflare';

const admin = randomUUID();
const stripe = randomUUID();
const signing = randomUUID();
const email = 'buyer@example.invalid';

function local(t, overrides = {}, outboundService = () => Response.error()) {
    const mf = new Miniflare({
        modules: true, scriptPath: 'src/worker.js', compatibilityDate: '2024-09-01',
        compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'],
        bindings: { ADMIN_TOKEN: admin, LICENSE_HMAC_KEY: signing,
            STRIPE_WEBHOOK_SECRET: stripe, ...overrides }, outboundService,
    });
    t.after(() => mf.dispose());
    const post = async (path, data, headers = {}) => {
        const response = await mf.dispatchFetch('https://worker.test/v1/' + path,
            {method: 'POST', headers, body: JSON.stringify(data)});
        return {status: response.status, headers: response.headers, ...await response.json()};
    };
    const manage = (path, data) => post('admin/' + path, data, {'X-Admin-Token': admin});
    const payment = (id, status, type = 'checkout.session.completed', session = 'cs_example', options = {}) => {
        const event = {id, type, data: {object: {id: session, payment_status: status,
            customer_email: email, metadata: {product: 'pro'}, currency:'usd', mode:'payment', amount_total:29900, ...options}}};
        const ts = Math.floor(Date.now()/1000);
        const sig = createHmac('sha256', stripe).update(ts + '.' + JSON.stringify(event)).digest('hex');
        return post('stripe_webhook', event, {'stripe-signature': 't='+ts+',v1='+sig});
    };
    return {mf, post, manage, payment};
}

test('last seat, renewal, release, reactivation and revocation', async t => {
    const {mf, post, manage} = local(t);
    const issue = await manage('issue', {email, product: 'personal', max_machines: 1});
    assert.equal(issue.ok, true, issue.message);
    const license_key = issue.license_key;
    const devices = [randomUUID(), randomUUID()].map(hwid => ({license_key, hwid}));
    const responses = await Promise.all(devices.map(d => post('activate', d)));
    assert.equal(responses.filter(r => r.ok).length, 1);
    assert.equal(responses.find(r => !r.ok).code, 'hwid_limit');
    const i = responses.findIndex(r => r.ok);
    const d = devices[i];
    const other = devices[1-i];
    const first = responses[i];
    assert.equal(first.hwid_count, 1);
    const {ok, signature, headers, ...payload} = first;
    const sorted = JSON.stringify(payload, Object.keys(payload).sort());
    assert.equal(createHmac('sha256', signing).update(sorted).digest('hex'), signature);
    const fresh = await post('heartbeat', {...d, token: first.token});
    assert.equal(fresh.ok, true);
    assert.equal((await post('run_token', {...d, token: fresh.token})).ok, true);
    assert.equal((await post('heartbeat', d)).ok, true);
    assert.equal((await post('deactivate', d)).ok, true);
    assert.equal((await post('activate', other)).ok, true);
    assert.equal((await post('activate', d)).code, 'hwid_limit');
    await post('deactivate', other);
    assert.equal((await post('activate', d)).hwid_count, 1);
    const list = await mf.dispatchFetch('https://worker.test/v1/admin/list',
        {headers: {'X-Admin-Token': admin}});
    assert.equal((await list.json()).licenses[0].active_machines, 1);
    assert.equal((await manage('revoke', {license_key})).ok, true);
    assert.equal((await post('heartbeat', d)).code, 'revoked');
    assert.equal((await manage('restore', {license_key})).ok, true);
    assert.equal((await post('account_info', {license_key})).activations.length, 0);
});

test('missing signing key does not consume a seat; independent browser origins', async t => {
    const {post, manage, mf} = local(t, {LICENSE_HMAC_KEY: ''});
    const args = {email, product: 'personal'};
    assert.equal((await manage('issue', {...args, max_machines: -1})).code, 'bad_request');
    const {license_key} = await manage('issue', args);
    assert.equal((await post('activate', {license_key, hwid: randomUUID()})).code, 'misconfigured');
    const origins = ['https://aeroopt.app', 'https://www.aeroopt.app', 'https://example.invalid'];
    const results = await Promise.all(origins.map(Origin => post('account_info', {license_key}, {Origin})));
    for (const [i, response] of results.entries()) {
        assert.equal(response.headers.get('access-control-allow-origin'), i < 2 ? origins[i] : null);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(response.activations.length, 0);
    }
});

test('delayed Stripe payment and simultaneous retries issue one license', async t => {
    const {mf, payment} = local(t);
    const db = await mf.getD1Database('DB');
    const count = () => db.prepare('SELECT count(*) FROM licenses').first('count(*)');
    assert.equal((await payment('evt_pending', 'unpaid')).ignored, true);
    assert.equal(await count(), 0);
    const results = await Promise.all(['evt_paid', 'evt_paid', 'evt_retry'].map(
        id => payment(id, 'paid', 'checkout.session.async_payment_succeeded')));
    assert.equal(results.filter(r => r.processed).length, 1);
    assert.equal(results.filter(r => r.duplicate).length, 2);
    assert.equal(await count(), 1);
    const row = await db.prepare('SELECT plan FROM licenses').first();
    assert.equal(row.plan, 'pro');
    const events = await db.prepare('SELECT payload FROM stripe_events').all();
    assert.equal(events.results.length, 3);
    assert.ok(!JSON.stringify(events.results).includes(email));
});

test('Resend retry reuses original order and delivery identity', async t => {
    const keys = [];
    const {payment, mf} = local(t, {RESEND_API_KEY: randomUUID(), RESEND_FROM: 'test@example.invalid'},
        req => {
            keys.push(req.headers.get('Idempotency-Key'));
            return new Response('{}', {status: keys.length === 1 ? 503 : 200});
        });
    assert.equal((await payment('evt_mail', 'paid')).status, 503);
    assert.equal((await payment('evt_mail', 'paid')).ok, true);
    assert.equal((await payment('evt_mail', 'paid')).duplicate, true);
    assert.deepEqual(keys, ['checkout/cs_example', 'checkout/cs_example']);
    const db = await mf.getD1Database('DB');
    assert.equal((await db.prepare('SELECT count(*) AS n FROM licenses').first()).n, 1);
});

test('legacy database excludes inactive rows and preserves previously issued orders', async t => {
    const {mf, post, payment} = local(t);
    const db = await mf.getD1Database('DB');
    await db.exec([
        'CREATE TABLE licenses(license_key TEXT PRIMARY KEY, max_machines INTEGER, note TEXT)',
        "INSERT INTO licenses VALUES ('OLD',1,'stripe:cs_example')",
        'CREATE TABLE activations(license_key TEXT, hwid TEXT, is_active INTEGER)',
        "INSERT INTO activations VALUES ('OLD','old-device',0)",
    ].join('\n'));
    const res = await post('activate', {license_key: 'OLD', hwid: randomUUID()});
    assert.equal(res.hwid_count, 1);
    assert.equal((await payment('evt_old', 'paid')).duplicate, true);
    assert.equal((await db.prepare('SELECT count(*) AS n FROM licenses').first()).n, 1);
});

test('server signatures match desktop client for all four operations', async t => {
    const {spawnSync} = await import('node:child_process');
    const {manage, post} = local(t);
    const {license_key} = await manage('issue', {email, product:'personal'});
    const device = {license_key, hwid: randomUUID()};
    const activate = await post('activate', device);
    const heartbeat = await post('heartbeat', {...device, token:activate.token});
    const run_token = await post('run_token', {...device, token:heartbeat.token});
    const deactivate = await post('deactivate', {...device, token:heartbeat.token});
    const py = spawnSync(process.env.PYTHON || 'python3', ['-c', `
import sys,json,os
sys.path.insert(0, os.environ.get("AEROOPT_CLIENT", "../desktop_client"))
from license_client.license_checker import LicenseChecker
data = json.load(sys.stdin)
client = LicenseChecker.__new__(LicenseChecker)
client._hmac_key = data.pop("signing").encode()
for route, response in data.items():
    assert response["ok"], route
    assert client._verify_response_signature(response, "/v1/"+route), route
`], {input: JSON.stringify({signing, activate, heartbeat, run_token, deactivate}), encoding:'utf8'});
    assert.equal(py.status, 0, py.stderr || String(py.error));
});

test('calendar licences keep the same key and cannot renew twice on retry', async t => {
    const {manage,post} = local(t);
    for (const [product,min,max] of [['personal_monthly',28,31],['personal_annual',365,366]]) {
        const issued = await manage('issue',{product,email});
        assert.equal(issued.ok,true,issued.message);
        const {license_key,expires_at} = issued;
        const request = {license_key,expected_expiry:expires_at};
        const renewed = await manage('renew',request);
        assert.equal(renewed.ok,true,renewed.message);
        const days = (renewed.expires_at-expires_at)/86400;
        assert.ok(days>=min && days<=max);
        assert.equal((await manage('renew',request)).code,'conflict');
        const active = await post('activate',{license_key,hwid:randomUUID()});
        assert.equal(active.expires_at,renewed.expires_at);
        assert.equal(active.hwid_max,2);
        await manage('revoke',{license_key});
        assert.equal((await manage('renew',{license_key,expected_expiry:renewed.expires_at})).ok,false);
        assert.equal((await manage('issue',{product,email,expires_in_days:0})).ok,false);
    }
});

test('UTC period ends clamp in February and preserve time', async () => {
    const {planEnd} = await import('../src/worker.js');
    const ts = date => Date.parse(date + 'T13:40:00Z') / 1000;
    assert.equal(planEnd({months:1}, ts('2028-01-31')), ts('2028-02-29'));
    assert.equal(planEnd({months:12}, ts('2028-02-29')), ts('2029-02-28'));
});

test('a five dollar payment must match the monthly product', async t => {
    const {payment,mf} = local(t);
    const buy = product => payment(randomUUID(),'paid','checkout.session.completed',randomUUID(),
        {metadata:{product},amount_total:500});
    for (const product of ['personal','pro','personal_annual',undefined]) {
        assert.equal((await buy(product)).ok,false);
    }
    assert.equal((await buy('personal_monthly')).processed,true);
    const db = await mf.getD1Database('DB');
    const rows = await db.prepare('SELECT plan, expires_at FROM licenses').all();
    assert.equal(rows.results.length,1);
    assert.equal(rows.results[0].plan,'personal_monthly');
    assert.ok(rows.results[0].expires_at > Date.now()/1000);
});

test('Ed25519 trial, signed offline state, no reset, strict expiry', async t=>{
    const {generateKeyPairSync} = await import('node:crypto');
    const {privateKey,publicKey} = generateKeyPairSync('ed25519');
    const {post,mf} = local(t,{LICENSE_HMAC_KEY:'',
        ED25519_PRIVATE_KEY:JSON.stringify(privateKey.export({format:'jwk'}))});
    const hwid = randomUUID();
    const trial = await post('trial',{hwid});
    assert.equal(trial.ok,true,trial.message);
    const {license_key,expires_at} = trial;
    assert.equal(expires_at,trial.grace_until);
    assert.ok(Math.abs(expires_at-trial.server_ts-14*86400)<5);
    assert.equal((await post('trial',{hwid})).license_key,license_key);
    assert.equal((await post('activate',{license_key,hwid:randomUUID()})).code,'trial_device');
    const heartbeat = await post('heartbeat',{license_key,hwid});
    const stale = await post('run_token',{license_key,hwid,token:trial.token});
    assert.equal(stale.code,'bad_token');
    const run_token = await post('run_token',{license_key,hwid,token:heartbeat.token});
    const deactivate = await post('deactivate',{license_key,hwid});
    const {spawnSync} = await import('node:child_process');
    const py = spawnSync(process.env.PYTHON || 'python3',['-c',`
import tempfile,sys,json,os
from unittest.mock import patch
sys.path.insert(0,os.getenv('AEROOPT_CLIENT','../desktop_client'))
from license_client.license_checker import LicenseChecker as C, LicenseStatus
data=json.load(sys.stdin)
key=data.pop('key')
stale=data.pop('stale')
with tempfile.TemporaryDirectory() as d, patch.object(C,'_compute_hwid',return_value=data['trial']['hwid']):
 C.CACHE_DIR=d
 C.STATE_FILE=d+'/test.cache'
 c=C(public_key=key)
 for path,obj in data.items():
    assert c._verify_response_signature(obj,'/v1/'+path),path
    assert not c._verify_response_signature(dict(obj,hwid='changed'),'/v1/'+path)
 c._apply_signed_state(data['trial'])
 assert C(public_key=key).bootstrap()==LicenseStatus.ACTIVE
 with patch.object(c,'_api',side_effect=[stale,data['heartbeat'],data['run_token']]) as api:
    assert c.acquire_run_token()[0]
    assert [call.args[0] for call in api.call_args_list]==['/v1/run_token','/v1/heartbeat','/v1/run_token']
    assert api.call_args.args[1]['token']==data['heartbeat']['token']
 c._proof['expires_at']+=1
 c._save_state()
 assert C(public_key=key)._status!=LicenseStatus.ACTIVE
`],{input:JSON.stringify({stale,trial,heartbeat,run_token,deactivate,
        key:publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64')}),encoding:'utf8'});
    assert.equal(py.status,0,py.stderr);
    const db = await mf.getD1Database('DB');
    await db.prepare('UPDATE licenses SET expires_at=?').bind(Math.floor(Date.now()/1000)-1).run();
    assert.equal((await post('trial',{hwid})).code,'expired');
});

test('subscriptions use paid periods, retain seats and never count retries twice',async t=>{
    const messages=[];
    const {mf,post,manage}=local(t,{STRIPE_MONTHLY_PRICE:'price_test',RESEND_API_KEY:'test',
        RESEND_FROM:'test@example.invalid'},async req=>{messages.push(await req.json());return new Response('{}')});
    const now=Math.floor(Date.now()/1000);
    const bill=async (id,month,type='invoice.paid')=>{
        const event={id:randomUUID(),type,data:{object:{id,subscription:'sub_1',customer_email:email,
            billing_reason:month===1?'subscription_create':'subscription_cycle',
            status:'paid',amount_paid:500,currency:'usd',lines:{data:[{price:{id:'price_test'},
            period:{start:now+(month-1)*30*86400,end:now+month*30*86400}}]}}}};
        const sig=createHmac('sha256',stripe).update(now+'.'+JSON.stringify(event)).digest('hex');
        return post('stripe_webhook',event,{'stripe-signature':'t='+now+',v1='+sig});
    };
    assert.equal((await bill('in1',1)).processed,true);
    const db=await mf.getD1Database('DB');
    const first=await db.prepare('SELECT * FROM licenses').first();
    const device={license_key:first.license_key,hwid:randomUUID()};
    assert.equal((await post('activate',device)).ok,true);
    assert.equal((await bill('in2',2)).processed,true);
    assert.equal((await bill('in1',1)).duplicate,true);
    assert.equal((await bill('in3',3,'invoice.payment_failed')).ignored,true);
    assert.equal((await post('heartbeat',device)).expires_at,now+60*86400);
    assert.equal(messages.length,1);
    const stats=await manage('dashboard',{plan:'personal_monthly',machines:3,enabled:false});
    assert.equal(stats.total,1000);
    assert.equal(stats.users,1);
    assert.equal(stats.active_keys,1);
    assert.equal((await manage('issue',{email,product:'personal_monthly'})).code,'disabled');
    assert.equal((await bill('in3',3)).processed,true);
    assert.equal((await post('heartbeat',device)).hwid_max,2);
    assert.equal((await post('admin/dashboard',{})).status,401);
});

test('scheduled reminders at 7, 3, 1 days are idempotent',async t=>{
    const messages=[];
    const {mf,manage}=local(t,{RESEND_API_KEY:'test',RESEND_FROM:email},async req=>{
        messages.push(await req.json());return new Response('{}')});
    await manage('issue',{email,product:'personal_monthly'});
    const db=await mf.getD1Database('DB');
    const worker=await mf.getWorker();
    messages.length=0;
    const baseTime=Math.floor(Date.now()/1000);
    for(const n of [8,7,7,4,3,3,2,1,1,0]){
        await db.prepare('UPDATE licenses SET expires_at=?').bind(baseTime+n*86400-60).run();
        await worker.scheduled({cron:'*/15 * * * *'});
    }
    assert.equal(messages.length,3);
});

test('build pin endpoint signs its public key only',async t=>{
    const {generateKeyPairSync,verify}=await import('node:crypto');
    const {privateKey, publicKey}=generateKeyPairSync('ed25519');
    const {mf}=local(t,{ED25519_PRIVATE_KEY:JSON.stringify(privateKey.export({format:'jwk'}))});
    const result=await (await mf.dispatchFetch('https://worker.test/v1/public_key')).json();
    const {algorithm,public_key,signature}=result;
    assert.deepEqual(Object.keys(result).sort(),['algorithm','ok','public_key','server_ts','signature']);
    assert.equal(public_key,publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64'));
    assert.ok(verify(null,Buffer.from(JSON.stringify({algorithm,public_key})),publicKey,Buffer.from(signature,'base64')));
    const empty=local(t);
    assert.equal((await empty.mf.dispatchFetch('https://worker.test/v1/public_key')).status,503);
});

for (const [name, columns] of [
    ['original', "product TEXT NOT NULL DEFAULT 'personal', issued_at INTEGER NOT NULL, max_hwid_count INTEGER NOT NULL DEFAULT 2, email TEXT NOT NULL"],
    ['restricted', "plan TEXT NOT NULL CHECK(plan IN ('personal','pro','trial','edu')), max_machines INTEGER NOT NULL"],
]) test('annual license on '+name+' D1 schema', async t => {
    const {mf,manage,post} = local(t);
    const db = await mf.getD1Database('DB');
    await db.prepare('CREATE TABLE licenses(license_key TEXT PRIMARY KEY, '+columns+')').run();
    const product = 'personal_annual';
    const issued = await manage('issue',{email,product,max_machines:3});
    assert.equal(issued.ok,true,issued.message);
    const {license_key,expires_at} = issued;
    assert.ok(expires_at > Date.now()/1000 + 364*86400);
    const activated = await post('activate',{license_key,hwid:randomUUID()});
    assert.equal(activated.product,product);
    assert.equal(activated.expires_at,expires_at);
    const list = await mf.dispatchFetch('https://worker.test/v1/admin/list?product='+product,
        {headers:{'X-Admin-Token':admin}});
    assert.equal((await list.json()).licenses[0].product, product);
    if (name==='original') {
        const row = await db.prepare('SELECT * FROM licenses').first();
        assert.equal(row.max_hwid_count,3);
        assert.ok(row.issued_at>0);
    }
    const renewed = await manage('renew',{license_key,expected_expiry:expires_at});
    assert.ok(renewed.expires_at > expires_at + 364*86400);
});

test('unexpected required column is identified without disclosing customer data', async t => {
    const {mf,manage} = local(t);
    const db = await mf.getD1Database('DB');
    await db.prepare('CREATE TABLE licenses(license_key TEXT PRIMARY KEY, extra_required TEXT NOT NULL)').run();
    const result = await manage('issue',{email,product:'personal_annual'});
    assert.equal(result.code,'db_required');
    assert.match(result.message,/licenses\.extra_required/);
    assert.ok(!result.message.includes(email));
    assert.equal((await db.prepare('SELECT count(*) AS n FROM licenses').first()).n,0);
});
