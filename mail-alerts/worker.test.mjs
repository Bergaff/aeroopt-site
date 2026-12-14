import {test} from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.mjs';

const env = {DOMAIN:'aeroopt.app', FORWARD_TO:'owner@example.org',
    TELEGRAM_BOT_TOKEN:'test', TELEGRAM_CHAT_ID:'1'};

test('forward first, send only the public address, tolerate Telegram outage', async t => {
    const events = [];
    const tasks = [];
    const msg = {to:'Sales@aeroopt.app', from:'private@example.org',
        forward: async addr => events.push(addr)};
    t.mock.method(globalThis,'fetch',async (_,req) => {
        events.push(JSON.parse(req.body));
        throw Error('offline');
    });
    const ctx = {waitUntil: promise => tasks.push(promise)};
    await worker.email(msg, env, ctx);
    await Promise.all(tasks);
    assert.deepEqual(events,[env.FORWARD_TO,{chat_id:'1',text:'Новое письмо на sales@aeroopt.app'}]);
    await worker.email({...msg,to:'sales@example.org',setReject:()=>events.push('reject')},env,ctx);
    assert.equal(events.at(-1),'reject');
    await assert.rejects(worker.email({...msg,forward:async()=>{throw Error('offline')}},env,ctx));
    assert.equal(tasks.length,1);
});
