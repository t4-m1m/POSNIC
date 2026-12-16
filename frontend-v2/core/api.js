const DEFAULT_TIMEOUT=8000;
let csrfToken='';
const SAFE_METHODS=new Set(['GET','HEAD','OPTIONS']);
export async function api(path,{method='GET',body,timeout=DEFAULT_TIMEOUT,headers={}}={}) {
 const requestMethod=String(method||'GET').toUpperCase();
 const requestHeaders={Accept:'application/json',...(body!==undefined?{'Content-Type':'application/json'}:{}),...(!SAFE_METHODS.has(requestMethod)&&csrfToken?{'X-XSRF-TOKEN':csrfToken}:{}),...headers};
 const controller=new AbortController();const routePath=String(path||'').replace(/^\/?api\//,'');const requestTimeout=/^copilot\/test$/.test(routePath)?Math.max(timeout,45000):/^settings\/copilot$/.test(routePath)?Math.max(timeout,20000):/^copilot\/ask$/.test(routePath)?Math.max(timeout,35000):/^whatsapp\/(?:getStatus|getQRCode|initialize)$/.test(routePath)?Math.max(timeout,20000):/^whatsapp\/(?:sendMessage|send-receipt|send-document)$/.test(routePath)?Math.max(timeout,45000):/^whatsapp\/connect-pairing-code$/.test(routePath)?Math.max(timeout,35000):timeout;const timer=setTimeout(()=>controller.abort(),requestTimeout);
 try {
  const response=await fetch(path.startsWith('/api/')?path:'/api/'+path,{method:requestMethod,credentials:'same-origin',cache:'no-store',headers:requestHeaders,body:body===undefined?undefined:JSON.stringify(body),signal:controller.signal});
  const nextCsrf=response.headers.get('X-CSRF-TOKEN');if(nextCsrf)csrfToken=nextCsrf;
  const type=response.headers.get('content-type')||'';const payload=type.includes('json')?await response.json():await response.text();
  if(!response.ok||payload?.type==='error'||payload?.success===false||payload?.status===false)throw new Error(payload?.message||payload?.error?.message||response.statusText||'Erreur API');
  return payload?.data!==undefined?payload.data:payload;
 } catch(error){if(error.name==='AbortError')throw new Error('Le serveur ne répond pas après '+Math.round(requestTimeout/1000)+' s.');throw error;}finally{clearTimeout(timer);}
}
export const get=(path,params={})=>api(path+(Object.keys(params).length?'?'+new URLSearchParams(params):''));
export const post=(path,body)=>api(path,{method:'POST',body});
export const put=(path,body)=>api(path,{method:'PUT',body});
export const patch=(path,body)=>api(path,{method:'PATCH',body});
export const del=(path,body)=>api(path,{method:'DELETE',body});

// Independent admin-record CRUD contract: POST creates; PUT updates an existing ID.
// The editor never falls back to the legacy HR/user save endpoints.
export async function persistAdminRecord(kind,id,body){
 const resource=String(kind||'').trim().toLowerCase();
 if(!['vendor','employee','user'].includes(resource))throw new Error('Type de fiche administrative invalide.');
 const recordId=String(id||body?.id||'').trim();
 const payload={...(body||{})};
 delete payload.id;
 const path='admin-record-crud/'+resource+(recordId?'/'+encodeURIComponent(recordId):'');
 const result=await api(path,{method:recordId?'PUT':'POST',body:payload,timeout:12000});
 const record=result?.record||result?.data||result;
 const savedId=String(record?._id||record?.id||result?.id||'').trim();
 if(!savedId)throw new Error(result?.message||'Le serveur n’a pas confirmé la sauvegarde en base.');
 return record;
}
