// Run once on the owner's trusted device. No secrets go to stdout or Git.
import {generateKeyPairSync} from "node:crypto";
import {writeFileSync, existsSync} from "node:fs";
import {isAbsolute, relative, resolve, dirname} from "node:path";
import {fileURLToPath} from "node:url";

const dest = process.argv[2];
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const inside = dest && relative(repo,resolve(dest));
if (!dest || !isAbsolute(dest) || (!isAbsolute(inside) && !inside.startsWith("..")) ||
    existsSync(dest) || existsSync(dest+".pub")) {
    throw Error("Supply a new absolute file path outside this repository.");
}
const {privateKey, publicKey} = generateKeyPairSync("ed25519");
const secret = JSON.stringify(privateKey.export({format:"jwk"}));
const pin = publicKey.export({format:"der",type:"spki"}).subarray(-32).toString("base64");
writeFileSync(dest,secret,{mode:0o600,flag:"wx"});
writeFileSync(dest+".pub",pin,{mode:0o644,flag:"wx"});
console.log("Public key saved with .pub suffix. Keep the private file outside all repositories.");
