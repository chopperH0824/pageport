const { app, BrowserWindow, session, shell, dialog, Menu, ipcMain, net } = require('electron');
const { fork, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { UpdateManager } = require('./updates.cjs');
const { writeDocument } = require('./document-files.cjs');

app.setName('PagePort');
let backend, window, origin, updater;
let automaticUpdates = true;
let ignoredUpdateVersion = '';
let cleanupInstaller = true;
const openedFiles = new Map();
const desktopToken = randomBytes(32).toString('hex');
const smoke = process.argv.includes('--smoke');
const smokeShellActions = [];
const appRoot = path.resolve(__dirname,'..');
if(smoke)app.setPath('userData',mkdtempSync(path.join(tmpdir(),'pageport-smoke-profile-')));

// Seed one harmless synthetic backup so the native check can exercise the
// "load this snapshot into the editor" flow end to end.
async function seedSmokeBackup() {
  const dir = path.join(app.getPath('userData'), 'data', 'backups');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = `12-v3-${Date.now() - 60 * 60 * 1000}-deadbeef.json`;
  await writeFile(path.join(dir, name), JSON.stringify({
    id: '12', type: 'page', status: 'current', title: '备份示例页', space: { key: 'TEST' },
    version: { number: 3 },
    body: { storage: { value: '<h2>备份正文</h2><p>来自本机备份的段落</p><table><tbody><tr><td>A</td></tr></tbody></table>' } },
  }, null, 2), { mode: 0o600 });
}

function updateState() {
  return { ...updater.state, automatic: automaticUpdates, ignoredVersion: ignoredUpdateVersion, cleanupInstaller };
}
function sendUpdateState(show = false) {
  if (window && !window.isDestroyed()) window.webContents.send('pageport:update-state', { ...updateState(), show });
}
async function saveUpdateSettings() {
  await writeFile(path.join(app.getPath('userData'), 'update-settings.json'),
    JSON.stringify({ automatic: automaticUpdates, ignoredVersion: ignoredUpdateVersion, cleanupInstaller }), { mode: 0o600 });
}
const backupsDirectory = () => path.join(app.getPath('userData'), 'data', 'backups');
async function openBackupsFolder() {
  const directory = backupsDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const error = smoke
    ? (smokeShellActions.push({ action: 'open-folder', file: directory }), '')
    : await shell.openPath(directory);
  return error ? { ok: false, error: '无法打开本机备份文件夹。' } : { ok: true };
}
for (const [action, handler] of Object.entries({
  state: () => updateState(),
  check: async () => { await updater.check(); return updateState(); },
  download: async () => { await updater.download(); return updateState(); },
  reveal: () => {
    if (updater.state.status === 'downloaded' && updater.downloaded) {
      // Exercise the trusted request without leaving real file-manager windows behind.
      if (smoke) smokeShellActions.push({ action: 'reveal', file: updater.downloaded.file });
      else shell.showItemInFolder(updater.downloaded.file);
    }
    return updateState();
  },
  install: async () => {
    if (process.platform !== 'win32') throw new Error('当前平台请打开安装包完成更新。');
    if (updater.state.status !== 'downloaded' || !updater.downloaded?.file) throw new Error('请先下载并校验安装包。');
    const installer = updater.downloaded.file;
    const choice = await dialog.showMessageBox(window, {
      type: 'info',
      buttons: ['取消', '打开安装程序'],
      defaultId: 1,
      cancelId: 0,
      title: '安装 PagePort 更新',
      message: '请先保存文档，再打开安装程序。',
      detail: cleanupInstaller
        ? '安装向导完成页已默认勾选「安装完成后删除安装包」，安装完成后由安装程序自动清理安装包；取消安装时不会删除。'
        : '安装向导完成页已取消勾选「安装完成后删除安装包」，你仍可在安装向导完成页随时调整。',
    });
    if (choice.response !== 1) return updateState();
    // Launch the verified EXE directly and pass the cleanup preference into the
    // NSIS finish page so the installer itself handles post-install cleanup.
    const child = spawn(installer, [cleanupInstaller ? '--delete-installer' : '--keep-installer'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    const launched = await new Promise(resolve => {
      let settled = false;
      child.once('spawn', () => { settled = true; resolve(true); });
      child.once('error', () => { if (!settled) resolve(false); });
    });
    if (!launched) {
      const openError = await shell.openPath(installer);
      if (openError) {
        updater.set({ status: 'downloaded', error: '无法直接启动安装程序，安装包仍保留，可重新打开安装程序。' });
        return updateState();
      }
    }
    child.unref();
    updater.set({ status: 'installing', error: '' });
    child.once('close', code => {
      if (!updater || updater.state.status !== 'installing') return;
      updater.set(code === 0
        ? { status: 'installed', error: '' }
        : { status: 'downloaded', error: '安装程序未完成，安装包仍保留，可重新打开安装程序。' });
    });
    // Let the installer take over after PagePort has had a chance to close normally.
    setTimeout(() => app.quit(), 250).unref();
    return updateState();
  },
  release: () => { if (updater.state.releaseUrl) openExternal(updater.state.releaseUrl); return updateState(); },
  configure: async automatic => {
    if (typeof automatic !== 'boolean') throw new Error('Invalid update preference.');
    automaticUpdates = automatic;
    await saveUpdateSettings();
    sendUpdateState();
    return updateState();
  },
  cleanup: async cleanup => {
    if (typeof cleanup !== 'boolean') throw new Error('Invalid installer cleanup preference.');
    cleanupInstaller = cleanup;
    await saveUpdateSettings();
    sendUpdateState();
    return updateState();
  },
  ignore: async ignored => {
    if (typeof ignored !== 'boolean') throw new Error('Invalid update preference.');
    if (ignored && (!updater.state.available || !updater.state.version)) throw new Error('No update is available.');
    ignoredUpdateVersion = ignored ? updater.state.version : '';
    await saveUpdateSettings();
    sendUpdateState();
    return updateState();
  },
})) {
  ipcMain.handle(`pageport:update-${action}`, (event, ...args) => {
    if (!updater || event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== origin) throw new Error('Untrusted update request.');
    return handler(...args);
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance',()=>{if(window){window.show();window.focus();}});
  app.whenReady().then(async () => { if (smoke) await seedSmokeBackup(); return start(); }).catch(error=>{
    if(smoke){console.error(error);app.exit(1);return;}
    dialog.showErrorBox('PagePort 无法启动',error.message);
    app.quit();
  });
}

function openExternal(url) {
  try { if (new URL(url).protocol === 'https:') shell.openExternal(url); } catch {}
}

const textExtensions = new Set(['.md', '.markdown', '.txt']);

function rememberFile(filePath) {
  const token = randomBytes(16).toString('hex');
  openedFiles.set(token, filePath);
  return token;
}

async function readOpenedFile(filePath) {
  try {
    const buffer = await readFile(filePath);
    let token = [...openedFiles.entries()].find(([, stored]) => stored === filePath)?.[0];
    if (!token) token = rememberFile(filePath);
    return { token, name: path.basename(filePath), buffer };
  } catch {
    return { error: '无法读取这个文件。' };
  }
}

ipcMain.handle('pageport:open-document', async () => {
  const choice = await dialog.showOpenDialog(window, {
    properties: ['openFile'],
    filters: [{ name: '文档', extensions: ['md', 'markdown', 'html', 'htm', 'docx', 'doc', 'txt'] }],
  });
  if (choice.canceled || !choice.filePaths[0]) return { canceled: true };
  return readOpenedFile(choice.filePaths[0]);
});

ipcMain.handle('pageport:read-document', async (_event, token) => {
  if (typeof token !== 'string' || !openedFiles.has(token)) return { error: '原文件已不可用，请重新导入。' };
  return readOpenedFile(openedFiles.get(token));
});

ipcMain.handle('pageport:save-document', async (event, payload) => {
  if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame ||
    new URL(event.senderFrame.url).origin !== origin) throw new Error('Untrusted save request.');
  const format = payload?.format;
  if (!['md','docx','doc'].includes(format) || !(payload?.buffer instanceof Uint8Array)) return { error:'保存数据无效。' };
  const buffer = Buffer.from(payload.buffer);
  const existing = payload?.overwrite && typeof payload.token === 'string' ? openedFiles.get(payload.token) : '';
  const existingExt = existing ? path.extname(existing).toLowerCase() : '';
  let filePath = format === 'md' && existing && textExtensions.has(existingExt) ? existing : '';
  const overwritten = Boolean(filePath);
  if (!filePath) {
    const choice = await dialog.showSaveDialog(window, {
      defaultPath: typeof payload?.name === 'string' ? path.basename(payload.name) : `document.${format}`,
      filters: [{ name: {md:'Markdown',docx:'Word 文档',doc:'Word 兼容文档（MHTML）'}[format], extensions: [format] }],
    });
    if (choice.canceled || !choice.filePath) return { canceled: true };
    filePath = choice.filePath;
    const ext = path.extname(filePath).toLowerCase();
    if (ext && ext !== `.${format}`) return { error:`文件扩展名必须是 .${format}，请重新选择格式或文件名。` };
    if (!ext) filePath += `.${format}`;
  }
  try { await writeDocument(filePath, buffer); }
  catch { return { error: '无法写入这个文件。' }; }
  return { token: rememberFile(filePath), name: path.basename(filePath), overwritten };
});

ipcMain.handle('pageport:open-backups', async event => {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
    !origin || new URL(event.senderFrame.url).origin !== origin) throw new Error('Untrusted backup request.');
  return openBackupsFolder();
});

async function start() {
  const dataDir=path.join(app.getPath('userData'),'data');
  const markName=process.platform==='win32'?'mark.exe':'mark';
  const mark=app.isPackaged ? path.join(process.resourcesPath,'bin',markName) : path.join(appRoot,'resources',markName);
  await mkdir(dataDir,{recursive:true,mode:0o700});
  try {
    const settings = JSON.parse(await readFile(path.join(app.getPath('userData'), 'update-settings.json'), 'utf8'));
    automaticUpdates = settings.automatic !== false;
    ignoredUpdateVersion = typeof settings.ignoredVersion === 'string' ? settings.ignoredVersion : '';
    cleanupInstaller = settings.cleanupInstaller !== false;
  } catch {}
  updater = new UpdateManager({
    version: app.getVersion(), directory: path.join(app.getPath('userData'), 'updates'),
    downloadBase: 'https://pageport.chopperh.me/downloads',
    fetcher: smoke ? async () => {
      if (!process.argv.includes('--smoke-updates')) throw new Error('Network disabled during smoke tests.');
      return Response.json({ tag_name: 'v99.0.0', body: '更新检测测试\n\n• 改进文档编辑与跨平台兼容。\n• 安装包按当前系统匹配。', published_at: '2026-10-23T00:00:00Z', assets: [] });
    } : (url, options) => net.fetch(url, options),
  });
  updater.on('change', () => sendUpdateState());
  backend=fork(path.join(appRoot,'server','index.js'),[],{
    execPath:process.execPath,
    env:{
      PATH:process.env.PATH || '/usr/bin:/bin', HOME:app.getPath('home'), LANG:'en_US.UTF-8',
      ...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot,USERPROFILE:app.getPath('home'),TEMP:tmpdir(),TMP:tmpdir()} : {}),
      ELECTRON_RUN_AS_NODE:'1', NODE_ENV:'production',
      HOST:'127.0.0.1',PORT:'0', MARK_BIN:mark, DATA_DIR:dataDir,
      ACCESS_PASSWORD:desktopToken, PAGEPORT_DESKTOP_TOKEN:desktopToken,
    },
    stdio:['ignore','ignore','ignore','ipc'],
  });
  const port=await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(new Error('本地服务启动超时。')),20000);
    backend.once('message',message=>{clearTimeout(timeout);resolve(message.port);});
    backend.once('exit',()=>{clearTimeout(timeout);reject(new Error('本地服务未能启动。请重新打开应用。'));});
  });
  origin=`http://127.0.0.1:${port}`;
  // In-memory partition: company passwords, documents, cookies and cache are not persisted.
  const isolatedSession=session.fromPartition(`pageport-${randomBytes(8).toString('hex')}`);
  isolatedSession.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
  isolatedSession.setPermissionCheckHandler(()=>false);
  isolatedSession.webRequest.onBeforeSendHeaders({urls:[`${origin}/*`]},(details,callback)=>{
    callback({requestHeaders:{...details.requestHeaders,'X-PagePort-Desktop':desktopToken}});
  });
  window=new BrowserWindow({
    width:1440,height:960,minWidth:940,minHeight:660,backgroundColor:'#f1f4f9',
    title:'PagePort · 本地文档发布台',show:false,
    webPreferences:{session:isolatedSession,preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true},
  });
  if(smoke) window.webContents.on('console-message',(_event,...details)=>console.log('Renderer:',...details));
  window.webContents.setWindowOpenHandler(({url})=>{openExternal(url);return {action:'deny'};});
  window.webContents.on('will-navigate',(event,url)=>{
    if(!url.startsWith(origin+'/')){event.preventDefault();openExternal(url);}
  });
  window.webContents.on('will-prevent-unload',event=>{
    const choice=dialog.showMessageBoxSync(window,{type:'warning',buttons:['继续编辑','放弃修改并关闭'],defaultId:0,cancelId:0,message:'文档修改尚未保存',detail:'关闭后未保存到文件的本地修改将丢失。'});
    if(choice===1)event.preventDefault();
  });
  const checkForUpdates = () => { sendUpdateState(true); updater.check(); };
  let autoNotifiedVersion = '';
  const checkAutomatically = async () => {
    if (!automaticUpdates) return;
    const state = await updater.check();
    if (automaticUpdates && state.available && state.version !== ignoredUpdateVersion &&
      autoNotifiedVersion !== state.version) {
      autoNotifiedVersion = state.version;
      sendUpdateState(true);
    }
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label:'PagePort',submenu:[{role:'about'},{label:'检查更新…',click:checkForUpdates},{type:'separator'},{label:'打开备份文件夹',click:()=>openBackupsFolder()},{type:'separator'},...(process.platform==='darwin'?[{role:'hide'},{role:'hideOthers'},{role:'unhide'},{type:'separator'}]:[]),{role:'quit'}]},
    {label:'编辑',submenu:[{role:'undo'},{role:'redo'},{type:'separator'},{role:'cut'},{role:'copy'},{role:'paste'},{role:'selectAll'}]},
    {label:'窗口',submenu:[{role:'minimize'},{role:'zoom'},{role:'front'}]},
  ]));
  await window.loadURL(origin);
  if(!smoke)window.show();
  if(!smoke) {
    setTimeout(checkAutomatically, 10000).unref();
    setInterval(checkAutomatically, 6 * 60 * 60 * 1000).unref();
  }
  app.on('activate',()=>{if(window){window.show();window.focus();}});
  backend.on('exit',()=>{if(window && !window.isDestroyed()){dialog.showErrorBox('本地服务已停止','请退出并重新打开 PagePort。');app.quit();}});
  if(smoke) {
    const output=process.env.PAGEPORT_SMOKE_DIR || path.join(appRoot,'artifacts');
    await mkdir(output,{recursive:true});
    const deadline=Date.now()+20000;
    let state;
    while(Date.now()<deadline) {
      const ready=await window.webContents.executeJavaScript(`!!document.querySelector('[aria-label="设置"]')`);
      if(ready)break;
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    // The smoke window is never shown. A native confirm() on a hidden window can
    // block forever (notably on Windows), so auto-accept prompts during checks.
    await window.webContents.executeJavaScript(`(() => { window.confirm=()=>true; window.alert=()=>{}; return true; })()`);
    const exampleDeadline=Date.now()+20000;
    if (process.platform === 'win32') {
      do {
        state=await window.webContents.executeJavaScript(`({
          rendered:document.querySelector('.prose-editor')?.innerText || '',
          sync:document.querySelector('.preview-state')?.textContent || '',
          errors:[...document.querySelectorAll('[role="alert"]')].map(e=>e.textContent)
        })`);
        if(state.rendered.includes('功能概述') && state.sync==='发布稿已同步')break;
        await new Promise(resolve=>setTimeout(resolve,200));
      } while(Date.now()<exampleDeadline);
      state.defaultExample = state.rendered.includes('功能概述') && state.sync==='发布稿已同步' && !state.errors.length;
      if(!state.defaultExample)throw new Error('Windows must start with the public example document.');
      await writeFile(path.join(output,'desktop-default-start.png'),(await window.webContents.capturePage()).toPNG());
    } else {
      const startsEmpty=await window.webContents.executeJavaScript(`!document.querySelector('.prose-editor') && !!document.querySelector('.empty-upload')`);
      if(!startsEmpty)throw new Error('macOS must start with an empty workspace.');
      await writeFile(path.join(output,'desktop-empty-start.png'),(await window.webContents.capturePage()).toPNG());
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="设置"]').click();[...document.querySelectorAll('.settings-row')].find(e=>e.textContent.includes('示例文档')).click()`);
    }
    do {
      state=await window.webContents.executeJavaScript(`({
        title:document.title,
        brand: {
          loaded:document.querySelector('.brand img')?.complete && document.querySelector('.brand img')?.naturalWidth>0,
          source:document.querySelector('.brand img')?.getAttribute('src'),
          blue:getComputedStyle(document.documentElement).getPropertyValue('--blue').trim(),
          mint:getComputedStyle(document.documentElement).getPropertyValue('--mint').trim()
        },
        preview:document.querySelector('iframe')?.getAttribute('srcdoc') || '',
        rendered:document.querySelector('.prose-editor')?.innerText || '',
        sync:document.querySelector('.preview-state')?.textContent || '',
        undoDisabled:document.querySelector('[aria-label^="撤销 ("]')?.disabled,
        errors:[...document.querySelectorAll('[role="alert"]')].map(e=>e.textContent),
        overflow:document.documentElement.scrollWidth>innerWidth
      })`);
      if(state.rendered?.includes('功能概述') && state.sync==='发布稿已同步') break;
      await new Promise(resolve=>setTimeout(resolve,200));
    } while(Date.now()<deadline);
    await new Promise(resolve=>setTimeout(resolve,500));
    if(process.argv.includes('--smoke-toc')) {
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="插入目录"]').click()`);
      const tocDeadline=Date.now()+15000;
      do {
        state.toc=await window.webContents.executeJavaScript(`({
          count:document.querySelectorAll('.contents-node').length,
          items:document.querySelectorAll('.contents-node nav button').length,
          sync:document.querySelector('.preview-state')?.textContent,
          errors:[...document.querySelectorAll('[role="alert"]')].map(e=>e.textContent)
        })`);
        if(state.toc.count===1 && state.toc.items>=5 && state.toc.sync==='发布稿已同步')break;
        await new Promise(resolve=>setTimeout(resolve,200));
      }while(Date.now()<tocDeadline);
      await window.webContents.executeJavaScript(`document.querySelector('.page-heading [role="tab"]:nth-child(2)').click()`);
      state.toc.sourceMarker=await window.webContents.executeJavaScript(`document.querySelector('textarea')?.value.includes('data-pageport-toc="true"')`);
      await window.webContents.executeJavaScript(`document.querySelector('.page-heading [role="tab"]:first-child').click();document.querySelector('.contents-node nav button').click()`);
      window.webContents.insertText('目录更新验证');
      await new Promise(resolve=>setTimeout(resolve,300));
      state.toc.liveUpdate=await window.webContents.executeJavaScript(`document.querySelector('.contents-node nav').textContent.includes('目录更新验证')`);
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label^="撤销 ("]').click()`);
      state.toc.undo=await window.webContents.executeJavaScript(`!document.querySelector('.contents-node nav').textContent.includes('目录更新验证')`);
      await window.webContents.executeJavaScript(`document.querySelector('.editor-mode-tools button').click()`);
      const previewDeadline=Date.now()+15000;
      do {
        state.toc.previewLinks=await window.webContents.executeJavaScript(`document.querySelector('iframe')?.contentDocument?.querySelectorAll('[data-pageport-toc] a').length || 0`);
        if(state.toc.previewLinks>=5)break;
        await new Promise(resolve=>setTimeout(resolve,200));
      }while(Date.now()<previewDeadline);
      await window.webContents.executeJavaScript(`document.querySelector('.editor-mode-tools button').click()`);
      state.toc.passed=state.toc.count===1 && state.toc.items>=5 && state.toc.sourceMarker && state.toc.liveUpdate && state.toc.undo && state.toc.previewLinks>=5 && !state.toc.errors.length;
    }
    if(process.argv.includes('--smoke-editor')) {
      state.modules=await window.webContents.executeJavaScript(`(() => {
        const common=document.querySelector('#tools-common').getAttribute('aria-selected')==='true';
        const hidden=!document.querySelector('[aria-label="插入图片"]').checkVisibility();
        document.querySelector('#tools-insert').click();
        return {common,hidden};
      })()`);
      await new Promise(resolve=>setTimeout(resolve,100));
      state.modules.insert=await window.webContents.executeJavaScript(`document.querySelector('[aria-label="插入图片"]').checkVisibility()`);
      await window.webContents.executeJavaScript(`document.querySelector('#tools-all').click()`);
      await new Promise(resolve=>setTimeout(resolve,100));
      state.modules.all=await window.webContents.executeJavaScript(`document.querySelector('[aria-label="插入图片"]').checkVisibility() && document.querySelector('[aria-label^="增加缩进 ("]')?.checkVisibility()`);
      state.clipboard=await window.webContents.executeJavaScript(`(() => {
        const data=new DataTransfer();
        data.setData('text/html','<div data-type="callout" data-callout-type="note"><p>Clipboard synthetic check</p></div><span data-type="status" data-color="green">Synthetic</span>');
        document.querySelector('.prose-editor').dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        return !!document.querySelector('.prose-editor [data-pageport-panel="note"]') && !!document.querySelector('.prose-editor [data-pageport-status="green"]');
      })()`);
      for(const selector of ['[aria-label="状态标签"]','.status-popover button[type="submit"]','[aria-label="提示面板"]','.panel-popover [data-panel="info"]']) {
        await window.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).click()`);
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      await new Promise(resolve=>setTimeout(resolve,300));
      state.editor=await window.webContents.executeJavaScript(`({
        status:!!document.querySelector('.prose-editor [data-pageport-status="blue"]'),
        panel:!!document.querySelector('.prose-editor [data-pageport-panel="info"]'),
        words:document.querySelector('.editor-status')?.textContent.includes('字数')
      })`);
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label^="查找与替换 ("]').click()`);
      await new Promise(resolve=>setTimeout(resolve,100));
      await window.webContents.executeJavaScript(`
        const input=document.querySelector('[aria-label="查找内容"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'功能');
        input.dispatchEvent(new Event('input',{bubbles:true}));
      `);
      await new Promise(resolve=>setTimeout(resolve,300));
      state.editor.search=await window.webContents.executeJavaScript(`document.querySelectorAll('.search-match').length>0`);
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="关闭查找"]').click()`);
      await new Promise(resolve=>setTimeout(resolve,1500));
      state.editor.errors=await window.webContents.executeJavaScript(`[...document.querySelectorAll('[role="alert"]')].map(e=>e.textContent)`);
      state.editor.passed=state.modules.common && state.modules.hidden && state.modules.insert && state.modules.all && state.clipboard && state.editor.status && state.editor.panel && state.editor.words && state.editor.search && !state.editor.errors.length;
    }
    if (process.argv.includes('--smoke-updates')) {
      state.spacing = [];
      for (const [name, width, height, focus] of [['normal',1440,960,false],['focus',1440,960,true],['narrow',940,700,false]]) {
        window.setSize(width,height);
        await window.webContents.executeJavaScript(`if(document.querySelector('.app-shell').classList.contains('focus-mode')!==${focus})document.querySelector('[aria-label="切换专注模式"]').click();
          document.querySelector('.rich-document-scroll').scrollTop=0;`);
        await new Promise(resolve=>setTimeout(resolve,200));
        const editor = await window.webContents.executeJavaScript(`(() => {
          const el=document.querySelector('.prose-editor'), style=getComputedStyle(el);
          return {left:parseFloat(style.paddingLeft),right:parseFloat(style.paddingRight),
            overflow:document.documentElement.scrollWidth>innerWidth};
        })()`);
        await writeFile(path.join(output,`desktop-spacing-${name}.png`),(await window.webContents.capturePage()).toPNG());
        await window.webContents.executeJavaScript(`document.querySelector('.editor-mode-tools button').click()`);
        const previewDeadline=Date.now()+5000;
        let preview;
        do {
          preview = await window.webContents.executeJavaScript(`(() => {
            const body=document.querySelector('iframe')?.contentDocument?.body;
            if(!body?.children.length)return null;
            const style=body.ownerDocument.defaultView.getComputedStyle(body);
            return {left:parseFloat(style.paddingLeft),right:parseFloat(style.paddingRight)};
          })()`);
          if(preview)break;
          await new Promise(resolve=>setTimeout(resolve,100));
        } while(Date.now()<previewDeadline);
        await writeFile(path.join(output,`desktop-preview-${name}.png`),(await window.webContents.capturePage()).toPNG());
        const focusRestore = !focus || await window.webContents.executeJavaScript(`(() => {
          const bar=document.querySelector('.focus-restore');
          if(!bar || !bar.checkVisibility())return false;
          const rect=bar.getBoundingClientRect();
          return rect.left>=0 && rect.right<=innerWidth && rect.top>=0 && !!bar.textContent.trim();
        })()`);
        state.spacing.push({name,editor,preview,focusRestore,passed:editor.left>=18 && editor.right>=18 && !editor.overflow && preview?.left>=18 && preview?.right>=18 && focusRestore});
        await window.webContents.executeJavaScript(`document.querySelector('.editor-mode-tools button').click()`);
      }
      window.setSize(1440,960);
      // The restore control must sit where the collapsed sidebar was, not at the
      // far end of the heading row.
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="收起文档栏"]').click()`);
      await new Promise(resolve=>setTimeout(resolve,250));
      state.sidebarCollapse = await window.webContents.executeJavaScript(`(() => {
        const button=document.querySelector('[aria-label="展开文档栏"]');
        if(!button || !button.checkVisibility())return {ok:false,restored:false};
        const rect=button.getBoundingClientRect();
        return {ok:rect.left<160,left:Math.round(rect.left),restored:false};
      })()`);
      await writeFile(path.join(output,'desktop-sidebar-collapsed.png'),(await window.webContents.capturePage()).toPNG());
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="展开文档栏"]')?.click()`);
      await new Promise(resolve=>setTimeout(resolve,250));
      state.sidebarCollapse.restored = await window.webContents.executeJavaScript(`!!document.querySelector('.workspace>.sidebar')?.checkVisibility()`);
      state.sidebarCollapse.passed = state.sidebarCollapse.ok && state.sidebarCollapse.restored;
      // A blank document must open straight into the editor, without an upload step.
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="新建空白文档"]').click()`);
      const blankDeadline = Date.now() + 8000;
      while (Date.now() < blankDeadline) {
        const ready = await window.webContents.executeJavaScript(`(document.querySelector('.file-item strong')?.textContent || '').includes('未命名')`);
        if (ready) break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      state.blank = await window.webContents.executeJavaScript(`({
        editor:!!document.querySelector('.prose-editor'),
        file:(document.querySelector('.file-item strong')?.textContent || '').trim(),
        notice:[...document.querySelectorAll('[role="status"]')].map(el=>el.textContent).join(' '),
        emptyState:!!document.querySelector('.empty-upload')
      })`);
      await writeFile(path.join(output,'desktop-blank.png'),(await window.webContents.capturePage()).toPNG());
      state.blank.passed = state.blank.editor && !state.blank.emptyState && state.blank.file.includes('未命名');
      // Focus mode must always offer an obvious way back to both sidebars.
      await window.webContents.executeJavaScript(`if(!document.querySelector('.app-shell').classList.contains('focus-mode'))document.querySelector('[aria-label="切换专注模式"]').click()`);
      await new Promise(resolve=>setTimeout(resolve,250));
      const focusBar = await window.webContents.executeJavaScript(`(() => {
        const bar=document.querySelector('.focus-restore');
        if(!document.querySelector('.app-shell').classList.contains('focus-mode') || !bar?.checkVisibility())return false;
        const rect=bar.getBoundingClientRect();
        return rect.left>=0 && rect.right<=innerWidth && rect.top>=0 && !!bar.textContent.trim();
      })()`);
      await window.webContents.executeJavaScript(`document.querySelector('.focus-restore')?.click()`);
      await new Promise(resolve=>setTimeout(resolve,250));
      state.focusRestore = focusBar && await window.webContents.executeJavaScript(`!document.querySelector('.app-shell').classList.contains('focus-mode') && !!document.querySelector('.workspace>.sidebar')?.checkVisibility() && !!document.querySelector('.workspace>.publish-panel')?.checkVisibility()`);
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="设置"]').click()`);
      await new Promise(resolve=>setTimeout(resolve,100));
      state.settings = await window.webContents.executeJavaScript(`({
        general:document.querySelector('#settings-general').checkVisibility(),
        actions:[...document.querySelectorAll('.settings-row')].map(el=>el.textContent),
        cleanToolbar:!document.querySelector('.top-actions [aria-label="检查更新"]') && !document.querySelector('.top-actions [aria-label="清除会话"]'),
        focused:!!document.activeElement.closest('.settings-modal')
      })`);
      await writeFile(path.join(output,'desktop-settings.png'),(await window.webContents.capturePage()).toPNG());
      await window.webContents.executeJavaScript(`document.querySelectorAll('.settings-row')[1].click()`);
      await new Promise(resolve=>setTimeout(resolve,100));
      state.settings.history=await window.webContents.executeJavaScript(`!!document.querySelector('#history-heading') && !document.querySelector('.settings-overlay').checkVisibility()`);
      await window.webContents.executeJavaScript(`document.querySelector('.history-modal .modal-close').click();document.querySelector('[aria-label="设置"]').click()`);
      await new Promise(resolve=>setTimeout(resolve,100));
      await window.webContents.executeJavaScript(`document.querySelector('#settings-general-tab').focus();document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}))`);
      await new Promise(resolve=>setTimeout(resolve,100));
      state.settings.backupsTab=await window.webContents.executeJavaScript(`document.querySelector('#settings-backups-tab').getAttribute('aria-selected')==='true' && document.activeElement.id==='settings-backups-tab'`);
      await window.webContents.executeJavaScript(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}))`);
      await new Promise(resolve=>setTimeout(resolve,100));
      state.settings.keyboard=state.settings.backupsTab && await window.webContents.executeJavaScript(`document.querySelector('#settings-updates-tab').getAttribute('aria-selected')==='true' && document.activeElement.id==='settings-updates-tab'`);
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="本机备份"]').click()`);
      await new Promise(resolve=>setTimeout(resolve,400));
      state.backups = await window.webContents.executeJavaScript(`({
        visible:!!document.querySelector('#settings-backups')?.checkVisibility(),
        retention:document.querySelector('#backup-retention')?.value,
        folder:!!document.querySelector('.backup-open-folder'),
        list:!!document.querySelector('.backup-list'),
        focused:!!document.activeElement?.closest('.settings-modal'),
        items:document.querySelectorAll('.backup-item').length,
        restoreLabel:(document.querySelector('.backup-restore')?.textContent || '').includes('载入编辑区'),
        localOnly:!document.querySelector('#restore-url') && !document.querySelector('#restore-password'),
        note:(document.querySelector('.backup-restore-note')?.textContent || '').includes('不会改动 Confluence 页面')
      })`);
      await writeFile(path.join(output,'desktop-backups.png'),(await window.webContents.capturePage()).toPNG());
      window.setSize(940,700);
      await new Promise(resolve=>setTimeout(resolve,250));
      state.backups.narrowOverflow=await window.webContents.executeJavaScript(`(() => {
        const rect=document.querySelector('.backup-modal')?.getBoundingClientRect();
        return !rect || rect.left<0 || rect.right>innerWidth || rect.bottom>innerHeight || rect.top<0;
      })()`);
      await writeFile(path.join(output,'desktop-backups-narrow.png'),(await window.webContents.capturePage()).toPNG());
      window.setSize(1440,960);
      await new Promise(resolve=>setTimeout(resolve,200));
      state.backups.passed=state.backups.visible && state.backups.retention==='7' && state.backups.folder && state.backups.list && state.backups.focused &&
        state.backups.items>=1 && state.backups.restoreLabel && state.backups.localOnly && state.backups.note && !state.backups.narrowOverflow;
      state.settings.keyboard=state.settings.keyboard && state.backups.passed;
      // Restoring a backup must land in the editor preview, not on the live page.
      await window.webContents.executeJavaScript(`document.querySelector('.backup-item .backup-restore').click()`);
      const restoreDeadline = Date.now() + 8000;
      while (Date.now() < restoreDeadline) {
        const done = await window.webContents.executeJavaScript(`!document.querySelector('.settings-overlay')?.checkVisibility() && (document.querySelector('.prose-editor')?.textContent || '').includes('备份正文')`);
        if (done) break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      state.restore = await window.webContents.executeJavaScript(`({
        closed:!document.querySelector('.settings-overlay').checkVisibility(),
        editor:!!document.querySelector('.prose-editor'),
        text:(document.querySelector('.prose-editor')?.textContent || '').includes('备份正文'),
        notice:[...document.querySelectorAll('[role="status"]')].map(el=>el.textContent).join(' ').includes('载入编辑区')
      })`);
      await writeFile(path.join(output,'desktop-backup-restored.png'),(await window.webContents.capturePage()).toPNG());
      state.restore.passed=state.restore.closed && state.restore.editor && state.restore.text && state.restore.notice;
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="设置"]').click()`);
      await new Promise(resolve=>setTimeout(resolve,200));
      await window.webContents.executeJavaScript(`document.querySelector('#settings-updates-tab').click()`);
      await new Promise(resolve=>setTimeout(resolve,150));
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="检查更新"]').click()`);
      await new Promise(resolve=>setTimeout(resolve,500));
      state.updates = await window.webContents.executeJavaScript(`({
        heading: document.querySelector('#update-heading')?.textContent,
        notes: !!document.querySelector('.update-notes'),
        fallback: [...document.querySelectorAll('.update-modal button')].some(b=>b.textContent.includes('前往发布页')),
        focused: !!document.activeElement?.closest('.update-modal'),
        overflow: document.documentElement.scrollWidth > innerWidth
      })`);
      state.settings.focusTrap=await window.webContents.executeJavaScript(`(() => {
        const controls=[...document.querySelectorAll('.settings-modal button:not(:disabled), .settings-modal input:not(:disabled)')]
          .filter(el=>el.tabIndex>=0 && el.getClientRects().length);
        controls.at(-1).focus();
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}));
        const forward=document.activeElement===controls[0];
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',shiftKey:true,bubbles:true,cancelable:true}));
        return forward && document.activeElement===controls.at(-1);
      })()`);
      await writeFile(path.join(output,'desktop-updates.png'),(await window.webContents.capturePage()).toPNG());
      const mockInstaller = Buffer.from('PagePort isolated update download test');
      const mockName = process.platform==='win32' ? 'PagePort-99.0.0-x64-setup.exe' : `PagePort-99.0.0-${process.arch}.dmg`;
      updater.options.fetcher = async address => address.includes('api.github.com') ? Response.json({
        tag_name:'v99.0.0',body:'下载与校验测试',assets:[{name:mockName,state:'uploaded',size:mockInstaller.length,
          digest:`sha256:${require('node:crypto').createHash('sha256').update(mockInstaller).digest('hex')}`,
          browser_download_url:`https://github.com/chopperH0824/pageport/releases/download/v99.0.0/${mockName}`}],
      }) : new Response(mockInstaller);
      await updater.check();
      await new Promise(resolve=>setTimeout(resolve,100));
      await window.webContents.executeJavaScript(`document.querySelector('.update-modal button.primary').click()`);
      const downloadDeadline = Date.now()+5000;
      while (updater.state.status !== 'downloaded' && Date.now()<downloadDeadline) await new Promise(resolve=>setTimeout(resolve,100));
      state.updates.downloaded = updater.state.status === 'downloaded' &&
        await window.webContents.executeJavaScript(`document.querySelector('.update-verified')?.textContent.includes('SHA-256')`);
      state.updates.cleanupOption = process.platform !== 'win32' ||
        await window.webContents.executeJavaScript(`document.querySelector('[aria-label="安装完成后删除安装包"]')?.checked === true`);
      if (process.platform !== 'win32') {
        await window.webContents.executeJavaScript(`document.querySelector('.update-modal button.primary').click()`);
      } else {
        await window.webContents.executeJavaScript(`window.pageportDesktop.updates.reveal()`);
      }
      state.updates.reveal = smokeShellActions.some(item =>
        item.action === 'reveal' && item.file === updater.downloaded?.file);
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="自动检查更新"]').click()`);
      await new Promise(resolve=>setTimeout(resolve,100));
      state.updates.preference = !automaticUpdates && JSON.parse(await readFile(path.join(app.getPath('userData'),'update-settings.json'),'utf8')).automatic === false;
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="此版本不再提醒"]').click()`);
      await new Promise(resolve=>setTimeout(resolve,100));
      const ignoredSettings = JSON.parse(await readFile(path.join(app.getPath('userData'),'update-settings.json'),'utf8'));
      state.updates.ignore = ignoredSettings.ignoredVersion === '99.0.0' &&
        await window.webContents.executeJavaScript(`document.querySelector('[aria-label="此版本不再提醒"]').checked`);
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="此版本不再提醒"]').click()`);
      await new Promise(resolve=>setTimeout(resolve,100));
      state.updates.unignore = !(JSON.parse(await readFile(path.join(app.getPath('userData'),'update-settings.json'),'utf8')).ignoredVersion);
      window.setSize(940,700);
      await new Promise(resolve=>setTimeout(resolve,200));
      state.updates.narrowOverflow = await window.webContents.executeJavaScript(`(() => {
        const rect = document.querySelector('.update-modal').getBoundingClientRect();
        return rect.left < 0 || rect.right > innerWidth || rect.bottom > innerHeight || rect.top < 0;
      })()`);
      await writeFile(path.join(output,'desktop-updates-downloaded.png'),(await window.webContents.capturePage()).toPNG());
      await window.webContents.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`);
      await new Promise(resolve=>setTimeout(resolve,100));
      state.settings.escape=await window.webContents.executeJavaScript(`!document.querySelector('.settings-overlay').checkVisibility() && document.activeElement.getAttribute('aria-label')==='设置'`);
      state.settings.badge=await window.webContents.executeJavaScript(`!!document.querySelector('.settings-trigger .update-dot')`);
      sendUpdateState(true);
      await new Promise(resolve=>setTimeout(resolve,100));
      state.settings.menu=await window.webContents.executeJavaScript(`document.querySelector('.settings-overlay').checkVisibility() && document.querySelector('#settings-updates').checkVisibility()`);
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label="关闭设置"]').click()`);
      state.settings.passed=state.settings.general && state.settings.actions.some(text=>text.includes('示例文档')) &&
        state.settings.actions.some(text=>text.includes('清除会话')) && state.settings.history && state.settings.cleanToolbar && state.settings.focused &&
        state.settings.keyboard && state.settings.focusTrap && state.settings.escape && state.settings.badge && state.settings.menu &&
        state.backups?.passed && state.restore?.passed && state.focusRestore && state.sidebarCollapse?.passed && state.blank?.passed;
      state.updates.passed = state.updates.heading === 'PagePort 99.0.0' && state.updates.notes && state.updates.fallback && state.updates.focused &&
        state.updates.downloaded && state.updates.reveal && state.updates.cleanupOption && state.updates.preference && state.updates.ignore && state.updates.unignore &&
        !state.updates.overflow && !state.updates.narrowOverflow;
      window.setSize(1440,960);
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    if(process.argv.includes('--smoke-editor')) {
      const brandBytes=await readFile(path.join(appRoot,'dist','brand.png'));
      const synthetic=`<h1>本地保存验证</h1><p><img width="160" src="data:image/png;base64,${brandBytes.toString('base64')}" alt="PagePort 测试图"></p>`+
        Array.from({length:12},(_,index)=>`<h2>跳转章节 ${index+1}</h2>${'<p>用于验证目录滚动和本地保存的公开合成正文。</p>'.repeat(12)}`).join('');
      const confluenceHtml=synthetic.replace(/src="data:[^"]+"/,'src="embedded-image"');
      const confluenceMime='Subject: Exported From Confluence\r\nMIME-Version: 1.0\r\nContent-Type: multipart/related; boundary="pageport-smoke"\r\n\r\n'+
        '--pageport-smoke\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n'+Buffer.from(confluenceHtml).toString('base64')+'\r\n'+
        '--pageport-smoke\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\nContent-Location: file:///embedded-image\r\n\r\n'+brandBytes.toString('base64')+'\r\n--pageport-smoke--\r\n';
      await window.webContents.executeJavaScript(`(() => {
        const input=document.querySelector('.sidebar input[type="file"]'), transfer=new DataTransfer();
        transfer.items.add(new File([${JSON.stringify(confluenceMime)}],'本地保存验证.doc',{type:'application/msword'}));
        input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
      })()`);
      const importDeadline=Date.now()+15000;
      while(Date.now()<importDeadline) {
        if(await window.webContents.executeJavaScript(`document.querySelectorAll('.outline-nav button').length===13 && !!document.querySelector('.prose-editor img')`))break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      state.navigation=[];
      for(const mode of ['edit','preview','source','checks']) {
        await window.webContents.executeJavaScript(`(() => {
          document.querySelector('.rich-document-scroll').scrollTop=0;
          ${mode==='preview'?"document.querySelector('.editor-mode-tools button').click();":''}
          ${mode==='source'?"document.querySelectorAll('.page-heading [role=\"tab\"]')[1].click();":''}
          ${mode==='checks'?"document.querySelectorAll('.page-heading [role=\"tab\"]')[2].click();":''}
        })()`);
        await new Promise(resolve=>setTimeout(resolve,150));
        await window.webContents.executeJavaScript(`document.querySelectorAll('.outline-nav button')[10].click()`);
        await new Promise(resolve=>setTimeout(resolve,300));
        state.navigation.push(await window.webContents.executeJavaScript(`(() => {
          const scroll=document.querySelector('.rich-document-scroll'), heading=document.querySelectorAll('.prose-editor h2')[9];
          const delta=heading.getBoundingClientRect().top-scroll.getBoundingClientRect().top;
          return {mode:${JSON.stringify(mode)},top:scroll.scrollTop,delta,passed:scroll.scrollTop>500 && delta>=0 && delta<50 && !document.querySelector('iframe')};
        })()`));
      }
      await writeFile(path.join(output,'desktop-outline-jump.png'),(await window.webContents.capturePage()).toPNG());
      const originalSaveDialog=dialog.showSaveDialog;
      state.saving=[];
      try {
        for(const format of ['docx','doc','md']) {
          const target=path.join(output,`saved-document.${format}`);
          dialog.showSaveDialog=async()=>({canceled:false,filePath:target});
          await window.webContents.executeJavaScript(`(() => {
            const select=document.querySelector('[aria-label="保存格式"]');
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,${JSON.stringify(format)});
            select.dispatchEvent(new Event('change',{bubbles:true}));
          })()`);
          await new Promise(resolve=>setTimeout(resolve,100));
          await window.webContents.executeJavaScript(`document.querySelector('[aria-label="保存到文件"]').click()`);
          const saveDeadline=Date.now()+20000;
          while(Date.now()<saveDeadline) {
            if(await window.webContents.executeJavaScript(`(document.querySelector('.file-item strong')?.textContent || '')===${JSON.stringify(path.basename(target))} && !document.querySelector('[aria-label="保存到文件"]').disabled`))break;
            await new Promise(resolve=>setTimeout(resolve,100));
          }
          const bytes=await readFile(target);
          let imagePreserved=false;
          if(format==='docx') {
            const zip=await require('jszip').loadAsync(bytes);
            const images=await Promise.all(zip.file(/^word\/media\/[^/]+$/).map(entry=>entry.async('nodebuffer')));
            imagePreserved=images.some(image=>image.equals(brandBytes));
          } else if(format==='doc') {
            const {extractConfluenceExport}=await import('../server/confluence-export.js');
            imagePreserved=(await extractConfluenceExport(bytes))?.html.includes(brandBytes.toString('base64'));
          } else imagePreserved=bytes.toString().includes(brandBytes.toString('base64'));
          state.saving.push({format,bytes:bytes.length,passed:!!imagePreserved});
        }
      } finally {dialog.showSaveDialog=originalSaveDialog;}
      await writeFile(path.join(output,'desktop-saved.png'),(await window.webContents.capturePage()).toPNG());
      const layoutTable='<table style="width:720px;table-layout:fixed"><colgroup><col style="width:180px"><col style="width:540px"></colgroup><tbody><tr style="height:48px"><th style="width:180px;padding:6px 8px;vertical-align:middle">Column A</th><th style="width:540px">Column B</th></tr><tr><td colspan="2" style="height:64px">Merged content</td></tr></tbody></table>';
      await window.webContents.executeJavaScript(`(() => {
        const input=document.querySelector('.sidebar input[type="file"]'), transfer=new DataTransfer();
        transfer.items.add(new File(['<h1>在线引用验证</h1><p>正文<span data-confluence-image="https://example.invalid/remote.png?version=2&amp;preview=true" data-width="480" data-height="240">图片</span></p><p><img src="data:image/png;base64,${brandBytes.toString('base64')}" width="160" height="80"></p>'],'online-reference.html',{type:'text/html'}));
        input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
      })()`);
      const remoteDeadline=Date.now()+15000;
      while(Date.now()<remoteDeadline) {
        if(await window.webContents.executeJavaScript(`!!document.querySelector('.prose-editor [data-confluence-image]')`))break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      await window.webContents.executeJavaScript(`(() => {
        const editor=document.querySelector('.prose-editor');
        editor.focus();const selection=getSelection(),range=document.createRange();range.selectNodeContents(editor);range.collapse(false);selection.removeAllRanges();selection.addRange(range);
        const data=new DataTransfer();data.setData('text/html',${JSON.stringify(layoutTable)});
        editor.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
      })()`);
      await window.webContents.executeJavaScript(`(() => {
        const editor=document.querySelector('.prose-editor');editor.focus();
        const selection=getSelection(),range=document.createRange();range.selectNodeContents(editor);range.collapse(false);selection.removeAllRanges();selection.addRange(range);
        document.execCommand('insertText',false,' edited');
      })()`);
      await new Promise(resolve=>setTimeout(resolve,2200));
      const layoutSyncDeadline=Date.now()+15000;
      while(Date.now()<layoutSyncDeadline) {
        if(await window.webContents.executeJavaScript(`document.querySelector('.preview-state')?.textContent==='发布稿已同步'`))break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      state.tableLayout=await window.webContents.executeJavaScript(`(() => {
        const table=document.querySelector('.prose-editor table');
        const cols=Array.from(table?.querySelectorAll(':scope > colgroup > col') || []).map(col=>col.style.width);
        return {width:table?.style.width,columns:cols,passed:table?.style.width==='720px' && cols.join(',')==='180px,540px' &&
          table.querySelector('tr').style.height==='48px' && table.querySelector('th').style.padding==='6px 8px' &&
          table.querySelector('td').getAttribute('colspan')==='2'};
      })()`);
      const layoutSource=await window.webContents.executeJavaScript(`(async () => {
        Array.from(document.querySelectorAll('.tabs button')).find(button=>button.textContent.includes('源文件')).click();
        await new Promise(resolve=>setTimeout(resolve,200));
        const source=document.querySelector('textarea[aria-label="文档源文件"]')?.value || '';
        Array.from(document.querySelectorAll('.tabs button')).find(button=>button.textContent.includes('编辑预览')).click();
        return /<col[^>]*width:\\s*180px/.test(source) && /<col[^>]*width:\\s*540px/.test(source) && /height:\\s*48px/.test(source) && /padding:\\s*6px 8px/.test(source);
      })()`);
      state.tableLayout.sourcePreserved=layoutSource;
      state.tableLayout.passed=state.tableLayout.passed && layoutSource;
      state.remoteImages=await window.webContents.executeJavaScript(`(() => {
        const editor=document.querySelector('.prose-editor'), marker=editor.querySelector('[data-confluence-image]');
        const image=editor.querySelector('img[src^="data:"]');
        return {width:image?.getAttribute('width'),height:image?.getAttribute('height'),remoteWidth:marker?.getAttribute('data-width'),remoteHeight:marker?.getAttribute('data-height'),synced:document.querySelector('.preview-state').textContent,passed:!!marker && marker.getAttribute('data-confluence-image')==='https://example.invalid/remote.png?version=2&preview=true' && marker.getAttribute('data-height')==='240' && marker.getAttribute('data-width')==='480' &&
          image?.getAttribute('width')==='160' && image?.getAttribute('height')==='80' && !editor.querySelector('[data-pageport-missing-image]') && document.querySelector('.preview-state').textContent==='发布稿已同步' &&
          !document.body.textContent.includes('有 1 项内容需要处理') && !document.body.textContent.includes('有待处理的阻断项')};
      })()`);
      await writeFile(path.join(output,'desktop-online-reference.png'),(await window.webContents.capturePage()).toPNG());
      const tableSizes = () => window.webContents.executeJavaScript(`(() => {
        const table=document.querySelector('.prose-editor table');
        const cols=[...table.querySelectorAll(':scope > colgroup > col')];
        return {columns:cols.map(col=>Math.round(col.getBoundingClientRect().width)),
          rows:[...table.rows].map(row=>Math.round(row.getBoundingClientRect().height))};
      })()`);
      const dragTableEdge = async (axis, delta) => {
        const point=await window.webContents.executeJavaScript(`(() => {
          const table=document.querySelector('.prose-editor table');
          table.scrollIntoView({block:'center',inline:'nearest'});
          const rect=table.rows[${axis==='column'?0:1}].cells[0].getBoundingClientRect();
          return {x:Math.round(${axis==='column'?'rect.right - 2':'rect.left + 55'}),y:Math.round(${axis==='column'?'(rect.top + rect.bottom) / 2':'rect.bottom - 2'})};
        })()`);
        const input=window.webContents;
        input.sendInputEvent({type:'mouseMove',...point});
        await new Promise(resolve=>setTimeout(resolve,100));
        const guide=await input.executeJavaScript(`document.querySelector('.prose-editor').dataset.tableResize`);
        input.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...point});
        const end={x:point.x+(axis==='column'?delta:0),y:point.y+(axis==='row'?delta:0)};
        input.sendInputEvent({type:'mouseMove',...end,modifiers:['leftButtonDown']});
        await new Promise(resolve=>setTimeout(resolve,100));
        if (axis==='column') await writeFile(path.join(output,'desktop-table-resize-guide.png'),(await input.capturePage()).toPNG());
        input.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...end});
        await new Promise(resolve=>setTimeout(resolve,100));
        return guide===axis;
      };
      const initialTable=await tableSizes();
      const columnGuide=await dragTableEdge('column',44);
      const widerTable=await tableSizes();
      const rowGuide=await dragTableEdge('row',32);
      const tallerTable=await tableSizes();
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label^="撤销 ("]').click()`);
      const undoneTable=await tableSizes();
      await window.webContents.executeJavaScript(`document.querySelector('[aria-label^="重做 ("]').click()`);
      const redoneTable=await tableSizes();
      await new Promise(resolve=>setTimeout(resolve,2200));
      const resizedSource=await window.webContents.executeJavaScript(`(async () => {
        const button=label=>[...document.querySelectorAll('.tabs button')].find(el=>el.textContent.includes(label));
        button('源文件').click();
        await new Promise(resolve=>setTimeout(resolve,200));
        const source=document.querySelector('textarea[aria-label="文档源文件"]')?.value || '';
        button('编辑预览').click();
        return source.includes('width: ${widerTable.columns[0]}px') && source.includes('height: ${tallerTable.rows[1]}px') &&
          source.includes('colspan="2"') && source.includes('padding: 6px 8px');
      })()`);
      window.setSize(940,700);
      await new Promise(resolve=>setTimeout(resolve,200));
      const narrowTable=await window.webContents.executeJavaScript(`(() => {
        const wrapper=document.querySelector('.prose-editor .tableWrapper');
        const table=wrapper.querySelector('table');
        table.scrollIntoView({block:'center',inline:'nearest'});
        return wrapper.scrollWidth>wrapper.clientWidth && document.documentElement.scrollWidth<=innerWidth;
      })()`);
      await writeFile(path.join(output,'desktop-table-resize-narrow.png'),(await window.webContents.capturePage()).toPNG());
      window.setSize(1440,960);
      state.tableResize={initialTable,widerTable,tallerTable,undoneTable,redoneTable,columnGuide,rowGuide,resizedSource,narrowTable,
        passed:columnGuide && rowGuide && resizedSource && narrowTable &&
          Math.abs(widerTable.columns[0]-initialTable.columns[0]-44)<=1 &&
          Math.abs(widerTable.columns[1]-initialTable.columns[1])<=1 &&
          tallerTable.rows[1]-widerTable.rows[1]>=31 &&
          JSON.stringify(undoneTable)===JSON.stringify(widerTable) && JSON.stringify(redoneTable)===JSON.stringify(tallerTable)};
      // Remove the isolated window's session cookie to exercise the real 403
      // and recovery path without waiting through the server's 30-minute TTL.
      const sessionRequests=[];
      isolatedSession.webRequest.onCompleted({urls:[`${origin}/api/*`]},({url,statusCode})=>{
        sessionRequests.push([url.slice(origin.length),statusCode]);
      });
      await isolatedSession.cookies.remove(origin,'pageport');
      await window.webContents.executeJavaScript(`(() => {
        const editor=document.querySelector('.prose-editor');
        window.sessionSmokeEditor=editor;
        editor.focus();
        const selection=getSelection(),range=document.createRange();
        range.selectNodeContents(editor);range.collapse(false);selection.removeAllRanges();selection.addRange(range);
        document.execCommand('insertText',false,' Session recovery unsaved edit');
      })()`);
      const recoveryDeadline=Date.now()+15000;
      while(Date.now()<recoveryDeadline) {
        if(sessionRequests.some(([url,status])=>url==='/api/convert?allowEmpty=1' && status===200) &&
          await window.webContents.executeJavaScript(`document.querySelector('.preview-state')?.textContent==='发布稿已同步'`))break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      state.sessionRecovery=await window.webContents.executeJavaScript(`(() => {
        const editor=window.sessionSmokeEditor;
        const retained=editor===document.querySelector('.prose-editor') &&
          editor.innerText.includes('Session recovery unsaved edit') && !!editor.querySelector('img[src^="data:"]');
        return {retained,errors:[...document.querySelectorAll('[role="alert"]')].map(e=>e.textContent)};
      })()`);
      state.sessionRecovery.refreshed=sessionRequests.some(([url,status])=>url==='/api/bootstrap' && status===200) &&
        sessionRequests.filter(([url])=>url==='/api/convert?allowEmpty=1').map(([,status])=>status).join(',')==='403,200';
      await window.webContents.executeJavaScript(`document.querySelectorAll('.page-heading [role="tab"]')[1].click()`);
      state.sessionRecovery.unsaved=await window.webContents.executeJavaScript(`document.querySelector('.source-toolbar span')?.textContent.includes('未导出') && document.querySelector('.source-view textarea')?.value.includes('Session recovery unsaved edit')`);
      await writeFile(path.join(output,'desktop-session-restored.png'),(await window.webContents.capturePage()).toPNG());
      await isolatedSession.cookies.remove(origin,'pageport');
      await window.webContents.executeJavaScript(`(() => {
        const input=document.querySelector('.sidebar input[type="file"]'), transfer=new DataTransfer();
        transfer.items.add(new File(['# Next document\\n\\nImported after recovery.'],'next-document.md',{type:'text/markdown'}));
        input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
      })()`);
      const nextDeadline=Date.now()+15000;
      while(Date.now()<nextDeadline) {
        if(await window.webContents.executeJavaScript(`document.querySelector('.prose-editor h1')?.textContent==='Next document'`))break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      state.sessionRecovery.nextImport=sessionRequests.filter(([url])=>url==='/api/convert').map(([,status])=>status).join(',')==='403,200' &&
        !sessionRequests.some(([url])=>url==='/api/publish') && await window.webContents.executeJavaScript(`document.querySelector('.prose-editor h1')?.textContent==='Next document' && !document.querySelector('[role="alert"]')`);
      isolatedSession.webRequest.onCompleted(null);
      const recovery=state.sessionRecovery;
      recovery.passed=recovery.retained && recovery.refreshed && recovery.unsaved && recovery.nextImport && !recovery.errors.length;
      await writeFile(path.join(output,'desktop-smoke.json'),JSON.stringify(state,null,2));
      if(!recovery.passed)throw new Error('Desktop session recovery did not preserve the unsaved editor or allow another import.');
      if(!state.tableResize.passed)throw new Error('Table edge dragging, undo/redo, persistence or narrow layout failed.');
      if(!state.navigation.every(item=>item.passed) || !state.saving.every(item=>item.passed) || !state.remoteImages.passed || !state.tableLayout.passed)throw new Error('Outline navigation, image export, online image or table layout preservation failed.');
    }
    await writeFile(path.join(output,'desktop-smoke.json'),JSON.stringify(state,null,2));
    await writeFile(path.join(output,'desktop.png'),(await window.webContents.capturePage()).toPNG());
    if(state.toc) {
      window.setSize(940,700);
      await new Promise(resolve=>setTimeout(resolve,200));
      state.toc.narrowOverflow=await window.webContents.executeJavaScript(`document.documentElement.scrollWidth>innerWidth`);
      state.controlsFit=await window.webContents.executeJavaScript(`(() => {
        const tabs=document.querySelector('.page-heading .tabs').getBoundingClientRect();
        const actions=document.querySelector('.page-heading-actions').getBoundingClientRect();
        return tabs.right<=actions.left || tabs.bottom<=actions.top || actions.bottom<=tabs.top;
      })()`);
      if(!state.controlsFit)throw new Error('Heading controls overlap in the narrow window.');
      await writeFile(path.join(output,'desktop-narrow.png'),(await window.webContents.capturePage()).toPNG());
      await writeFile(path.join(output,'desktop-smoke.json'),JSON.stringify(state,null,2));
    }
    app.exit(state.brand?.loaded && state.brand.source==='/brand.png' && state.brand.blue==='#2463eb' && state.brand.mint==='#008a78' && state.rendered?.includes('功能概述') && state.sync==='发布稿已同步' && !state.errors.length && !state.overflow && (!state.toc || (state.toc.passed && !state.toc.narrowOverflow)) && (!state.editor || state.editor.passed) && (!state.updates || state.updates.passed) && (!state.settings || state.settings.passed) && (!state.spacing || state.spacing.every(item=>item.passed)) ? 0 : 1);
  }
}
app.on('window-all-closed',()=>app.quit());
app.on('before-quit',()=>{if(backend){backend.removeAllListeners('exit');backend.kill();}});
process.on('exit',()=>backend?.kill());
