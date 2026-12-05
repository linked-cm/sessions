import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';

export interface ZoomGrant {
  accessToken:string;refreshToken:string;expiresAt:string;scopes:string[];
  accountId:string;hostUserId:string;
}
export interface ZoomPrivateKeyring {activeKeyId:string;readKey(id:string):Uint8Array}

/** Host keys stay outside the graph; ciphertext is bound to scope, purpose and record. */
export class ZoomPrivateCodec {
  constructor(readonly keyring:ZoomPrivateKeyring){}
  seal(value:unknown,aad:string):string {
    const key=this.keyring.readKey(this.keyring.activeKeyId);
    if(key.length!==32)throw new Error('Invalid session encryption key');
    const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
    cipher.setAAD(Buffer.from(aad));
    const ciphertext=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
    return JSON.stringify({v:1,key:this.keyring.activeKeyId,nonce:nonce.toString('base64'),
      ciphertext:ciphertext.toString('base64'),tag:cipher.getAuthTag().toString('base64')});
  }
  open<T>(envelope:string,aad:string):T {
    try {
      const value=JSON.parse(envelope);
      if(value.v!==1||typeof value.key!=='string')throw new Error();
      const key=this.keyring.readKey(value.key);if(key.length!==32)throw new Error();
      const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(value.nonce,'base64'),{authTagLength:16});
      decipher.setAAD(Buffer.from(aad));decipher.setAuthTag(Buffer.from(value.tag,'base64'));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(value.ciphertext,'base64')),decipher.final()]).toString('utf8')) as T;
    }catch{throw new Error('Cannot decrypt session private record');}
  }
}
