import { useEffect, useRef, useState } from "react";
import { KeycodeGrid } from "./Studio.jsx";
import { usageFromEvent, usageName } from "./keycodes.js";
import Loading from "./Loading.jsx";

/*
 * The NEXUS Touchpad's shortcut pad: its pages of up to 12 buttons, read,
 * changed and saved over the touchpad's own USB serial port.
 *
 * Not the trackball's shell (device.js): the touchpad speaks a small line
 * protocol of its own, each line answered "ok" or "ERR <why>". The firmware
 * side is src/deck.c and src/deck_text.c in the nexus-touchpad repo:
 *
 *   ?      the pages: a header, "P <page> <n> <name>" and its "K" lines, "."
 *   I      the icons: "I <icon> <hex>" (40 x 40, 4-bit alpha), then "."
 *   B      start an upload from the pages as they are
 *   P / K  lines of the upload
 *   S      check it, keep it, show it
 *   D      back to the pages the firmware starts with
 *   U <slot> <row> <hex>          one row of an icon of your own's shape, 40 of them
 *   C <slot> <row> <half> <hex>   half a row of its colours (RGB565), 80 of them
 *   W <slot>                      keep that icon (in colour if every C came)
 *   X <slot>                      delete it
 *
 * Your icons are numbered from the header's fifth number (192) up, one per
 * slot (24). They live on the touchpad only. "I" follows a colour icon's
 * line with "J <icon> <hex>", its colours.
 *
 * An icon here is its 1600 alphas (0-15), with .rgb, its 1600 RGB565
 * colours, when it has them: drawn white without.
 */

const PORT = { usbVendorId: 0x1d50, usbProductId: 0x615f };
// Over Bluetooth (src/editor_ble.c), as the NEXUS dongle's touchpad, once
// Settings > Edit from PC opens its window: lines in on RX, answers on TX.
const BLE_SVC = "6e584e00-1c6f-4a8b-9a3e-4e4558555300";
const BLE_RX = "6e584e01-1c6f-4a8b-9a3e-4e4558555300";
const BLE_TX = "6e584e02-1c6f-4a8b-9a3e-4e4558555300";
// The built-in icons, kept from a visit over USB: over Bluetooth they would
// take a minute (74 KB), so only your own are fetched there ("Iu").
const ICON_CACHE = "nexus-touchpad-icons-";
// Windows connects by itself to a device it once paired with, and can't
// encrypt with a key the touchpad (now on the dongle) no longer has: the link
// drops within seconds and Chrome can't hold it.
const OLD_PAIRING = "If Windows lists NEXUS Touchpad under Bluetooth & devices (from using it on its " +
  "own before), remove it there, then open Edit from PC on the touchpad again.";
const LABEL_MAX = 11;
const RUN_MAX = 44; // protocol 2: the name's last bytes hold the icon size and title colour
// Icon sizes as the touchpad numbers them (Normal 0, so older buttons are
// Normal), shown Small, Normal, Large, and the px each draws at.
const SIZES = [{ v: 1, name: "Small", px: 32 }, { v: 0, name: "Normal", px: 40 }, { v: 2, name: "Large", px: 52 }];
const sizePx = (v) => (SIZES.find((z) => z.v === v) ?? SIZES[1]).px;
// Title colours: 0 is white (the default); black is a near-black, as 0 is taken.
const TITLE_BLACK = 0x0841;
const RUN_OK = /^[a-zA-Z0-9 .\-_/?:\\=&]*$/;   // what the touchpad can type
const LABEL_OK = /^[\x20-\x7e]*$/;             // what its font has
const MODS = [["Ctrl", 1], ["Shift", 2], ["Alt", 4], ["Win", 8]];

// The touchpad's own key colours (K_* in its deck.h), as RGB.
const COLOURS = [
  [10, 132, 255], [94, 92, 230], [191, 90, 242], [255, 55, 95], [255, 69, 58], [255, 149, 0],
  [214, 170, 0], [40, 180, 80], [0, 175, 160], [40, 160, 190], [172, 142, 104], [88, 88, 92],
];
const to565 = ([r, g, b]) => ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
const css565 = (c) => {
  const r = (c >> 11) & 31, g = (c >> 5) & 63, b = c & 31;
  return `rgb(${(r << 3) | (r >> 2)},${(g << 2) | (g >> 4)},${(b << 3) | (b >> 2)})`;
};

/** A key as the touchpad stores it, read out loud: "Ctrl+Shift+B". */
function keyLabel(key) {
  const mods = MODS.filter(([, bit]) => (key >>> 24) & (bit | (bit << 4))).map(([n]) => n);
  return [...mods, usageName(key & 0xffffff) ?? "?"].join("+");
}

// --- the port -----------------------------------------------------------------

/** The line protocol over any link: lines in, "ok"/"ERR" answers, "."-ended lists. */
class LineLink {
  constructor() {
    this.queue = Promise.resolve(); // one command at a time: answers can't interleave
    this.lines = [];
    this.wake = null;
    this.closed = false;
    this.buf = "";
    this.dec = new TextDecoder();
  }

