// QuickForm Suite - Video Feedback — Pure Browser / GitHub Pages Platform Bridge
// Automatically activates ONLY when running in a standard web browser (GitHub Pages / HTTPS / localhost).
// In Electron Desktop (.exe), preload.js sets window.vidnoteDesktop beforehand so this file exits immediately.

(() => {
  'use strict';
  if (window.vidnoteDesktop) return;

  const DB_NAME = 'QuickFormWebDB_v1';
  const DB_VER = 1;
  const LS_WEB_HIST = 'qf_web_browsing_history_v1';
  const LS_GOOGLE_CFG = 'qf_google_web_cfg_v1';
  const LS_GOOGLE_TOK = 'qf_google_web_tok_v1';
  const VIDEO_EXT_RE = /\.(mp4|mov|m4v|webm|mkv)$/i;

  // Built-in QuickForm Suite Web OAuth Client ID authorized for https://nguyentandaizzz-alt.github.io
  const BUILT_IN_WEB_CLIENT_ID = '364605867665-ja6sai4gj242em377ai9jfnt7hdclo8t.apps.googleusercontent.com';
  // Referrer-restricted (nguyentandaizzz-alt.github.io/*) read-only Google Drive API key for login-free public Drive links
  const BUILT_IN_PUBLIC_DRIVE_API_KEY = 'AIzaSyCzybUMvIbenPIddlJku2l6CH_oN0iEBUQ';

  const GOOGLE_SCOPES = [
    'openid',
    'email',
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/documents',
    'https://www.googleapis.com/auth/drive'
  ].join(' ');

  /* =========================================================================
   * 1. INDEXEDDB STORAGE (PERSISTS FileSystemHandle OBJECTS ACROSS RELOADS!)
   * ========================================================================= */
  let dbPromise = null;
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('handles')) db.createObjectStore('handles');
        if (!db.objectStoreNames.contains('virtual_fb')) db.createObjectStore('virtual_fb');
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function idbGet(store, key) {
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } catch (_) {
      return undefined;
    }
  }

  async function idbSet(store, key, val) {
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(val, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {}
  }

  function getFileStem(filename) {
    const s = String(filename || '');
    const i = s.lastIndexOf('.');
    return i > 0 ? s.slice(0, i) : s;
  }

  function getFeedbackFolderName(stem) {
    const safe = String(stem || 'video').replace(/[<>:"/\\|?*]/g, '_').trim();
    return `Feedback_${safe}`;
  }

  async function ensureHandlePerm(handle, mode = 'readwrite') {
    if (!handle) return false;
    try {
      if (typeof handle.queryPermission === 'function') {
        const q = await handle.queryPermission({ mode });
        if (q === 'granted') return true;
      }
      if (typeof handle.requestPermission === 'function') {
        const r = await handle.requestPermission({ mode });
        return r === 'granted';
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  /* =========================================================================
   * 2. FILE SYSTEM ACCESS API + VIRTUAL INDEXEDDB FALLBACK
   * ========================================================================= */
  const activeObjectUrls = new Map(); // fileKey -> blobUrl
  let defaultSaveDirLabel = localStorage.getItem('qf_web_save_dir_label') || 'Tự động lưu trên trình duyệt (Bấm Đổi thư mục để lưu ra ổ cứng)';

  async function readJsonFromDirHandle(dirHandle, stem) {
    try {
      const fbDir = await dirHandle.getDirectoryHandle(getFeedbackFolderName(stem), { create: false });
      const fh = await fbDir.getFileHandle(`${stem}.vidnote.json`, { create: false });
      const file = await fh.getFile();
      const data = JSON.parse(await file.text());
      return { data, fbDir };
    } catch (_) {
      return { data: null, fbDir: null };
    }
  }

  async function scanDirHandleVideos(dirHandle, dirId, prefix = '', depth = 0) {
    const out = [];
    for await (const [name, handle] of dirHandle.entries()) {
      if (handle.kind === 'file' && VIDEO_EXT_RE.test(name)) {
        const relPath = prefix ? `${prefix}/${name}` : name;
        const stem = getFileStem(name);
        const fileId = `idb://file/${dirId}::${relPath}`;
        const subDirId = prefix ? `idb://dir/${dirId}::${prefix}` : `idb://dir/${dirId}`;
        await idbSet('handles', fileId, handle);
        if (prefix) await idbSet('handles', subDirId, dirHandle);

        const { data } = await readJsonFromDirHandle(dirHandle, stem);
        out.push({
          name,
          relPath,
          stem,
          filePath: fileId,
          parentDir: subDirId,
          fbCount: data && Array.isArray(data.feedbacks) ? data.feedbacks.length : 0,
          watched: Boolean(data && data.watched)
        });
      } else if (handle.kind === 'directory' && depth < 1 && !name.startsWith('Feedback_') && !name.endsWith('_feedback_anh')) {
        const sub = await scanDirHandleVideos(handle, dirId, prefix ? `${prefix}/${name}` : name, depth + 1);
        out.push(...sub);
      }
    }
    return out;
  }

  async function getDefaultParentDirKey() {
    const saved = await idbGet('handles', 'idb://dir/default_save_dir');
    return saved ? 'idb://dir/default_save_dir' : 'idb://virtual';
  }

  const webFs = {
    async pickFolder() {
      if (typeof window.showDirectoryPicker !== 'function') {
        return { canceled: true };
      }
      try {
        const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
        const ok = await ensureHandlePerm(dirHandle, 'readwrite');
        if (!ok) return { canceled: true };
        const dirId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        await idbSet('handles', `idb://dir/${dirId}`, dirHandle);
        const videos = await scanDirHandleVideos(dirHandle, dirId);
        videos.sort((a, b) => a.relPath.localeCompare(b.relPath, 'vi', { numeric: true, sensitivity: 'base' }));
        return {
          canceled: false,
          folderPath: `idb://dir/${dirId}`,
          folderName: dirHandle.name,
          videos
        };
      } catch (_) {
        return { canceled: true };
      }
    },

    async pickVideoFiles() {
      if (typeof window.showOpenFilePicker !== 'function') {
        return { canceled: true };
      }
      try {
        const handles = await window.showOpenFilePicker({
          multiple: true,
          types: [{
            description: 'Video files (MP4, MOV, MKV, WebM)',
            accept: { 'video/*': ['.mp4', '.mov', '.m4v', '.webm', '.mkv'] }
          }]
        });
        if (!handles || !handles.length) return { canceled: true };
        const parentDir = await getDefaultParentDirKey();
        const videos = [];
        for (const fh of handles) {
          const fileId = `idb://file/loose_${fh.name}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          await idbSet('handles', fileId, fh);
          const stem = getFileStem(fh.name);
          const saved = await webFs.readVideoFeedback(parentDir, stem);
          videos.push({
            name: fh.name,
            relPath: fh.name,
            stem,
            filePath: fileId,
            parentDir,
            fbCount: saved && saved.data && Array.isArray(saved.data.feedbacks) ? saved.data.feedbacks.length : 0,
            watched: Boolean(saved && saved.data && saved.data.watched)
          });
        }
        return { canceled: false, videos };
      } catch (_) {
        return { canceled: true };
      }
    },

    async importDropItems(handles) {
      if (!Array.isArray(handles) || !handles.length) return { videos: [] };
      if (handles.length === 1 && handles[0].kind === 'directory') {
        const dirHandle = handles[0];
        const ok = await ensureHandlePerm(dirHandle, 'readwrite');
        if (!ok) return { videos: [] };
        const dirId = `drop_${Date.now()}`;
        await idbSet('handles', `idb://dir/${dirId}`, dirHandle);
        const videos = await scanDirHandleVideos(dirHandle, dirId);
        videos.sort((a, b) => a.relPath.localeCompare(b.relPath, 'vi', { numeric: true, sensitivity: 'base' }));
        return { videos };
      }
      const parentDir = await getDefaultParentDirKey();
      const videos = [];
      for (const h of handles) {
        if (h.kind === 'file' && VIDEO_EXT_RE.test(h.name)) {
          const fileId = `idb://file/drop_${h.name}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          await idbSet('handles', fileId, h);
          const stem = getFileStem(h.name);
          const saved = await webFs.readVideoFeedback(parentDir, stem);
          videos.push({
            name: h.name,
            relPath: h.name,
            stem,
            filePath: fileId,
            parentDir,
            fbCount: saved && saved.data && Array.isArray(saved.data.feedbacks) ? saved.data.feedbacks.length : 0,
            watched: Boolean(saved && saved.data && saved.data.watched)
          });
        }
      }
      return { videos };
    },

    async pickSaveRootDir() {
      if (typeof window.showDirectoryPicker !== 'function') {
        return { canceled: true };
      }
      try {
        const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
        const ok = await ensureHandlePerm(dirHandle, 'readwrite');
        if (!ok) return { canceled: true };
        await idbSet('handles', 'idb://dir/default_save_dir', dirHandle);
        defaultSaveDirLabel = `Thư mục trên máy: ${dirHandle.name}/`;
        localStorage.setItem('qf_web_save_dir_label', defaultSaveDirLabel);
        return {
          canceled: false,
          dirPath: 'idb://dir/default_save_dir',
          displayLabel: dirHandle.name
        };
      } catch (_) {
        return { canceled: true };
      }
    },

    async getOnlineSaveDir() {
      return defaultSaveDirLabel;
    },

    async registerLocalVideo(fileKey) {
      const fh = await idbGet('handles', fileKey);
      if (!fh) throw new Error('Không tìm thấy quyền truy cập file này — hãy chọn lại file video.');
      const ok = await ensureHandlePerm(fh, 'read');
      if (!ok) throw new Error('Bạn chưa cấp quyền đọc file video.');
      const file = await fh.getFile();
      const prev = activeObjectUrls.get(fileKey);
      if (prev) URL.revokeObjectURL(prev);
      const url = URL.createObjectURL(file);
      activeObjectUrls.set(fileKey, url);
      return url;
    },

    async readVideoFeedback(parentDir, stem) {
      if (!stem) return { data: null, images: {} };
      if (parentDir && parentDir.startsWith('idb://dir/')) {
        const dirHandle = await idbGet('handles', parentDir);
        if (dirHandle) {
          const ok = await ensureHandlePerm(dirHandle, 'read');
          if (ok) {
            const { data, fbDir } = await readJsonFromDirHandle(dirHandle, stem);
            if (data && fbDir) {
              const images = {};
              const wanted = new Set();
              for (const fb of (data.feedbacks || [])) {
                if (fb.imageFile) wanted.add(fb.imageFile);
                for (const att of (fb.attachments || [])) {
                  if (att.fileName) wanted.add(att.fileName);
                }
              }
              for (const fname of wanted) {
                try {
                  const ih = await fbDir.getFileHandle(fname, { create: false });
                  const f = await ih.getFile();
                  images[fname] = Array.from(new Uint8Array(await f.arrayBuffer()));
                } catch (_) {}
              }
              return { data, images };
            }
          }
        }
      }
      // Fallback to IndexedDB virtual store
      const virt = await idbGet('virtual_fb', stem);
      if (virt && virt.data) {
        return { data: virt.data, images: virt.images || {} };
      }
      return { data: null, images: {} };
    },

    async saveVideoFeedback({ parentDir, stem, jsonText, xlsxBytes, docxBytes, images, writeXlsx }) {
      const parsed = JSON.parse(jsonText);
      const imgObj = {};
      for (const im of (images || [])) {
        imgObj[im.name] = im.bytes;
      }
      // Always keep a lightning-fast virtual backup in IndexedDB
      await idbSet('virtual_fb', stem, { data: parsed, images: imgObj });

      if (parentDir && parentDir.startsWith('idb://dir/')) {
        const dirHandle = await idbGet('handles', parentDir);
        if (dirHandle && await ensureHandlePerm(dirHandle, 'readwrite')) {
          const fbDir = await dirHandle.getDirectoryHandle(getFeedbackFolderName(stem), { create: true });
          const writeOne = async (fname, content) => {
            const fh = await fbDir.getFileHandle(fname, { create: true });
            const w = await fh.createWritable();
            await w.write(content);
            await w.close();
          };
          const keep = new Set([`${stem}.vidnote.json`, `${stem}_feedback.xlsx`, `${stem}_feedback.docx`]);
          for (const im of (images || [])) {
            keep.add(im.name);
            await writeOne(im.name, new Uint8Array(im.bytes));
          }
          await writeOne(`${stem}.vidnote.json`, jsonText);
          if (writeXlsx && xlsxBytes) await writeOne(`${stem}_feedback.xlsx`, new Uint8Array(xlsxBytes));
          if (writeXlsx && docxBytes) await writeOne(`${stem}_feedback.docx`, new Uint8Array(docxBytes));

          for await (const [entryName, entryH] of fbDir.entries()) {
            if (entryH.kind === 'file' && !keep.has(entryName) && /\.(jpg|jpeg|png)$/i.test(entryName)) {
              try { await fbDir.removeEntry(entryName); } catch (_) {}
            }
          }
        }
      }
      return { ok: true };
    },

    async updateWatchedOnly(parentDir, stem, videoName, watched) {
      const cur = await webFs.readVideoFeedback(parentDir, stem);
      const payload = (cur && cur.data) || { version: 2, videoName, duration: 0, fps: 30, feedbacks: [] };
      payload.watched = Boolean(watched);
      payload.updatedAt = new Date().toISOString();
      await webFs.saveVideoFeedback({
        parentDir,
        stem,
        jsonText: JSON.stringify(payload, null, 2),
        images: Object.entries((cur && cur.images) || {}).map(([name, bytes]) => ({ name, bytes })),
        writeXlsx: false
      });
      return { ok: true };
    },

    async openFeedbackFolder() {
      return { ok: true };
    }
  };

  /* =========================================================================
   * 3. PERSISTENT VIDEO & WEB BROWSING HISTORY (STRICT NEWEST -> OLDEST)
   * ========================================================================= */
  const webHistoryListeners = new Set();

  function loadWebHistoryLocal() {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_WEB_HIST) || '[]');
      if (!Array.isArray(raw)) return [];
      const now = Date.now();
      return raw
        .filter(x => x && typeof x.url === 'string' && /^https?:\/\//i.test(x.url))
        .map((x, i) => ({
          url: x.url,
          title: x.title || x.url,
          visitedAt: Number(x.visitedAt) > 0 ? Number(x.visitedAt) : (now - i * 1000)
        }))
        .sort((a, b) => b.visitedAt - a.visitedAt)
        .slice(0, 150);
    } catch (_) {
      return [];
    }
  }

  function saveWebHistoryLocal(list) {
    const clean = (Array.isArray(list) ? list : [])
      .slice()
      .sort((a, b) => (Number(b.visitedAt) || 0) - (Number(a.visitedAt) || 0))
      .slice(0, 150);
    try { localStorage.setItem(LS_WEB_HIST, JSON.stringify(clean)); } catch (_) {}
    webHistoryListeners.forEach(cb => { try { cb(clean); } catch (_) {} });
  }

  function recordWebHistoryLocal(url, title = '', bumpTime = true) {
    const cleanUrl = String(url || '').trim();
    if (!/^https?:\/\//i.test(cleanUrl)) return;
    const list = loadWebHistoryLocal();
    const existing = list.find(x => x.url === cleanUrl);
    const cleanTitle = String(title || (existing && existing.title) || cleanUrl).trim();
    if (!bumpTime && existing) {
      existing.title = cleanTitle || existing.title;
      saveWebHistoryLocal(list);
      return;
    }
    const filtered = list.filter(x => x.url !== cleanUrl);
    filtered.unshift({ url: cleanUrl, title: cleanTitle || cleanUrl, visitedAt: Date.now() });
    saveWebHistoryLocal(filtered);
  }

  const webHistoryApi = {
    async load() {
      const saved = await idbGet('kv', 'video_history');
      if (!Array.isArray(saved)) return [];
      const now = Date.now();
      const out = [];
      for (let i = 0; i < saved.length; i++) {
        const it = saved[i];
        if (!it || !it.name || !it.stem) continue;
        if (!it.isOnline && it.filePath) {
          const fh = await idbGet('handles', it.filePath);
          if (!fh) continue;
        }
        out.push({
          ...it,
          streamUrl: '',
          streamId: '',
          lastOpenedAt: Number(it.lastOpenedAt) > 0 ? Number(it.lastOpenedAt) : (now - i * 1000)
        });
      }
      out.sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0));
      return out;
    },

    async save(items) {
      const now = Date.now();
      const clean = (Array.isArray(items) ? items : [])
        .slice(0, 150)
        .map((v, i) => ({
          name: v.name,
          relPath: v.relPath || v.name,
          stem: v.stem,
          filePath: v.filePath || null,
          sourceUrl: v.sourceUrl || null,
          isOnline: Boolean(v.isOnline),
          parentDir: v.parentDir || 'idb://virtual',
          fbCount: v.fbCount || 0,
          watched: Boolean(v.watched),
          thumb: (typeof v.thumb === 'string' && v.thumb.length < 80000) ? v.thumb : null,
          targetSheetUrl: v.targetSheetUrl || '',
          targetDocUrl: v.targetDocUrl || '',
          lastOpenedAt: Number(v.lastOpenedAt) > 0 ? Number(v.lastOpenedAt) : (now - i * 1000)
        }))
        .sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0));
      await idbSet('kv', 'video_history', clean);
      return { ok: true };
    },

    async loadWeb() {
      return loadWebHistoryLocal();
    },

    async deleteWeb(url) {
      const next = loadWebHistoryLocal().filter(x => x.url !== url);
      saveWebHistoryLocal(next);
      return next;
    },

    async clearWeb() {
      saveWebHistoryLocal([]);
      return [];
    },

    onWebUpdated(cb) {
      webHistoryListeners.add(cb);
      return () => webHistoryListeners.delete(cb);
    }
  };

  /* =========================================================================
   * 4. BROWSER ZIP / IN-PLACE OOXML (.XLSX & .DOCX) UPDATER (Web Streams Deflate)
   * ========================================================================= */
  function xmlEsc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  const CRC_TAB = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32Bytes(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC_TAB[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  async function inflateRawBrowser(compU8) {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(compU8);
    writer.close();
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  }

  async function readZipBrowser(arrayBuf) {
    const u8 = arrayBuf instanceof Uint8Array ? arrayBuf : new Uint8Array(arrayBuf);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eocd = -1;
    const minPos = Math.max(0, u8.length - 65558);
    for (let i = u8.length - 22; i >= minPos; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('File Office trên Drive không đúng chuẩn ZIP/OOXML.');
    const total = dv.getUint16(eocd + 10, true);
    const cdSize = dv.getUint32(eocd + 12, true);
    const cdOff = dv.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    const map = new Map();
    let ptr = cdOff;
    for (let idx = 0; idx < total && ptr < cdOff + cdSize; idx++) {
      if (dv.getUint32(ptr, true) !== 0x02014b50) break;
      const method = dv.getUint16(ptr + 10, true);
      const compSize = dv.getUint32(ptr + 20, true);
      const nLen = dv.getUint16(ptr + 28, true);
      const xLen = dv.getUint16(ptr + 30, true);
      const cLen = dv.getUint16(ptr + 32, true);
      const lOff = dv.getUint32(ptr + 42, true);
      const name = dec.decode(u8.subarray(ptr + 46, ptr + 46 + nLen));
      ptr += 46 + nLen + xLen + cLen;
      if (name.endsWith('/')) continue;
      const lnLen = dv.getUint16(lOff + 26, true);
      const lxLen = dv.getUint16(lOff + 28, true);
      const start = lOff + 30 + lnLen + lxLen;
      const slice = u8.subarray(start, start + compSize);
      map.set(name, method === 8 ? await inflateRawBrowser(slice) : new Uint8Array(slice));
    }
    return map;
  }

  function writeZipBrowserStore(entriesMap) {
    const enc = new TextEncoder();
    const locals = [];
    const cds = [];
    let offset = 0;
    let count = 0;
    for (const [name, raw] of entriesMap.entries()) {
      const nb = enc.encode(name);
      const data = raw instanceof Uint8Array ? raw : enc.encode(String(raw));
      const crc = crc32Bytes(data);
      const lh = new Uint8Array(30 + nb.length);
      const ldv = new DataView(lh.buffer);
      ldv.setUint32(0, 0x04034b50, true);
      ldv.setUint16(4, 20, true);
      ldv.setUint16(6, 0x0800, true);
      ldv.setUint16(8, 0, true);
      ldv.setUint32(14, crc, true);
      ldv.setUint32(18, data.length, true);
      ldv.setUint32(22, data.length, true);
      ldv.setUint16(26, nb.length, true);
      lh.set(nb, 30);
      locals.push(lh, data);

      const ch = new Uint8Array(46 + nb.length);
      const cdv = new DataView(ch.buffer);
      cdv.setUint32(0, 0x02014b50, true);
      cdv.setUint16(4, 20, true);
      cdv.setUint16(6, 20, true);
      cdv.setUint16(8, 0x0800, true);
      cdv.setUint16(10, 0, true);
      cdv.setUint32(16, crc, true);
      cdv.setUint32(20, data.length, true);
      cdv.setUint32(24, data.length, true);
      cdv.setUint16(28, nb.length, true);
      cdv.setUint32(42, offset, true);
      ch.set(nb, 46);
      cds.push(ch);
      offset += lh.length + data.length;
      count++;
    }
    const cdLen = cds.reduce((s, a) => s + a.length, 0);
    const eocd = new Uint8Array(22);
    const edv = new DataView(eocd.buffer);
    edv.setUint32(0, 0x06054b50, true);
    edv.setUint16(8, count, true);
    edv.setUint16(10, count, true);
    edv.setUint32(12, cdLen, true);
    edv.setUint32(16, offset, true);

    const totalLen = offset + cdLen + 22;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const p of [...locals, ...cds, eocd]) { out.set(p, pos); pos += p.length; }
    return out;
  }

  /* =========================================================================
   * 5. CLIENT-SIDE GOOGLE IDENTITY SERVICES (GIS) + SHEETS / DOCS / DRIVE API
   * ========================================================================= */
  let gisLoadPromise = null;
  function ensureGisLoaded() {
    if (window.google && window.google.accounts && window.google.accounts.oauth2) {
      return Promise.resolve();
    }
    if (gisLoadPromise) return gisLoadPromise;
    gisLoadPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        gisLoadPromise = null;
        reject(new Error('Không tải được thư viện đăng nhập Google (kiểm tra mạng hoặc trình chặn quảng cáo).'));
      };
      document.head.appendChild(s);
    });
    return gisLoadPromise;
  }

  function loadGoogleCfg() {
    try { return JSON.parse(localStorage.getItem(LS_GOOGLE_CFG) || '{}'); } catch (_) { return {}; }
  }
  function saveGoogleCfg(cfg) {
    try { localStorage.setItem(LS_GOOGLE_CFG, JSON.stringify(cfg)); } catch (_) {}
  }
  function loadGoogleTok() {
    try {
      const t = JSON.parse(localStorage.getItem(LS_GOOGLE_TOK) || 'null');
      return (t && t.access_token) ? t : null;
    } catch (_) {
      return null;
    }
  }
  function saveGoogleTok(tok) {
    try {
      if (!tok) localStorage.removeItem(LS_GOOGLE_TOK);
      else localStorage.setItem(LS_GOOGLE_TOK, JSON.stringify(tok));
    } catch (_) {}
  }

  function getWebClientId() {
    const cfg = loadGoogleCfg();
    return String(cfg.googleClientId || BUILT_IN_WEB_CLIENT_ID || '').trim();
  }

  function getGoogleStatus() {
    const cfg = loadGoogleCfg();
    const tok = loadGoogleTok();
    const valid = Boolean(tok && tok.access_token && tok.expiry > Date.now() + 15000);
    return {
      loggedIn: valid,
      email: tok ? (tok.email || '') : '',
      hasClient: Boolean(getWebClientId()),
      clientId: cfg.googleClientId || '',
      clientSecret: '',
      sheetUrl: cfg.googleSheetUrl || '',
      docUrl: cfg.googleDocUrl || '',
      recentSheetUrls: Array.isArray(cfg.recentSheetUrls) ? cfg.recentSheetUrls : [],
      recentDocUrls: Array.isArray(cfg.recentDocUrls) ? cfg.recentDocUrls : []
    };
  }

  function recordRecentUrl(kind, url, label = '') {
    const clean = String(url || '').trim();
    if (!clean) return;
    const cfg = loadGoogleCfg();
    const key = kind === 'sheet' ? 'recentSheetUrls' : 'recentDocUrls';
    const arr = Array.isArray(cfg[key]) ? cfg[key].filter(x => x && x.url !== clean) : [];
    arr.unshift({ url: clean, label: String(label || '').trim(), updatedAt: Date.now() });
    cfg[key] = arr.slice(0, 10);
    if (kind === 'sheet') cfg.googleSheetUrl = clean;
    else cfg.googleDocUrl = clean;
    saveGoogleCfg(cfg);
  }

  function promptWebClientIdSetupIfMissing() {
    let cid = getWebClientId();
    if (cid) return cid;
    const origin = window.location.origin;
    const entered = window.prompt(
      `Để Đăng nhập Google trực tiếp trên trang Web (${origin}), hãy dán Google OAuth Client ID (loại "Web application" có thêm "${origin}" vào Authorized JavaScript origins):\n\n(Chỉ cần dán 1 lần duy nhất trên trình duyệt này, hoặc gửi link ${origin} cho người quản trị thêm vào dự án QuickForm Suite)`,
      ''
    );
    if (entered && entered.trim()) {
      const cfg = loadGoogleCfg();
      cfg.googleClientId = entered.trim();
      saveGoogleCfg(cfg);
      return cfg.googleClientId;
    }
    throw new Error(`Chưa có Web OAuth Client ID cho tên miền ${origin}. Bạn vẫn dùng tính năng Copy ảnh (Ctrl+C) & Mở cửa sổ Sheet/Docs để dán (Ctrl+V) hoặc xuất Excel/Word bình thường!`);
  }

  async function googleWebLogin(promptMode = 'consent') {
    const clientId = promptWebClientIdSetupIfMissing();
    await ensureGisLoaded();
    const tokenResp = await new Promise((resolve, reject) => {
      const client = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: GOOGLE_SCOPES,
        prompt: promptMode,
        callback: (resp) => {
          if (resp && resp.access_token) resolve(resp);
          else reject(new Error((resp && (resp.error_description || resp.error)) || 'Đăng nhập Google bị hủy.'));
        },
        error_callback: (err) => {
          reject(new Error((err && err.message) || 'Cửa sổ đăng nhập Google đã đóng.'));
        }
      });
      client.requestAccessToken();
    });

    let email = '';
    try {
      const ui = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${tokenResp.access_token}` }
      }).then(r => r.json());
      email = ui.email || '';
    } catch (_) {}

    saveGoogleTok({
      access_token: tokenResp.access_token,
      expiry: Date.now() + (Number(tokenResp.expires_in) || 3500) * 1000,
      email
    });
    return getGoogleStatus();
  }

  function getSavedValidGoogleToken() {
    const tok = loadGoogleTok();
    if (tok && tok.access_token && tok.expiry > Date.now() + 30000) {
      return tok.access_token;
    }
    return '';
  }

  async function getValidAccessToken() {
    const existing = getSavedValidGoogleToken();
    if (existing) return existing;
    const tok = loadGoogleTok();
    await googleWebLogin(tok && tok.email ? '' : 'consent');
    const refreshed = loadGoogleTok();
    if (!refreshed || !refreshed.access_token) throw new Error('Phiên Google đã hết hạn — hãy bấm Đăng nhập Google.');
    return refreshed.access_token;
  }

  class GApiErr extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }

  // Read-only Drive helper that NEVER triggers an unprompted Google login popup:
  // uses existing OAuth token if already signed in, otherwise falls back to the referrer-restricted public Drive API key.
  async function gDriveRead(url) {
    const savedTok = getSavedValidGoogleToken();
    if (savedTok) {
      const r = await fetch(url, { headers: { Authorization: `Bearer ${savedTok}` } });
      const txt = await r.text();
      let json = null;
      try { json = txt ? JSON.parse(txt) : {}; } catch (_) {}
      if (r.ok) return { json, authQuery: `access_token=${encodeURIComponent(savedTok)}` };
      // If saved token didn't have access or expired, try public key before failing
    }
    if (!BUILT_IN_PUBLIC_DRIVE_API_KEY) {
      throw new GApiErr(401, 'Link cần đăng nhập Google.');
    }
    const sep = url.includes('?') ? '&' : '?';
    const pubUrl = `${url}${sep}key=${encodeURIComponent(BUILT_IN_PUBLIC_DRIVE_API_KEY)}`;
    const r = await fetch(pubUrl);
    const txt = await r.text();
    let json = null;
    try { json = txt ? JSON.parse(txt) : {}; } catch (_) {}
    if (!r.ok) {
      const msg = (json && json.error && json.error.message) || txt || `HTTP ${r.status}`;
      throw new GApiErr(r.status, msg);
    }
    return { json, authQuery: `key=${encodeURIComponent(BUILT_IN_PUBLIC_DRIVE_API_KEY)}` };
  }

  async function gApi(method, url, body, extraHeaders = {}) {
    const token = await getValidAccessToken();
    const headers = { Authorization: `Bearer ${token}`, ...extraHeaders };
    let payload = body;
    if (body && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer) && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      payload = JSON.stringify(body);
    }
    const r = await fetch(url, { method, headers, body: payload });
    const text = await r.text();
    let json = null;
    try { json = text ? JSON.parse(text) : {}; } catch (_) {}
    if (!r.ok) {
      const msg = (json && json.error && json.error.message) || text || `HTTP ${r.status}`;
      throw new GApiErr(r.status, msg);
    }
    return json;
  }

  function extractId(input, rx) {
    const s = String(input || '').trim();
    if (!s) return null;
    const m = s.match(rx) || s.match(/\/file\/d\/([a-zA-Z0-9_-]{15,})/) || s.match(/[?&]id=([a-zA-Z0-9_-]{15,})/);
    if (m) return m[1];
    return /^[a-zA-Z0-9_-]{20,}$/.test(s) ? s : null;
  }
  const extractSheetId = (u) => extractId(u, /\/spreadsheets\/d\/([a-zA-Z0-9_-]{15,})/);
  const extractDocId = (u) => extractId(u, /\/document\/d\/([a-zA-Z0-9_-]{15,})/);
  const extractDriveFolderId = (u) => {
    const m = String(u || '').match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
    return m ? m[1] : null;
  };

  function uniqueName(base, existing) {
    const set = new Set((existing || []).map(x => String(x).toLowerCase()));
    if (!set.has(base.toLowerCase())) return base;
    for (let i = 2; i < 1000; i++) {
      const cand = `${base}_${i}`;
      if (!set.has(cand.toLowerCase())) return cand;
    }
    return `${base}_${Date.now()}`;
  }

  let cachedImgFolderId = null;
  async function ensureDriveImageFolder() {
    if (cachedImgFolderId) return cachedImgFolderId;
    const q = encodeURIComponent("name='VidNote Feedback Images' and mimeType='application/vnd.google-apps.folder' and trashed=false");
    const found = await gApi('GET', `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`);
    if (found.files && found.files.length) {
      cachedImgFolderId = found.files[0].id;
      return cachedImgFolderId;
    }
    const created = await gApi('POST', 'https://www.googleapis.com/drive/v3/files?fields=id', {
      name: 'VidNote Feedback Images',
      mimeType: 'application/vnd.google-apps.folder'
    });
    cachedImgFolderId = created.id;
    return cachedImgFolderId;
  }

  async function uploadPublicDriveImg(bytesArr, filename, mime) {
    const folderId = await ensureDriveImageFolder();
    const u8 = bytesArr instanceof Uint8Array ? bytesArr : new Uint8Array(bytesArr);
    const boundary = 'qf_' + Math.random().toString(36).slice(2);
    const enc = new TextEncoder();
    const head = enc.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify({ name: filename, parents: [folderId] }) +
      `\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`
    );
    const tail = enc.encode(`\r\n--${boundary}--`);
    const body = new Uint8Array(head.length + u8.length + tail.length);
    body.set(head, 0);
    body.set(u8, head.length);
    body.set(tail, head.length + u8.length);

    const created = await gApi('POST', 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', body, {
      'Content-Type': `multipart/related; boundary=${boundary}`
    });
    await gApi('POST', `https://www.googleapis.com/drive/v3/files/${created.id}/permissions`, { role: 'reader', type: 'anyone' });
    return created.id;
  }

  async function uploadFeedbackImagesBatch(feedbacks, stem, onProg) {
    const jobs = [];
    feedbacks.forEach((fb, rIdx) => {
      (fb.images || []).forEach((im, kIdx) => {
        jobs.push({ rIdx, kIdx, im });
      });
    });
    const out = feedbacks.map(() => []);
    let done = 0;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(3, jobs.length || 1) }, async () => {
      while (cursor < jobs.length) {
        const j = jobs[cursor++];
        const ext = j.im.ext === 'png' ? 'png' : 'jpg';
        const mime = ext === 'png' ? 'image/png' : 'image/jpeg';
        const fname = `${stem}_${String(j.rIdx + 1).padStart(2, '0')}_${j.kIdx + 1}.${ext}`;
        const fid = await uploadPublicDriveImg(j.im.bytes, fname, mime);
        out[j.rIdx][j.kIdx] = { fileId: fid, width: j.im.width, height: j.im.height, kind: j.im.kind };
        done++;
        onProg(done, jobs.length);
      }
    });
    await Promise.all(workers);
    return out;
  }

  const rgb = (r, g, b) => ({ red: r / 255, green: g / 255, blue: b / 255 });
  const publicImgUrl = (fid) => `https://lh3.googleusercontent.com/d/${fid}`;

  async function sendToSheetWeb(payload, progress) {
    const rawTarget = String((payload && payload.targetUrl) || loadGoogleCfg().googleSheetUrl || '').trim();
    const sheetId = extractSheetId(rawTarget);
    if (!sheetId) throw new Error('Link Google Sheet không hợp lệ.');

    progress(5, 'Đang kiểm tra quyền Google Sheet...');
    let meta;
    try {
      meta = await gApi('GET', `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=properties.title,sheets.properties(sheetId,title)`);
    } catch (e) {
      if (e.status === 400 && /not supported|Office file/i.test(e.message)) {
        throw new Error('File đích trên Drive đang là file Excel (.xlsx) gốc. Trên bản Web GitHub Pages, bạn hãy mở file trên Google Sheets → Tệp → Lưu dưới dạng Google Trang tính (1 lần duy nhất) hoặc tải file Excel trực tiếp bằng nút ⬇ Excel.');
      }
      throw e;
    }

    const existingTitles = (meta.sheets || []).map(s => s.properties.title);
    const baseName = getFileStem(payload.videoName).slice(0, 90) || 'Video';
    const tabTitle = uniqueName(baseName, existingTitles);

    const uploaded = await uploadFeedbackImagesBatch(payload.feedbacks, baseName, (d, tot) => {
      progress(10 + Math.round((d / Math.max(1, tot)) * 60), `Đang tải ảnh ${d}/${tot} lên Google Drive...`);
    });

    progress(75, `Đang tạo trang tính "${tabTitle}"...`);
    const addRes = await gApi('POST', `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
      requests: [{ addSheet: { properties: { title: tabTitle, gridProperties: { rowCount: Math.max(30, payload.feedbacks.length + 10), columnCount: 9, frozenRowCount: 5 } } } }]
    });
    const gid = addRes.replies[0].addSheet.properties.sheetId;

    const maxExtra = Math.max(1, ...uploaded.map(arr => Math.max(0, arr.filter(x => x && x.kind === 'ref').length)));
    const totalCols = 6 + maxExtra;
    const headers = ['STT', 'Timecode', 'Khung hình', 'Ảnh chụp khung hình', 'Nội dung Feedback', 'Trạng thái'];
    for (let k = 0; k < maxExtra; k++) headers.push(maxExtra === 1 ? 'Ảnh đính kèm (REF)' : `Ảnh đính kèm ${k + 1}`);

    const rows = [
      [`FEEDBACK VIDEO: ${payload.videoName}`],
      [`Ngày xuất: ${payload.dateText}   |   Thời lượng: ${payload.durationText}   |   Tổng: ${payload.feedbacks.length} mục`],
      ['Mẹo: Bấm chọn ô ảnh hoặc kéo rộng dòng để xem ảnh lớn hơn.'],
      [],
      headers
    ];
    payload.feedbacks.forEach((fb, i) => {
      const imgs = (uploaded[i] || []).filter(Boolean);
      const frame = imgs.find(x => x.kind === 'frame');
      const refs = imgs.filter(x => x.kind === 'ref');
      const row = [
        i + 1,
        fb.timecode,
        fb.isWholeVideo ? '—' : fb.frame,
        frame ? `=IMAGE("${publicImgUrl(frame.fileId)}")` : '',
        fb.note || '',
        fb.status === 'Đã sửa' ? 'Đã sửa' : 'Chưa sửa'
      ];
      for (let k = 0; k < maxExtra; k++) {
        row.push(refs[k] ? `=IMAGE("${publicImgUrl(refs[k].fileId)}")` : '');
      }
      rows.push(row);
    });

    const endCol = String.fromCharCode(64 + Math.min(26, totalCols));
    const safeRange = `'${tabTitle.replace(/'/g, "''")}'!A1:${endCol}${rows.length}`;
    progress(86, 'Đang điền bảng & chèn ảnh...');
    await gApi('PUT', `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(safeRange)}?valueInputOption=USER_ENTERED`, { values: rows });

    const colWidths = [48, 118, 92, 235, 390, 115, ...Array(maxExtra).fill(185)];
    const fmtReqs = [
      ...colWidths.map((px, i) => ({
        updateDimensionProperties: {
          range: { sheetId: gid, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 },
          properties: { pixelSize: px },
          fields: 'pixelSize'
        }
      })),
      {
        repeatCell: {
          range: { sheetId: gid, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 0, endColumnIndex: totalCols },
          cell: {
            userEnteredFormat: {
              backgroundColor: rgb(27, 54, 93),
              horizontalAlignment: 'CENTER',
              verticalAlignment: 'MIDDLE',
              textFormat: { bold: true, foregroundColor: rgb(255, 255, 255) }
            }
          },
          fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,textFormat)'
        }
      }
    ];
    if (payload.feedbacks.length > 0) {
      fmtReqs.push({
        updateDimensionProperties: {
          range: { sheetId: gid, dimension: 'ROWS', startIndex: 5, endIndex: 5 + payload.feedbacks.length },
          properties: { pixelSize: 155 },
          fields: 'pixelSize'
        }
      });
      fmtReqs.push({
        repeatCell: {
          range: { sheetId: gid, startRowIndex: 5, endRowIndex: 5 + payload.feedbacks.length, startColumnIndex: 0, endColumnIndex: totalCols },
          cell: { userEnteredFormat: { wrapStrategy: 'WRAP', verticalAlignment: 'MIDDLE' } },
          fields: 'userEnteredFormat(wrapStrategy,verticalAlignment)'
        }
      });
      // Highlight "Toàn Video" rows in light red (#FEE2E2) with bold crimson timecode
      payload.feedbacks.forEach((fb, idx) => {
        if (fb && (fb.isWholeVideo || fb.timecode === 'Toàn Video')) {
          const rowStart = 5 + idx;
          fmtReqs.push({
            repeatCell: {
              range: { sheetId: gid, startRowIndex: rowStart, endRowIndex: rowStart + 1, startColumnIndex: 0, endColumnIndex: totalCols },
              cell: { userEnteredFormat: { backgroundColor: rgb(254, 226, 226) } },
              fields: 'userEnteredFormat.backgroundColor'
            }
          });
          fmtReqs.push({
            repeatCell: {
              range: { sheetId: gid, startRowIndex: rowStart, endRowIndex: rowStart + 1, startColumnIndex: 1, endColumnIndex: 2 },
              cell: { userEnteredFormat: { textFormat: { bold: true, foregroundColor: rgb(185, 28, 28) } } },
              fields: 'userEnteredFormat.textFormat(bold,foregroundColor)'
            }
          });
        }
      });
    }
    await gApi('POST', `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, { requests: fmtReqs });

    const canonical = `https://docs.google.com/spreadsheets/d/${sheetId}/edit`;
    recordRecentUrl('sheet', canonical, meta.properties && meta.properties.title);
    progress(100, 'Hoàn tất!');
    return { ok: true, title: tabTitle, url: `${canonical}#gid=${gid}` };
  }

  async function sendToDocsWeb(payload, progress) {
    const rawTarget = String((payload && payload.targetUrl) || loadGoogleCfg().googleDocUrl || '').trim();
    const docId = extractDocId(rawTarget);
    if (!docId) throw new Error('Link Google Docs không hợp lệ.');

    progress(6, 'Đang kiểm tra Google Docs...');
    let doc = await gApi('GET', `https://docs.googleapis.com/v1/documents/${docId}?includeTabsContent=true`);
    const baseName = getFileStem(payload.videoName).slice(0, 90) || 'Video';

    const uploaded = await uploadFeedbackImagesBatch(payload.feedbacks, baseName, (d, tot) => {
      progress(12 + Math.round((d / Math.max(1, tot)) * 58), `Đang tải ảnh ${d}/${tot} lên Google Drive...`);
    });

    const flattenTabs = (tabs, out = []) => {
      for (const t of (tabs || [])) { out.push(t); if (t.childTabs) flattenTabs(t.childTabs, out); }
      return out;
    };
    let tabs = flattenTabs(doc.tabs);
    const title = uniqueName(baseName, tabs.map(t => (t.tabProperties && t.tabProperties.title) || ''));
    let targetTabId = tabs[0] && tabs[0].tabProperties ? tabs[0].tabProperties.tabId : null;
    let usedTab = false;

    try {
      const tr = await gApi('POST', `https://docs.googleapis.com/v1/documents/${docId}:batchUpdate`, {
        requests: [{ addDocumentTab: { tabProperties: { title } } }]
      });
      targetTabId = tr.replies[0].addDocumentTab.tabProperties.tabId;
      usedTab = true;
    } catch (_) {}

    doc = await gApi('GET', `https://docs.googleapis.com/v1/documents/${docId}?includeTabsContent=true`);
    tabs = flattenTabs(doc.tabs);
    const activeTab = targetTabId ? tabs.find(t => t.tabProperties && t.tabProperties.tabId === targetTabId) : null;
    const bodyContent = activeTab ? activeTab.documentTab.body.content : doc.body.content;
    const loc = (index) => targetTabId ? { index, tabId: targetTabId } : { index };
    const endIdx = bodyContent[bodyContent.length - 1].endIndex - 1;

    const heading = `${usedTab ? '' : '\n'}FEEDBACK VIDEO: ${payload.videoName}\n`;
    const sub = `Ngày xuất: ${payload.dateText}  •  Thời lượng: ${payload.durationText}  •  Tổng: ${payload.feedbacks.length} mục\n`;
    const numRows = payload.feedbacks.length + 1;

    progress(78, 'Đang tạo bảng 5 cột (tách riêng Timecode)...');
    await gApi('POST', `https://docs.googleapis.com/v1/documents/${docId}:batchUpdate`, {
      requests: [
        { insertText: { location: loc(endIdx), text: heading + sub } },
        { insertTable: { location: loc(endIdx + heading.length + sub.length), rows: numRows, columns: 5 } }
      ]
    });

    doc = await gApi('GET', `https://docs.googleapis.com/v1/documents/${docId}?includeTabsContent=true`);
    const body2 = (targetTabId ? flattenTabs(doc.tabs).find(t => t.tabProperties && t.tabProperties.tabId === targetTabId).documentTab.body : doc.body).content;
    let tableEl = null;
    for (const el of body2) {
      if (el.table && el.startIndex >= endIdx) tableEl = el;
    }
    if (!tableEl) throw new Error('Không xác định được vị trí bảng vừa tạo trong Google Docs.');

    const headerLabels = ['STT', 'Timecode', 'Feedback', 'Ảnh / REF', 'Ghi chú'];
    const ops = [];
    for (let r = 0; r < numRows; r++) {
      const cells = tableEl.table.tableRows[r].tableCells;
      if (r === 0) {
        for (let c = 0; c < 5; c++) {
          ops.push({ idx: cells[c].content[0].startIndex, req: { insertText: { location: loc(cells[c].content[0].startIndex), text: headerLabels[c] } } });
        }
      } else {
        const fb = payload.feedbacks[r - 1];
        const vals = [String(r), fb.timecode || '', fb.feedbackText || '(Chỉ có ảnh)', '', fb.notesText || ''];
        for (let c = 0; c < 5; c++) {
          if (c === 3) {
            const imgs = (uploaded[r - 1] || []).filter(Boolean);
            const cellIdx = cells[3].content[0].startIndex;
            for (let k = imgs.length - 1; k >= 0; k--) {
              const im = imgs[k];
              const maxW = 136, maxH = 150;
              const sc = Math.min(maxW / (im.width || 16), maxH / (im.height || 9));
              ops.push({
                idx: cellIdx,
                req: {
                  insertInlineImage: {
                    location: loc(cellIdx),
                    uri: publicImgUrl(im.fileId),
                    objectSize: {
                      width: { magnitude: Math.max(40, Math.round((im.width || 160) * sc)), unit: 'PT' },
                      height: { magnitude: Math.max(30, Math.round((im.height || 90) * sc)), unit: 'PT' }
                    }
                  }
                }
              });
            }
          } else if (vals[c]) {
            ops.push({ idx: cells[c].content[0].startIndex, req: { insertText: { location: loc(cells[c].content[0].startIndex), text: vals[c] } } });
          }
        }
      }
    }
    ops.sort((a, b) => b.idx - a.idx);
    const allDocReqs = ops.map(o => o.req);
    // Highlight "Toàn Video" rows in Google Docs table with light-red shading (#FEE2E2)
    payload.feedbacks.forEach((fb, idx) => {
      if (fb && (fb.isWholeVideo || fb.timecode === 'Toàn Video')) {
        const tblLoc = targetTabId ? { index: tableEl.startIndex, tabId: targetTabId } : { index: tableEl.startIndex };
        allDocReqs.push({
          updateTableCellStyle: {
            tableRange: {
              tableCellLocation: { tableStartLocation: tblLoc, rowIndex: idx + 1, columnIndex: 0 },
              rowSpan: 1,
              columnSpan: 5
            },
            tableCellStyle: {
              backgroundColor: { color: { rgbColor: rgb(254, 226, 226) } }
            },
            fields: 'backgroundColor'
          }
        });
      }
    });
    progress(90, 'Đang điền dữ liệu & chèn ảnh vào Docs...');
    if (allDocReqs.length > 0) {
      await gApi('POST', `https://docs.googleapis.com/v1/documents/${docId}:batchUpdate`, { requests: allDocReqs });
    }

    const canonical = `https://docs.google.com/document/d/${docId}/edit`;
    recordRecentUrl('doc', canonical, doc.title || title);
    progress(100, 'Hoàn tất!');
    return {
      ok: true,
      title,
      usedTab,
      url: usedTab && targetTabId ? `${canonical}?tab=${encodeURIComponent(targetTabId)}` : canonical
    };
  }

  /* =========================================================================
   * 6. ONLINE LINKS: COMPACT CHROME POPUP + GOOGLE DRIVE VIDEO & FOLDER MODAL
   * ========================================================================= */
  const webStreams = new Map(); // streamId -> { downloadedBytes, totalBytes, percent, done, blobUrl }
  const videoCapturedListeners = new Set();

  function openCompactBrowserPopup(rawUrl) {
    let url = String(rawUrl || '').trim();
    if (!url) return { ok: false, error: 'Đường dẫn trống.' };
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

    let label = url;
    if (url.includes('/spreadsheets/')) label = '📊 Google Sheet';
    else if (url.includes('/document/')) label = '📄 Google Docs';
    recordWebHistoryLocal(url, label, true);

    const w = Math.min(820, Math.round(window.screen.availWidth * 0.48));
    const h = Math.min(760, Math.round(window.screen.availHeight * 0.86));
    const left = Math.max(20, window.screen.availWidth - w - 30);
    window.open(url, 'qf_compact_browser', `popup=yes,width=${w},height=${h},left=${left},top=50`);
    return { ok: true, mode: 'chrome_app', url };
  }

  function showPrivateDriveChoiceModal(origUrl, onChooseLogin) {
    let overlay = document.getElementById('qfWebPrivateDriveModal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'qfWebPrivateDriveModal';
      overlay.className = 'modal-backdrop';
      document.body.appendChild(overlay);
    }
    overlay.innerHTML = `
      <div class="modal" style="width:480px;">
        <div class="modal-header">
          <h3>🔒 Link Google Drive đang đặt Riêng tư</h3>
          <button id="qfClosePrivDrv" class="modal-close" type="button">×</button>
        </div>
        <div class="modal-body" style="gap:10px;">
          <div class="account-hint">Link này chưa mở quyền <strong>"Bất kỳ ai có đường liên kết"</strong>. Bạn muốn xử lý thế nào?</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
            <button id="qfPrivLoginBtn" class="primary-btn" type="button" style="flex:1;">🔑 Đăng nhập Google để phát trong App</button>
            <button id="qfPrivPopupBtn" class="secondary-btn" type="button" style="flex:1;">🌐 Mở cửa sổ Chrome</button>
          </div>
        </div>
      </div>
    `;
    overlay.querySelector('#qfClosePrivDrv').onclick = () => overlay.classList.remove('open');
    overlay.onclick = (e) => { if (e.target === overlay) overlay.classList.remove('open'); };
    overlay.querySelector('#qfPrivPopupBtn').onclick = () => {
      overlay.classList.remove('open');
      openCompactBrowserPopup(origUrl);
    };
    overlay.querySelector('#qfPrivLoginBtn').onclick = async () => {
      const btn = overlay.querySelector('#qfPrivLoginBtn');
      btn.disabled = true;
      btn.textContent = 'Đang đăng nhập...';
      try {
        await getValidAccessToken();
        overlay.classList.remove('open');
        await onChooseLogin();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '🔑 Đăng nhập Google để phát trong App';
      }
    };
    overlay.classList.add('open');
  }

  function getPreferredVideoQuality() {
    try {
      return localStorage.getItem('qf_video_quality_v1') || 'hd720';
    } catch (_) {
      return 'hd720';
    }
  }

  async function resolveDriveVideoFast(fileId, sourceUrl, allowInteractiveLogin = false) {
    let metaRes;
    try {
      const metaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,videoMediaMetadata,thumbnailLink&supportsAllDrives=true`;
      if (allowInteractiveLogin) {
        const tok = await getValidAccessToken();
        const json = await gApi('GET', metaUrl);
        metaRes = { json, authQuery: `access_token=${encodeURIComponent(tok)}`, hasOAuth: true };
      } else {
        const savedOAuth = Boolean(getSavedValidGoogleToken());
        const r = await gDriveRead(metaUrl);
        metaRes = { ...r, hasOAuth: savedOAuth && r.authQuery.startsWith('access_token=') };
      }
    } catch (err) {
      if (!allowInteractiveLogin && (err.status === 401 || err.status === 403 || err.status === 404)) {
        showPrivateDriveChoiceModal(sourceUrl || `https://drive.google.com/file/d/${fileId}/view`, async () => {
          const retry = await resolveDriveVideoFast(fileId, sourceUrl, true);
          if (retry && retry.ok && retry.mode === 'video') {
            videoCapturedListeners.forEach(cb => cb(retry));
          } else if (retry && retry.notVideo) {
            openCompactBrowserPopup(sourceUrl || `https://drive.google.com/file/d/${fileId}/view`);
          }
        });
        return { ok: true, mode: 'pending_choice', url: sourceUrl };
      }
      throw err;
    }

    const meta = metaRes.json || {};
    const isVid = String(meta.mimeType || '').startsWith('video/') || VIDEO_EXT_RE.test(meta.name || '');
    if (!isVid) return { ok: false, notVideo: true };

    const fname = meta.name || `gdrive_${fileId}.mp4`;
    const totalBytes = Number(meta.size) || 0;
    const vmm = meta.videoMediaMetadata || {};
    const vw = Number(vmm.width) || 1920;
    const vh = Number(vmm.height) || 1080;
    const durSec = vmm.durationMillis ? (Number(vmm.durationMillis) / 1000) : 0;
    const hiThumb = meta.thumbnailLink ? String(meta.thumbnailLink).replace(/=s\d+$/, '=s1280') : '';
    const canonSource = sourceUrl || `https://drive.google.com/file/d/${fileId}/view`;

    const adaptiveEmbedUrl =
      `qf-embed://gdrive/${encodeURIComponent(fileId)}?w=${vw}&h=${vh}&dur=${durSec}` +
      `&title=${encodeURIComponent(fname)}&thumb=${encodeURIComponent(hiThumb)}&raw=${encodeURIComponent(canonSource)}`;
    const directStreamUrl =
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true&${metaRes.authQuery}`;

    // Unauthenticated Drive API alt=media blocks files > ~90MB with HTTP 403; also huge >150MB 4K masters buffer slowly unless user explicitly chooses 'original'
    const quality = getPreferredVideoQuality();
    const canStreamDirectUnauth = metaRes.hasOAuth || (totalBytes > 0 && totalBytes <= 88 * 1024 * 1024);
    let chosenUrl = directStreamUrl;
    if (quality === 'low' || quality === 'medium') {
      chosenUrl = adaptiveEmbedUrl;
    } else if (!canStreamDirectUnauth) {
      chosenUrl = adaptiveEmbedUrl;
    } else if (quality === 'hd720' && totalBytes > 150 * 1024 * 1024) {
      chosenUrl = adaptiveEmbedUrl;
    }

    const streamId = `wstream_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    webStreams.set(streamId, { downloadedBytes: totalBytes, totalBytes, percent: 100, done: true, blobUrl: '' });
    recordWebHistoryLocal(canonSource, `🎬 ${fname}`, true);

    const parentDir = await getDefaultParentDirKey();
    return {
      ok: true,
      mode: 'video',
      streamId,
      streamUrl: chosenUrl,
      fallbackEmbedUrl: adaptiveEmbedUrl,
      altStreamVariants: {
        low: adaptiveEmbedUrl,
        medium: adaptiveEmbedUrl,
        hd720: (canStreamDirectUnauth && totalBytes <= 150 * 1024 * 1024) ? directStreamUrl : adaptiveEmbedUrl,
        original: canStreamDirectUnauth ? directStreamUrl : adaptiveEmbedUrl
      },
      driveFileId: fileId,
      totalBytes,
      filename: fname,
      stem: getFileStem(fname),
      parentDir,
      sourceUrl: canonSource
    };
  }

  async function openDriveFolderModal(folderId, origUrl, allowInteractiveLogin = false) {
    recordWebHistoryLocal(origUrl, '📁 Thư mục Google Drive', true);
    const q = encodeURIComponent(`'${folderId.replace(/'/g, "\\'")}' in parents and trashed=false`);
    const listUrl = `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=150&orderBy=folder,name&fields=files(id,name,mimeType,size)&supportsAllDrives=true&includeItemsFromAllDrives=true`;
    let list;
    try {
      if (allowInteractiveLogin) {
        await getValidAccessToken();
        list = await gApi('GET', listUrl);
      } else {
        list = (await gDriveRead(listUrl)).json;
      }
    } catch (err) {
      if (!allowInteractiveLogin && (err.status === 401 || err.status === 403 || err.status === 404)) {
        showPrivateDriveChoiceModal(origUrl, async () => {
          await openDriveFolderModal(folderId, origUrl, true);
        });
        return { ok: true, mode: 'pending_choice', url: origUrl };
      }
      throw err;
    }

    let folderName = 'Thư mục Google Drive';
    try {
      const fmUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=name&supportsAllDrives=true`;
      const fm = allowInteractiveLogin ? await gApi('GET', fmUrl) : (await gDriveRead(fmUrl)).json;
      if (fm && fm.name) {
        folderName = fm.name;
        recordWebHistoryLocal(origUrl, `📁 ${folderName}`, false);
      }
    } catch (_) {}

    let overlay = document.getElementById('qfWebDriveModal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'qfWebDriveModal';
      overlay.className = 'modal-backdrop';
      document.body.appendChild(overlay);
    }

    const files = Array.isArray(list.files) ? list.files : [];
    const fmtMb = (b) => b ? `${(Number(b) / 1048576).toFixed(1)} MB` : '';
    overlay.innerHTML = `
      <div class="modal" style="width:640px;max-height:84vh;">
        <div class="modal-header">
          <h3>📁 ${xmlEsc(folderName)} (${files.length} mục)</h3>
          <button id="qfCloseDrvModal" class="modal-close" type="button">×</button>
        </div>
        <div class="modal-body" style="gap:8px;">
          <div class="account-hint">Bấm vào video bất kỳ để phát ngay trong trình Feedback (không cần đăng nhập với link công khai), hoặc bấm Sheet/Docs để mở cửa sổ thu gọn.</div>
          <div id="qfDrvItems" style="display:flex;flex-direction:column;gap:6px;"></div>
        </div>
      </div>
    `;
    const listBox = overlay.querySelector('#qfDrvItems');
    if (files.length === 0) {
      listBox.innerHTML = `<div class="list-empty">Thư mục này chưa có file nào (hoặc đang giới hạn quyền riêng tư).</div>`;
    } else {
      files.forEach(f => {
        const mime = String(f.mimeType || '');
        const isFolder = mime === 'application/vnd.google-apps.folder';
        const isVid = mime.startsWith('video/') || VIDEO_EXT_RE.test(f.name || '');
        const isSheet = mime === 'application/vnd.google-apps.spreadsheet' || /\.xlsx?$/i.test(f.name || '');
        const isDoc = mime === 'application/vnd.google-apps.document' || /\.docx?$/i.test(f.name || '');

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'video-item';
        btn.style.textAlign = 'left';
        btn.style.background = '#242424';
        btn.style.border = '1px solid #343434';
        const icon = isFolder ? '📁' : (isVid ? '🎬' : (isSheet ? '📊' : (isDoc ? '📄' : '📎')));
        const actionHint = isFolder ? 'Mở thư mục con' : (isVid ? `Phát ngay trong Feedback (${fmtMb(f.size)})` : 'Mở cửa sổ Chrome gọn');
        btn.innerHTML = `<div class="video-thumb" style="font-size:16px;">${icon}</div><div class="video-item-info"><div class="video-item-name">${xmlEsc(f.name)}</div><div class="video-item-sub" style="color:${isVid ? '#4ade80' : '#9ca3af'};">${xmlEsc(actionHint)}</div></div>`;
        btn.addEventListener('click', async () => {
          if (isFolder) {
            await openDriveFolderModal(f.id, `https://drive.google.com/drive/folders/${f.id}`, allowInteractiveLogin);
          } else if (isVid) {
            const sub = btn.querySelector('.video-item-sub');
            if (sub) sub.textContent = 'Đang kết nối luồng video...';
            btn.disabled = true;
            try {
              const res = await resolveDriveVideoFast(f.id, `https://drive.google.com/file/d/${f.id}/view`, allowInteractiveLogin);
              if (res && res.ok && res.mode === 'video') {
                overlay.classList.remove('open');
                videoCapturedListeners.forEach(cb => cb(res));
              }
            } catch (err) {
              if (sub) sub.textContent = 'Lỗi: ' + (err.message || err);
              btn.disabled = false;
            }
          } else if (isSheet || isDoc) {
            const u = isSheet ? `https://docs.google.com/spreadsheets/d/${f.id}/edit` : `https://docs.google.com/document/d/${f.id}/edit`;
            openCompactBrowserPopup(u);
          } else {
            openCompactBrowserPopup(`https://drive.google.com/file/d/${f.id}/view`);
          }
        });
        listBox.appendChild(btn);
      });
    }
    overlay.querySelector('#qfCloseDrvModal').addEventListener('click', () => overlay.classList.remove('open'));
    overlay.onclick = (e) => { if (e.target === overlay) overlay.classList.remove('open'); };
    overlay.classList.add('open');
    return { ok: true, mode: 'folder_modal', url: origUrl };
  }

  function extractYouTubeVideoId(urlObj, raw) {
    const h = urlObj.hostname.toLowerCase();
    if (h === 'youtu.be' || h.endsWith('.youtu.be')) {
      const id = urlObj.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{8,15}$/.test(id) ? id : null;
    }
    if (h.includes('youtube.com') || h.includes('youtube-nocookie.com')) {
      const v = urlObj.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{8,15}$/.test(v)) return v;
      const m = urlObj.pathname.match(/\/(?:shorts|embed|live|v)\/([a-zA-Z0-9_-]{8,15})/);
      if (m) return m[1];
    }
    return null;
  }

  async function resolveTikTokVideoWeb(rawUrl) {
    const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(rawUrl)}&hd=1`;
    const r = await fetch(apiUrl);
    if (!r.ok) throw new Error(`TikTok API HTTP ${r.status}`);
    const j = await r.json();
    if (!j || j.code !== 0 || !j.data || !(j.data.play || j.data.hdplay)) {
      throw new Error((j && j.msg) || 'Không trích xuất được luồng video TikTok.');
    }
    const d = j.data;
    const quality = getPreferredVideoQuality();
    const fastPlay = d.play || d.hdplay;
    const hdPlay = d.hdplay || d.play;
    const mp4Url = quality === 'original' ? hdPlay : fastPlay;
    const author = (d.author && (d.author.unique_id || d.author.nickname)) ? `@${d.author.unique_id || d.author.nickname}` : 'TikTok';
    const cleanTitle = String(d.title || '').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 68);
    const fname = `${author}${cleanTitle ? ' - ' + cleanTitle : ' - ' + (d.id || 'video')}.mp4`;
    const parentDir = await getDefaultParentDirKey();
    recordWebHistoryLocal(rawUrl, `🎵 ${fname}`, true);
    return {
      ok: true,
      mode: 'video',
      streamId: '',
      streamUrl: mp4Url,
      altStreamVariants: {
        low: fastPlay,
        medium: fastPlay,
        hd720: fastPlay,
        original: hdPlay
      },
      filename: fname,
      stem: getFileStem(fname),
      parentDir,
      sourceUrl: rawUrl
    };
  }

  async function resolveYouTubeVideoWeb(ytId, rawUrl) {
    let isPortrait = /\/shorts\//i.test(rawUrl);
    let title = `YouTube_${ytId}`;
    try {
      const oe = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${ytId}`)}&format=json`).then(r => r.ok ? r.json() : null);
      if (oe && oe.title) title = String(oe.title).replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 80);
      if (oe && Number(oe.height) > Number(oe.width)) isPortrait = true;
    } catch (_) {}
    const fname = `[YouTube${isPortrait ? ' Shorts' : ''}] ${title}`;
    const parentDir = await getDefaultParentDirKey();
    recordWebHistoryLocal(rawUrl, `▶️ ${fname}`, true);
    const embedStreamUrl = `qf-embed://youtube/${encodeURIComponent(ytId)}?portrait=${isPortrait ? '1' : '0'}&title=${encodeURIComponent(fname)}&raw=${encodeURIComponent(rawUrl)}`;
    return {
      ok: true,
      mode: 'video',
      streamId: '',
      streamUrl: embedStreamUrl,
      filename: fname,
      stem: getFileStem(fname),
      parentDir,
      sourceUrl: rawUrl
    };
  }

  async function resolveFacebookVideoWeb(urlObj, rawUrl) {
    const isReel = /\/reel\/|\/share\/r\//i.test(urlObj.pathname);
    const idMatch = urlObj.pathname.match(/\/(?:reel|videos)\/(\d+)/) || [null, urlObj.searchParams.get('v') || Date.now()];
    const shortId = String(idMatch[1] || '').slice(0, 18);
    const fname = `[Facebook${isReel ? ' Reels' : ''}] Video_${shortId}`;
    const parentDir = await getDefaultParentDirKey();
    recordWebHistoryLocal(rawUrl, `📘 ${fname}`, true);
    const embedStreamUrl = `qf-embed://facebook/?href=${encodeURIComponent(rawUrl)}&portrait=${isReel ? '1' : '0'}&title=${encodeURIComponent(fname)}`;
    return {
      ok: true,
      mode: 'video',
      streamId: '',
      streamUrl: embedStreamUrl,
      filename: fname,
      stem: getFileStem(fname),
      parentDir,
      sourceUrl: rawUrl
    };
  }

  async function resolveVimeoVideoWeb(vimeoId, rawUrl) {
    let title = `Vimeo_${vimeoId}`;
    try {
      const oe = await fetch(`https://vimeo.com/api/oembed.json?url=${encodeURIComponent(rawUrl)}`).then(r => r.ok ? r.json() : null);
      if (oe && oe.title) title = String(oe.title).replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 80);
    } catch (_) {}
    const fname = `[Vimeo] ${title}`;
    const parentDir = await getDefaultParentDirKey();
    recordWebHistoryLocal(rawUrl, `🎬 ${fname}`, true);
    const embedStreamUrl = `qf-embed://vimeo/${encodeURIComponent(vimeoId)}?title=${encodeURIComponent(fname)}&raw=${encodeURIComponent(rawUrl)}`;
    return {
      ok: true,
      mode: 'video',
      streamId: '',
      streamUrl: embedStreamUrl,
      filename: fname,
      stem: getFileStem(fname),
      parentDir,
      sourceUrl: rawUrl
    };
  }

  /* =========================================================================
   * 7. EXPOSE UNIFIED BRIDGE AS window.vidnoteDesktop
   * ========================================================================= */
  const progressListeners = new Set();
  const emitProgress = (percent, text) => {
    progressListeners.forEach(cb => { try { cb({ percent, text }); } catch (_) {} });
  };

  window.vidnoteDesktop = {
    isDesktop: true,
    isWebBridge: true,
    platform: 'web',
    getPathForFile: () => '',

    fs: webFs,

    auth: {
      async getConfig() {
        return { onlineSaveDir: defaultSaveDirLabel };
      },
      async setNasUrl() { return { ok: true }; },
      async getStatus() {
        const gs = getGoogleStatus();
        return {
          googleLoggedIn: gs.loggedIn,
          googleEmail: gs.email,
          nasLoggedIn: false,
          nasUrl: '',
          nasHost: '',
          onlineSaveDir: defaultSaveDirLabel
        };
      },
      async loginGoogle() {
        try {
          const gs = await googleWebLogin('consent');
          return { googleLoggedIn: gs.loggedIn, googleEmail: gs.email, onlineSaveDir: defaultSaveDirLabel };
        } catch (err) {
          return { googleLoggedIn: false, error: err.message, onlineSaveDir: defaultSaveDirLabel };
        }
      },
      async logoutGoogle() {
        saveGoogleTok(null);
        return { googleLoggedIn: false, googleEmail: '', onlineSaveDir: defaultSaveDirLabel };
      },
      async loginNas() { return { nasLoggedIn: false }; },
      async logoutNas() { return { nasLoggedIn: false }; }
    },

    online: {
      async resolveLink(rawInput) {
        let trimmed = String(rawInput || '').trim();
        if (!trimmed) return { ok: false, error: 'Hãy nhập đường dẫn.' };
        if (!/^https?:\/\//i.test(trimmed)) trimmed = 'https://' + trimmed;
        let u;
        try { u = new URL(trimmed); } catch (_) { return { ok: false, error: 'URL không hợp lệ.' }; }
        const host = u.hostname.toLowerCase();

        // 1. Synology NAS URL (:5001 / :5000 / /d/f/ / /d/s/) -> cross-origin browser security boundary on GitHub Pages
        if (u.port === '5001' || u.port === '5000' || /\/d\/[fs]\//i.test(u.pathname)) {
          openCompactBrowserPopup(trimmed);
          return {
            ok: true,
            mode: 'nas_popup',
            url: trimmed
          };
        }

        // 2. Google Sheets / Docs / Slides / Forms -> open compact Chrome popup (already logged into Drive!)
        if (host.includes('docs.google.com') && /\/(spreadsheets|document|presentation|forms)\//i.test(u.pathname)) {
          return openCompactBrowserPopup(trimmed);
        }

        // 3. Google Drive Folder -> open interactive Drive Folder Modal WITHOUT forcing Google Login!
        const folderId = extractDriveFolderId(trimmed);
        if (folderId && host.includes('drive.google.com')) {
          return openDriveFolderModal(folderId, trimmed, false);
        }

        // 4. Google Drive File (/file/d/<ID> or open?id=<ID>) -> stream directly WITHOUT forcing Google Login!
        const gdFileId = host.includes('drive.google.com')
          ? (extractId(trimmed, /\/file\/d\/([a-zA-Z0-9_-]{15,})/) || u.searchParams.get('id'))
          : null;
        if (gdFileId) {
          const res = await resolveDriveVideoFast(gdFileId, trimmed, false);
          if (res && res.notVideo) return openCompactBrowserPopup(trimmed);
          return res;
        }

        // 5. TikTok (tiktok.com, vt.tiktok.com, vm.tiktok.com) -> extract direct CORS MP4 stream!
        if (host.includes('tiktok.com')) {
          try {
            return await resolveTikTokVideoWeb(trimmed);
          } catch (err) {
            openCompactBrowserPopup(trimmed);
            return { ok: true, mode: 'chrome_app', url: trimmed };
          }
        }

        // 6. YouTube & YouTube Shorts (youtube.com, youtu.be) -> synchronized in-stage player!
        const ytId = extractYouTubeVideoId(u, trimmed);
        if (ytId) {
          return resolveYouTubeVideoWeb(ytId, trimmed);
        }

        // 7. Facebook Reels & Facebook Video (facebook.com/reel, /watch, /videos, /share/r, /share/v, fb.watch)
        if (
          host.includes('fb.watch') ||
          ((host.includes('facebook.com') || host.includes('fb.com')) &&
            (/\/(reel|reels|watch|videos)\b/i.test(u.pathname) || /\/share\/[rv]\//i.test(u.pathname) || u.searchParams.has('v')))
        ) {
          return resolveFacebookVideoWeb(u, trimmed);
        }

        // 8. Vimeo (vimeo.com/<ID>)
        const vmMatch = host.includes('vimeo.com') ? u.pathname.match(/\/(?:video\/)?(\d{6,12})/) : null;
        if (vmMatch) {
          return resolveVimeoVideoWeb(vmMatch[1], trimmed);
        }

        // 9. Direct HTTPS .mp4 / .webm / .mov / .m4v link
        if (VIDEO_EXT_RE.test(u.pathname)) {
          const fname = decodeURIComponent(u.pathname.split('/').pop() || 'video_online.mp4');
          const parentDir = await getDefaultParentDirKey();
          return {
            ok: true,
            mode: 'video',
            streamId: '',
            streamUrl: trimmed,
            filename: fname,
            stem: getFileStem(fname),
            parentDir,
            sourceUrl: trimmed
          };
        }

        // 10. Any other webpage -> open compact Chrome popup & record in Duyệt web
        return openCompactBrowserPopup(trimmed);
      },

      async openBrowser(url) { return openCompactBrowserPopup(url); },
      async openChromeApp(url) { return openCompactBrowserPopup(url); },
      async openSmartWeb(url) { return openCompactBrowserPopup(url); },
      async getCacheStatus(streamId) { return webStreams.get(streamId) || null; },
      async releaseStream(streamId) {
        const s = webStreams.get(streamId);
        if (s && s.blobUrl) URL.revokeObjectURL(s.blobUrl);
        webStreams.delete(streamId);
        return { ok: true };
      },
      onVideoCaptured(cb) {
        videoCapturedListeners.add(cb);
        return () => videoCapturedListeners.delete(cb);
      }
    },

    history: webHistoryApi,

    google: {
      async getStatus() { return getGoogleStatus(); },
      async saveSettings(partial) {
        const cfg = loadGoogleCfg();
        for (const k of ['googleClientId', 'googleSheetUrl', 'googleDocUrl']) {
          if (partial && partial[k] !== undefined) cfg[k] = String(partial[k] || '').trim();
        }
        saveGoogleCfg(cfg);
        return getGoogleStatus();
      },
      async login() {
        try {
          return { ok: true, status: await googleWebLogin('consent') };
        } catch (err) {
          return { ok: false, error: err.message, status: getGoogleStatus() };
        }
      },
      async logout() {
        saveGoogleTok(null);
        return getGoogleStatus();
      },
      async sendToSheet(payload) {
        try {
          return await sendToSheetWeb(payload, emitProgress);
        } catch (err) {
          return { ok: false, error: err.message || String(err) };
        }
      },
      async sendToDocs(payload) {
        try {
          return await sendToDocsWeb(payload, emitProgress);
        } catch (err) {
          return { ok: false, error: err.message || String(err) };
        }
      },
      onProgress(cb) {
        progressListeners.add(cb);
        return () => progressListeners.delete(cb);
      }
    },

    async openExternal(url) {
      window.open(url, '_blank', 'noopener');
      return { ok: true };
    }
  };
})();
