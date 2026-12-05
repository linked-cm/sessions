import ts from 'typescript';
import {readFileSync,readdirSync,existsSync} from 'node:fs';
import {dirname,resolve,relative,join} from 'node:path';
import {fileURLToPath} from 'node:url';

// Exact retired modules, not spelling heuristics: model names/IRIs remain valid.
export const retiredModules = [
 'backend/RegistrationService','backend/registration/GraphRegistrationRepository',
 'backend/providers/zoom/GraphZoomGrantStore','backend/providers/zoom/ZoomOAuth','backend/providers/zoom/ZoomWebhook',
 'backend/management/SessionManagementService','backend/management/copyOnWriteBinding','backend/management/createZoomOrganizerServices','backend/management/types',
 'backend/services/SessionSyncService','backend/services/ZoomCommandService','backend/services/ZoomBackendTasks',
 'backend/reminders/GraphReminderSource','backend/reminders/SessionReminderRules','backend/reminders/SessionReminderTasks',
 'backend/reminders/legacy/GraphReminderSource','backend/reminders/legacy/SessionReminderRules','backend/reminders/legacy/SessionReminderTasks','backend/reminders/legacy/types',
];
const retiredClientExports=new Set(['createSessionRefreshAdapter','DEFAULT_SESSION_REFRESH_INTERVAL_MS','SessionRefreshAdapter','SessionRefreshMode','SessionRefreshOptions','SessionRefreshTarget']);
const oldN = new Set(['GraphJobStore','JobSpec','JobLease','JobOutcome','LinkedGraphJobStore','GraphStoreOptions','StoredJob','DeliveryOwner','DurableAttempt','AttemptState','VerifiedDeliveryObservation','NotificationWorker','WorkerOptions','JobHandler','JobHandlerContext','JobHandlerResult','LinkedNotificationRuntime','portableJson','NotificationRuntimeOptions','DeliveryRequest']);
export function moduleEdges(text,file='probe.ts'){
 const source=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true),edges=[];
 function visit(node){
  if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node)){
   if(node.moduleSpecifier&&ts.isStringLiteral(node.moduleSpecifier)){
    const bindings=ts.isImportDeclaration(node)?node.importClause?.namedBindings:node.exportClause;
    const names=bindings&&ts.isNamedImports(bindings)||bindings&&ts.isNamedExports(bindings)?bindings.elements.map(v=>(v.propertyName??v.name).text):null;
    edges.push({specifier:node.moduleSpecifier.text,names,wide:!!bindings&&!names||ts.isExportDeclaration(node)&&!bindings,kind:ts.isImportDeclaration(node)?'import':'export'});
   }
  }else if(ts.isImportTypeNode(node)&&ts.isLiteralTypeNode(node.argument)&&ts.isStringLiteral(node.argument.literal)){
   let name=node.qualifier;while(name&&ts.isQualifiedName(name))name=name.left;
   edges.push({specifier:node.argument.literal.text,names:name&&ts.isIdentifier(name)?[name.text]:null,wide:!name,kind:'type'});
  }else if(ts.isCallExpression(node)&&node.expression.kind===ts.SyntaxKind.ImportKeyword){
   const argument=node.arguments[0];
   if(!argument||!ts.isStringLiteral(argument))throw Error('Unprovable dynamic module in '+file);
   edges.push({specifier:argument.text,names:null,wide:true,kind:'dynamic'});
  }
  ts.forEachChild(node,visit);
 }
 visit(source);return edges;
}
function localTarget(file,specifier){
 const base=resolve(dirname(file),specifier);
 const choices=/\.js$/.test(base)?[base.replace(/\.js$/,'.ts'),base.replace(/\.js$/,'.d.ts'),base]:[base,base+'.ts',base+'.d.ts',base+'.js'];
 return choices.find(existsSync);
}
export function auditText(text,file,base){
 const errors=[];
 const logicalFile=relative(base,file).replaceAll('\\','/').replace(/\.(?:d\.)?[cm]?[jt]s$/,'');
 if(logicalFile==='client/sessionRefresh'){
  const source=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
  for(const node of source.statements){
   const names=ts.isVariableStatement(node)?node.declarationList.declarations.map(d=>d.name):'name' in node?[node.name]:[];
   for(const name of names)if(name&&ts.isIdentifier(name)&&retiredClientExports.has(name.text))errors.push('Retired browser polling API: '+name.text);
  }
 }
 for(const edge of moduleEdges(text,file)){
  if(edge.specifier.startsWith('.')){
   const resolved=resolve(dirname(file),edge.specifier).replace(/\.(?:d\.)?[cm]?[jt]s$/,'');
   const logical=relative(base,resolved).replaceAll('\\','/');
   if(retiredModules.includes(logical))errors.push('Retired sessions module: '+edge.specifier);
   if(['client/index','client/sessionRefresh'].includes(logical)&&edge.names?.some(name=>retiredClientExports.has(name)))errors.push('Retired browser polling import/export: '+edge.specifier);
  }
  if(edge.specifier==='@linked.cm/notifications/runtime'&&(edge.wide||edge.names?.some(name=>oldN.has(name))))errors.push('Obsolete notifications execution import/export: '+edge.specifier);
 }
 return errors;
}
function files(directory){return readdirSync(directory,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(join(directory,e.name)):/\.(?:ts|js|mjs)$/.test(e.name)?[join(directory,e.name)]:[]);}
export function auditTree(base){
 const errors=[];let edges=0;
 for(const file of files(base)){
  const text=readFileSync(file,'utf8');edges+=moduleEdges(text,file).length;
  errors.push(...auditText(text,file,base).map(error=>relative(base,file)+': '+error));
 }
 for(const retired of retiredModules)for(const ext of ['.ts','.js','.d.ts'])if(existsSync(join(base,retired+ext)))errors.push('Retired output present: '+retired+ext);
 return {files:files(base).length,edges,errors};
}
export function ownClosure(entry){
 const visited=new Set();
 function walk(file){if(visited.has(file))return;visited.add(file);for(const edge of moduleEdges(readFileSync(file,'utf8'),file))if(edge.specifier.startsWith('.')){
   const target=localTarget(file,edge.specifier);if(!target)throw Error('Missing local module '+edge.specifier+' from '+file);walk(target);
 }}
 walk(resolve(entry));return [...visited];
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const base=resolve(process.argv[2]??'src'),result=auditTree(base);
 for(const entry of ['index','client/index'])for(const ext of ['.ts','.js','.d.ts']){
  const file=join(base,entry+ext);if(!existsSync(file))continue;
  const closure=ownClosure(file);if(closure.some(p=>relative(base,p).startsWith('backend/')))result.errors.push('Public entry reaches private backend: '+entry+ext);
 }
 console.log(JSON.stringify(result,null,2));if(result.errors.length)process.exitCode=1;
}