  take(bytes) {
    this.buf += this.dec.decode(bytes, { stream: true });
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      this.lines.push(this.buf.slice(0, i).replace(/\r$/, ""));
      this.buf = this.buf.slice(i + 1);
    }
    this.wake?.();
  }

  gone() {
    this.closed = true;
    this.wake?.();
  }

  async line(ms = this.slow ? 15000 : 4000) {
    const end = Date.now() + ms;
    while (!this.lines.length) {
      if (this.closed) throw new Error("The touchpad went away");
      const left = end - Date.now();
      if (left <= 0) throw new Error("The touchpad didn't answer");
      await new Promise((r) => { this.wake = r; setTimeout(r, left); });
      this.wake = null;
    }
    return this.lines.shift();
  }

  /** fn, after whatever the link is already doing. */
  run(fn) {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => {});
    return p;
  }

  /** A command answered by one line: "ok", or an error naming the line. */
  ask(text) {
    return this.run(async () => {
      await this.send(text);
      const a = await this.line();
      if (a !== "ok") throw new Error(`${a.replace(/^ERR /, "")} (${text.split("\t")[0]})`);
    });
  }

  /** A command answered by lines up to "."; each, as it comes, to onLine. */
  list(text, onLine) {
    return this.run(async () => {
      await this.send(text);
      const out = [];
      for (let l; (l = await this.line()) !== ".";) {
        out.push(l);
        onLine?.(l, out);
      }
      return out;
    });
  }
}

/** Over Bluetooth: writes of 20 bytes (any link takes them), answers as notifications. */
class BleLink extends LineLink {
  constructor(device) {
    super();
    this.device = device;
    this.slow = true;
  }

  async open() {
    this.done = new Promise((r) => {
      this.device.addEventListener("gattserverdisconnected", () => {
        clearInterval(this.alive); this.gone(); r();
      }, { once: true });
    });
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(BLE_SVC);
    this.rx = await svc.getCharacteristic(BLE_RX);
    const tx = await svc.getCharacteristic(BLE_TX);
    tx.addEventListener("characteristicvaluechanged", (e) => this.take(new Uint8Array(e.target.value.buffer)));
    await tx.startNotifications();
  }

  /**
   * Once unlocked: the touchpad drops a computer that says nothing for two
   * minutes, and editing says nothing until Save. A blank line (which it
   * doesn't answer) every 30 s, through the queue so never inside a command,
   * keeps it until Disconnect, Stop on the glass, or the tab closing.
   */
  keepAlive() {
    clearInterval(this.alive);
    this.alive = setInterval(() => { if (!this.closed) this.run(() => this.send("")).catch(() => {}); }, 30000);
  }

  async send(text) {
    const data = new TextEncoder().encode(text + "\n");
    for (let i = 0; i < data.length; i += 20) await this.rx.writeValueWithoutResponse(data.slice(i, i + 20));
  }

  async close() {
    try { this.device.gatt.disconnect(); } catch { /* gone */ }
    await this.done;
  }
}

/** One serial port, a line at a time. */
class Link extends LineLink {
  constructor(port) {
    super();
    this.port = port;
  }

  async open() {
    await this.port.open({ baudRate: 115200 });
    await this.port.setSignals?.({ dataTerminalReady: true });
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this.done = this.pump();
  }

  async pump() {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.take(value);
      }
    } catch { /* unplugged */ }
    this.gone();
  }

  send(text) { return this.writer.write(new TextEncoder().encode(text + "\n")); }

  async close() {
    try { await this.reader.cancel(); } catch { /* gone */ }
    await this.done;
    try { this.reader.releaseLock(); this.writer.releaseLock(); await this.port.close(); } catch { /* gone */ }
  }
}

/** The header's numbers: the protocol, where your icons start and how many slots there are. */
function parseHeader(line) {
  const n = (line ?? "").split(" ").slice(1).map(Number);
  return { version: n[0] ?? 1, builtIn: n[3] ?? 0, userBase: n[4] ?? 192, userSlots: n[5] ?? 0 };
}

