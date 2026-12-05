import {expect,it} from 'vitest';
import {route} from './fixtures/is-host/storage.mjs';
const credentials={username:'fixture',password:'synthetic-test-only'};
const config={host:'127.0.0.1:49381',upstream:'http://owned-fuseki:3030',datasets:[{name:'linked-zoom-test-private',credentials}]};
const base={url:'/linked-zoom-test-private/sparql',method:'POST',headers:{host:config.host,authorization:'Basic '+Buffer.from(credentials.username+':'+credentials.password).toString('base64'),'content-type':'application/sparql-query'}};
it('accepts only exact credential, dataset, path, host, method and content binding',()=>{
 expect(route(base,config)).toBe(config.upstream+base.url);
 for(const url of ['/other/sparql','/$/datasets','/linked-zoom-test-private/upload','/linked-zoom-test-private/shacl','/linked-zoom-test-private/sparql/','/linked-zoom-test-private//sparql','/linked-zoom-test-private/../sparql','/linked-zoom-test-private/%73parql','/linked-zoom-test-private/%252f','http://evil.example/linked-zoom-test-private/sparql','//evil.example/linked-zoom-test-private/sparql','/linked-zoom-test-private/sparql?update=DELETE'])expect(route({...base,url},config)).toBeNull();
 for(const headers of [{...base.headers,host:'evil.example'},{...base.headers,authorization:''},{...base.headers,'x-http-method-override':'DELETE'},{...base.headers,'content-type':'application/sparql-update'}])expect(route({...base,headers},config)).toBeNull();
 expect(route({...base,method:'DELETE'},config)).toBeNull();
 expect(route({...base,url:'/linked-zoom-test-private/update',headers:{...base.headers,'content-type':'application/sparql-update'}},config)).toBe(config.upstream+'/linked-zoom-test-private/update');
});
it('keeps stored/get read only and permits bounded graph-store method/content pairs',()=>{
 for(const endpoint of ['stored','get']){
  const get={...base,url:'/linked-zoom-test-private/'+endpoint+'?default',method:'GET'};
  expect(route(get,config)).toBe(config.upstream+get.url);
  for(const method of ['POST','PUT','DELETE'])expect(route({...get,method},config)).toBeNull();
 }
 const graph={...base,url:'/linked-zoom-test-private/data?graph=https%3A%2F%2Ffixture.example%2Fg',method:'PUT',headers:{...base.headers,'content-type':'text/turtle'}};
 expect(route(graph,config)).toBe(config.upstream+graph.url);
 expect(route({...graph,url:graph.url+'&default'},config)).toBeNull();
 expect(route({...graph,headers:{...graph.headers,'content-type':'application/sparql-update'}},config)).toBeNull();
});
