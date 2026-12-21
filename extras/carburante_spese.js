// Carburante · Spese - widget per la schermata Home dell'iPhone (app Scriptable, gratuita).
//
// Quanto ti costano i viaggi in benzina: oggi, questa settimana e questo mese, ognuno confrontato con lo stesso
// periodo prima (la scorsa settimana fino allo stesso giorno, il mese scorso fino allo stesso giorno), e il grafico
// a barre: ultimi 7 giorni nel widget medio; 14 giorni, 8 settimane e 6 mesi nel widget grande.
// I costi sono quelli dei viaggi: litri letti dal motore (o dal consumo) al prezzo dell'ultimo pieno.
//
// Installazione:
//  1. Scriptable > + > incolla tutto questo file > chiamalo "Carburante Spese".
//  2. Schermata Home > tieni premuto > + > Scriptable > widget piccolo, medio o grande.
//  3. Tieni premuto il widget > Modifica widget: Script = Carburante Spese, Parametro = il canale della tua auto
//     (lo stesso del widget Carburante, senza "-stato").
// Serve Carburante 0.14.8 o più nuova in auto. L'auto manda i dati solo quando è accesa e collegata a internet
// (hotspot); in basso il widget scrive quando li ha ricevuti.

const TOPIC = (args.widgetParameter || "").trim();     // oppure scrivilo qui tra le virgolette per provarlo nell'app
const fm = FileManager.local();
const cacheFile = fm.joinPath(fm.documentsDirectory(), "carburante_spese.json");

const BG = new Color("#1c1c1e"), WHITE = new Color("#f5f5f7"), GREY = new Color("#8e8e93"), GRID = new Color("#3a3a3c");
const PURPLE = new Color("#7F77DD"), ORANGE = new Color("#F0997B"), GREEN = new Color("#5DCAA5"), LILAC = new Color("#AFA9EC");
const DAYS = ["D", "L", "M", "M", "G", "V", "S"];
const MONTHS = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"];

const eur = (x) => (x === null || x === undefined ? "–" : (x >= 100 ? Math.round(x).toString() : x.toFixed(2).replace(".", ",")) + " €");
const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 60 ? m + " min fa" : m < 1440 ? Math.round(m / 60) + " h fa" : Math.round(m / 1440) + " g fa";
};
const dateOf = (k) => { const p = (k || "").split("-").map(Number); return new Date(p[0], (p[1] || 1) - 1, p[2] || 1); };

async function loadState() {
  let state = null;
  if (/^[a-z0-9-]{20,64}$/.test(TOPIC)) {
    try {
      const r = new Request("https://ntfy.sh/" + TOPIC + "-stato/json?poll=1&since=24h");
      r.timeoutInterval = 15;
      const text = await r.loadString();
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let m, s;
        try { m = JSON.parse(line); } catch (e) { continue; }
        if (m.event !== "message") continue;
        try { s = JSON.parse(m.message); } catch (e) { continue; }
        if (s && s.v === 1 && s.spend && (!state || s.at > state.at)) state = s;
      }
    } catch (e) { /* offline: the saved one */ }
  }
  if (state) fm.writeString(cacheFile, JSON.stringify(state));
  else if (fm.fileExists(cacheFile)) { try { state = JSON.parse(fm.readString(cacheFile)); } catch (e) { state = null; } }
  return state;
}

function label(stack, text, size, color, bold) {
  const t = stack.addText(text);
  t.font = bold ? Font.semiboldSystemFont(size) : Font.systemFont(size);
  t.textColor = color || WHITE;
  t.lineLimit = 1;
  t.minimumScaleFactor = 0.6;
  return t;
}

// "+3,20 €" in orange when it cost more than the same stretch before, green when less
function delta(stack, r, size) {
  if (!r || r.prev === null || r.prev === undefined || (r.prev === 0 && r.eur === 0)) { label(stack, "", size, GREY); return; }
  const d = r.eur - r.prev;
  if (Math.abs(d) < 0.5) { label(stack, "come prima", size, GREY); return; }
  label(stack, (d > 0 ? "▲ +" : "▼ −") + eur(Math.abs(d)), size, d > 0 ? ORANGE : GREEN);
}

// one row of the table: name, euro, the change against before
function row(parent, name, r, sub) {
  const s = parent.addStack();
  s.centerAlignContent();
  const l = s.addStack(); l.size = new Size(78, 0); label(l, name, 12, GREY);
  const v = s.addStack(); v.size = new Size(70, 0); label(v, eur(r ? r.eur : null), 15, WHITE, true);
  s.addSpacer(4);
  delta(s, r, 10);
  s.addSpacer();
  if (sub) label(s, sub, 10, GREY);
}

