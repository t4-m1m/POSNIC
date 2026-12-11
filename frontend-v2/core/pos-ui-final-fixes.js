/* Remove the retired dashboard card-category picker and keep the sidebar SL monogram. */
(()=>{
 const app=document.getElementById('app');
 if(!app)return;
 const categoryLabels=['toutes les cartes','ventes','finance','stock','clients','livraison','autres'];
 function removeRetiredDashboardPicker(){
  app.querySelectorAll('#dashboard-filter,[name="dashboard-filter"],[data-dashboard-filter]').forEach(node=>node.remove());
  app.querySelectorAll('select').forEach(select=>{
   const labels=[...select.options].map(option=>String(option.textContent||'').trim().toLocaleLowerCase('fr'));
   if(categoryLabels.every(label=>labels.includes(label)))select.remove();
  });
 }
 function fixSidebarMark(){
  app.querySelectorAll('.rail .brand').forEach(brand=>{
   const mark=brand.querySelector('img.mark');
   if(mark){const wanted='./assets/samarina-sl-mark.svg';if(!mark.getAttribute('src')?.endsWith('samarina-sl-mark.svg'))mark.setAttribute('src',wanted);mark.alt='SL';}
   brand.querySelector('.brand-name')?.remove();
  });
 }
 function apply(){removeRetiredDashboardPicker();fixSidebarMark();}
 apply();
 new MutationObserver(apply).observe(app,{childList:true,subtree:true});
})();
