const glassThemeActivationKey='samarinapos-glass-theme-activation';
if(localStorage.getItem(glassThemeActivationKey)!=='v1'){
 localStorage.setItem('sm-theme','dark');
 localStorage.setItem(glassThemeActivationKey,'v1');
}
export const state={user:null,view:'caisse',tab:0,expanded:false,theme:localStorage.getItem('sm-theme')||'dark',baskets:[{id:1,name:'Panier 1',customer:null,items:[]}],activeBasket:1,products:[],records:[],categories:null,brands:null,brandNameIndex:{},query:'',page:1,catalogRows:null,catalogLoadedAt:0,catalogSearchTimer:null,catalogFilters:{category:'',brand:'',stock:'all',sort:''},pendingCustomerAction:null,loading:false,mobileSync:'Connexion…',connectedPhones:0,canPair:false,labelQueue:[],drawer:null,selectedLineId:null,versementDraft:null,zrDraft:null,closureDate:null,closureMonth:null,closureCalendarRows:[],salesSearch:'',salesSort:'newest',debtMinimum:0,debtAge:0,debtClientFilter:'',caisseFilter:'',caisseFilterType:''};
export const basket=()=>state.baskets.find(x=>x.id===state.activeBasket)||state.baskets[0];
export const money=n=>new Intl.NumberFormat('fr-DZ',{minimumFractionDigits:2,maximumFractionDigits:2}).format(Number(n)||0);
export const subtotal=()=>basket().items.reduce((s,x)=>s+(Number(x.selling_price)||0)*(Number(x.quantity)||1),0);
export const total=()=>Math.max(0,basket().items.reduce((sum,line)=>sum+Math.max(0,(Number(line.selling_price)||0)*(Number(line.quantity)||1)-(Number(line.discount_amount??line.discount)||0)),0)-(Number(basket().discount)||0)-(Number(basket().coupon?.discount)||0));