import { hmac } from '@noble/hashes/hmac.js';
import { sha256 as digest } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

export const sha256=(text:string)=>bytesToHex(digest(utf8ToBytes(text)));
export const randomUUID=()=>crypto.randomUUID();
const hasher=(finish:(text:string)=>Uint8Array)=>{
  let text='';
  const self={update(value:string){text+=value;return self;},digest(){return bytesToHex(finish(text));}};
  return self;
};
export const createHash=()=>hasher(text=>digest(utf8ToBytes(text)));
export const createHmac=(...[,key]:[algorithm:string,key:string])=>hasher(text=>hmac(digest,utf8ToBytes(key),utf8ToBytes(text)));
