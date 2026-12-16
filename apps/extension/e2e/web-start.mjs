/* global process, Buffer, URL, window, document, location, setTimeout, console */
/* eslint no-restricted-imports: off -- Standalone Node browser test; never bundled into the Chrome extension. */
import { chromium } from '@playwright/test';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const bundleDir = process.env.BUNDLE_DIR || resolve(here, '../dist');
const mode = process.argv[2] || 'viewport';
const resultDir = process.env.RESULTS_DIR || resolve(here, '../test-results/web-start');
await mkdir(resultDir, {recursive:true});
const resultPath = resolve(resultDir, `result-${mode}.json`);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAAyUlEQVR4nO3QQREAIRDAsAX/nu9UUB4kCjpdM99w3r4d8AqjI0ZHjI4YHTE6YnTE6IjREaMjRkeMjhgdMTpidMToiNERoyNGR4yOGB0xOmJ0xOiI0RGjI0ZHjI4YHTE6YnTE6IjREaMjRkeMjhgdMTpidMToiNERoyNGR4yOGB0xOmJ0xOiI0RGjI0ZHjI4YHTE6YnTE6IjREaMjRkeMjhgdMTpidMToiNERoyNGR4yOGB0xOmJ0xOiI0RGjI0ZHjI4YHTE6YnTkBxavAZ/Sos9KAAAAAElFTkSuQmCC', 'base64');
const vehicle = {
  id:'synthetic-chain', year:2024, make:'RAM', model:'1500', trim:'SLT',
  price:25000, mileage:12345, title:'2024 GMC Sierra SLT', description:'Description préparée dans Suivia.',
  vin:'1GTR1VEH9EZ000001', stockNumber:'TEST-001', bodyStyle:'Truck',
  exteriorColor:'White', interiorColor:'Black', transmission:'Automatic', fuelType:'Gasoline',
  photos:['https://synthetic.test/1.png','https://synthetic.test/2.png'],
};
const browser = await chromium.launch({headless:true});
const ctx = await browser.newContext();
const storage = {apiKey:'synthetic-test-key', apiUrl:'https://suivia.ca'};
if(mode==='no-key') delete storage.apiKey;
const observed = { starts:0, opens:[], messages:[], events:[], photoRequests:[], errors:[] };
let background, composer;
await ctx.route('**/*', async route => {
  const url = new URL(route.request().url());
  if (url.hostname === 'bundle.test' && url.pathname.endsWith('.js')) {
    return route.fulfill({contentType:'text/javascript; charset=utf-8', body:await readFile(resolve(bundleDir, '.'+url.pathname))});
  }
  if (url.hostname === 'suivia.ca' && url.pathname.startsWith('/api/v1/extension/photos/')) {
    observed.photoRequests.push(url.searchParams.get('index'));
    return route.fulfill({contentType:'image/png',headers:{'x-okauto-filename':`test-${url.searchParams.get('index')}.png`},body:png});
  }
  if (url.hostname === 'suivia.ca' && url.pathname === '/api/v1/extension/events') {
    observed.events.push(JSON.parse(route.request().postData() || '{}'));
    return route.fulfill({contentType:'application/json',body:'{"success":true}'});
  }
  return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html><body></body></html>'});
});
await ctx.exposeBinding('__storage', async (_, action, data) => {
  if (action === 'set') Object.assign(storage,data);
  if (action === 'remove') for (const key of Array.isArray(data)?data:[data]) delete storage[key];
  if (action !== 'get') return;
  const keys = typeof data === 'string'?[data]:Array.isArray(data)?data:Object.keys(storage);
  return Object.fromEntries(keys.filter(k=>k in storage).map(k=>[k,storage[k]]));
});
await ctx.exposeBinding('__send', async ({page}, msg) => {
  observed.messages.push(msg.type);
  if (msg.type === 'START_MARKETPLACE') observed.starts++;
  return background.evaluate(({msg,url}) => new Promise(resolve => {
    window.backgroundListener(msg,{id:'synthetic-extension',origin:new URL(url).origin,tab:{url,id:2}},resolve);
  }), {msg,url:page.url()});
});
await ctx.exposeBinding('__createTab', async (_, params) => {
  observed.opens.push(params.url);
  composer = await ctx.newPage();
  composer.on('pageerror', error=>observed.errors.push(error.message));
  await composer.goto(params.url);
  await composer.evaluate(({mode}) => {
    const form = document.createElement('main');
    form.id='form'; form.style.cssText='height:420px;width:360px;overflow:auto;border:1px solid black'; document.body.append(form);
    function dropdown(name,values,onSelect) {
      const label=document.createElement('label');label.setAttribute('role','combobox');label.tabIndex=0;
      label.style.cssText='display:block;min-height:64px;border:1px solid gray';
      const text=document.createElement('span');text.id='f-'+form.children.length;text.textContent=name;
      label.setAttribute('aria-labelledby',text.id);
      if(mode==='labelled-control') label.setAttribute('aria-label',name);
      const selected=document.createElement('span');selected.textContent='\u00a0';label.append(text,selected);
      label.onclick=()=>{
        label.setAttribute('aria-expanded','true');
        // React creates the portal only once its anchor is focused and within
        // the scrolling composer. A synthetic click alone does not do either.
        if(['Marque','Style de carrosserie','Couleur extérieure','Couleur intérieure'].includes(name)) {
          const anchor=label.getBoundingClientRect(), viewport=form.getBoundingClientRect();
          if(document.activeElement!==label || anchor.top<viewport.top || anchor.bottom>viewport.bottom) return;
        }
        const menu=document.createElement('div');menu.id='m-'+text.id;menu.setAttribute('role','listbox');
        label.setAttribute('aria-controls',menu.id);
        for(const value of values){const option=document.createElement('div');option.setAttribute('role','option');option.textContent=value;
          option.onclick=()=>{
            if(mode==='ignored-option' && name==='Marque') {menu.remove();label.setAttribute('aria-expanded','false');return;}
            selected.textContent=value;label.dataset.selected=value;label.setAttribute('aria-expanded','false');menu.remove();onSelect?.()
          };menu.append(option)}
        document.body.append(menu);
      };
      label.onkeydown=e=>{if(e.key==='Escape')document.getElementById('m-'+text.id)?.remove()};form.append(label);
    }
    function input(name,kind='input') {const field=document.createElement(kind);field.setAttribute('aria-label',name);field.style.cssText='display:block;min-height:48px';form.append(field);}
    dropdown('Type de véhicule',['Voiture ou camion'],()=>setTimeout(()=>{
      dropdown('Marque',['Ram']);input('Kilométrage');
      dropdown('Style de carrosserie',['Camionnette']);dropdown('Couleur extérieure',['Blanc']);
      dropdown('Couleur intérieure',['Noir']);dropdown('Type de carburant',['Essence']);
      dropdown('Boîte de vitesses',['Boîte de vitesses automatique']);
    },400));
    dropdown('Année',['2024']);input('Modèle');input('Prix');input('Description','textarea');input('NIV');input('Stock');input('Titre');
    const photos=document.createElement('input');photos.id='photos';photos.type='file';photos.accept='.jpg,.png';photos.multiple=true;photos.hidden=true;form.append(photos);
    const video=document.createElement('input');video.id='video';video.type='file';video.accept='video/*';form.append(video);
    const previews=document.createElement('div');previews.id='previews';form.append(previews);
    window.received=[];
    photos.onchange=()=>{window.received=Array.from(photos.files).map(f=>f.name);for(const file of photos.files){const img=document.createElement('img');img.src=URL.createObjectURL(file);img.alt='Photo preview';previews.append(img)}};
  },{mode});
  await composer.addScriptTag({path:resolve(bundleDir,'content.js')});
  return {id:2,url:params.url};
});
await ctx.addInitScript(() => {
  window.chrome = {
    storage:{session:{
      get:keys=>window.__storage('get',keys),
      set:data=>window.__storage('set',data),
      remove:keys=>window.__storage('remove',keys),
    },local:{
      get:(keys,cb)=>{const p=window.__storage('get',keys);if(cb)p.then(cb);return p},
      set:(data,cb)=>{const p=window.__storage('set',data);if(cb)p.then(cb);return p},
      remove:(keys,cb)=>{const p=window.__storage('remove',keys);if(cb)p.then(cb);return p},
    }},
    runtime:{id:'synthetic-extension',
      onInstalled:{addListener:()=>{}},onMessageExternal:{addListener:()=>{}},
      onMessage:{addListener:listener=>{window.backgroundListener=listener}},
      sendMessage:(msg,cb)=>window.__send(msg).then(cb),
    },
    tabs:{create:async()=>({id:2}),update:(_id,params)=>window.__createTab(params)},
  };
});
try {
  background=await ctx.newPage();await background.goto('https://bundle.test/');
  background.on('pageerror',error=>observed.errors.push(error.message));
  await background.addScriptTag({type:'module',url:'https://bundle.test/background.js'});
  const app=await ctx.newPage();await app.goto('https://suivia.ca/dashboard/listings');
  await app.evaluate(vehicle=>{
    const button=document.createElement('button');button.textContent='Publier sur Marketplace';document.body.append(button);
    button.onclick=()=>window.postMessage({source:'okauto-web',type:'OKAUTO_START_MARKETPLACE',nonce:'fixture',vehicle},location.origin);
    window.results=[];window.addEventListener('message',event=>{if(event.data?.source==='okauto-extension')window.results.push(event.data)});
  },vehicle);
  await app.addScriptTag({path:resolve(bundleDir,'app-bridge.js')});
  await app.getByRole('button',{name:'Publier sur Marketplace'}).click();
  await app.waitForFunction(()=>window.results.some(x=>x.type==='OKAUTO_EXTENSION_RESULT'),null,{timeout:15000});
  if(mode==='no-key') {
    const appResults=await app.evaluate(()=>window.results);
    const result={bundleDir,mode,...observed,appResults};
    await writeFile(resultPath,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
    assert.equal(appResults.find(x=>x.type==='OKAUTO_EXTENSION_RESULT')?.success,false);
    assert.equal(observed.opens.length,0);
    console.log('PASS: missing key rejected before opening composer.');
    process.exitCode=0;
  } else {
  await composer.waitForFunction(()=>document.getElementById('okauto-banner-status')?.textContent.match(/Champs préparés|Le formulaire Marketplace|Aucun champ/),null,{timeout:35000}).catch(error=>observed.errors.push(error.message));
  const actual=await composer.evaluate(()=>({
    selected:Object.fromEntries(Array.from(document.querySelectorAll('[role=combobox]')).map(el=>[document.getElementById(el.getAttribute('aria-labelledby')).textContent,el.dataset.selected??null])),
    inputs:Object.fromEntries(Array.from(document.querySelectorAll('input[aria-label],textarea')).map(el=>[el.getAttribute('aria-label'),el.value])),
    photos:window.received,videoBytes:document.querySelector('#video').files?.[0]?.size||0,
    banner:document.getElementById('okauto-banner-status')?.textContent,
    body:document.body.innerText,
  }));
  const result={bundleDir,mode,...observed,...actual,appResults:await app.evaluate(()=>window.results)};
  await writeFile(resultPath,JSON.stringify(result,null,2));
  console.log(JSON.stringify(result,null,2));
  assert.equal(observed.starts,1);assert.equal(observed.opens.length,1);
  assert.equal(observed.events.some(event => 'apiKey' in event),false);
  assert.equal(observed.messages.filter(type=>type==='CLAIM_MARKETPLACE_FORM').length,1);
  const replay = await background.evaluate(pending => new Promise(resolve => {
    window.backgroundListener({
      type:'CLAIM_MARKETPLACE_FORM', startedAt:pending.startedAt, vehicleId:pending.vehicle.id,
    },{id:'synthetic-extension',origin:'https://www.facebook.com',tab:{id:2}},resolve);
  }),storage.pendingPublication);
  assert.equal(replay.success,false);
  if(mode==='ignored-option') {
    assert.equal(actual.selected['Marque'],null);
    const report=observed.events.find(event=>event.eventType==='listing_error')?.metadata;
    assert.ok(report?.failedFields.some(issue=>issue.field==='make' && issue.reason==='missing_option'));
    assert.ok(!report.filled.includes('marque'));
  } else assert.equal(actual.selected['Marque'],'Ram');
  assert.equal(actual.selected['Année'],'2024');
  assert.equal(actual.inputs['Modèle'],'1500 SLT');assert.equal(actual.inputs['Prix'],'25000');assert.equal(actual.inputs['Kilométrage'],'12345');
  assert.equal(actual.inputs.Description,vehicle.description);assert.equal(actual.photos.length,2);assert.ok(actual.videoBytes>100);
  assert.equal(actual.inputs.NIV,vehicle.vin);assert.equal(actual.inputs.Stock,vehicle.stockNumber);assert.ok(actual.inputs.Titre.includes(vehicle.stockNumber));
  assert.equal(actual.selected['Type de véhicule'],'Voiture ou camion');assert.equal(actual.selected['Style de carrosserie'],'Camionnette');
  assert.equal(actual.selected['Couleur extérieure'],'Blanc');assert.equal(actual.selected['Couleur intérieure'],'Noir');assert.equal(actual.selected['Type de carburant'],'Essence');
  assert.ok(!observed.messages.includes('FILL_MARKETPLACE_FORM'));
  assert.equal(actual.selected['Boîte de vitesses'],'Boîte de vitesses automatique');assert.equal(observed.errors.length,0);
  console.log(mode==='ignored-option' ? 'PASS: ignored option click is reported as missing_option, never filled.' : 'PASS: one web click, one composer, automatic fields + photos + video.');
  }
} finally {await browser.close();}
