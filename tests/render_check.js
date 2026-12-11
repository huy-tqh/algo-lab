const fs = require("fs");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");
const net = require("net");
const crypto = require("crypto");

function createWsClient(urlStr) {
  if (typeof WebSocket !== "undefined") return new WebSocket(urlStr);
  const u = new URL(urlStr);
  const listeners = { open: [], message: [], error: [] };
  const key = crypto.randomBytes(16).toString("base64");
  const sock = net.createConnection({ host: u.hostname, port: Number(u.port) || 80 });
  let handshakeDone = false;
  let buf = Buffer.alloc(0);

  sock.on("connect", () => {
    sock.write(
      `GET ${u.pathname}${u.search} HTTP/1.1\r\n` +
      `Host: ${u.host}\r\n` +
      `Upgrade: websocket\r\n` +
      `Connection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\n` +
      `Sec-WebSocket-Version: 13\r\n\r\n`
    );
  });

  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (!handshakeDone) {
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      handshakeDone = true;
      buf = buf.slice(idx + 4);
      listeners.open.forEach((fn) => fn());
    }
    while (buf.length >= 2) {
      const b1 = buf[1];
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (buf.length < off + len) return;
      const payload = buf.slice(off, off + len).toString("utf8");
      buf = buf.slice(off + len);
      listeners.message.forEach((fn) => fn({ data: payload }));
    }
  });

  return {
    addEventListener(ev, fn) { (listeners[ev] || []).push(fn); },
    removeEventListener(ev, fn) {
      if (!listeners[ev]) return;
      listeners[ev] = listeners[ev].filter((x) => x !== fn);
    },
    send(str) {
      const payload = Buffer.from(str, "utf8");
      const mask = crypto.randomBytes(4);
      let header;
      if (payload.length < 126) {
        header = Buffer.from([0x81, 0x80 | payload.length]);
      } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(payload.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
      }
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
      sock.write(Buffer.concat([header, mask, masked]));
    },
    close() { sock.end(); }
  };
}


const root = path.resolve(__dirname, "..");
const outDir = path.join(root, "tests", "_render_out");
fs.mkdirSync(outDir, { recursive: true });

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    "D:\\Users\\huytq67\\scoop\\shims\\chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error("Chrome/Chromium binary not found.");
}

const server = http.createServer((req, res) => {
  const reqPath = (req.url || "/").split("?")[0];
  const fileName = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
  const fullPath = path.join(root, fileName);
  if (!fullPath.startsWith(root) || !fs.existsSync(fullPath)) {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }
  const html = fs.readFileSync(fullPath);
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
});