// bar chart: values [[label, eur]], the last bar highlighted
function bars(values, w, h, color, labelOf) {
  const dc = new DrawContext();
  dc.size = new Size(w, h);
  dc.opaque = false;
  dc.respectScreenScale = true;
  const top = 12, bottom = 14, n = values.length, max = Math.max(1, ...values.map((v) => v[1]));
  const gap = n > 10 ? 3 : 6, bw = (w - gap * (n - 1)) / n, ch = h - top - bottom;
  dc.setFont(Font.systemFont(8));
  values.forEach((v, i) => {
    const x = i * (bw + gap), bh = v[1] > 0 ? Math.max(2, ch * v[1] / max) : 1;
    dc.setFillColor(i === n - 1 ? color : v[1] > 0 ? LILAC : GRID);
    const p = new Path();
    p.addRoundedRect(new Rect(x, top + ch - bh, bw, bh), 2, 2);
    dc.addPath(p); dc.fillPath();
    dc.setTextColor(i === n - 1 ? WHITE : GREY);
    dc.setTextAlignedCenter();
    dc.drawTextInRect(labelOf(v[0], i), new Rect(x - 4, h - bottom + 2, bw + 8, bottom));
    if (v[1] === max && v[1] > 0) dc.drawTextInRect(v[1] >= 10 ? Math.round(v[1]) + "€" : v[1].toFixed(1).replace(".", ",") + "€", new Rect(x - 8, top + ch - bh - 11, bw + 16, 10));
  });
  return dc.getImage();
}

function chart(parent, title, values, w, h, labelOf) {
  label(parent, title, 10, GREY);
  parent.addSpacer(2);
  const img = parent.addImage(bars(values, w, h, PURPLE, labelOf));
  img.imageSize = new Size(w, h);
}

async function build() {
  const s = await loadState();
  const family = config.widgetFamily || "large";
  const w = new ListWidget();
  w.backgroundColor = BG;
  w.setPadding(14, 14, 12, 14);
  w.refreshAfterDate = new Date(Date.now() + 20 * 60 * 1000);
  const head = w.addStack();
  label(head, "⛽ Spese benzina", 12, PURPLE, true);
  head.addSpacer();
  if (!s || !s.spend) {
    w.addSpacer();
    label(w, TOPIC ? "In attesa dei dati dall'auto" : "Imposta il canale come parametro del widget", 13, WHITE, true);
    label(w, "Serve Carburante 0.14.8 in auto, accesa e online.", 11, GREY);
    w.addSpacer();
    return w;
  }
  const sp = s.spend, old = Date.now() - s.at > 6 * 3600000;
  label(head, ago(s.at), 9, old ? ORANGE : GREY);

  if (family === "small") {
    w.addSpacer();
    label(w, "Oggi", 11, GREY);
    label(w, eur(sp.today.eur), 24, WHITE, true);
    w.addSpacer(4);
    const r1 = w.addStack(); label(r1, "Sett. ", 11, GREY); label(r1, eur(sp.week.eur), 11, WHITE, true); r1.addSpacer(4); delta(r1, sp.week, 9);
    const r2 = w.addStack(); label(r2, "Mese ", 11, GREY); label(r2, eur(sp.month.eur), 11, WHITE, true); r2.addSpacer(4); delta(r2, sp.month, 9);
    return w;
  }

  w.addSpacer(6);
  if (family === "medium") {
    const body = w.addStack();
    const left = body.addStack();
    left.layoutVertically();
    left.size = new Size(150, 0);
    const big = left.addStack(); big.layoutVertically();
    label(big, "Oggi", 11, GREY);
    label(big, eur(sp.today.eur), 22, WHITE, true);
    left.addSpacer(4);
    const r1 = left.addStack(); r1.centerAlignContent(); label(r1, "Settimana ", 11, GREY); label(r1, eur(sp.week.eur), 12, WHITE, true);
    delta(left, sp.week, 10);
    const r2 = left.addStack(); r2.centerAlignContent(); label(r2, "Mese ", 11, GREY); label(r2, eur(sp.month.eur), 12, WHITE, true);
    delta(left, sp.month, 10);
    body.addSpacer(10);
    const right = body.addStack();
    right.layoutVertically();
    chart(right, "Ultimi 7 giorni", sp.days.slice(-7), 150, 92, (k, i) => (i === 6 ? "oggi" : DAYS[dateOf(k).getDay()]));
    return w;
  }

  // large: the table, then days, weeks and months
  row(w, "Oggi", sp.today, sp.today.km ? Math.round(sp.today.km) + " km" : "");
  row(w, "Settimana", sp.week, "vs scorsa");
  row(w, "Mese", sp.month, "media " + eur(sp.avgDay) + "/g");
  row(w, "Anno", sp.year, "");
  w.addSpacer(8);
  chart(w, "Ultimi 14 giorni", sp.days, 300, 70, (k, i) => (i === sp.days.length - 1 ? "oggi" : i % 2 ? "" : String(dateOf(k).getDate())));
  w.addSpacer(6);
  const two = w.addStack();
  const a = two.addStack(); a.layoutVertically();
  chart(a, "Settimane", sp.weeks, 150, 62, (k, i) => (i === sp.weeks.length - 1 ? "ora" : i % 2 ? "" : dateOf(k).getDate() + "/" + (dateOf(k).getMonth() + 1)));
  two.addSpacer(10);
  const b = two.addStack(); b.layoutVertically();
  chart(b, "Mesi", sp.months, 140, 62, (k) => MONTHS[dateOf(k + "-01").getMonth()]);
  return w;
}

const widget = await build();
if (config.runsInWidget) Script.setWidget(widget);
else await widget.presentLarge();
Script.complete();
