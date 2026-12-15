import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

function panel(listStatus, statsStatus) {
    const elements = {};
    const document = {addEventListener(){}, getElementById(id) {
        return elements[id] ??= {style:{},value:'',addEventListener(){}};
    }};
    const select = document.getElementById('f-product');
    const monthly = {value:'personal_monthly'};
    Object.assign(select,{value:monthly.value, options:[monthly,{value:'personal'}],selectedOptions:[monthly]});
    const context = {document,URLSearchParams,sessionStorage:{getItem:()=> 'dummy'},
        fetch:async url=>{
            const status=url.includes('/list') ? listStatus : statsStatus;
            return {status,json:async()=>status===200 ? {ok:true,licenses:[],total:0} :
                {ok:false,code:status===404?'not_found':'bad_admin_token'}};
        }};
    runInNewContext(readFileSync('../site/admin/admin.js','utf8'),context);
    return {load:()=>context.loadList(true),elements};
}

test('older Worker can list keys without the dashboard route',async()=>{
    const {load,elements}=panel(200,404);
    await load();
    assert.equal(elements.compat.hidden,false);
    assert.equal(elements['dashboard-extras'].hidden,true);
    assert.equal(elements['f-product'].value,'personal');
    assert.equal(elements['f-product'].options[0].disabled,true);
});

test('missing dashboard fallback cannot bypass authentication',async()=>{
    for(const codes of [[401,404],[200,403],[404,404]]) {
        const {load}=panel(...codes);
        await assert.rejects(load);
    }
});
