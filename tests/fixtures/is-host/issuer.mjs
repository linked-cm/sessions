import {createServer} from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {generateKeyPair,exportJWK,calculateJwkThumbprint,SignJWT} from 'jose';
export async function startIssuer(port){
 const issuer=`http://127.0.0.1:${port}`;
 const signing=await generateKeyPair('ES256'),proof=await generateKeyPair('ES256');
 const jwk={...await exportJWK(signing.publicKey),kid:'owned-fixture',alg:'ES256',use:'sig'};
 const proofJwk=await exportJWK(proof.publicKey),jkt=await calculateJwkThumbprint(proofJwk);
 const server=createServer((req,res)=>{
  if(req.url==='/.well-known/openid-configuration'){res.setHeader('content-type','application/json');res.end(JSON.stringify({issuer,jwks_uri:issuer+'/jwks'}));}
  else if(req.url==='/jwks'){res.setHeader('content-type','application/json');res.end(JSON.stringify({keys:[jwk]}));}
  else if(['/organizer','/foreign','/participant','/worker'].includes(req.url)){res.setHeader('content-type','text/turtle');res.end(`<${issuer}${req.url}> <http://www.w3.org/ns/solid/terms#oidcIssuer> <${issuer}> .`);}
  else{res.writeHead(404);res.end();}
 });await new Promise((yes,no)=>{server.once('error',no);server.listen(port,'127.0.0.1',yes);});
 return {issuer,async headers(url,body,{actor='organizer',client='fixture-client',ttl=60,proofUrl=url,method='POST'}={}){
  const now=Math.floor(Date.now()/1000),webId=issuer+'/'+actor;
  const accessToken=await new SignJWT({webid:webId,client_id:client,cnf:{jkt}}).setProtectedHeader({alg:'ES256',typ:'at+jwt',kid:jwk.kid}).setIssuer(issuer).setAudience('solid').setIssuedAt(now).setExpirationTime(now+ttl).sign(signing.privateKey);
  const dpop=await new SignJWT({htu:proofUrl,htm:method,jti:randomUUID(),iat:now,ath:createHash('sha256').update(accessToken).digest('base64url')}).setProtectedHeader({alg:'ES256',typ:'dpop+jwt',jwk:proofJwk}).sign(proof.privateKey);
  return {headers:{'x-linked-user-token':accessToken,dpop,'content-type':'application/json'},correlation:{key:createHash('sha256').update(dpop).digest('hex'),url,method,bodySha256:createHash('sha256').update(body).digest('hex'),webId,expiresAt:Date.now()+Math.min(ttl*1000,60000)}};
 },close:()=>new Promise(r=>server.close(r))};
}