/** The pages. Protocol 2's key lines carry an icon size and a title colour; 1's don't. */
function parsePages(lines) {
  const v = (lines[0] ?? "").match(/^NEXUS-DECK (\d+) /)?.[1];
  if (v !== "1" && v !== "2") throw new Error("That port isn't a NEXUS Touchpad's shortcut editor");
  const pages = [];
  const k2 = /^K (\d+) (\d+) (\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([0-9a-f]+) ([^\t]*)\t?(.*)$/;
  const k1 = /^K (\d+) (\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([^\t]*)\t?(.*)$/;
  for (const l of lines.slice(1)) {
    let m;
    if ((m = l.match(/^P (\d+) (\d+) (.*)$/))) pages[+m[1]] = { name: m[3], keys: [] };
    else if (v === "2" && (m = l.match(k2))) {
      pages[+m[1]].keys[+m[2]] = {
        label: m[8], icon: +m[3], size: +m[4], color: parseInt(m[5], 16), title: parseInt(m[6], 16),
        key: parseInt(m[7], 16) >>> 0, run: m[9],
      };
    } else if (v === "1" && (m = l.match(k1))) {
      pages[+m[1]].keys[+m[2]] = {
        label: m[6], icon: +m[3], size: 0, color: parseInt(m[4], 16), title: 0,
        key: parseInt(m[5], 16) >>> 0, run: m[7],
      };
    }
  }
  return pages;
}

/** { number: 1600 alphas 0-15 (.rgb: its colours) }, by the number each line names. */
function parseIcons(lines) {
  const icons = {};
  for (const l of lines) {
    const [kind, id, hex = ""] = l.split(" ");
    if (kind === "J") {
      const rgb = new Uint16Array(1600);
      for (let p = 0; p < 1600; p++) rgb[p] = parseInt(hex.substr(p * 4, 4), 16) || 0;
      if (icons[+id]) icons[+id].rgb = rgb;
      continue;
    }
    const a = new Uint8Array(1600);
    for (let i = 0; i < 800; i++) {
      const b = parseInt(hex.substr(i * 2, 2), 16) || 0;
      a[i * 2] = b >> 4;
      a[i * 2 + 1] = b & 15;
    }
    icons[+id] = a;
  }
  return icons;
}

/**
 * Any image as a touchpad icon: 40 x 40 alphas 0-15, drawn white.
 *
 * A logo with a transparent background (most PNGs and SVGs) keeps its shape
 * from its alpha. One on a solid background has none to give, so there the
 * dark parts become the icon, as a line drawing on white would. Invert
 * swaps either. Fitted into 34 px, the margin the built-in icons keep.
 */
function imageToAlphas(img, invert, keepColours) {
  const c = document.createElement("canvas");
  c.width = c.height = 40;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  const w = img.naturalWidth || img.width || 40, h = img.naturalHeight || img.height || 40;
  const k = 34 / Math.max(w, h);
  ctx.drawImage(img, (40 - w * k) / 2, (40 - h * k) / 2, w * k, h * k);
  const d = ctx.getImageData(0, 0, 40, 40).data;
  let clear = 0;
  for (let p = 0; p < 1600; p++) if (d[p * 4 + 3] < 200) clear++;
  const byAlpha = clear > 160;   // a tenth of it see-through: it has a shape of its own
  const out = new Uint8Array(1600);
  const rgb = keepColours ? new Uint16Array(1600) : null;
  for (let p = 0; p < 1600; p++) {
    const [r, g, b, a] = d.subarray(p * 4, p * 4 + 4);
    let v = byAlpha ? a : 255 - (0.2126 * r + 0.7152 * g + 0.0722 * b) * (a / 255) - (255 - a);
    v = Math.max(0, Math.min(255, v));
    if (invert) v = 255 - v;
    out[p] = Math.round((v * 15) / 255);
    if (rgb) rgb[p] = to565([r, g, b]);
  }
  if (rgb) out.rgb = rgb;
  return out;
}

/** Whether an image has colours worth keeping: a few saturated pixels. */
function hasColour(img) {
  const c = document.createElement("canvas");
  c.width = c.height = 40;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, 40, 40);
  const d = ctx.getImageData(0, 0, 40, 40).data;
  let n = 0;
  for (let p = 0; p < 1600; p++) {
    const [r, g, b, a] = d.subarray(p * 4, p * 4 + 4);
    if (a > 128 && Math.max(r, g, b) - Math.min(r, g, b) > 48) n++;
  }
  return n > 16;
}

/** Row r, half h of an icon's colours as the "C" line sends it: 20 pixels, 80 hex digits. */
function rgbHex(rgb, r, h) {
  let hex = "";
  for (let x = h * 20; x < h * 20 + 20; x++) hex += rgb[r * 40 + x].toString(16).padStart(4, "0");
  return hex;
}

/** Row r of an icon as the "U" line sends it: 20 bytes, 40 hex digits. */
function rowHex(alphas, r) {
  let hex = "";
  for (let x = 0; x < 40; x += 2) hex += ((alphas[r * 40 + x] << 4) | alphas[r * 40 + x + 1]).toString(16).padStart(2, "0");
  return hex;
}

/** What's wrong with the pages before they go, or null. */
function problem(pages) {
  for (const [p, pg] of pages.entries()) {
    if (!pg.name.trim()) return `Page ${p + 1} needs a name`;
    for (const [i, k] of pg.keys.entries()) {
      const where = `${pg.name}, button ${i + 1}`;
      if (!k.label.trim()) return `${where} needs a label`;
      if (k.label.length > LABEL_MAX || !LABEL_OK.test(k.label)) return `${where}: the label`;
      if (k.run && (!RUN_OK.test(k.run) || k.run.length > RUN_MAX)) return `${where}: the app or link`;
      if (!k.run && !(k.key & 0xffff)) return `${where} needs a key`;
    }
  }
  return null;
}

// --- drawing --------------------------------------------------------------------

/** An icon as the touchpad draws it: its alpha from the device, white or in its colours. */
function Icon({ bits, size = 40 }) {
  const ref = useRef(null);
  useEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (!ctx || !bits) return;
    const img = ctx.createImageData(40, 40);
    for (let p = 0; p < 1600; p++) {
      const c = bits.rgb?.[p];
      const rgb = c === undefined ? [255, 255, 255]
        : [((c >> 11) & 31) * 255 / 31, ((c >> 5) & 63) * 255 / 63, (c & 31) * 255 / 31];
      img.data.set([...rgb, Math.round((bits[p] * 255) / 15)], p * 4);
    }
    ctx.putImageData(img, 0, 0);
  }, [bits, bits?.rgb]);
  return <canvas ref={ref} width={40} height={40} style={{ width: size, height: size }} aria-hidden="true" />;
}