async function cdpCall(ws, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === id) {
        ws.removeEventListener("message", onMsg);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    };
    ws.addEventListener("message", onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function run() {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const chromeBin = findChromeBinary();
  const userDataDir = path.join(outDir, "profile");
  fs.mkdirSync(userDataDir, { recursive: true });

  const chrome = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-proxy-server",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=9229",
      `--user-data-dir=${userDataDir}`,
      `${baseUrl}/`,
    ],
    { stdio: "ignore" }
  );

  let wsUrl = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const resp = await fetch("http://127.0.0.1:9229/json/list");
      const list = await resp.json();
      const page = list.find((x) => x.type === "page");
      if (page) {
        wsUrl = page.webSocketDebuggerUrl;
        break;
      }
    } catch {}
  }
  if (!wsUrl) throw new Error("Chrome DevTools did not start.");

  const ws = createWsClient(wsUrl);
  await new Promise((r) => ws.addEventListener("open", r));
  let msgId = 1;
  const call = (m, p) => cdpCall(ws, msgId++, m, p);

  const pageErrors = [];
  ws.addEventListener("message", (ev) => {
    const d = JSON.parse(ev.data);
    if (d.method === "Runtime.exceptionThrown") {
      pageErrors.push(JSON.stringify(d.params));
    }
  });

  await call("Page.enable");
  await call("Runtime.enable");

  async function navigate(urlPath) {
    await call("Page.navigate", { url: `${baseUrl}${urlPath}` });
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const r = await call("Runtime.evaluate", {
        returnByValue: true,
        expression: `({ href: location.href, ready: document.readyState, len: document.body ? document.body.innerHTML.length : 0 })`,
      });
      const v = r.result && r.result.value;
      if (v && v.href.includes(urlPath) && v.len > 100) break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  // 1. Check Portal (index.html) on Desktop and Mobile
  await navigate("/");
  for (const vp of [
    { label: "desktop", w: 1440, h: 900, mobile: false },
    { label: "mobile", w: 390, h: 844, mobile: true },
  ]) {
    await call("Emulation.setDeviceMetricsOverride", {
      width: vp.w,
      height: vp.h,
      deviceScaleFactor: 1,
      mobile: vp.mobile,
    });
    await new Promise((r) => setTimeout(r, 200));
    const portalRes = await call("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => {
        const a1 = document.querySelector('a[href="./dsa.html"]');
        const a2 = document.querySelector('a[href="./c-string.html"]');
        const a3 = document.querySelector('a[href="./c-struct.html"]');
        return {
          hasDsa: !!(a1 && a1.getBoundingClientRect().height > 0),
          hasC: !!(a2 && a2.getBoundingClientRect().height > 0),
          hasStruct: !!(a3 && a3.getBoundingClientRect().height > 0),
          overflowX: document.documentElement.scrollWidth - window.innerWidth
        };
      })()`,
    });
    const pr = portalRes.result.value;
    if (!pr.hasDsa || !pr.hasC || !pr.hasStruct || pr.overflowX > 4) {
      throw new Error(`[Portal/${vp.label}] check failed: ${JSON.stringify(pr)}`);
    }
    const shot = await call("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(
      path.join(outDir, `${vp.label}_portal.png`),
      Buffer.from(shot.data, "base64")
    );
  }

  // 2. Check c-string.html on Desktop and Mobile
  await navigate("/c-string.html");
  for (const vp of [
    { label: "desktop", w: 1440, h: 900, mobile: false },
    { label: "mobile", w: 390, h: 844, mobile: true },
  ]) {
    await call("Emulation.setDeviceMetricsOverride", {
      width: vp.w,
      height: vp.h,
      deviceScaleFactor: 1,
      mobile: vp.mobile,
    });
    await new Promise((r) => setTimeout(r, 200));
    const cRes = await call("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => {
        const navs = document.querySelectorAll('.module-nav-btn').length;
        const svgs = document.querySelectorAll('#m0a-mem-svg svg').length;
        return { navs, svgs, overflowX: document.documentElement.scrollWidth - window.innerWidth };
      })()`,
    });
    const cr = cRes.result.value;
    if (cr.navs !== 6 || cr.svgs < 1 || cr.overflowX > 4) {
      throw new Error(`[c-string/${vp.label}] check failed: ${JSON.stringify(cr)}`);
    }
  }

  // 3. Check c-struct.html on Desktop and Mobile (all 6 tabs + compile & run + notebook mode)
  await navigate("/c-struct.html");
  for (const vp of [
    { label: "desktop", w: 1440, h: 900, mobile: false },
    { label: "mobile", w: 390, h: 844, mobile: true },
  ]) {
    await call("Emulation.setDeviceMetricsOverride", {
      width: vp.w,
      height: vp.h,
      deviceScaleFactor: 1,
      mobile: vp.mobile,
    });
    await new Promise((r) => setTimeout(r, 200));

    const stRes = await call("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => {
        const navs = [...document.querySelectorAll('.module-nav-btn')];
        const results = [];
        for (const btn of navs) {
          btn.click();
          const targetId = btn.getAttribute('data-target');
          const sec = document.getElementById(targetId);
          const compileBtn = sec.querySelector('[data-act="compile"]');
          const runBtn = sec.querySelector('[data-act="run"]');
          if (compileBtn) compileBtn.click();
          if (runBtn) runBtn.click();
          const termOut = sec.querySelector('[data-role="term-out"]');
          const svgs = sec.querySelectorAll('svg').length;
          results.push({
            id: targetId,
            svgs,
            hasOk: termOut ? termOut.innerText.includes('[OK]') : false,
            overflowX: document.documentElement.scrollWidth - window.innerWidth
          });
        }
        navs[0].click();
        return { navCount: navs.length, results };
      })()`,
    });
    const sr = stRes.result.value;
    if (sr.navCount !== 7 || sr.results.some((r) => r.svgs < 1 || !r.hasOk || r.overflowX > 4)) {
      throw new Error(`[c-struct/${vp.label}] check failed: ${JSON.stringify(sr)}`);
    }
    const shot = await call("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(
      path.join(outDir, `${vp.label}_c_struct.png`),
      Buffer.from(shot.data, "base64")
    );
  }

  // 4. Check dsa.html across all modules & viewports
  await navigate("/dsa.html");
  async function inspectDsaViewport(label, width, height, viewMode) {
    await call("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: viewMode === "mobile",
    });
    await call("Runtime.evaluate", {
      expression: `applyViewMode('${viewMode}')`,
    });
    await new Promise((r) => setTimeout(r, 300));

    for (const mod of ["gen", "bt", "bst", "graph"]) {
      await call("Runtime.evaluate", {
        expression: `switchModule('${mod}'); document.getElementById('btn-next').click();`,
      });
      await new Promise((r) => setTimeout(r, 150));

      await call("Runtime.evaluate", { expression: `switchLayer('layer2')` });
      await new Promise((r) => setTimeout(r, 150));

      const layer2Check = await call("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          const svg = document.querySelector('#flowchart-container svg');
          const r = svg ? svg.getBoundingClientRect() : {width:0,height:0};
          const fos = [...document.querySelectorAll('#flowchart-container foreignObject .flow-fo-inner')].map(el => {
            const box = el.getBoundingClientRect();
            return { text: el.innerText.trim(), w: box.width, h: box.height };
          });
          return { svgW: r.width, svgH: r.height, emptyFos: fos.filter(f => !f.text || f.h === 0) };
        })()`,
      });
      const l2 = layer2Check.result.value;
      if (l2.svgW < 100 || l2.svgH < 100 || l2.emptyFos.length > 0) {
        throw new Error(`[${label}/${mod}] Flowchart render failure: ${JSON.stringify(l2)}`);
      }

      const linearCheck = await call("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          const ids = ['sec-step1', 'sec-step2', 'sec-step3', 'sec-step4'];
          const tops = ids.map(id => {
            const el = document.getElementById(id);
            const r = el.getBoundingClientRect();
            return { id, top: r.top + window.scrollY, h: r.height };
          });
          const cases = [...document.querySelectorAll('#case-nav .case-btn')].map(b => {
            const r = b.getBoundingClientRect();
            return { text: b.innerText.trim(), w: r.width, h: r.height };
          });
          return { tops, cases };
        })()`,
      });
      const lc = linearCheck.result.value;
      for (let i = 0; i < lc.tops.length - 1; i++) {
        if (!(lc.tops[i].top < lc.tops[i + 1].top && lc.tops[i].h > 20)) {
          throw new Error(`[${label}/${mod}] Sections not in linear top-to-bottom order: ${JSON.stringify(lc.tops)}`);
        }
      }
      if (lc.cases.length !== 4 || lc.cases.some((c) => c.w === 0 || c.h === 0)) {
        throw new Error(`[${label}/${mod}] Expected 4 visible cases, got: ${JSON.stringify(lc.cases)}`);
      }

      await call("Runtime.evaluate", { expression: `setEssayMode(true);` });
      await new Promise((r) => setTimeout(r, 150));

      const domCheck = await call("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          const text = document.body.innerText;
          const badTags = text.match(/<\\/?(code|strong|b|ul|li|div|span)>/g) || [];
          const overflowX = document.documentElement.scrollWidth - window.innerWidth;
          const mbActive = document.querySelectorAll('.mb-tab-btn.active').length;
          const visibleCases = [...document.querySelectorAll('#case-nav .case-btn')].filter(b => b.getBoundingClientRect().height > 0).length;
          return { badTags, overflowX, mbActive, visibleCases };
        })()`,
      });
      const dc = domCheck.result.value;
      if (dc.badTags.length > 0) {
        throw new Error(`[${label}/${mod}] Raw HTML tags rendered in text: ${JSON.stringify(dc.badTags)}`);
      }
      if (dc.overflowX > 4) {
        throw new Error(`[${label}/${mod}] Horizontal overflow detected: ${dc.overflowX}px`);
      }
      if (viewMode === "mobile" && dc.mbActive !== 1) {
        throw new Error(`[${label}/${mod}] Mobile tab bar active count = ${dc.mbActive}, expected 1`);
      }
      if (dc.visibleCases !== 4) {
        throw new Error(`[${label}/${mod}] In essay mode, expected 4 visible case buttons, got ${dc.visibleCases}`);
      }

      if (mod === "bst" || mod === "gen" || mod === "graph") {
        await call("Runtime.evaluate", {
          expression: `document.getElementById('btn-essay-next').click();`,
        });
        await new Promise((r) => setTimeout(r, 120));
        const btnCheck = await call("Runtime.evaluate", {
          returnByValue: true,
          expression: `(() => {
            const b = document.getElementById('btn-essay-next');
            const st = getComputedStyle(b);
            return { bg: st.backgroundColor, color: st.color, hasLegend: !!document.querySelector('#essay-visual .draft-color-legend') };
          })()`,
        });
        const bc = btnCheck.result.value;
        if (bc.color !== "rgb(255, 255, 255)" || bc.bg === "rgb(238, 242, 247)" || !bc.hasLegend) {
          throw new Error(`[${label}/${mod}] Primary button or legend failed: ${JSON.stringify(bc)}`);
        }
      }

      await call("Runtime.evaluate", {
        expression: `setEssayMode(false); switchLayer('layer1'); window.scrollTo({ top: 0, behavior: 'instant' });`,
      });
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  await inspectDsaViewport("desktop", 1440, 900, "desktop");
  await inspectDsaViewport("mobile", 390, 844, "mobile");

  if (pageErrors.length > 0) {
    throw new Error("Uncaught page errors: " + pageErrors.join("\n"));
  }

  ws.close();
  chrome.kill();
  server.close();
  console.log("CHROME_RENDER_CHECK_PASSED");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
