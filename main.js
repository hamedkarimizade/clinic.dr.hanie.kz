'use strict';
const { app, BrowserWindow, Menu, dialog, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

let mainWindow, db, quitting = false, backupRetryTimer, backupDebounceTimer, backupPending = false;
let backupInFlight = null, maintenanceMode = false, backupRevision = 0, backupAgain = false;
let lastBackupError = '', lastLocalBackupAt = null, exitBackupStarted = false;

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();
app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); } });
let config, dbPath;

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }
function showMessageBoxSafe(options){return mainWindow?dialog.showMessageBox(mainWindow,options):dialog.showMessageBox(options);}
function loadConfig() {
  const p=path.join(app.getPath('userData'),'clinic-config.json');
  try { config=JSON.parse(fs.readFileSync(p,'utf8')); } catch { config={dailyBackupDir:''}; }
  config.dailyBackupDir=String(config.dailyBackupDir||'');
  config.databaseDir=String(config.databaseDir||'');
  saveConfig();
}
function saveConfig(){fs.writeFileSync(path.join(app.getPath('userData'),'clinic-config.json'),JSON.stringify(config,null,2),'utf8');}
function validateBackupFolder(folder){const resolved=path.resolve(String(folder||''));if(!resolved||!fs.existsSync(resolved)||!fs.statSync(resolved).isDirectory())throw new Error('پوشه انتخاب‌شده معتبر نیست.');if(process.platform==='win32'&&/^[\\/]{0,4}\s*C:/i.test(resolved))throw new Error('برای ایمنی، مسیر پشتیبان‌گیری نباید در درایو C باشد. لطفاً درایو دیگری مانند D یا E را انتخاب کنید.');const probe=path.join(resolved,`.clinic-write-test-${process.pid}.tmp`);fs.writeFileSync(probe,'ok');fs.unlinkSync(probe);return resolved;}
function initDatabase(){
  const dataDir=config.databaseDir?path.resolve(config.databaseDir):path.join(app.getPath('userData'),'Database');ensureDir(dataDir);
  dbPath=path.join(dataDir,'clinic.db');
  db=new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec("CREATE TABLE IF NOT EXISTS app_kv (key TEXT PRIMARY KEY COLLATE BINARY, value TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS schema_info (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL)");
  db.prepare('INSERT OR IGNORE INTO schema_info(id,version) VALUES(1,1)').run();
  const integrity=db.pragma('quick_check',{simple:true});
  if(integrity!=='ok')throw new Error('بررسی سلامت پایگاه داده ناموفق بود: '+integrity);
  migrateLegacyMonthlyData();
  const now=jalaliParts(new Date());const current=openMonthDb(now.year+'-'+String(now.month).padStart(2,'0'));current.close();
}
const MONTHLY_KEYS = new Set(['dental_prescriptions','dental_invoices','dental_patientFinance','dental_patientVisits','dental_clinicExpenses']);
const JALALI_MONTHS = ['farvardin','ordibehesht','khordad','tir','mordad','shahrivar','mehr','aban','azar','dey','bahman','esfand'];
const MONTHLY_DIR = () => path.join(path.dirname(dbPath),'Monthly');
function normalizeDigits(v){return String(v??'').replace(/[۰-۹]/g,d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d));}
function jalaliParts(value){
  const raw=normalizeDigits(value||'');
  let m=raw.match(/(13|14)\d{2}\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{1,2})/);
  if(m)return {year:Number(m[0].match(/^(\d{4})/)[1]),month:Number(m[2]),day:Number(m[3])};
  const d=value?new Date(value):new Date();
  if(!Number.isNaN(d.getTime())){const parts=new Intl.DateTimeFormat('en-US-u-ca-persian',{year:'numeric',month:'numeric',day:'numeric'}).formatToParts(d);return {year:Number(parts.find(x=>x.type==='year')?.value),month:Number(parts.find(x=>x.type==='month')?.value),day:Number(parts.find(x=>x.type==='day')?.value)};}
  const now=new Intl.DateTimeFormat('en-US-u-ca-persian',{year:'numeric',month:'numeric',day:'numeric'}).formatToParts(new Date());return {year:Number(now.find(x=>x.type==='year').value),month:Number(now.find(x=>x.type==='month').value),day:Number(now.find(x=>x.type==='day').value)};
}
function recordMonth(record){return jalaliParts(record?.date||record?.created||record?.createdAt||record?.timestamp).year+'-'+String(jalaliParts(record?.date||record?.created||record?.createdAt||record?.timestamp).month).padStart(2,'0');}
function monthFileName(ym){const [y,m]=ym.split('-').map(Number);return `${y}${JALALI_MONTHS[m-1]||'unknown'}.db`;}
function monthDbPath(ym){ensureDir(MONTHLY_DIR());return path.join(MONTHLY_DIR(),monthFileName(ym));}
function openMonthDb(ym){const x=new Database(monthDbPath(ym));x.pragma('journal_mode = WAL');x.pragma('synchronous = FULL');x.pragma('foreign_keys = ON');x.exec("CREATE TABLE IF NOT EXISTS app_kv (key TEXT PRIMARY KEY COLLATE BINARY, value TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL)");x.exec("CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, record_key TEXT NOT NULL, changed_at TEXT NOT NULL, detail TEXT)");return x;}
function listMonthFiles(){if(!fs.existsSync(MONTHLY_DIR()))return [];const names=fs.readdirSync(MONTHLY_DIR()).filter(n=>/^\d{4}(farvardin|ordibehesht|khordad|tir|mordad|shahrivar|mehr|aban|azar|dey|bahman|esfand)\.db$/i.test(n));const key=n=>{const m=n.match(/^(\d{4})(farvardin|ordibehesht|khordad|tir|mordad|shahrivar|mehr|aban|azar|dey|bahman|esfand)\.db$/i);return m?Number(m[1])*100+JALALI_MONTHS.indexOf(m[2].toLowerCase())+1:0;};return names.sort((a,b)=>key(b)-key(a));}
function readMonthlyKey(key){const out=[];for(const name of listMonthFiles()){const x=new Database(path.join(MONTHLY_DIR(),name),{readonly:true,fileMustExist:true});try{const row=x.prepare('SELECT value FROM app_kv WHERE key=?').get(key);if(row){const a=JSON.parse(row.value);if(Array.isArray(a))out.push(...a);}}finally{x.close();}}return out;}
function writeMonthlyKey(key,value,auditAction='autosave'){
  if(!Array.isArray(value))throw new Error('ساختار اطلاعات ماهانه معتبر نیست.');
  const groups=new Map();for(const row of value){const ym=recordMonth(row);if(!groups.has(ym))groups.set(ym,[]);groups.get(ym).push(row);}
  const existing=listMonthFiles();const all=new Set([...existing.map(n=>{const m=n.match(/^(\d{4})(farvardin|ordibehesht|khordad|tir|mordad|shahrivar|mehr|aban|azar|dey|bahman|esfand)\.db$/i);return m?m[1]+'-'+String(JALALI_MONTHS.indexOf(m[2].toLowerCase())+1).padStart(2,'0'):''}),...groups.keys()]);
  for(const ym of all){if(!ym||ym.endsWith('-00'))continue;const x=openMonthDb(ym);try{const rows=groups.get(ym)||[];const tx=x.transaction(()=>{x.prepare('INSERT INTO app_kv(key,value,version,updated_at) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,version=app_kv.version+1,updated_at=excluded.updated_at').run(key,JSON.stringify(rows),new Date().toISOString());x.prepare('INSERT INTO audit_log(action,record_key,changed_at,detail) VALUES(?,?,?,?)').run(auditAction,key,new Date().toISOString(),`${auditAction==='historical-edit'?'اصلاح تأییدشده':'ذخیره خودکار'}؛ ${rows.length} رکورد`);});tx();}finally{x.close();}}
}
function migrateLegacyMonthlyData(){for(const key of MONTHLY_KEYS){const row=db.prepare('SELECT value FROM app_kv WHERE key=?').get(key);if(!row||row.value==='__monthly_partitioned__')continue;let arr;try{arr=JSON.parse(row.value)}catch{continue}if(!Array.isArray(arr))continue;writeMonthlyKey(key,arr);db.prepare('UPDATE app_kv SET value=?,version=version+1,updated_at=? WHERE key=?').run('__monthly_partitioned__',new Date().toISOString(),key);}}
function dbGet(key){const k=String(key), meta=db.prepare('SELECT value,version FROM app_kv WHERE key=?').get(k)||{value:null,version:0};if(MONTHLY_KEYS.has(k)){const rows=readMonthlyKey(k);return {value:JSON.stringify(rows),version:Number(meta.version||0)};}return meta;}
function historicalChanges(key,nextRows){
  if(!MONTHLY_KEYS.has(key))return [];
  const oldRows=readMonthlyKey(key), oldByMonth=new Map(), newByMonth=new Map();
  for(const row of oldRows){const ym=recordMonth(row);if(!oldByMonth.has(ym))oldByMonth.set(ym,[]);oldByMonth.get(ym).push(row);}
  for(const row of nextRows){const ym=recordMonth(row);if(!newByMonth.has(ym))newByMonth.set(ym,[]);newByMonth.get(ym).push(row);}
  const now=jalaliParts(new Date()), current=now.year+'-'+String(now.month).padStart(2,'0'), changed=[];
  for(const ym of new Set([...oldByMonth.keys(),...newByMonth.keys()])){
    if(ym>=current)continue;
    const a=oldByMonth.get(ym)||[],b=newByMonth.get(ym)||[];
    const sig=x=>JSON.stringify(x.slice().sort((u,v)=>String(u.id||JSON.stringify(u)).localeCompare(String(v.id||JSON.stringify(v)))));
    if(sig(a)!==sig(b))changed.push(ym);
  }
  return changed;
}
function confirmHistoricalChange(key,months){
  if(!months.length)return true;
  const labels=months.map(ym=>monthFileName(ym)).join('، ');
  const choice=dialog.showMessageBoxSync(mainWindow,{type:'warning',title:'تأیید اصلاح اطلاعات ماه‌های گذشته',message:'اطلاعات ثبت‌شده در ماه‌های گذشته در حال اصلاح است.',detail:`با تأیید شما، اطلاعات اصلاح‌شده در فایل‌های زیر جایگزین نسخه قبلی همان رکوردها می‌شوند:\n${labels}\n\nاین عملیات در همان فایل SQLite ماهانه ثبت و در تاریخچه تغییرات درج می‌شود. آیا ادامه می‌دهید؟`,buttons:['تأیید و اعمال اصلاحات','انصراف'],defaultId:1,cancelId:1,noLink:true});
  return choice===0;
}
function dbSet(key,value,expectedVersion){
  if(maintenanceMode)throw new Error('عملیات نگهداری پایگاه داده در حال انجام است؛ چند لحظه دیگر دوباره تلاش کنید.');
  const k=String(key), current=db.prepare('SELECT version FROM app_kv WHERE key=?').get(k), actual=current?Number(current.version):0;
  if(expectedVersion!==undefined&&expectedVersion!==null&&Number(expectedVersion)!==actual){const e=new Error('اطلاعات از زمان خواندن تغییر کرده است. لطفاً دوباره صفحه را بارگذاری کنید.');e.code='CONFLICT';throw e;}
  const next=actual+1, now=new Date().toISOString();
  if(MONTHLY_KEYS.has(k)){let parsed;try{parsed=JSON.parse(String(value));}catch{throw new Error('اطلاعات ارسالی قابل خواندن نیست.');}const changedMonths=historicalChanges(k,parsed);if(!confirmHistoricalChange(k,changedMonths)){const e=new Error('اصلاح اطلاعات ماه‌های گذشته توسط کاربر لغو شد؛ اطلاعات قبلی بدون تغییر باقی ماند.');e.code='CANCELLED';throw e;}writeMonthlyKey(k,parsed,changedMonths.length?'historical-edit':'autosave');db.prepare('INSERT INTO app_kv(key,value,version,updated_at) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,version=excluded.version,updated_at=excluded.updated_at').run(k,'__monthly_partitioned__',next,now);}
  else db.prepare('INSERT INTO app_kv(key,value,version,updated_at) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,version=excluded.version,updated_at=excluded.updated_at').run(k,String(value),next,now);
  scheduleBackup();return next;
}
function exportRecords(){
  const records=db.prepare('SELECT key,value,version,updated_at FROM app_kv ORDER BY key').all();
  const schema=db.prepare('SELECT version FROM schema_info WHERE id=1').get();
  return {records,schemaVersion:Number(schema?.version||1)};
}
function importRecords(records,schemaVersion){
  const tx=db.transaction(()=>{
    db.prepare('DELETE FROM app_kv').run();
    const insert=db.prepare('INSERT INTO app_kv(key,value,version,updated_at) VALUES(?,?,?,?)');
    for(const r of records)insert.run(String(r.key),String(r.value),Math.max(1,Number(r.version)||1),r.updated_at||new Date().toISOString());
    db.prepare('UPDATE schema_info SET version=? WHERE id=1').run(Math.max(1,Number(schemaVersion)||1));
  });tx();
}
function sha256File(file) {
  const hash=crypto.createHash('sha256');
  const fd=fs.openSync(file,'r');
  try { const buffer=Buffer.alloc(1024*1024); let bytes; while((bytes=fs.readSync(fd,buffer,0,buffer.length,null))>0) hash.update(buffer.subarray(0,bytes)); }
  finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
function replaceFileSafely(temp,target) {
  const previous=target+'.previous';
  if(fs.existsSync(previous)) fs.unlinkSync(previous);
  let movedCurrent=false;
  if(fs.existsSync(target)){fs.renameSync(target,previous);movedCurrent=true;}
  try { fs.renameSync(temp,target); }
  catch(err) {
    if(movedCurrent&&!fs.existsSync(target)&&fs.existsSync(previous)) fs.renameSync(previous,target);
    throw err;
  }
}
function copyVerifiedBackup(source,target) {
  ensureDir(path.dirname(target));
  const suffix=`${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const temp=target+'.'+suffix+'.transfer';
  try {
    fs.copyFileSync(source,temp);
    const sourceHash=sha256File(source), copiedHash=sha256File(temp);
    if(sourceHash!==copiedHash) throw new Error('کنترل checksum انتقال پشتیبان ناموفق بود.');
    replaceFileSafely(temp,target);
    const manifest={file:path.basename(target),sha256:sourceHash,verifiedAt:new Date().toISOString(),size:fs.statSync(target).size};
    const manifestPath=target+'.sha256.json', manifestTemp=manifestPath+'.'+suffix+'.tmp';
    fs.writeFileSync(manifestTemp,JSON.stringify(manifest,null,2),'utf8');
    if(fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
    fs.renameSync(manifestTemp,manifestPath);
    return {path:target,sha256:sourceHash};
  } finally { try { if(fs.existsSync(temp)) fs.unlinkSync(temp); } catch {} }
}
function withBackupLock(task){
  if(backupInFlight){backupAgain=true;return backupInFlight;}
  backupInFlight=Promise.resolve().then(task).finally(()=>{
    backupInFlight=null;
    if(backupAgain&&!maintenanceMode&&!quitting){backupAgain=false;if(backupDebounceTimer)clearTimeout(backupDebounceTimer);backupDebounceTimer=setTimeout(()=>{backupDebounceTimer=null;automaticBackup(true);},1000);}
  });
  return backupInFlight;
}
function createJsonBackupObject(){
  if(!db||!db.open)throw new Error('پایگاه داده در دسترس نیست.');
  const snapshot=exportRecords();
  return {format:'dr-hanie-clinic-backup',formatVersion:1,appVersion:require('./package.json').version,createdAt:new Date().toISOString(),schemaVersion:Number(snapshot.schemaVersion||1),records:snapshot.records};
}
function writeJsonBackup(target){
  const folder=path.dirname(target);ensureDir(folder);
  const data=createJsonBackupObject();
  const temp=target+'.'+process.pid+'.'+Date.now()+'.tmp';
  try{fs.writeFileSync(temp,JSON.stringify(data,null,2),'utf8');const check=JSON.parse(fs.readFileSync(temp,'utf8'));if(check.format!=='dr-hanie-clinic-backup'||!Array.isArray(check.records))throw new Error('اعتبارسنجی فایل JSON پشتیبان ناموفق بود.');replaceFileSafely(temp,target);try{fs.unlinkSync(target+'.previous')}catch{}return target;}
  finally{try{if(fs.existsSync(temp))fs.unlinkSync(temp)}catch{}}
}
async function writeNativeBackup(target){
  if(!db)throw new Error('پایگاه داده در دسترس نیست.');
  ensureDir(path.dirname(target));
  const temp=target+'.'+process.pid+'.'+Date.now()+'.tmp';
  try{
    await db.backup(temp);
    const check=new Database(temp,{readonly:true,fileMustExist:true});
    try{const integrity=check.pragma('integrity_check',{simple:true});if(integrity!=='ok')throw new Error('کنترل سلامت نسخه پشتیبان ناموفق بود: '+integrity);if(!check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='app_kv'").get())throw new Error('جدول اطلاعات مطب در نسخه پشتیبان وجود ندارد.');}
    finally{check.close();}
    replaceFileSafely(temp,target);try{fs.unlinkSync(target+'.previous')}catch{}return target;
  }finally{try{if(fs.existsSync(temp))fs.unlinkSync(temp)}catch{}}
}
async function backupMonthlyDatabases(target){
  const folder=target+'.monthly';ensureDir(folder);
  for(const name of listMonthFiles()){
    const source=path.join(MONTHLY_DIR(),name),dest=path.join(folder,name),temp=dest+'.'+process.pid+'.tmp';
    let sourceDb,check;
    try{
      // Use SQLite's online backup API; copying the .db file directly can omit committed WAL pages.
      sourceDb=new Database(source,{readonly:true,fileMustExist:true});
      await sourceDb.backup(temp);
      check=new Database(temp,{readonly:true,fileMustExist:true});
      const integrity=check.pragma('integrity_check',{simple:true});
      if(integrity!=='ok')throw new Error('فایل ماهانه '+name+' در نسخه پشتیبان سالم نیست: '+integrity);
      check.close();check=null;
      sourceDb.close();sourceDb=null;
      // On Windows an open SQLite handle prevents renaming/replacing the destination.
      replaceFileSafely(temp,dest);
      try{fs.unlinkSync(dest+'.previous')}catch{}
    }finally{
      if(check)check.close();
      if(sourceDb)sourceDb.close();
      try{if(fs.existsSync(temp))fs.unlinkSync(temp)}catch{}
    }
  }
  return folder;
}
function restoreMonthlyDatabases(target){
  const folder=target+'.monthly';if(!fs.existsSync(folder))return false;
  const names=fs.readdirSync(folder).filter(n=>/^\d{4}(farvardin|ordibehesht|khordad|tir|mordad|shahrivar|mehr|aban|azar|dey|bahman|esfand)\.db$/i.test(n));
  ensureDir(MONTHLY_DIR());for(const old of listMonthFiles()){try{fs.unlinkSync(path.join(MONTHLY_DIR(),old));}catch{}}for(const name of names){const source=path.join(folder,name),probe=new Database(source,{readonly:true,fileMustExist:true});try{if(probe.pragma('integrity_check',{simple:true})!=='ok')throw new Error('فایل ماهانه پشتیبان خراب است: '+name);}finally{probe.close();}const temp=path.join(MONTHLY_DIR(),name+'.restore.tmp');fs.copyFileSync(source,temp);replaceFileSafely(temp,path.join(MONTHLY_DIR(),name));}
  return true;
}
function dailyBackupTarget(){
  if(!config.dailyBackupDir)throw new Error('محل پشتیبان‌گیری انتخاب نشده است.');
  const folder=validateBackupFolder(config.dailyBackupDir);
  const now=new Date();
  const stamp=[now.getFullYear(),String(now.getMonth()+1).padStart(2,'0'),String(now.getDate()).padStart(2,'0'),String(now.getHours()).padStart(2,'0'),String(now.getMinutes()).padStart(2,'0'),String(now.getSeconds()).padStart(2,'0')].join('-');
  return path.join(folder,`ClinicBackup-${stamp}.sqlite`);
}
function dailyBackupExistsForToday(){try{const folder=validateBackupFolder(config.dailyBackupDir);const now=new Date();const today=[now.getFullYear(),String(now.getMonth()+1).padStart(2,'0'),String(now.getDate()).padStart(2,'0')].join('-');return fs.readdirSync(folder).some(n=>n.startsWith('ClinicBackup-'+today+'-')&&n.endsWith('.sqlite')&&fs.existsSync(path.join(folder,n+'.monthly')))}catch{return false}}
function cleanupOldJsonBackups(folder){try{const cutoff=Date.now()-30*24*60*60*1000;for(const name of fs.readdirSync(folder)){if(!/^ClinicBackup-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.sqlite$/.test(name))continue;const file=path.join(folder,name);if(fs.statSync(file).mtimeMs<cutoff){fs.unlinkSync(file);const monthly=file+'.monthly';if(fs.existsSync(monthly))fs.rmSync(monthly,{recursive:true,force:true})}}}catch(e){console.warn('Old SQLite backup cleanup:',e.message)}}
async function automaticBackup(force=false){
  if(!db||maintenanceMode)return;
  backupPending=true;
  return withBackupLock(async()=>{
    if(maintenanceMode||!db)return {ok:false,error:'پایگاه داده در حالت نگهداری است.'};
    try{const target=dailyBackupTarget();await writeNativeBackup(target);await backupMonthlyDatabases(target);cleanupOldJsonBackups(path.dirname(target));lastLocalBackupAt=new Date().toISOString();backupPending=false;lastBackupError='';return {ok:true,path:target};}
    catch(e){backupPending=true;lastBackupError=e.message;console.error('Daily SQLite backup failed:',e);return {ok:false,error:e.message};}
  });
}
function scheduleBackup(){
  // Mark the database as changed. A complete SQLite snapshot is produced by
  // the 30-minute scheduler; shutdown still forces a final snapshot.
  if(!db)return;
  backupRevision++;backupPending=true;
  if(backupInFlight)backupAgain=true;
}

function createWindow(){
  mainWindow=new BrowserWindow({width:1360,height:900,minWidth:1024,minHeight:700,show:false,autoHideMenuBar:true,backgroundColor:'#f4f7f8',webPreferences:{preload:path.join(__dirname,'preload.js'),nodeIntegration:false,contextIsolation:true,sandbox:false}});
  mainWindow.loadFile(path.join(__dirname,'index.html'));
  mainWindow.once('ready-to-show',()=>mainWindow.show());
  mainWindow.on('close',(e)=>{if(!quitting){e.preventDefault();app.quit();}});
  mainWindow.webContents.on('did-fail-load',(_e,code,description)=>dialog.showErrorBox('خطا در اجرای نرم‌افزار',`بارگذاری برنامه انجام نشد.\n${description} (${code})`));
  mainWindow.on('closed',()=>{mainWindow=null;});
}

ipcMain.on('clinic-role',(event)=>{event.returnValue='host';});
ipcMain.on('clinic-store-get',(event,key)=>{
  try { if(maintenanceMode){event.returnValue=JSON.stringify({value:null,version:0});return;} event.returnValue=JSON.stringify(dbGet(key)); }
  catch(e){event.returnValue=JSON.stringify({__error:e.message});console.error('DB read:',e.message);}
});
ipcMain.on('clinic-store-set',(event,payload)=>{
  try { const version=dbSet(payload.key,payload.value,payload.expectedVersion); event.returnValue={ok:true,version}; }
  catch(e){event.returnValue={ok:false,error:e.message};if(e.code==='CONFLICT')dialog.showErrorBox('تعارض در اطلاعات مطب',e.message);console.error('DB write:',e.message);}
});
ipcMain.handle('clinic-month-list',async()=>({files:listMonthFiles()}));
ipcMain.handle('clinic-month-load',async(_event,fileName)=>{
  if(typeof fileName!=='string'||!/^\d{4}(farvardin|ordibehesht|khordad|tir|mordad|shahrivar|mehr|aban|azar|dey|bahman|esfand)\.db$/i.test(fileName))return {error:'نام فایل ماهانه معتبر نیست.'};
  const file=path.join(MONTHLY_DIR(),path.basename(fileName));if(!fs.existsSync(file))return {error:'فایل ماه انتخاب‌شده پیدا نشد.'};
  const x=new Database(file,{readonly:true,fileMustExist:true});try{if(x.pragma('integrity_check',{simple:true})!=='ok')return {error:'سلامت فایل ماهانه تأیید نشد.'};const data={};for(const key of MONTHLY_KEYS){const row=x.prepare('SELECT value FROM app_kv WHERE key=?').get(key);data[key]=row?JSON.parse(row.value):[];}return {ok:true,file:fileName,data};}catch(e){return {error:e.message};}finally{x.close();}
});
ipcMain.handle('clinic-month-record-update',async(_event,payload)=>{
  if(maintenanceMode)return {ok:false,error:'پایگاه داده در حال نگهداری است.'};
  const allowed=new Set(['dental_prescriptions','dental_invoices','dental_patientFinance','dental_clinicExpenses']);
  const fileName=String(payload?.fileName||''),key=String(payload?.key||''),id=String(payload?.id||'');
  if(!/^\d{4}(farvardin|ordibehesht|khordad|tir|mordad|shahrivar|mehr|aban|azar|dey|bahman|esfand)\.db$/i.test(fileName)||!allowed.has(key)||!id||!payload.record||String(payload.record.id)!==id)return {ok:false,error:'درخواست اصلاح سابقه معتبر نیست.'};
  const file=path.join(MONTHLY_DIR(),path.basename(fileName));if(!fs.existsSync(file))return {ok:false,error:'فایل آرشیو پیدا نشد.'};
  const monthMatch=fileName.match(/^(\d{4})(farvardin|ordibehesht|khordad|tir|mordad|shahrivar|mehr|aban|azar|dey|bahman|esfand)\.db$/i);const ym=monthMatch[1]+'-'+String(JALALI_MONTHS.indexOf(monthMatch[2].toLowerCase())+1).padStart(2,'0');
  if(recordMonth(payload.record)!==ym)return {ok:false,error:'تاریخ رکورد باید در همان ماه فایل آرشیو باشد.'};
  const x=new Database(file);try{
    const row=x.prepare('SELECT value FROM app_kv WHERE key=?').get(key);if(!row)return {ok:false,error:'داده‌ای برای این نوع سابقه در فایل وجود ندارد.'};
    const records=JSON.parse(row.value);if(!Array.isArray(records))return {ok:false,error:'ساختار آرشیو معتبر نیست.'};const index=records.findIndex(r=>String(r.id)===id);if(index<0)return {ok:false,error:'سابقه موردنظر پیدا نشد؛ آرشیو را دوباره بارگذاری کنید.'};
    const before=records[index],after={...payload.record};
    if(key==='dental_invoices'){
      // Invoice line items and totals are intentionally immutable in this editor; changing them requires coordinated ledger recalculation.
      after.items=before.items;after.total=before.total;after.subtotal=before.subtotal;after.paid=before.paid;after.paidAmount=before.paidAmount;after.remaining=before.remaining;after.payments=before.payments;
    }
    const now=new Date().toISOString();const tx=x.transaction(()=>{records[index]=after;x.prepare('UPDATE app_kv SET value=?,version=version+1,updated_at=? WHERE key=?').run(JSON.stringify(records),now,key);x.prepare('INSERT INTO audit_log(action,record_key,changed_at,detail) VALUES(?,?,?,?)').run('archive-record-edit',key,now,JSON.stringify({id,before,after}).slice(0,12000));if(key==='dental_invoices'&&String(before.date||'')!==String(after.date||'')){const ledgerRow=x.prepare('SELECT value FROM app_kv WHERE key=?').get('dental_patientFinance');if(ledgerRow){const ledger=JSON.parse(ledgerRow.value);let touched=0;for(const entry of ledger){if(String(entry.invoiceId||'')===id){entry.date=after.date;touched++;}}if(touched){x.prepare('UPDATE app_kv SET value=?,version=version+1,updated_at=? WHERE key=?').run(JSON.stringify(ledger),now,'dental_patientFinance');x.prepare('INSERT INTO audit_log(action,record_key,changed_at,detail) VALUES(?,?,?,?)').run('archive-invoice-date-sync','dental_patientFinance',now,JSON.stringify({invoiceId:id,updatedEntries:touched,date:after.date}));}}}});tx();scheduleBackup();return {ok:true,file:fileName};
  }catch(e){return {ok:false,error:e.message};}finally{x.close();}
});
ipcMain.handle('clinic-db-info',async()=>{
  let backupAt='هنوز نسخه پشتیبان روزانه ساخته نشده است.';
  try{const folder=config.dailyBackupDir;if(folder&&fs.existsSync(folder)){const files=fs.readdirSync(folder).filter(x=>/^ClinicBackup-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.sqlite$/.test(x)&&fs.existsSync(path.join(folder,x+'.monthly'))).map(x=>({name:x,time:fs.statSync(path.join(folder,x)).mtime.toISOString()})).sort((a,b)=>b.time.localeCompare(a.time));if(files[0])backupAt=files[0].time;}}catch{}
  return {role:'host',dbPath,databaseDir:path.dirname(dbPath),dailyBackupDir:config.dailyBackupDir||'',backupAt,backupPending,backupError:lastBackupError,status:maintenanceMode?'پایگاه داده در حال نگهداری است.':backupPending?'پشتیبان روزانه در حال به‌روزرسانی است.':config.dailyBackupDir?'اطلاعات به‌صورت خودکار در فایل‌های ماهانه SQLite ذخیره می‌شوند؛ پشتیبان روزانه SQLite آماده است.':'محل پشتیبان روزانه هنوز انتخاب نشده است.'};
});
ipcMain.handle('clinic-choose-database-folder',async()=>{
  if(maintenanceMode||backupInFlight)return {error:'ابتدا صبر کنید تا عملیات پایگاه داده یا پشتیبان‌گیری جاری تمام شود.'};
  const pick=await dialog.showOpenDialog(mainWindow,{title:'انتخاب محل اصلی پایگاه داده SQLite در درایوی غیر از C',properties:['openDirectory','createDirectory']});
  if(pick.canceled||!pick.filePaths[0])return {canceled:true};
  let destination;
  try{
    destination=validateBackupFolder(pick.filePaths[0]);
    const current=path.resolve(path.dirname(dbPath));
    if(destination.toLowerCase()===current.toLowerCase())return {ok:true,path:destination,unchanged:true};
    const targetDb=path.join(destination,'clinic.db'), targetMonthly=path.join(destination,'Monthly');
    if(fs.existsSync(targetDb))throw new Error('در پوشه انتخاب‌شده فایل clinic.db از قبل وجود دارد. یک پوشه خالی انتخاب کنید تا اطلاعات قبلی اشتباهاً جایگزین نشود.');
    if(fs.existsSync(targetMonthly)&&fs.readdirSync(targetMonthly).some(n=>n.toLowerCase().endsWith('.db')))throw new Error('پوشه Monthly مقصد از قبل فایل دیتابیس دارد. برای جلوگیری از ادغام ناخواسته، یک پوشه خالی انتخاب کنید.');
    maintenanceMode=true;
    ensureDir(destination);ensureDir(targetMonthly);
    const suffix=`${process.pid}-${Date.now()}`;
    const centralTemp=targetDb+'.'+suffix+'.tmp';
    try{
      await db.backup(centralTemp);
      const centralCheck=new Database(centralTemp,{readonly:true,fileMustExist:true});
      try{if(centralCheck.pragma('integrity_check',{simple:true})!=='ok')throw new Error('کنترل سلامت دیتابیس اصلی در مقصد ناموفق بود.');}finally{centralCheck.close();}
      fs.renameSync(centralTemp,targetDb);
      for(const name of listMonthFiles()){
        const source=path.join(MONTHLY_DIR(),name),temp=path.join(targetMonthly,name+'.'+suffix+'.tmp');
        let sourceDb,check;
        try{
          sourceDb=new Database(source,{readonly:true,fileMustExist:true});
          await sourceDb.backup(temp);
          check=new Database(temp,{readonly:true,fileMustExist:true});
          if(check.pragma('integrity_check',{simple:true})!=='ok')throw new Error('کنترل سلامت فایل ماهانه '+name+' در مقصد ناموفق بود.');
          check.close();check=null;sourceDb.close();sourceDb=null;
          fs.renameSync(temp,path.join(targetMonthly,name));
        }finally{if(check)check.close();if(sourceDb)sourceDb.close();try{if(fs.existsSync(temp))fs.unlinkSync(temp)}catch{}}
      }
      const oldDir=config.databaseDir;
      config.databaseDir=destination;saveConfig();
      try{db.close();db=null;initDatabase();}
      catch(e){config.databaseDir=oldDir||'';saveConfig();try{if(db)db.close()}catch{}db=null;initDatabase();throw e;}
      return {ok:true,path:destination};
    }finally{try{if(fs.existsSync(centralTemp))fs.unlinkSync(centralTemp)}catch{} }
  }catch(e){return {error:'انتقال محل پایگاه داده انجام نشد؛ اطلاعات در مسیر قبلی حفظ شده‌اند. '+e.message};}
  finally{maintenanceMode=false;}
});

ipcMain.handle('clinic-choose-backup-folder',async()=>{
  const r=await dialog.showOpenDialog(mainWindow,{title:'انتخاب پوشه پشتیبان روزانه در درایوی غیر از C',properties:['openDirectory','createDirectory']});
  if(r.canceled||!r.filePaths[0])return {canceled:true};
  try{const folder=validateBackupFolder(r.filePaths[0]);config.dailyBackupDir=folder;saveConfig();const backup=await automaticBackup(true);if(!backup||!backup.ok)throw new Error(backup?.error||'تهیه نسخه پشتیبان ناموفق بود.');return {ok:true,path:folder};}
  catch(e){return {error:'انتخاب محل پشتیبان انجام نشد: '+e.message};}
});
ipcMain.handle('clinic-backup-now',async()=>{
  try{if(!config.dailyBackupDir){const r=await dialog.showOpenDialog(mainWindow,{title:'انتخاب پوشه پشتیبان در درایوی غیر از C',properties:['openDirectory','createDirectory']});if(r.canceled||!r.filePaths[0])return {canceled:true};config.dailyBackupDir=validateBackupFolder(r.filePaths[0]);saveConfig();}
    return await automaticBackup(true);
  }catch(e){lastBackupError=e.message;return {ok:false,error:e.message};}
});
ipcMain.handle('clinic-restore-db',async()=>{
  if(maintenanceMode||backupInFlight)return {error:'یک عملیات پشتیبان‌گیری یا نگهداری در حال انجام است؛ پس از پایان آن دوباره تلاش کنید.'};
  const r=await dialog.showOpenDialog(mainWindow,{title:'انتخاب نسخه پشتیبان مطب',properties:['openFile'],filters:[{name:'پشتیبان مطب',extensions:['json','sqlite','db']}]});
  if(r.canceled||!r.filePaths[0])return {canceled:true};
  const source=path.resolve(r.filePaths[0]), ext=path.extname(source).toLowerCase();
  if(maintenanceMode||backupInFlight)return {error:'در این فاصله عملیات دیگری شروع شده است؛ پس از پایان دوباره تلاش کنید.'};
  const suffix=`${new Date().toISOString().replace(/[:.]/g,'-')}-${crypto.randomBytes(3).toString('hex')}`;
  maintenanceMode=true;
  try{
    try{const folder=config.dailyBackupDir?validateBackupFolder(config.dailyBackupDir):path.join(app.getPath('userData'),'Backups');ensureDir(folder);const safeTarget=path.join(folder,`ClinicBackup-BeforeRestore-${suffix}.sqlite`);await writeNativeBackup(safeTarget);await backupMonthlyDatabases(safeTarget);}catch(e){throw new Error('تهیه نسخه ایمنی قبل از بازیابی انجام نشد؛ برای جلوگیری از خطر، بازیابی متوقف شد. '+e.message);}
    if(ext==='.json'){
      const payload=JSON.parse(fs.readFileSync(source,'utf8'));
      if(payload.format!=='dr-hanie-clinic-backup'||payload.formatVersion!==1||!Array.isArray(payload.records))throw new Error('ساختار فایل پشتیبان JSON معتبر نیست یا متعلق به نرم‌افزار مطب نیست.');
      if(payload.records.some(x=>!x||typeof x.key!=='string'||typeof x.value!=='string'))throw new Error('ساختار اطلاعات داخل فایل پشتیبان ناقص است.');
      importRecords(payload.records,payload.schemaVersion);
      // JSON backups from older releases keep monthly records in the central key/value DB.
      // Partition them immediately so dbGet() reads the imported records from monthly SQLite files.
      migrateLegacyMonthlyData();
      scheduleBackup();
      return {ok:true,count:payload.records.length,kind:'json'};
    }
    if(!['.sqlite','.db'].includes(ext))throw new Error('پسوند فایل پشتیبان پشتیبانی نمی‌شود.');
    const candidate=new Database(source,{readonly:true,fileMustExist:true});
    try{const integrity=candidate.pragma('integrity_check',{simple:true});if(integrity!=='ok')throw new Error('فایل دیتابیس خراب است: '+integrity);if(!candidate.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='app_kv'").get())throw new Error('این فایل، پایگاه داده معتبر نرم‌افزار مطب نیست.');if(!candidate.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_info'").get())throw new Error('نسخه ساختار پایگاه داده قابل شناسایی نیست.');}
    finally{candidate.close();}
    const temp=dbPath+'.restore-'+process.pid+'.tmp';
    db.pragma('wal_checkpoint(TRUNCATE)');db.close();db=null;
    try{fs.copyFileSync(source,temp);const verify=new Database(temp,{readonly:true,fileMustExist:true});try{if(verify.pragma('integrity_check',{simple:true})!=='ok')throw new Error('کنترل نهایی فایل بازیابی ناموفق بود.');}finally{verify.close();}replaceFileSafely(temp,dbPath);initDatabase();restoreMonthlyDatabases(source);}
    catch(e){try{if(fs.existsSync(temp))fs.unlinkSync(temp)}catch{};try{if(!db)initDatabase()}catch{};throw e;}
    return {ok:true,count:db.prepare('SELECT COUNT(*) AS n FROM app_kv').get().n,kind:'sqlite'};
  }catch(e){return {error:'بازیابی انجام نشد: '+e.message};}
  finally{maintenanceMode=false;}
});
async function waitForPrintDocument(win){
  await win.webContents.executeJavaScript(`(async()=>{
    try{
      if(document.fonts&&document.fonts.ready)await document.fonts.ready;
      const imgs=[...document.images];
      await Promise.all(imgs.map(img=>img.complete?Promise.resolve():new Promise(resolve=>{img.onload=resolve;img.onerror=resolve})));
    }catch(e){}
    return true;
  })()`);
}

ipcMain.handle('clinic-print-document',async(_event,payload)=>{
  if(!payload||typeof payload.html!=='string'||payload.html.length>8*1024*1024)return {ok:false,error:'محتوای سند معتبر نیست.'};
  const temp=path.join(app.getPath('temp'),`clinic-print-${process.pid}-${Date.now()}.html`);
  let win;
  try{
    fs.writeFileSync(temp,payload.html,'utf8');
    win=new BrowserWindow({show:false,autoHideMenuBar:true,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true}});
    await win.loadFile(temp);
    await waitForPrintDocument(win);
    const result=await new Promise(resolve=>{
      // Electron print() uses zero-based page indexes: from 0 to 0 means page 1 only.
      win.webContents.print({silent:false,printBackground:true,deviceName:'',pageSize:'A5',pageRanges:[{from:0,to:0}],margins:{marginType:'none'},landscape:false,scaleFactor:100},(success,failureReason)=>resolve({success,failureReason}));
    });
    if(!result.success)return {ok:false,error:result.failureReason||'چاپ توسط چاپگر انجام نشد.'};
    return {ok:true};
  }catch(e){return {ok:false,error:'چاپ سند ناموفق بود: '+e.message};}
  finally{if(win&&!win.isDestroyed())win.destroy();try{if(fs.existsSync(temp))fs.unlinkSync(temp)}catch{}}
});

ipcMain.handle('clinic-save-pdf',async(_event,payload)=>{
  if(!payload||typeof payload.html!=='string'||payload.html.length>8*1024*1024)return {ok:false,error:'محتوای سند معتبر نیست.'};
  const safeName=String(payload.fileName||'سند-مطب').replace(/[\\/:*?"<>|]/g,'-').slice(0,100);
  const chosen=await dialog.showSaveDialog(mainWindow,{title:'ذخیره سند به‌صورت PDF',defaultPath:path.join(app.getPath('documents'),safeName+'.pdf'),filters:[{name:'PDF',extensions:['pdf']}]});
  if(chosen.canceled||!chosen.filePath)return {canceled:true};
  const temp=path.join(app.getPath('temp'),`clinic-pdf-${process.pid}-${Date.now()}.html`);
  let win;
  try{
    fs.writeFileSync(temp,payload.html,'utf8');
    win=new BrowserWindow({show:false,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true}});
    await win.loadFile(temp);
    await waitForPrintDocument(win);
    // Electron 22+ follows the Chrome DevTools Protocol: printToPDF.pageRanges is a STRING.
    // '1' selects the first page only; the custom pageSize object is intentionally avoided.
    const pdf=await win.webContents.printToPDF({printBackground:true,preferCSSPageSize:true,pageSize:'A5',margins:{top:0,bottom:0,left:0,right:0},pageRanges:'1',displayHeaderFooter:false,landscape:false});
    fs.writeFileSync(chosen.filePath,pdf);
    return {ok:true,path:chosen.filePath};
  }catch(e){return {ok:false,error:'ذخیره PDF ناموفق بود: '+e.message};}
  finally{if(win&&!win.isDestroyed())win.destroy();try{if(fs.existsSync(temp))fs.unlinkSync(temp)}catch{}}
});
ipcMain.on('clinic-restart',()=>{app.relaunch();app.exit(0);});

app.whenReady().then(async()=>{
  if(!gotSingleInstanceLock)return;
  Menu.setApplicationMenu(null);
  try{loadConfig();}catch(e){await dialog.showMessageBox({type:'error',title:'اجرای نرم‌افزار مجاز نیست',message:e.message});app.quit();return;}
  try{initDatabase();}catch(e){await dialog.showMessageBox({type:'error',title:'خطای پایگاه داده محلی',message:'پایگاه داده SQLite محلی باز یا ایجاد نشد.\n\n'+e.message});app.quit();return;}
  createWindow();
  if(config.dailyBackupDir){try{validateBackupFolder(config.dailyBackupDir)}catch(e){config.dailyBackupDir='';lastBackupError=e.message;saveConfig();}}
  if(!config.dailyBackupDir){
    const pick=await dialog.showOpenDialog(mainWindow,{title:'برای پشتیبان‌گیری خودکار روزانه، یک پوشه در درایوی غیر از C انتخاب کنید',message:'پشتیبان SQLite و آرشیوهای ماهانه هر روز در این مسیر ذخیره و به‌روزرسانی می‌شوند. این انتخاب مانع خروج برنامه نخواهد بود.',properties:['openDirectory','createDirectory']});
    if(!pick.canceled&&pick.filePaths[0]){try{config.dailyBackupDir=validateBackupFolder(pick.filePaths[0]);saveConfig();}catch(e){lastBackupError=e.message;}}
  }
  {automaticBackup(true);backupRetryTimer=setInterval(()=>{if(backupPending||!dailyBackupExistsForToday())automaticBackup(true);},30*60*1000);}
  app.on('activate',()=>{if(BrowserWindow.getAllWindows().length===0)createWindow();});
});
app.on('before-quit',(event)=>{
  if(!quitting&&db&&config.dailyBackupDir&&!exitBackupStarted){
    event.preventDefault();exitBackupStarted=true;quitting=true;
    if(backupDebounceTimer){clearTimeout(backupDebounceTimer);backupDebounceTimer=null;}
    if(backupRetryTimer){clearInterval(backupRetryTimer);backupRetryTimer=null;}
    automaticBackup(true).then(async result=>{
      if(!result||!result.ok){try{await showMessageBoxSafe({type:'warning',title:'هشدار پشتیبان‌گیری',message:'آخرین پشتیبان‌گیری کامل نشد. اطلاعات اصلی در پایگاه داده محلی باقی است، اما لطفاً مسیر پشتیبان را بررسی کنید.\n\n'+(result?.error||lastBackupError)});}catch{}}
      app.exit(0);
    }).catch(async error=>{try{await showMessageBoxSafe({type:'warning',title:'هشدار پشتیبان‌گیری',message:error.message});}catch{}app.exit(0);});
    return;
  }
  quitting=true;
  if(backupDebounceTimer){clearTimeout(backupDebounceTimer);backupDebounceTimer=null;}
  if(backupRetryTimer){clearInterval(backupRetryTimer);backupRetryTimer=null;}
});
app.on('will-quit',()=>{
  try{if(db){db.pragma('wal_checkpoint(TRUNCATE)');db.close();db=null;}}catch(e){console.warn('Database close:',e.message);}
});