/** Pick an image, see it as the touchpad will draw it, send it to a slot. */
function IconUpload({ title, color, busy, onSend, onCancel }) {
  const [img, setImg] = useState(null);
  const [name, setName] = useState("");
  const [invert, setInvert] = useState(false);
  const [keep, setKeep] = useState(true);
  const [bad, setBad] = useState(null);
  const alphas = img ? imageToAlphas(img, invert, keep) : null;

  const pick = (file) => {
    if (!file) return;
    setBad(null);
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => {
      setImg(im); setName(file.name); setKeep(hasColour(im)); URL.revokeObjectURL(url);
    };
    im.onerror = () => { setBad("That file isn't an image this browser can read"); URL.revokeObjectURL(url); };
    im.src = url;
  };

  return (
    <div className="tp-upload">
      {title && <h4 className="tp-upload__title">{title}</h4>}
      <div className="row row--wrap">
        <label className="btn btn--file">
          {img ? "Choose another image" : "Choose an image"}
          <input type="file" accept="image/*" onChange={(e) => pick(e.target.files?.[0])} />
        </label>
        {name && <span className="ctl__hint">{name}</span>}
      </div>
      {bad && <p className="ctl__hint tp-upload__bad">{bad}</p>}
      {alphas && (
        <div className="row row--wrap tp-upload__preview">
          {/* As the glass draws it: white on the button's colour, at 2x and 1x. */}
          <span className="tp-upload__key" style={{ background: css565(color) }}><Icon bits={alphas} size={80} /></span>
          <span className="tp-upload__key tp-upload__key--small" style={{ background: css565(color) }}><Icon bits={alphas} size={40} /></span>
          <div className="ctl">
            <label className="row">
              <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
              <span className="ctl__label">Keep colours</span>
            </label>
            <label className="row">
              <input type="checkbox" checked={invert} onChange={(e) => setInvert(e.target.checked)} />
              <span className="ctl__label">Invert</span>
            </label>
            <p className="ctl__hint">
              Keep colours draws it as it is, a logo in its own colours; off, it is white like the
              built-in icons. A logo on a see-through background keeps its shape; on a solid
              background its dark parts become the icon, and Invert swaps that.
            </p>
          </div>
        </div>
      )}
      <div className="row row--wrap">
        <button className="btn btn--primary" disabled={!alphas || busy} onClick={() => onSend(alphas)}>
          {busy ? "Sending…" : "Use this icon"}
        </button>
        <button className="btn btn--ghost" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

/** Over Bluetooth: the 6 digits the touchpad's screen shows. */
function CodeEntry({ onUnlock, onCancel }) {
  const [code, setCode] = useState("");
  const ok = /^\d{6}$/.test(code);
  return (
    <section className="surface tp-intro">
      <h3 className="surface__title">Enter the code on the touchpad</h3>
      <p className="ctl__hint">
        The touchpad shows six digits under Edit from PC. Three wrong tries close it; open it again
        on the touchpad for a new code.
      </p>
      <form className="row row--wrap" onSubmit={(e) => { e.preventDefault(); if (ok) onUnlock(code); }}>
        <input className="search tp-code" inputMode="numeric" autoComplete="one-time-code" autoFocus
               maxLength={7} placeholder="000 000" aria-label="Code"
               value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
        <button className="btn btn--primary" disabled={!ok}>Unlock</button>
        <button type="button" className="btn btn--ghost" onClick={onCancel}>Cancel</button>
      </form>
    </section>
  );
}

// --- the view ---------------------------------------------------------------------

export default function Touchpad({ onNote }) {
  const link = useRef(null);
  const [state, setState] = useState("idle");       // idle | busy | ready
  const [pages, setPages] = useState([]);
  const [icons, setIcons] = useState({});
  const [head, setHead] = useState({ builtIn: 0, userBase: 192, userSlots: 0 });
  const [uploading, setUploading] = useState(false); // the button panel's: a new icon for it
  const [iconsComing, setIconsComing] = useState(null); // over Bluetooth: { got, of }
  const [managing, setManaging] = useState(null);     // the manager's: the slot's icon number
  const [cur, setCur] = useState(0);
  const [sel, setSel] = useState(-1);
  const [dirty, setDirty] = useState(false);
  const [listening, setListening] = useState(false);

  useEffect(() => () => { link.current?.close(); }, []);
  useEffect(() => {
    if (!dirty) return undefined;
    const stop = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", stop);
    return () => window.removeEventListener("beforeunload", stop);
  }, [dirty]);

  /** The icons: all of them over USB (and keep the built-in ones); over
   * Bluetooth, the kept built-in ones and only your own from the touchpad. */
  const fetchIcons = async (l, builtIn) => {
    const key = ICON_CACHE + builtIn, kept = localStorage.getItem(key);
    if (l.slow && kept) return parseIcons([...kept.split("\n"), ...(await l.list("Iu"))]);
    const lines = await l.list("I");
    try {
      localStorage.setItem(key, lines.filter((x) => x[0] === "I" && +x.split(" ")[1] < builtIn).join("\n"));
    } catch { /* storage full or blocked: fetched again next time */ }
    return parseIcons(lines);
  };
  const loadIcons = async (l = link.current, builtIn = head.builtIn) => setIcons(await fetchIcons(l, builtIn));

  /**
   * Over Bluetooth without kept icons: the built-in ones take about a minute,
   * so they stream in after the pages, drawn as they come. Commands queue
   * behind them (LineLink.run), so a save meanwhile just waits its turn.
   */
  const streamIcons = async (l, builtIn) => {
    let n = 0;
    setIconsComing({ got: 0, of: builtIn });
    try {
      const lines = await l.list("I", (line, all) => {
        if (line[0] !== "I") return;
        n++;
        if (n % 4 === 0) { setIcons(parseIcons(all)); setIconsComing({ got: Math.min(n, builtIn), of: builtIn }); }
      });
      setIcons(parseIcons(lines));
      try {
        localStorage.setItem(ICON_CACHE + builtIn,
          lines.filter((x) => x[0] === "I" && +x.split(" ")[1] < builtIn).join("\n"));
      } catch { /* fetched again next time */ }
    } catch (e) {
      if (link.current === l) onNote(`Icons didn't all arrive: ${e.message}`);
    }
    setIconsComing(null);
  };

  const load = async (l = link.current, withIcons = false) => {
    const lines = await l.list("?");
    const next = parsePages(lines);
    const h = parseHeader(lines[0]);
    setHead(h);
    if (withIcons || !Object.keys(icons).length) {
      if (l.slow && !localStorage.getItem(ICON_CACHE + h.builtIn)) {
        streamIcons(l, h.builtIn); // not awaited: the pages show now
      } else {
        await loadIcons(l, h.builtIn);
      }
    }
    setPages(next);
    setCur((c) => Math.min(c, next.length - 1));
    setSel(-1);
    setDirty(false);
  };

  const connect = async (how = "usb") => {
    setState("busy");
    onNote(null);
    try {
      const l = how === "ble"
        ? new BleLink(await navigator.bluetooth.requestDevice({ filters: [{ services: [BLE_SVC] }] }))
        : new Link(await navigator.serial.requestPort({ filters: [PORT] }));
      await l.open();
      link.current = l;
      l.done.then(() => {
        // Back to connecting: the pages shown were the touchpad's, and it's gone.
        const early = l.slow && !l.unlocked;
        link.current = null; setState("idle"); setPages([]); setSel(-1); setDirty(false);
        onNote(l.wrongCodes
          ? "Wrong code three times, so the touchpad closed the window: open Edit from PC on it again for a new code."
          : early ? `The touchpad dropped the connection. ${OLD_PAIRING}` : "The touchpad was disconnected");
      });
      if (l.slow) {
        setState("locked"); // the code on the touchpad's screen, first
        return;
      }
      await load(l);
      setState("ready");
    } catch (e) {
      await link.current?.close();
      link.current = null;
      setState("idle");
      if (e.name !== "NotFoundError") {
        onNote(how === "ble" ? `Couldn't connect over Bluetooth (${e.message}). ${OLD_PAIRING}` : e.message);
      }
    }
  };

  const disconnect = () => link.current?.close();

  /** Over Bluetooth: the code the touchpad shows unlocks it. */
  const unlock = async (code) => {
    setState("busy");
    try {
      await link.current.ask(`A ${code}`);
      link.current.unlocked = true;
      link.current.keepAlive();
      await load(link.current);
      setState("ready");
    } catch (e) {
      // Three wrong and the touchpad closes: the link's end says so, not the pairing advice.
      if (/closed/.test(e.message) && link.current) link.current.wrongCodes = true;
      onNote(e.message.replace(/ \(A.*\)$/, ""));
      setState(link.current ? "locked" : "idle");
    }
  };

  const edit = (fn) => {
    setPages((ps) => {
      const next = structuredClone(ps);
      fn(next[cur], next);
      return next;
    });
    setDirty(true);
  };
  const editKey = (fn) => edit((pg) => fn(pg.keys[sel]));

  const save = async () => {
    const bad = problem(pages);
    if (bad) { onNote(bad); return; }
    setState("busy");
    try {
      const l = link.current;
      await l.ask("B");
      for (const [p, pg] of pages.entries()) {
        await l.ask(`P ${p} ${pg.keys.length} ${pg.name}`);
        for (const [i, k] of pg.keys.entries()) {
          const key = (k.run ? 0 : k.key).toString(16).padStart(8, "0");
          const hex4 = (n) => (n ?? 0).toString(16).padStart(4, "0");
          await l.ask(head.version >= 2
            ? `K ${p} ${i} ${k.icon} ${k.size ?? 0} ${hex4(k.color)} ${hex4(k.title)} ${key} ${k.label}\t${k.run}`
            : `K ${p} ${i} ${k.icon} ${hex4(k.color)} ${key} ${k.label}\t${k.run}`);
        }
      }
      await l.ask("S");
      await load();
      onNote("Saved on the touchpad");
    } catch (e) {
      onNote(`Not saved: ${e.message}`);
    }
    setState(link.current ? "ready" : "idle");
  };

  /** Your icons' numbers, and the first free slot's (or null). */
  const userIds = Array.from({ length: head.userSlots }, (_, k) => head.userBase + k);
  const freeId = userIds.find((id) => !icons[id]) ?? null;

  /** How many buttons, on every page, show icon id. */
  const usesOf = (id) => pages.reduce((n, p) => n + p.keys.filter((key) => key.icon === id).length, 0);

  /**
   * Send an icon into slot id: a new one, or over the one there (buttons
   * point at the slot, so every button showing it changes with it). assign:
   * also put it on the selected button.
   */
  const sendIcon = async (alphas, id, assign) => {
    if (id === null) return;
    const replacing = !!icons[id];
    setState("busy");
    try {
      const l = link.current, slot = id - head.userBase;
      for (let r = 0; r < 40; r++) await l.ask(`U ${slot} ${r} ${rowHex(alphas, r)}`);
      if (alphas.rgb) {
        for (let r = 0; r < 40; r++) {
          for (let h = 0; h < 2; h++) await l.ask(`C ${slot} ${r} ${h} ${rgbHex(alphas.rgb, r, h)}`);
        }
      }
      await l.ask(`W ${slot}`);
      await loadIcons();
      if (assign) editKey((key) => { key.icon = id; });
      setUploading(false);
      setManaging(null);
      onNote(assign ? "Icon saved on the touchpad. Save the page to keep it on this button."
        : replacing ? `Icon replaced on the touchpad${usesOf(id) ? ", and on every button that shows it" : ""}.`
          : "Icon added. Pick it for a button from that button's Icon list.");
    } catch (e) {
      onNote(`Icon not sent: ${e.message}`);
    }
    setState(link.current ? "ready" : "idle");
  };

  const deleteIcon = async (id) => {
    const users = usesOf(id);
    const note = users ? ` ${users} button${users > 1 ? "s use" : " uses"} it and will show no icon.` : "";
    if (!confirm(`Delete this icon from the touchpad?${note}`)) return;
    setState("busy");
    try {
      await link.current.ask(`X ${id - head.userBase}`);
      await loadIcons();
      if (managing === id) setManaging(null);
    } catch (e) {
      onNote(e.message);
    }
    setState(link.current ? "ready" : "idle");
  };

  const reset = async () => {
    if (!confirm("Put every shortcut page back to how the touchpad's firmware starts them?")) return;
    setState("busy");
    try {
      await link.current.ask("D");
      await load();
      onNote("Back to the defaults");
    } catch (e) {
      onNote(e.message);
    }
    setState(link.current ? "ready" : "idle");
  };

  if (state === "locked") {
    return <CodeEntry onUnlock={unlock} onCancel={disconnect} />;
  }

  if (state === "busy" && link.current && !pages.length) {
    return (
      <section className="surface tp-intro">
        <h3 className="surface__title">NEXUS Touchpad shortcuts</h3>
        <Loading label={link.current.slow ? "Reading the touchpad over Bluetooth…" : "Reading the touchpad…"} />
      </section>
    );
  }

  if (state !== "ready" && !pages.length) {
    return (
      <section className="surface tp-intro">
        <h3 className="surface__title">NEXUS Touchpad shortcuts</h3>
        <p className="ctl__hint">
          Rename the touchpad's pages and change what every button shows and sends: a key combo, a
          media key, or an app or link to open. Nothing changes on the touchpad until you save, and
          it keeps what you save through restarts and firmware updates.
        </p>
        <p className="ctl__hint">
          <strong>USB:</strong> plug the touchpad into this computer, connect and pick “NEXUS
          Touchpad”. <strong>Bluetooth</strong> (a touchpad on the NEXUS dongle): on the touchpad,
          open Settings &gt; Edit from PC, then connect here and enter the code it shows.
        </p>
        {!navigator.serial && !navigator.bluetooth ? (
          <p className="warn">This browser can't talk to USB or Bluetooth devices. Use Chrome or Edge.</p>
        ) : (
          <div className="row row--wrap">
            {navigator.serial && (
              <button className="btn btn--primary" onClick={() => connect("usb")} disabled={state === "busy"}>
                {state === "busy" ? "Connecting…" : "Connect over USB"}
              </button>
            )}
            {navigator.bluetooth && (
              <button className="btn" onClick={() => connect("ble")} disabled={state === "busy"}>
                Connect over Bluetooth
              </button>
            )}
          </div>
        )}
      </section>
    );
  }

  const pg = pages[cur];
  const k = pg?.keys[sel];
  const busy = state !== "ready";

  return (
    <div className="tp">
      <div className="row row--wrap tp-bar">
        <div className="row row--wrap" role="tablist" aria-label="Pages">
          {pages.map((p, i) => (
            <button key={i} role="tab" aria-selected={i === cur}
                    className={"pill" + (i === cur ? " is-active" : "")}
                    onClick={() => { setCur(i); setSel(-1); }}>
              {p.name || `Page ${i + 1}`}
            </button>
          ))}
        </div>
        <div className="bar__spacer" />
        {iconsComing && (
          <span className="ctl__hint">Loading icons {iconsComing.got} of {iconsComing.of}…</span>
        )}
        <span className="ctl__hint">{dirty ? "Unsaved changes" : "Saved on the touchpad"}</span>
        <button className="btn btn--primary" onClick={save} disabled={busy || !dirty}>
          {state === "busy" ? "Working…" : "Save to touchpad"}
        </button>
        <button className="btn btn--danger" onClick={reset} disabled={busy}>Reset to defaults</button>
        <button className="btn btn--ghost" onClick={disconnect}>Disconnect</button>
      </div>

      <div className="tp-layout">
        <section className="tp-pad" aria-label="The touchpad's page">
          <input className="tp-pad__name" maxLength={LABEL_MAX} spellCheck={false} aria-label="Page name"
                 value={pg.name}
                 onChange={(e) => edit((p) => { p.name = e.target.value.replace(/[^\x20-\x7e]/g, ""); })} />
          <div className="tp-grid">
            {pg.keys.map((key, i) => (
              <button key={i} type="button" className={"tp-key" + (i === sel ? " is-active" : "")}
                      style={{ background: css565(key.color) }}
                      title={key.run ? `Opens ${key.run}` : keyLabel(key.key)}
                      onClick={() => { setSel(i); setUploading(false); }}>
                <Icon bits={icons[key.icon]} size={sizePx(key.size)} />
                <span style={key.title ? { color: css565(key.title) } : undefined}>{key.label}</span>
              </button>
            ))}
            {pg.keys.length < 12 && (
              <button type="button" className="tp-key tp-key--add" title="Add a button"
                      onClick={() => {
                        edit((p) => p.keys.push({ label: "New", icon: 0, size: 0, color: to565(COLOURS[0]), title: 0, key: 0x00070004, run: "" }));
                        setSel(pg.keys.length);
                      }}>
                +
              </button>
            )}
          </div>
          <p className="ctl__hint">
            {pg.keys.length >= 12
              ? "This page is full (12). Remove a button to add a new one, or change one in place. "
              : ""}
            On the touchpad itself, hold a button to swap it for a built-in one.
          </p>
        </section>

        <section className="surface tp-edit">
          {!k ? (
            <>
              <h3 className="surface__title">Pick a button</h3>
              <p className="ctl__hint">Click a button on the left to change it, or + to add one.</p>
            </>
          ) : (
            <>
              {/* At the top, not under the key list: down there Remove sat below the
                  fold, looking like every other pill, and could not be found. */}
              <div className="row row--wrap tp-edit__head">
                <h3 className="surface__title">Button {sel + 1}</h3>
                <div className="bar__spacer" />
                <button className="pill" disabled={sel === 0} aria-label="Move left"
                        onClick={() => { edit((p) => { [p.keys[sel - 1], p.keys[sel]] = [p.keys[sel], p.keys[sel - 1]]; }); setSel(sel - 1); }}>
                  ← Move
                </button>
                <button className="pill" disabled={sel === pg.keys.length - 1} aria-label="Move right"
                        onClick={() => { edit((p) => { [p.keys[sel + 1], p.keys[sel]] = [p.keys[sel], p.keys[sel + 1]]; }); setSel(sel + 1); }}>
                  Move →
                </button>
                <button className="btn btn--danger"
                        onClick={() => { edit((p) => { p.keys.splice(sel, 1); }); setSel(-1); }}>
                  Remove button
                </button>
              </div>

              <div className="ctl">
                <label className="ctl__label" htmlFor="tp-label">Label</label>
                <input id="tp-label" className="search" maxLength={LABEL_MAX} spellCheck={false}
                       value={k.label}
                       onChange={(e) => editKey((key) => { key.label = e.target.value.replace(/[^\x20-\x7e]/g, ""); })} />
              </div>

              <div className="ctl">
                <span className="ctl__label">Icon</span>
                {head.version >= 2 && (
                  <div className="row row--wrap" role="group" aria-label="Icon size">
                    {SIZES.map((z) => (
                      <button key={z.v} className={"pill" + ((k.size ?? 0) === z.v ? " is-active" : "")}
                              onClick={() => editKey((key) => { key.size = z.v; })}>
                        {z.name}
                      </button>
                    ))}
                  </div>
                )}
                <div className="tp-icons">
                  {Array.from({ length: head.builtIn }, (_, i) => (
                    <button key={i} type="button" className={"tp-icon" + (i === k.icon ? " is-active" : "")}
                            aria-label={`Icon ${i + 1}`} onClick={() => editKey((key) => { key.icon = i; })}>
                      <Icon bits={icons[i]} size={32} />
                    </button>
                  ))}
                </div>
                {head.userSlots > 0 && (
                  <>
                    <span className="ctl__label tp-icons__mine">
                      Your icons <span className="codes__count">{userIds.filter((id) => icons[id]).length} of {head.userSlots}</span>
                    </span>
                    <div className="tp-icons">
                      {userIds.filter((id) => icons[id]).map((id) => (
                        <button key={id} type="button" className={"tp-icon" + (id === k.icon ? " is-active" : "")}
                                aria-label={`Your icon ${id - head.userBase + 1}`}
                                onClick={() => editKey((key) => { key.icon = id; })}>
                          <Icon bits={icons[id]} size={32} />
                        </button>
                      ))}
                      {freeId !== null && !uploading && (
                        <button type="button" className="tp-icon tp-icon--add" disabled={busy}
                                title="Upload an icon of your own" onClick={() => setUploading(true)}>
                          <span aria-hidden="true">+</span><span className="tp-icon__cap">Upload</span>
                        </button>
                      )}
                    </div>
                    {uploading && (
                      <IconUpload title="A new icon for this button" color={k.color} busy={busy}
                                  onSend={(a) => sendIcon(a, freeId, true)} onCancel={() => setUploading(false)} />
                    )}
                    {freeId === null && (
                      <p className="ctl__hint">All {head.userSlots} slots are used: replace or delete one in Your icons, below.</p>
                    )}
                  </>
                )}
              </div>

              <div className="ctl">
                <span className="ctl__label">Button colour</span>
                <div className="row row--wrap">
                  {COLOURS.map((c) => {
                    const v = to565(c);
                    return (
                      <button key={v} type="button" className={"tp-swatch" + (v === k.color ? " is-active" : "")}
                              style={{ background: css565(v) }} aria-label={css565(v)}
                              onClick={() => editKey((key) => { key.color = v; })} />
                    );
                  })}
                  <input type="color" className="tp-swatch tp-swatch--any" title="Any colour"
                         onChange={(e) => {
                           const h = e.target.value;
                           editKey((key) => { key.color = to565([1, 3, 5].map((i) => parseInt(h.substr(i, 2), 16))); });
                         }} />
                </div>
              </div>

              {head.version >= 2 && (
                <div className="ctl">
                  <span className="ctl__label">Title colour</span>
                  <div className="row row--wrap">
                    {[0, TITLE_BLACK, ...COLOURS.map(to565)].map((v) => (
                      <button key={v} type="button"
                              className={"tp-swatch" + (v === (k.title ?? 0) ? " is-active" : "") +
                                (v === 0 || v === TITLE_BLACK ? " tp-swatch--edge" : "")}
                              style={{ background: v ? css565(v) : "#fff" }}
                              aria-label={v === 0 ? "White" : v === TITLE_BLACK ? "Black" : css565(v)}
                              onClick={() => editKey((key) => { key.title = v; })} />
                    ))}
                    <input type="color" className="tp-swatch tp-swatch--any" title="Any colour"
                           onChange={(e) => {
                             const h = e.target.value;
                             editKey((key) => { key.title = to565([1, 3, 5].map((i) => parseInt(h.substr(i, 2), 16))) || TITLE_BLACK; });
                           }} />
                  </div>
                </div>
              )}

              <div className="ctl">
                <span className="ctl__label">Does</span>
                <div className="row row--wrap">
                  <button className={"pill" + (!k.run ? " is-active" : "")}
                          onClick={() => editKey((key) => { key.run = ""; if (!(key.key & 0xffff)) key.key = 0x00070004; })}>
                    Sends a key
                  </button>
                  <button className={"pill" + (k.run ? " is-active" : "")}
                          onClick={() => editKey((key) => { key.run = key.run || "notepad"; })}>
                    Opens an app or link
                  </button>
                </div>
              </div>

              {k.run ? (
                <div className="ctl">
                  <label className="ctl__label" htmlFor="tp-run">Typed into Windows' Run box (Win+R)</label>
                  <input id="tp-run" className="search" maxLength={RUN_MAX} spellCheck={false}
                         placeholder="notepad, https://example.com, spotify:" value={k.run}
                         onChange={(e) => { if (RUN_OK.test(e.target.value)) editKey((key) => { key.run = e.target.value; }); }} />
                  <p className="ctl__hint">
                    A program, a link or an app's own link. Letters, digits, spaces and . - _ / : \ ? = &amp;
                    (typed on a US layout). Apps open only if they're installed.
                  </p>
                </div>
              ) : (
                <>
                  <div className="ctl">
                    <span className="ctl__label">Sends <strong>{keyLabel(k.key)}</strong></span>
                    <div className="row row--wrap">
                      {MODS.map(([name, bit]) => (
                        <button key={name} className={"pill" + ((k.key >>> 24) & bit ? " is-active" : "")}
                                onClick={() => editKey((key) => { key.key = (key.key ^ (bit << 24)) >>> 0; })}>
                          {name}
                        </button>
                      ))}
                      <button className={"btn" + (listening ? " btn--primary" : "")}
                              onClick={() => setListening(true)} onBlur={() => setListening(false)}
                              onKeyDown={(e) => {
                                if (!listening) return;
                                const u = usageFromEvent(e);
                                if (!u) return;            // a modifier alone: wait for the key
                                e.preventDefault();
                                const held = (e.ctrlKey ? 1 : 0) | (e.shiftKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);
                                editKey((key) => { key.key = (((held | ((key.key >>> 24) & 15)) << 24) | u) >>> 0; });
                                setListening(false);
                              }}>
                        {listening ? "Press the combo…" : "Record a combo"}
                      </button>
                    </div>
                    <p className="ctl__hint">
                      Tick the modifiers, or hold them while recording. Windows keeps Win shortcuts
                      (Win+D…) from the browser: tick Win, then record the letter.
                    </p>
                  </div>
                  <KeycodeGrid id="tp-key" label="Or pick the key" value={k.key & 0xffffff}
                               onChange={(u) => editKey((key) => { key.key = ((key.key & 0xff000000) | u) >>> 0; })} />
                </>
              )}

            </>
          )}
        </section>
      </div>

      <section className="surface tp-mine" aria-label="Your icons">
        <div className="row row--wrap">
          <h3 className="surface__title">Your icons</h3>
          {head.userSlots > 0 && (
            <span className="codes__count">{userIds.filter((id) => icons[id]).length} of {head.userSlots} slots</span>
          )}
        </div>
        {head.userSlots === 0 ? (
          <p className="ctl__hint">
            Icons of your own need newer touchpad firmware: flash the latest nexus_touchpad build,
            then disconnect and connect again here.
          </p>
        ) : (
          <>
            <p className="ctl__hint">
              Kept on the touchpad, not in any repository. A button shows an icon by its slot, so
              replacing one changes it on every button that uses it.
            </p>
            <div className="tp-mine__grid">
              {userIds.filter((id) => icons[id] || id === freeId).map((id) => {
                const n = id - head.userBase + 1, uses = usesOf(id);
                return icons[id] ? (
                  <div key={id} className={"tp-mine__slot" + (managing === id ? " is-active" : "")}>
                    <span className="tp-mine__art"><Icon bits={icons[id]} size={40} /></span>
                    <span className="tp-mine__meta">
                      Slot {n} · {uses ? `${uses} button${uses > 1 ? "s" : ""}` : "not used"}
                    </span>
                    <div className="row">
                      <button className="pill" disabled={busy} onClick={() => setManaging(id)}>Replace</button>
                      <button className="pill tp-mine__del" disabled={busy} onClick={() => deleteIcon(id)}>Delete</button>
                    </div>
                  </div>
                ) : (
                  <button key={id} type="button" disabled={busy}
                          className={"tp-mine__slot tp-mine__slot--empty" + (managing === id ? " is-active" : "")}
                          onClick={() => setManaging(id)}>
                    <span className="tp-mine__plus" aria-hidden="true">+</span>
                    <span>Add icon</span>
                    <span className="tp-mine__meta">Slot {n}</span>
                  </button>
                );
              })}
            </div>
            {managing !== null && (
              <IconUpload
                key={managing}
                title={icons[managing]
                  ? `Replace the icon in slot ${managing - head.userBase + 1}`
                  : `A new icon in slot ${managing - head.userBase + 1}`}
                color={k?.color ?? to565(COLOURS[11])}
                busy={busy}
                onSend={(a) => sendIcon(a, managing, false)}
                onCancel={() => setManaging(null)}
              />
            )}
          </>
        )}
      </section>
    </div>
  );
}
