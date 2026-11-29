#!/usr/bin/env python3
"""Derive the postfiatl1v2 ML-DSA master seed from a 24-word Task Node seed (unified BIP-39 KDF v1).
Checks itself against a published test vector, then writes the seed to a 0600 file. Prints no secret.

Usage: l1-derive-master-seed.py <mnemonic-file> <out-seed-file> [vector-json]
"""
import hashlib,json,unicodedata,sys,os
def master_seed(mnemonic, passphrase=""):
    m=unicodedata.normalize("NFKD"," ".join(mnemonic.strip().lower().split()))
    seed64=hashlib.pbkdf2_hmac("sha512",m.encode(),("mnemonic"+unicodedata.normalize("NFKD",passphrase)).encode(),2048,64)
    payload=json.dumps([seed64.hex(),"postfiat-wan-devnet-2","postfiat-controlled-testnet-v1","m/44'/1'/0'/0/0",0,0],separators=(",",":")).encode()
    return hashlib.sha3_384(b"postfiat.wallet.bip39.master_seed.v1"+b"\x00"+payload).digest()[:32].hex()
if __name__=="__main__":
    # Vector bip39-12w-empty-acct0-addr0 from tasknode-apple vectors/pq-unified-bip39-kdf.json.
    assert master_seed("abandon "*11+"about")=="07047abf396e1e7562b73d6e1795a2893f1b8140449073b158ab9cb9ab1be9df", "vector mismatch"
    print("test vector matches")
    src,out=sys.argv[1],sys.argv[2]
    fd=os.open(out,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
    os.write(fd,master_seed(open(src).read()).encode()); os.close(fd)
    print("wrote master seed file (not shown)")
