'use strict';
function statusText(value){
 if(value===null||value===undefined)return '';
 if(typeof value==='string'||typeof value==='number')return String(value);
 if(Array.isArray(value))return value.map(statusText).find(Boolean)||'';
 if(typeof value!=='object')return '';
 const nested=value.parcel||value.data||value;
 const candidates=[nested.state?.name,nested.state?.label,nested.state?.code,nested.workflowState?.name,nested.workflow_state?.name,nested.status?.name,nested.status?.label,nested.status?.code,nested.stateName,nested.state_name,nested.statusName,nested.status_name,typeof nested.state==='string'?nested.state:'',typeof nested.status==='string'?nested.status:'',nested.name,nested.code];
 return candidates.map(item=>String(item??'').trim()).find(Boolean)||'';
}
function normalizeZrDeliveryStatus(value){
 const raw=statusText(value).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
 const key=raw.replace(/[^a-z0-9]/g,'');
 if(!key)return 'EN_COURS';
 if(/cancel|canceled|cancelled|annul|clientrefus|customerrefus|refusclient/.test(key))return 'ANNULEE';
 if(/return|returned|retour|reject|rejected|refused|refuse|failedattempt/.test(key))return 'RETOUR';
 if(/paid|paidout|payout|encaiss|cashcollected|codcollected|collectedpayment/.test(key))return 'ENCAISSE';
 if(/deliver|delivered|livr|completedelivery|deliverycompleted|receivedbycustomer/.test(key))return 'LIVRE';
 return 'EN_COURS';
}
module.exports={normalizeZrDeliveryStatus,statusText};
