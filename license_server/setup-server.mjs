// Run from the license_server directory after wrangler login.
import {spawnSync} from "node:child_process";
import {createPublicKey, generateKeyPairSync, verify} from "node:crypto";
import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";

const worker = "aeroopt-license-server";
const origin = "https://aeroopt-license-server.tgmg.workers.dev";
const secret = "ED25519_PRIVATE_KEY";

function wrangler(args, {capture=false, input}={}) {
    const run = spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args], {
        encoding:"utf8", input, stdio:[input ? "pipe" : "inherit",capture ? "pipe" : "inherit","inherit"]
    });
    if (run.status !== 0) throw Error("Wrangler failed: "+args[0]);
    return run.stdout;
}

function secretNames() {
    const stdout = wrangler(["secret","list","--name",worker,"--format","json"],{capture:true});
    const rows = JSON.parse(stdout.slice(stdout.indexOf("[")));
    if (!rows.some(row=>row.name==="ADMIN_TOKEN"))
        throw Error("ADMIN_TOKEN missing. Check the Cloudflare account and Worker. Nothing was replaced.");
    return new Set(rows.map(row=>row.name));
}

function localKey() {
    const dir = join(process.env.LOCALAPPDATA || homedir(), "AeroOptSigning");
    mkdirSync(dir, {recursive:true, mode:0o700});
    const path = join(dir, "aeroopt.jwk");
    if (!existsSync(path)) {
        const {privateKey} = generateKeyPairSync("ed25519");
        writeFileSync(path,JSON.stringify(privateKey.export({format:"jwk"})),{mode:0o600,flag:"wx"});
    }
    const key = JSON.parse(readFileSync(path,"utf8"));
    if (!key.d || key.crv!=="Ed25519" || key.kty!=="OKP") throw Error("Check local key backup");
    console.log("Keep a secure private backup of",path);
    return key;
}

async function check(expected) {
    for (let n=0; n<12; n++) {
        try {
            const get = path=>fetch(origin+path,{redirect:"error", signal:AbortSignal.timeout(8000)});
            const res = await get("/v1/public_key");
            const {algorithm,public_key,signature} = await res.json();
            if (res.ok && algorithm==="Ed25519" && /^[A-Za-z0-9+/]{43}=$/.test(public_key) && signature) {
                const x=Buffer.from(public_key,"base64").toString("base64url");
                const key=createPublicKey({key:{kty:"OKP",crv:"Ed25519",x},format:"jwk"});
                const signed=verify(null,Buffer.from(JSON.stringify({algorithm,public_key})),key,
                                    Buffer.from(signature,"base64"));
                const auth=await get("/v1/admin/dashboard");
                if ((!expected || expected===x) && signed && auth.status===401 &&
                    (await auth.json()).code==="no_admin_token") return public_key;
            }
        } catch { /* Wait for deployment propagation. */ }
        await delay(3000);
    }
    throw Error("Could not verify the deployed public key and protected dashboard. Check Worker logs.");
}

const before=secretNames();
wrangler(["deploy","--name",worker,"--keep-vars"]);
let expected;
if (!before.has(secret) && !secretNames().has(secret)) {
    const key=localKey();
    expected=key.x;
    wrangler(["secret","put",secret,"--name",worker],{input:JSON.stringify(key)});
} else {
    console.log("Keeping the existing Ed25519 secret.");
}
const pin=await check(expected);
// Generated launcher is deliberately scoped to one process. Do not write
// environment variables to the registry or change another installation.
const launcher = [
    "@echo off",
    "setlocal DisableDelayedExpansion",
    'cd /d "%~dp0" || exit /b 1',
    'if not exist "AeroOpt.exe" (',
    '    echo Copy this file next to AeroOpt.exe and run it again.',
    '    pause',
    '    exit /b 1',
    ')',
    'set "AEROOPT_ED25519_PUBLIC_KEY='+pin+'"',
    'start "" "%~dp0AeroOpt.exe"',
    ''
].join("\r\n");
writeFileSync(join("..","Start_AeroOpt.cmd"),launcher,{encoding:"ascii"});
console.log("Ed25519 and /v1/admin/dashboard verified.");
